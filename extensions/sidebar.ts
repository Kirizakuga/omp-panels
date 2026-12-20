/**
 * The sidebar: a separate process in a Windows Terminal pane beside or below omp. It redraws whenever
 * the extension rewrites the state file and exits when the extension closes it or omp goes away.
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
export type Region = "reasoning" | "tools";
type Span = [text: string, style: string];
type Rect = { x: number; y: number; w: number; h: number };

/** Where the two regions sit; `columns` puts them side by side, as in a wide pane below omp. */
export interface Layout {
	columns: boolean;
	reasoning: Rect;
	tools: Rect;
}

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const TOOL_BODY_ROWS = 4;
const POLL_MS = 100;
const OWNER_CHECK_MS = 1_000;
const WHEEL_ROWS = 3;
const SPLIT_STEP = 0.05;
export const DEFAULT_SPLIT = 0.45;
const MIN_REASONING_ROWS = 5;
const MIN_TOOL_ROWS = 3;
const MIN_COLUMN = 24;
// Title columns inside the reasoning box: "╭─ Thinking · Summary".
const SUMMARY_TAB_COLUMN = 13;
const segmenter = new Intl.Segmenter();

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** A scroll position that follows one end of its content until moved away from it. */
export class Scroll {
	#top: number | undefined;
	constructor(readonly anchor: "start" | "end") {}

	window(total: number, rows: number): number {
		const last = Math.max(0, total - rows);
		return this.#top === undefined ? (this.anchor === "end" ? last : 0) : Math.min(this.#top, last);
	}

	move(delta: number, total: number, rows: number) {
		const last = Math.max(0, total - rows);
		const next = clamp(this.window(total, rows) + delta, 0, last);
		this.#top = next === (this.anchor === "end" ? last : 0) ? undefined : next;
	}

	reset() {
		this.#top = undefined;
	}
}

/** What the user controls in the sidebar; `render` records the layout and viewports mouse and keys act on. */
export interface View {
	tab: Tab;
	split: number;
	focus: Region;
	dragging: boolean;
	scroll: { thinking: Scroll; summary: Scroll; tools: Scroll };
	viewport: Record<Region, { total: number; rows: number }>;
	layout?: Layout;
}

export function createView(): View {
	return {
		tab: "thinking", split: DEFAULT_SPLIT, focus: "tools", dragging: false,
		scroll: { thinking: new Scroll("end"), summary: new Scroll("start"), tools: new Scroll("end") },
		viewport: { reasoning: { total: 0, rows: 0 }, tools: { total: 0, rows: 0 } },
	};
}

function scrollOf(view: View, region: Region): Scroll {
	return region === "tools" ? view.scroll.tools : view.scroll[view.tab];
}

export function scroll(view: View, region: Region, delta: number) {
	const { total, rows } = view.viewport[region];
	scrollOf(view, region).move(delta, total, rows);
}

export function layout(width: number, height: number, split: number): Layout {
	const columns = width >= height * 3 && width >= MIN_COLUMN * 2;
	if (columns) {
		const w = clamp(Math.round(width * split), MIN_COLUMN, width - MIN_COLUMN);
		return { columns, reasoning: { x: 0, y: 0, w, h: height }, tools: { x: w, y: 0, w: width - w, h: height } };
	}
	const h = clamp(Math.round(height * split), MIN_REASONING_ROWS, height - MIN_TOOL_ROWS);
	return { columns, reasoning: { x: 0, y: 0, w: width, h }, tools: { x: 0, y: h, w: width, h: height - h } };
}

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

/** A rounded card: `head` in the top edge, `foot` in the bottom edge, one styled line per body row. */
function card(theme: Palette, head: Span[], body: Span[], width: number, border: string, foot: Span[] = []): string[] {
	const glyph = theme.box;
	const inner = width - 4;
	const edge = (parts: Span[], left: string, right: string) => {
		if (!parts.length) return border + left + glyph.horizontal.repeat(width - 2) + right + RESET;
		const label = spans(parts, Math.max(0, width - 6));
		const fill = glyph.horizontal.repeat(Math.max(0, width - 5 - label.cells));
		return `${border}${left}${glyph.horizontal}${RESET} ${label.text} ${border}${fill}${right}${RESET}`;
	};
	const side = border + glyph.vertical + RESET;
	return [
		edge(head, glyph.topLeft, glyph.topRight),
		...body.map(([line, style]) => {
			const cut = truncate(line, inner);
			return `${side} ${style}${cut}${RESET}${" ".repeat(inner - Bun.stringWidth(cut))} ${side}`;
		}),
		edge(foot, glyph.bottomLeft, glyph.bottomRight),
	];
}

