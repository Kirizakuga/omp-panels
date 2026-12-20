/**
 * The sidebar: a separate process in a Windows Terminal pane beside omp. It redraws whenever the
 * extension rewrites the state file and exits when the extension closes it or omp goes away.
 * Run as `BUN_BE_BUN=1 omp sidebar.ts <state.json>`.
 */
import { readFileSync, rmSync, statSync } from "node:fs";
import type { Snapshot, Tool } from "./panels";

export interface Palette {
	accent: string;
	muted: string;
	dim: string;
	success: string;
	error: string;
	box: { topLeft: string; topRight: string; bottomLeft: string; bottomRight: string; horizontal: string; vertical: string };
}

/** The state file: the extension's snapshot plus what the sidebar needs to look like omp. */
export interface Frame extends Snapshot {
	owner: number;
	closed?: boolean;
	theme: Palette;
}

export type Tab = "thinking" | "summary";
type Span = [text: string, style: string];

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const TOOL_BODY_ROWS = 4;
const POLL_MS = 100;
const OWNER_CHECK_MS = 1_000;
const segmenter = new Intl.Segmenter();

function truncate(text: string, width: number): string {
	let out = "";
	let used = 0;
	for (const { segment } of segmenter.segment(text)) {
		const cells = Bun.stringWidth(segment);
		if (used + cells > width) break;
		out += segment;
		used += cells;
	}
	return out;
}

/** Word-wraps plain text to `width` cells; words longer than a line break anywhere. */
export function wrap(text: string, width: number): string[] {
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		let line = "";
		let used = 0;
		for (const word of paragraph.split(/(?<= )/)) {
			if (line && used + Bun.stringWidth(word.trimEnd()) > width) {
				lines.push(line.trimEnd());
				line = "";
				used = 0;
			}
			if (Bun.stringWidth(word) <= width) {
				line += word;
				used += Bun.stringWidth(word);
				continue;
			}
			for (const { segment } of segmenter.segment(word)) {
				const cells = Bun.stringWidth(segment);
				if (used + cells > width) {
					lines.push(line);
					line = "";
					used = 0;
				}
				line += segment;
				used += cells;
			}
		}
		lines.push(line.trimEnd());
	}
	return lines;
}

/** Spans cut to `width` cells, styled; returns the text and the cells it uses. */
function spans(parts: Span[], width: number): { text: string; cells: number } {
	let text = "";
	let cells = 0;
	for (const [part, style] of parts) {
		const cut = truncate(part, width - cells);
		if (!cut) break;
		text += style + cut + RESET;
		cells += Bun.stringWidth(cut);
	}
	return { text, cells };
}

/** A rounded card: `head` in the top edge, one styled line per body row. */
function card(theme: Palette, head: Span[], body: Span[], width: number, border: string): string[] {
	const glyph = theme.box;
	const inner = width - 4;
	const title = spans(head, Math.max(0, width - 6));
	const fill = glyph.horizontal.repeat(Math.max(0, width - 5 - title.cells));
	const side = border + glyph.vertical + RESET;
	return [
		`${border}${glyph.topLeft}${glyph.horizontal}${RESET} ${title.text} ${border}${fill}${glyph.topRight}${RESET}`,
		...body.map(([line, style]) => {
			const cut = truncate(line, inner);
			return `${side} ${style}${cut}${RESET}${" ".repeat(inner - Bun.stringWidth(cut))} ${side}`;
		}),
		border + glyph.bottomLeft + glyph.horizontal.repeat(width - 2) + glyph.bottomRight + RESET,
	];
}

function reasoning(frame: Frame, tab: Tab, width: number, rows: number): string[] {
	const theme = frame.theme;
	const inner = width - 4;
	const body = rows - 2;
	const head: Span[] = [
		["Thinking", tab === "thinking" ? theme.accent + BOLD : theme.muted],
		[" · ", theme.dim],
		["Summary", tab === "summary" ? theme.accent + BOLD : theme.muted],
	];
	let lines: Span[];
	if (tab === "thinking") {
		const status: Span[] = frame.status ? [[frame.status, theme.muted]] : [];
		const thought = frame.thinking ? wrap(frame.thinking, inner).map((line): Span => [line, ""]) : [["No thinking yet.", theme.muted] as Span];
		lines = [...thought.slice(-Math.max(0, body - status.length)), ...status];
	} else {
		const summary = frame.summary ? wrap(frame.summary, inner) : [];
		lines = summary.length
			? summary.slice(0, body).map((line, i): Span => [i === body - 1 && summary.length > body ? `${truncate(line, inner - 1)}…` : line, ""])
			: [["The final answer shows here when a turn finishes.", theme.muted]];
	}
	while (lines.length < body) lines.push(["", ""]);
	return card(theme, head, lines, width, frame.working ? theme.accent : theme.dim);
}

