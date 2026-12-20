/**
 * The sidebar: a separate process in a terminal pane beside or below omp. It redraws whenever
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

export const REGIONS = ["thinking", "summary", "tools"] as const;
export type Region = (typeof REGIONS)[number];
type Span = [text: string, style: string];
type Rect = { x: number; y: number; w: number; h: number };

/**
 * Where the regions sit, in REGIONS order; `columns` puts them side by side, as in a wide pane below omp.
 * `boundaries` drag to resize: the first row (or column) of Summary, whose box sits right under Thinking's,
 * and the divider line above the tools.
 */
export interface Layout {
	columns: boolean;
	rects: Record<Region, Rect>;
	boundaries: [number, number];
}

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const TOOL_BODY_ROWS = 4;
const POLL_MS = 100;
const OWNER_CHECK_MS = 1_000;
const WHEEL_ROWS = 3;
const SIZE_STEP = 0.05;
/** Shares of the pane for Thinking and Summary; Tools gets the rest. */
export const DEFAULT_SIZES: [number, number] = [0.4, 0.2];
const MIN_BOX_ROWS = 4;
const MIN_COLUMN = 22;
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
	sizes: [number, number];
	focus: Region;
	/** The boundary being dragged: 0 below Thinking, 1 below Summary. */
	dragging?: 0 | 1;
	scroll: Record<Region, Scroll>;
	viewport: Record<Region, { total: number; rows: number }>;
	layout?: Layout;
}

export function createView(): View {
	return {
		sizes: [...DEFAULT_SIZES], focus: "thinking",
		scroll: { thinking: new Scroll("end"), summary: new Scroll("end"), tools: new Scroll("end") },
		viewport: { thinking: { total: 0, rows: 0 }, summary: { total: 0, rows: 0 }, tools: { total: 0, rows: 0 } },
	};
}

export function scroll(view: View, region: Region, delta: number) {
	const { total, rows } = view.viewport[region];
	view.scroll[region].move(delta, total, rows);
}

/** Grows (`delta` > 0) or shrinks the focused region against its neighbour. */
export function resize(view: View, delta: number) {
	const [thinking, summary] = view.sizes;
	if (view.focus === "thinking") view.sizes = [clamp(thinking + delta, 0.05, 0.9), clamp(summary - delta, 0.05, 0.9)];
	else view.sizes = [thinking, clamp(summary + (view.focus === "summary" ? delta : -delta), 0.05, 0.9)];
}