function reasoning(frame: Frame, view: View, width: number, height: number): string[] {
	const theme = frame.theme;
	const inner = width - 4;
	const body = height - 2;
	const head: Span[] = [
		["Thinking", view.tab === "thinking" ? theme.accent + BOLD : theme.muted],
		[" · ", theme.dim],
		["Summary", view.tab === "summary" ? theme.accent + BOLD : theme.muted],
	];
	const text = view.tab === "thinking" ? frame.thinking : frame.summary;
	const content: Span[] = text
		? wrap(text, inner).map((line): Span => [line, ""])
		: [[view.tab === "thinking" ? "No thinking yet." : "The final answer shows here when a turn finishes.", theme.muted]];
	// The status stays in view below the scrolled thinking.
	const status: Span[] = view.tab === "thinking" && frame.status ? [[frame.status, theme.muted]] : [];
	const rows = Math.max(0, body - status.length);
	view.viewport.reasoning = { total: content.length, rows };
	const start = scrollOf(view, "reasoning").window(content.length, rows);
	const lines = [...content.slice(start, start + rows), ...status];
	while (lines.length < body) lines.push(["", ""]);
	const foot: Span[] = content.length > rows ? [[`${start + 1}–${Math.min(start + rows, content.length)} of ${content.length}`, theme.muted]] : [];
	return card(theme, head, lines, width, frame.working ? theme.accent : theme.dim, foot);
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

function tools(frame: Frame, view: View, width: number, height: number): string[] {
	const theme = frame.theme;
	const lines: string[] = [];
	const cardStarts = new Set<number>();
	for (const tool of frame.tools) {
		cardStarts.add(lines.length);
		lines.push(...toolCard(theme, tool, width));
	}
	if (!lines.length) lines.push(`${theme.muted} No tool calls yet.${RESET}`);
	view.viewport.tools = { total: lines.length, rows: height };
	const start = view.scroll.tools.window(lines.length, height);
	const shown = lines.slice(start, start + height);
	// A card cut at the top shows as a pointer to what is above, not a stray border.
	let cut = 0;
	while (start > 0 && cut < shown.length && !cardStarts.has(start + cut)) cut++;
	if (cut) shown.splice(0, cut, `${theme.muted}${truncate(` ↑ ${start + cut} more lines`, width)}${RESET}`, ...Array<string>(cut - 1).fill(""));
	const below = lines.length - start - height;
	if (below > 0) shown[height - 1] = `${theme.muted}${truncate(` ↓ ${below} more lines · End`, width)}${RESET}`;
	while (shown.length < height) shown.push("");
	return shown;
}

/** The whole sidebar at `width`×`height`: the reasoning tabs and the tool cards, stacked or side by side. */
export function render(frame: Frame, view: View, width: number, height: number): string[] {
	if (width < 20 || height < 8) return [truncate("Too small", width)];
	const place = layout(width, height, view.split);
	view.layout = place;
	const top = reasoning(frame, view, place.reasoning.w, place.reasoning.h);
	const rest = tools(frame, view, place.tools.w, place.tools.h);
	return place.columns ? top.map((row, i) => row + rest[i]) : [...top, ...rest];
}

/**
 * Applies one SGR mouse report (1-based `x`, `y`): the wheel scrolls the region under it, a press on the
 * boundary between the regions starts a resize that drags follow, a press on a tab title picks that tab.
 * Returns whether the view changed and `true` for `picked` when the user chose a tab.
 */
export function mouse(view: View, button: number, x: number, y: number, press: boolean, width: number, height: number): { changed: boolean; picked: boolean } {
	const place = view.layout;
	if (!place) return { changed: false, picked: false };
	const col = x - 1;
	const row = y - 1;
	const region: Region = col >= place.tools.x && row >= place.tools.y ? "tools" : "reasoning";
	const along = place.columns ? col : row;
	const boundary = place.columns ? place.reasoning.w : place.reasoning.h;
	if (button & 64) {
		view.focus = region;
		scroll(view, region, button & 1 ? WHEEL_ROWS : -WHEEL_ROWS);
		return { changed: true, picked: false };
	}
	if (!press) {
		const was = view.dragging;
		view.dragging = false;
		return { changed: was, picked: false };
	}
	if (button === 32 && view.dragging) {
		view.split = (along + 1) / (place.columns ? width : height);
		return { changed: true, picked: false };
	}
	if (button !== 0) return { changed: false, picked: false };
	view.focus = region;
	if (along === boundary - 1 || along === boundary) {
		view.dragging = true;
		return { changed: true, picked: false };
	}
	if (region === "reasoning" && row === 0 && col >= 3 && col <= SUMMARY_TAB_COLUMN + 8) {
		view.tab = col < SUMMARY_TAB_COLUMN ? "thinking" : "summary";
		return { changed: true, picked: true };
	}
	return { changed: true, picked: false };
}

if (import.meta.main) {
	const path = process.argv[2]!;
	const out = process.stdout;
	const view = createView();
	let frame: Frame | undefined;
	let mtime = 0;
	let manual = false;
	let working: boolean | undefined;
	// Queried on every poll: on Windows the cached size and the resize event can miss a pane resize.
	let [columns, rows] = out.getWindowSize();

	const exit = () => {
		out.write("\x1b[?1002l\x1b[?1006l\x1b[?7h\x1b[?25h\x1b[?1049l");
		rmSync(path, { force: true });
		process.exit(0);
	};
	const draw = () => {
		// Rows are padded rather than ended with an erase-line: after a full-width row the cursor sits on the
		// last cell, so an erase-line there wipes the right border.
		if (frame) out.write(`\x1b[H${render(frame, view, columns, rows).map(line => line + " ".repeat(Math.max(0, columns - Bun.stringWidth(line)))).join("\r\n")}\x1b[J`);
	};
	const poll = () => {
		const [nowColumns, nowRows] = out.getWindowSize();
		if (nowColumns !== columns || nowRows !== rows) {
			[columns, rows] = [nowColumns, nowRows];
			draw();
		}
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
		if (next.working !== working) {
			manual = false;
			for (const position of Object.values(view.scroll)) position.reset();
		}
		working = next.working;
		if (!manual) view.tab = next.working || !next.summary ? "thinking" : "summary";
		frame = next;
		draw();
	};
	const page = () => Math.max(1, view.viewport[view.focus].rows - 1);
	const keys: Record<string, () => void> = {
		"\x1b[A": () => scroll(view, view.focus, -1),
		"\x1b[B": () => scroll(view, view.focus, 1),
		"\x1b[5~": () => scroll(view, view.focus, -page()),
		"\x1b[6~": () => scroll(view, view.focus, page()),
		"\x1b[H": () => scroll(view, view.focus, -Infinity),
		"\x1b[1~": () => scroll(view, view.focus, -Infinity),
		"\x1b[F": () => scroll(view, view.focus, Infinity),
		"\x1b[4~": () => scroll(view, view.focus, Infinity),
		"\x1b[Z": () => (view.focus = view.focus === "tools" ? "reasoning" : "tools"),
		"[": () => (view.split = clamp(view.split - SPLIT_STEP, 0.15, 0.85)),
		"]": () => (view.split = clamp(view.split + SPLIT_STEP, 0.15, 0.85)),
		"0": () => (view.split = DEFAULT_SPLIT),
		"\t": () => ((view.tab = view.tab === "thinking" ? "summary" : "thinking"), (manual = true)),
		"1": () => ((view.tab = "thinking"), (manual = true)),
		"2": () => ((view.tab = "summary"), (manual = true)),
		q: exit,
		"\x03": exit,
	};

	// Autowrap off: a row that is too wide for the pane is clipped instead of wrapping and scrolling the frame.
	out.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1002h\x1b[?1006h");
	process.title = "omp-panels";
	process.stdin.setRawMode(true);
	process.stdin.resume();
	process.stdin.on("data", (data: Buffer) => {
		let changed = false;
		for (const [token, button, x, y, kind] of data.toString().matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1b\[[0-9;]*[A-Za-z~]|[\s\S]/g)) {
			if (button !== undefined) {
				const result = mouse(view, Number(button), Number(x), Number(y), kind === "M", columns, rows);
				if (result.picked) manual = true;
				changed ||= result.changed;
			} else if (keys[token]) {
				keys[token]();
				changed = true;
			}
		}
		if (changed) draw();
	});
	out.on("resize", () => {
		[columns, rows] = out.getWindowSize();
		draw();
	});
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
