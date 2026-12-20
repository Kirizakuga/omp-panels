import { stripVTControlCharacters } from "node:util";

type Part = {
	type: string;
	text?: string;
	thinking?: string;
	narration?: boolean;
	id?: string;
	name?: string;
	arguments?: unknown;
};

type Message = {
	role: string;
	timestamp?: number;
	content?: unknown;
	synthetic?: boolean;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
};

type Call = { toolCallId: string; toolName: string; args?: unknown; intent?: string };
export type Tool = { name: string; target?: string; intent?: string; state: "Called" | "Running" | "Done" | "Failed"; output?: string };

/** One prompt and what came of it: the thinking while it ran and the summary once it ended. */
export interface TurnSnapshot {
	prompt: string;
	thinking: string;
	summary: string;
}

/** What the sidebar process draws; small enough to rewrite on every update. */
export interface Snapshot {
	working: boolean;
	status?: string;
	turns: TurnSnapshot[];
	tools: Tool[];
}

type Turn = { prompt: string; thinking: Map<string, string>; reply: string; summary: string };

// Bounds keep each streaming update, each snapshot and each repaint cheap however long a session or tool runs.
const TOOL_OUTPUT_CHARS = 16_384;
const TOOL_OUTPUT_LINES = 200;
const TOOL_ENTRIES = 100;
const SNAPSHOT_TOOLS = 30;
const SNAPSHOT_OUTPUT_LINES = 8;
const TURNS = 30;
const PROMPT_CHARS = 120;
// The current turn's thinking is kept longer than the history's.
const SNAPSHOT_THINKING_CHARS = 8_000;
const SNAPSHOT_PAST_THINKING_CHARS = 2_000;
// Tool arguments that best name what a call works on, in order of preference.
const TARGET_KEYS = ["path", "file_path", "command", "pattern", "query", "url", "uri"];

