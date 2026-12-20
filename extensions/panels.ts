import { stripVTControlCharacters } from "node:util";

type Part = {
	type: string;
	text?: string;
	thinking?: string;
	summary?: boolean;
	narration?: boolean;
	id?: string;
	name?: string;
};

type Message = {
	role: string;
	timestamp?: number;
	content?: unknown;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
};

type Call = { toolCallId: string; toolName: string; intent?: string };
export type Tool = { name: string; intent?: string; state: "Called" | "Running" | "Done" | "Failed"; output?: string };

// Bounds keep each streaming update and each repaint cheap however long a session or tool runs.
const TOOL_OUTPUT_CHARS = 16_384;
const TOOL_OUTPUT_LINES = 200;
const TOOL_ENTRIES = 100;
const SUMMARY_ENTRIES = 20;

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

export class Panels {
	/** Reasoning summaries by message part, oldest first. */
	readonly summaries = new Map<string, string>();
	/** Tool calls by call id, oldest first. */
	readonly tools = new Map<string, Tool>();
	working = false;
	#open = new Map<string, string>();
	#seen = new Map<string, number>();

	get progress(): string | undefined {
		const running = [...this.tools.values()].filter(tool => tool.state === "Running");
		if (running.length) return `Running ${running.map(tool => tool.name).join(", ")}`;
		return this.working ? "Working" : undefined;
	}

	start() {
		this.working = true;
	}

	end(willContinue?: boolean) {
		if (!willContinue) this.working = false;
	}

	message(message: Message, final: boolean) {
		if (message.role === "assistant" && Array.isArray(message.content)) {
			const key = this.#key(message, final);
			for (const [i, part] of (message.content as Part[]).entries()) {
				if (part.type === "thinking") {
					const id = `${key}:${i}`;
					if (part.summary === true && !part.narration && part.thinking) this.#summary(id, clean(part.thinking));
					else this.summaries.delete(id);
				} else if (final && part.type === "toolCall" && part.id && part.name && !this.tools.has(part.id)) {
					this.#tool(part.id, { name: clean(part.name), state: "Called" });
				}
			}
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
		this.#tool(event.toolCallId, { name: clean(event.toolName), intent: event.intent && clean(event.intent), state: "Running" });
	}

	toolUpdate(event: Call & { partialResult: unknown }) {
		this.toolStart(event);
		const previous = this.tools.get(event.toolCallId)!;
		if (previous.state === "Running") this.#tool(event.toolCallId, { ...previous, output: resultText(event.partialResult) });
	}

	toolEnd(event: Call & { result: unknown; isError?: boolean }) {
		const previous = this.tools.get(event.toolCallId);
		this.#tool(event.toolCallId, {
			name: previous?.name ?? clean(event.toolName), intent: previous?.intent,
			state: event.isError ? "Failed" : "Done", output: resultText(event.result),
		});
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

	#summary(id: string, text: string) {
		this.summaries.set(id, text);
		if (this.summaries.size > SUMMARY_ENTRIES) this.summaries.delete(this.summaries.keys().next().value!);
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