const stateColor = (theme: Palette, state: Tool["state"]) =>
	state === "Running" ? theme.accent : state === "Done" ? theme.success : state === "Failed" ? theme.error : theme.muted;

function toolCard(theme: Palette, tool: Tool, width: number): string[] {
	const name = tool.name.charAt(0).toUpperCase() + tool.name.slice(1);
	const head: Span[] = [["◆ ", stateColor(theme, tool.state)], [name, theme.accent + BOLD]];
	if (tool.target) head.push([` ${tool.target}`, theme.accent]);
	const output = (tool.output ?? "").split("\n").filter(line => line.trim());
	let body: Span[] = output.slice(-TOOL_BODY_ROWS).map((line): Span => [line.replace(/\t/g, "  "), ""]);
	if (!body.length) body = [[tool.state === "Running" ? "running…" : tool.intent ?? "", theme.muted]];
	return card(theme, head, body, width, tool.state === "Running" ? theme.accent : tool.state === "Failed" ? theme.error : theme.dim);
}

/** The whole sidebar at `width`×`height`: reasoning tabs on top, the newest tool cards below. */
export function render(frame: Frame, tab: Tab, width: number, height: number): string[] {
	if (width < 20 || height < 8) return [truncate("Too small", width)];
	const top = Math.max(6, Math.floor(height * 0.45));
	const rows = reasoning(frame, tab, width, top);
	const room = height - top;
	const cards: string[] = [];
	for (let i = frame.tools.length - 1; i >= 0 && cards.length < room; i--) cards.unshift(...toolCard(frame.theme, frame.tools[i]!, width));
	rows.push(...(frame.tools.length ? cards.slice(-room) : [`${frame.theme.muted} No tool calls yet.${RESET}`]));
	while (rows.length < height) rows.push("");
	return rows;
}

if (import.meta.main) {
	const path = process.argv[2]!;
	const out = process.stdout;
	let frame: Frame | undefined;
	let mtime = 0;
	let tab: Tab = "thinking";
	let manual = false;
	let working: boolean | undefined;

	const exit = () => {
		out.write("\x1b[?25h\x1b[?1049l");
		rmSync(path, { force: true });
		process.exit(0);
	};
	const draw = () => {
		if (frame) out.write(`\x1b[H${render(frame, tab, out.columns, out.rows).map(line => `${line}\x1b[K`).join("\r\n")}\x1b[J`);
	};
	const poll = () => {
		let changed: number;
		try {
			changed = statSync(path).mtimeMs;
		} catch {
			return exit(); // The extension removed the state file.
		}
		if (changed === mtime) return;
		let next: Frame;
		try {
			next = JSON.parse(readFileSync(path, "utf8"));
		} catch {
			return; // Caught the file mid-write; the next poll reads it again.
		}
		mtime = changed;
		if (next.closed) return exit();
		// Follow the turn: Thinking while it runs, Summary once it ends, until the user picks a tab.
		if (next.working !== working) manual = false;
		working = next.working;
		if (!manual) tab = next.working || !next.summary ? "thinking" : "summary";
		frame = next;
		draw();
	};

	out.write("\x1b[?1049h\x1b[?25l");
	process.title = "omp-panels";
	process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdin.on("data", (data: Buffer) => {
		const key = data.toString();
		if (key === "q" || key === "\x03") exit();
		if (key === "\t" || key === "1" || key === "2") {
			tab = key === "1" ? "thinking" : key === "2" ? "summary" : tab === "thinking" ? "summary" : "thinking";
			manual = true;
			draw();
		}
	});
	out.on("resize", draw);
	setInterval(poll, POLL_MS);
	setInterval(() => {
		if (!frame) return;
		try {
			process.kill(frame.owner, 0);
		} catch {
			exit(); // omp exited without closing the sidebar.
		}
	}, OWNER_CHECK_MS);
	poll();
}