export function layout(width: number, height: number, sizes: [number, number]): Layout {
	const columns = width >= height * 3 && width >= MIN_COLUMN * 3 + 1;
	// One cell goes to the divider above the tools.
	const room = (columns ? width : height) - 1;
	const min = columns ? MIN_COLUMN : MIN_BOX_ROWS;
	const a = clamp(Math.round(room * sizes[0]), min, room - 2 * min);
	const b = clamp(Math.round(room * sizes[1]), min, room - a - min);
	const rect = (offset: number, length: number): Rect =>
		columns ? { x: offset, y: 0, w: length, h: height } : { x: 0, y: offset, w: width, h: length };
	return {
		columns,
		rects: { thinking: rect(0, a), summary: rect(a, b), tools: rect(a + b + 1, room - a - b) },
		boundaries: [a, a + b],
	};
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

/** A scrollable box of `content`; `status` stays in view below it. The focused box's title is highlighted. */
function scrollBox(frame: Frame, view: View, region: Region, title: string, content: Span[], status: Span[], rect: Rect, border: string): string[] {
	const theme = frame.theme;
	const body = rect.h - 2;
	const rows = Math.max(0, body - status.length);
	view.viewport[region] = { total: content.length, rows };
	const start = view.scroll[region].window(content.length, rows);
	const lines = [...content.slice(start, start + rows), ...status];
	while (lines.length < body) lines.push(["", ""]);
	const foot: Span[] = content.length > rows ? [[`${start + 1}–${Math.min(start + rows, content.length)} of ${content.length}`, theme.muted]] : [];
	return card(theme, [[title, view.focus === region ? theme.accent + BOLD : BOLD]], lines, rect.w, border, foot);
}

/** Each prompt in the history as a header line, then its text; a blank line between prompts. */
function history(frame: Frame, inner: number, text: (turn: Frame["turns"][number], last: boolean) => Span[]): Span[] {
	const lines: Span[] = [];
	frame.turns.forEach((turn, i) => {
		const body = text(turn, i === frame.turns.length - 1);
		if (!body.length) return;
		if (lines.length) lines.push(["", ""]);
		lines.push([`▸ ${turn.prompt || "Earlier"}`, frame.theme.accent]);
		lines.push(...body.flatMap(([line, style]) => wrap(line, inner).map((row): Span => [row, style])));
	});
	return lines;
}

function thinking(frame: Frame, view: View, rect: Rect): string[] {
	const theme = frame.theme;
	let content = history(frame, rect.w - 4, (turn, last) =>
		turn.thinking ? [[turn.thinking, ""]] : last && frame.working ? [["No thinking yet.", theme.muted]] : []);
	if (!content.length) content = [["No thinking yet.", theme.muted]];
	const status: Span[] = frame.status ? [[frame.status, theme.muted]] : [];
	return scrollBox(frame, view, "thinking", "Thinking", content, status, rect, frame.working ? theme.accent : theme.dim);
}

function summary(frame: Frame, view: View, rect: Rect): string[] {
	const theme = frame.theme;
	let content = history(frame, rect.w - 4, (turn, last) =>
		turn.summary ? [[turn.summary, ""]] : last && frame.working ? [["In progress…", theme.muted]] : []);
	if (!content.length) content = [["Each finished turn's answer shows here.", theme.muted]];
	return scrollBox(frame, view, "summary", "Summary", content, [], rect, theme.dim);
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

function tools(frame: Frame, view: View, rect: Rect): string[] {
	const theme = frame.theme;
	const { w: width, h: height } = rect;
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
	while (shown.length < height) shown.push(" ".repeat(width));
	return shown;
}

/** The divider above the tools stands out in the theme's accent, and in the success color while dragged. */
const dividerColor = (frame: Frame, view: View) => (view.dragging === 1 ? frame.theme.success : frame.theme.accent);

/** The divider line above the tools; it names them, since the tool cards have no box of their own. */
function divider(frame: Frame, view: View, width: number): string {
	const color = dividerColor(frame, view);
	const label = " Tools ";
	return `${color}━━${BOLD}${label}${RESET}${color}${"━".repeat(Math.max(0, width - 2 - label.length))}${RESET}`;
}

/** The whole sidebar at `width`×`height`: Thinking and Summary, then a divider and the tools; stacked or side by side. */
export function render(frame: Frame, view: View, width: number, height: number): string[] {
	const place = layout(width, height, view.sizes);
	// Side by side each region needs a box's height; stacked, the pane holds three of them and the divider.
	if (width < 20 || height < (place.columns ? MIN_BOX_ROWS : MIN_BOX_ROWS * 3 + 1)) return [truncate("Too small", width)];
	view.layout = place;
	const [thought, answered, called] = [thinking(frame, view, place.rects.thinking), summary(frame, view, place.rects.summary), tools(frame, view, place.rects.tools)];
	if (!place.columns) return [...thought, ...answered, divider(frame, view, width), ...called];
	const rule = dividerColor(frame, view) + "┃" + RESET;
	return thought.map((row, i) => row + answered[i] + rule + called[i]);
}

/**
 * Applies one SGR mouse report (1-based `x`, `y`): the wheel scrolls the region under it and focuses it,
 * a press on a boundary between regions starts a resize that drags follow. Returns whether the view changed.
 */
export function mouse(view: View, button: number, x: number, y: number, press: boolean, width: number, height: number): boolean {
	const place = view.layout;
	if (!place) return false;
	const col = x - 1;
	const row = y - 1;
	const along = place.columns ? col : row;
	const room = (place.columns ? width : height) - 1;
	const [first, second] = place.boundaries;
	const region: Region = along < first ? "thinking" : along < second ? "summary" : "tools";
	if (button & 64) {
		view.focus = region;
		scroll(view, region, button & 1 ? WHEEL_ROWS : -WHEEL_ROWS);
		return true;
	}
	if (!press) {
		const was = view.dragging !== undefined;
		view.dragging = undefined;
		return was;
	}
	if (button === 32 && view.dragging !== undefined) {
		// The dragged boundary moves to the pointer; the other one stays where it is.
		if (view.dragging === 0) view.sizes = [along / room, (second - along) / room];
		else view.sizes = [view.sizes[0], (along - first) / room];
		return true;
	}
	if (button !== 0) return false;
	view.focus = region;
	// Thinking's bottom border and Summary's top border both grab the boundary between them.
	const boundary = along === first - 1 || along === first ? 0 : along === second ? 1 : -1;
	if (boundary !== -1) view.dragging = boundary as 0 | 1;
	return true;
}

if (import.meta.main) {
	const path = process.argv[2]!;
	const out = process.stdout;
	const view = createView();
	let frame: Frame | undefined;
	let mtime = 0;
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
		// A turn starting or ending brings every region back to its newest content.
		if (next.working !== working) for (const position of Object.values(view.scroll)) position.reset();
		working = next.working;
		frame = next;
		draw();
	};
	const page = () => Math.max(1, view.viewport[view.focus].rows - 1);
	const cycle = (step: number) => (view.focus = REGIONS[(REGIONS.indexOf(view.focus) + step + REGIONS.length) % REGIONS.length]!);
	const keys: Record<string, () => void> = {
		"\x1b[A": () => scroll(view, view.focus, -1),
		"\x1b[B": () => scroll(view, view.focus, 1),
		"\x1b[5~": () => scroll(view, view.focus, -page()),
		"\x1b[6~": () => scroll(view, view.focus, page()),
		"\x1b[H": () => scroll(view, view.focus, -Infinity),
		"\x1b[1~": () => scroll(view, view.focus, -Infinity),
		"\x1b[F": () => scroll(view, view.focus, Infinity),
		"\x1b[4~": () => scroll(view, view.focus, Infinity),
		"\t": () => cycle(1),
		"\x1b[Z": () => cycle(-1),
		"[": () => resize(view, -SIZE_STEP),
		"]": () => resize(view, SIZE_STEP),
		"0": () => (view.sizes = [...DEFAULT_SIZES]),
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
			if (button !== undefined) changed = mouse(view, Number(button), Number(x), Number(y), kind === "M", columns, rows) || changed;
			else if (keys[token]) {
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
