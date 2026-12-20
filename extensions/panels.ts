import { stripVTControlCharacters } from "node:util";

export type Pane = "chat" | "summary" | "tools";

export const panes = ["chat", "summary", "tools"] as const;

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
	synthetic?: boolean;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	stopReason?: string;
	errorMessage?: string;
};

type Call = { toolCallId: string; toolName: string; intent?: string };
type Tool = { name: string; intent?: string; state: "Called" | "Running" | "Done" | "Failed"; output?: string };
export type Entry = { text: string };

// Bounds keep each streaming update and each repaint cheap however long a tool runs.
const TOOL_OUTPUT_CHARS = 16_384;
const TOOL_OUTPUT_LINES = 200;
const TOOL_ENTRIES = 100;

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
	readonly entries: Record<Pane, Map<string, Entry>> = { chat: new Map(), summary: new Map(), tools: new Map() };
	#tools = new Map<string, Tool>();
	#working = false;
	#turnSummaries = new Set<string>();
	#open = new Map<string, string>();
	#seen = new Map<string, number>();

	get progress(): string | undefined {
		if (this.#turnSummaries.size) return undefined;
		const running = [...this.#tools.values()].filter(tool => tool.state === "Running");
		if (running.length) return `Running ${running.map(tool => tool.name).join(", ")}`;
		return this.#working ? "Working" : "Idle";
	}

	start() {
		this.#working = true;
		this.#turnSummaries.clear();
	}

	end(willContinue?: boolean) {
		if (!willContinue) this.#working = false;
	}

	message(message: Message, final: boolean, history = false) {
		if (message.role === "user" && !message.synthetic) {
			const key = this.#key(message, final);
			const text = rawParts(message.content).map(clean).filter(Boolean).join("\n");
			if (text) this.#put("chat", key, `You\n${text}`);
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			const key = this.#key(message, final);
			const reply: string[] = [];
			for (const [i, part] of (message.content as Part[]).entries()) {
				if (part.type === "text" && part.text) reply.push(clean(part.text));
				else if (part.type === "thinking") {
					const id = `${key}:${i}`;
					if (part.narration === true && part.thinking) reply.push(clean(part.thinking));
					if (part.summary === true && !part.narration && part.thinking) {
						this.#put("summary", id, clean(part.thinking));
						if (!history) this.#turnSummaries.add(id);
					} else {
						this.entries.summary.delete(id);
						this.#turnSummaries.delete(id);
					}
				} else if (final && part.type === "toolCall" && part.id && part.name && !this.#tools.has(part.id)) {
					this.#tool(part.id, { name: clean(part.name), state: "Called" });
				}
			}
			if (final && message.stopReason === "error") reply.push(clean(message.errorMessage || "Request failed."));
			if (final && message.stopReason === "aborted") reply.push("Interrupted.");
			if (reply.length) this.#put("chat", key, `Assistant\n${reply.join("\n")}`);
		} else if (final && message.role === "toolResult" && message.toolCallId && message.toolName) {
			const previous = this.#tools.get(message.toolCallId);
			if (previous?.state !== "Done" && previous?.state !== "Failed") {
				this.toolEnd({ toolCallId: message.toolCallId, toolName: message.toolName, result: { content: message.content }, isError: message.isError });
			}
		}
	}

	toolStart(event: Call) {
		const previous = this.#tools.get(event.toolCallId);
		if (previous && previous.state !== "Called") return;
		this.#tool(event.toolCallId, { name: clean(event.toolName), intent: event.intent && clean(event.intent), state: "Running" });
	}

	toolUpdate(event: Call & { partialResult: unknown }) {
		this.toolStart(event);
		const previous = this.#tools.get(event.toolCallId)!;
		if (previous.state === "Running") this.#tool(event.toolCallId, { ...previous, output: resultText(event.partialResult) });
	}

	toolEnd(event: Call & { result: unknown; isError?: boolean }) {
		const previous = this.#tools.get(event.toolCallId);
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

	#tool(id: string, tool: Tool) {
		this.#tools.set(id, tool);
		this.#put("tools", id, `${tool.state} · ${tool.name}${tool.intent ? ` · ${tool.intent}` : ""}${tool.output ? `\n${tool.output}` : ""}`);
		if (this.#tools.size > TOOL_ENTRIES) {
			const oldest = this.#tools.keys().next().value!;
			this.#tools.delete(oldest);
			this.entries.tools.delete(oldest);
		}
	}

	#put(pane: Pane, key: string, text: string) {
		const entries = this.entries[pane];
		if (entries.get(key)?.text !== text) entries.set(key, { text });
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

export interface Split {
	left: number;
	upper: number;
}

export interface Geometry extends Split {
	right: number;
	lower: number;
}

export const DEFAULT_SPLIT = { left: 0.52, upper: 0.43 } as const;
const minimum = { left: 24, upper: 3 };

function clampSplit(cells: number, total: number, axis: keyof Split) {
	const min = minimum[axis];
	return Math.max(min, Math.min(total - min, cells));
}

export function geometry(width: number, height: number, split: Split = DEFAULT_SPLIT): Geometry | undefined {
	if (width < 60 || height < 12) return undefined;
	const cols = width - 3;
	const rows = height - 3;
	const left = clampSplit(Math.round(cols * split.left), cols, "left");
	const upper = clampSplit(Math.round(rows * split.upper), rows, "upper");
	return { left, right: cols - left, upper, lower: rows - upper };
}

export function resizeSplit(split: Split, size: Geometry, axis: keyof Split, boundary: number): boolean {
	const total = size[axis] + (axis === "left" ? size.right : size.lower);
	const cells = clampSplit(boundary - 1, total, axis);
	if (cells === size[axis]) return false;
	split[axis] = cells / total;
	return true;
}

export class Scroll {
	#position: number | undefined;

	window(total: number, rows: number) {
		const end = Math.max(0, total - rows);
		const start = Math.min(this.#position ?? end, end);
		return { start, end };
	}

	move(delta: number, total: number, rows: number) {
		const { start, end } = this.window(total, rows);
		const next = Math.min(end, Math.max(0, start + delta));
		this.#position = next === end ? undefined : next;
	}

	follow() {
		this.#position = undefined;
	}
}

export function restoreDraft(previous: string, newer: string): string {
	return previous && newer ? `${previous}\n${newer}` : previous || newer;
}