export function clean(text: string): string {
	// Tool and model text must never issue terminal controls.
	return stripVTControlCharacters(text).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

function rawParts(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (!Array.isArray(value)) return [];
	return value.map(part => {
		if (part?.type === "text" && typeof part.text === "string") return part.text;
		return typeof part?.type === "string" ? `[${part.type} attachment]` : "";
	});
}

function describe(args: unknown): { target?: string; intent?: string } {
	if (!args || typeof args !== "object") return {};
	const record = args as Record<string, unknown>;
	const key = TARGET_KEYS.find(name => typeof record[name] === "string" && record[name]);
	return {
		target: key ? clean(record[key] as string).split("\n")[0] : undefined,
		intent: typeof record.i === "string" ? clean(record.i) : undefined,
	};
}

export class Panels {
	/** Tool calls by call id, oldest first. */
	readonly tools = new Map<string, Tool>();
	working = false;
	/** Prompts oldest first, each with its thinking by message part and, once it ended, its summary. */
	#turns: Turn[] = [];
	#started = new Set<string>();
	#open = new Map<string, string>();
	#seen = new Map<string, number>();

	/** The current turn's thinking. */
	get thinking(): string {
		return [...(this.#turns.at(-1)?.thinking.values() ?? [])].join("\n\n");
	}

	/** The latest summary: the last paragraph of the reply that ended the newest finished turn. */
	get summary(): string {
		return this.#turns.findLast(turn => turn.summary)?.summary ?? "";
	}

	/** The current turn; work before the first prompt (a resumed session's tail) gets one without a prompt. */
	#turn(): Turn {
		if (!this.#turns.length) this.#turns.push({ prompt: "", thinking: new Map(), reply: "", summary: "" });
		return this.#turns.at(-1)!;
	}

	get progress(): string | undefined {
		const running = [...this.tools.values()].filter(tool => tool.state === "Running");
		if (running.length) return `Running ${running.map(tool => tool.name).join(", ")}`;
		return this.working ? "Working" : undefined;
	}

	start() {
		this.working = true;
	}

	end(willContinue?: boolean) {
		if (willContinue) return;
		this.working = false;
		const turn = this.#turns.at(-1);
		const last = turn?.reply.split(/\n\s*\n/).map(paragraph => paragraph.trim()).filter(Boolean).at(-1);
		if (turn && last) turn.summary = last;
	}

	message(message: Message, final: boolean) {
		if (message.role === "user" && !message.synthetic) {
			// A new prompt starts a new turn; its message streams in once, so only the first event opens it.
			const prompt = rawParts(message.content).map(clean).join(" ").trim().split("\n")[0]!.slice(0, PROMPT_CHARS);
			const key = this.#key(message, final);
			if (this.#started.has(key)) return;
			this.#started.add(key);
			this.#turns.push({ prompt, thinking: new Map(), reply: "", summary: "" });
			if (this.#turns.length > TURNS) this.#turns.shift();
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			const key = this.#key(message, final);
			const turn = this.#turn();
			const text: string[] = [];
			for (const [i, part] of (message.content as Part[]).entries()) {
				if (part.type === "text" && part.text) text.push(clean(part.text));
				else if (part.type === "thinking") {
					const id = `${key}:${i}`;
					// Trimmed: providers end blocks with blank lines that would fill the box's newest rows.
					const thought = part.narration ? "" : clean(part.thinking ?? "").trim();
					if (thought) turn.thinking.set(id, thought);
					else turn.thinking.delete(id);
				} else if (final && part.type === "toolCall" && part.id && part.name && !this.tools.has(part.id)) {
					this.#tool(part.id, { name: clean(part.name), ...describe(part.arguments), state: "Called" });
				}
			}
			if (final && text.length) turn.reply = text.join("\n");
		} else if (final && message.role === "toolResult" && message.toolCallId && message.toolName) {
			const previous = this.tools.get(message.toolCallId);
			if (previous?.state !== "Done" && previous?.state !== "Failed") {
				this.toolEnd({ toolCallId: message.toolCallId, toolName: message.toolName, result: { content: message.content }, isError: message.isError });
			}
		}
	}

	toolStart(event: Call) {
		const previous = this.tools.get(event.toolCallId);
		if (previous && previous.state !== "Called") return;
		const described = describe(event.args);
		this.#tool(event.toolCallId, {
			name: clean(event.toolName),
			target: described.target ?? previous?.target,
			intent: event.intent ? clean(event.intent) : described.intent ?? previous?.intent,
			state: "Running",
		});
	}

	toolUpdate(event: Call & { partialResult: unknown }) {
		this.toolStart(event);
		const previous = this.tools.get(event.toolCallId)!;
		if (previous.state === "Running") this.#tool(event.toolCallId, { ...previous, output: resultText(event.partialResult) });
	}

	toolEnd(event: Call & { result: unknown; isError?: boolean }) {
		const previous = this.tools.get(event.toolCallId);
		this.#tool(event.toolCallId, {
			...previous,
			name: previous?.name ?? clean(event.toolName),
			state: event.isError ? "Failed" : "Done",
			output: resultText(event.result),
		});
	}

	snapshot(): Snapshot {
		return {
			working: this.working,
			status: this.progress,
			turns: this.#turns.map((turn, i) => {
				const thinking = [...turn.thinking.values()].join("\n\n");
				const limit = i === this.#turns.length - 1 ? SNAPSHOT_THINKING_CHARS : SNAPSHOT_PAST_THINKING_CHARS;
				return { prompt: turn.prompt, thinking: thinking.length > limit ? `…${thinking.slice(-limit)}` : thinking, summary: turn.summary };
			}),
			tools: [...this.tools.values()].slice(-SNAPSHOT_TOOLS).map(tool => ({
				...tool,
				output: tool.output?.split("\n").slice(-SNAPSHOT_OUTPUT_LINES).join("\n"),
			})),
		};
	}

	/** One key per message: a streamed message keeps its key until final; later messages with the same role and timestamp get new ones. */
	#key(message: Message, final: boolean): string {
		const base = `${message.role}:${message.timestamp ?? ""}`;
		let key = this.#open.get(base);
		if (!key) {
			const count = this.#seen.get(base) ?? 0;
			this.#seen.set(base, count + 1);
			key = count ? `${base}#${count}` : base;
		}
		if (final) this.#open.delete(base);
		else this.#open.set(base, key);
		return key;
	}

	#tool(id: string, tool: Tool) {
		this.tools.set(id, tool);
		if (this.tools.size > TOOL_ENTRIES) this.tools.delete(this.tools.keys().next().value!);
	}
}

/** The tail of a tool result: only the last TOOL_OUTPUT_CHARS are cleaned, so streaming a long output stays linear. */
export function resultText(result: unknown): string {
	const parts = rawParts(result && typeof result === "object" && "content" in result ? result.content : result);
	const kept: string[] = [];
	let room = TOOL_OUTPUT_CHARS;
	let trimmed = false;
	for (let i = parts.length - 1; i >= 0; i--) {
		if (room <= 0) {
			trimmed = true;
			break;
		}
		let part = parts[i]!;
		if (part.length > room) {
			// Start at a line boundary so half an escape sequence never shows.
			const cut = part.slice(part.length - room);
			const newline = cut.indexOf("\n");
			part = newline === -1 ? cut : cut.slice(newline + 1);
			trimmed = true;
		}
		const text = clean(part);
		if (text) kept.unshift(text);
		room -= part.length + 1;
	}
	let lines = kept.join("\n").split("\n");
	if (lines.length > TOOL_OUTPUT_LINES) {
		lines = lines.slice(-TOOL_OUTPUT_LINES);
		trimmed = true;
	}
	const text = lines.join("\n");
	return trimmed ? `… earlier output trimmed\n${text}` : text;
}
