/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionTheme, ExtensionUiHost } from "@oh-my-pi/pi-coding-agent";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { caretCell, graphemes, layoutText } from "@oh-my-pi/pi-tui/term/painters/editor";
import { widgetContext, widgetFor } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { clean, DEFAULT_SPLIT, geometry, panes, resizeSplit, Scroll, type Entry, type Geometry, type Pane, type Panels, type Split } from "./panels";

const titles = { chat: "Chat", summary: "Reasoning", tools: "Tool results" };
const DRAFT_ROWS = 3;

export interface ViewState {
	panels: Panels;
	split: Split;
	draft: string;
	cursor: number;
	notice?: string;
	refresh?: () => void;
	exit(): void;
	submit(followUp?: boolean): void;
	interrupt(): void;
	busy(): boolean;
	fail(error: unknown): void;
}

export function panelView(ui: ExtensionUiHost, theme: ExtensionTheme, state: ViewState) {
	const revision = signal(0);
	state.refresh = () => revision.set(revision.peek() + 1);
	const scroll = { chat: new Scroll(), summary: new Scroll(), tools: new Scroll() };
	const viewport = { chat: { total: 0, rows: 0 }, summary: { total: 0, rows: 0 }, tools: { total: 0, rows: 0 } };
	const wrapped = new WeakMap<Entry, { width: number; lines: string[] }>();
	let target: Pane = "chat";
	let size: Geometry | undefined;
	let drag: keyof Split | undefined;
	const box = theme.symbols.sharp;

	const field = (
		<editor
			text={() => (revision(), state.draft)}
			cursor={() => (revision(), state.cursor)}
			onEdit={edit => {
				if (edit.len !== state.draft.length) return;
				state.draft = state.draft.slice(0, edit.from) + edit.text + state.draft.slice(edit.to);
				state.cursor = edit.cursor;
				state.notice = undefined;
				state.refresh?.();
			}}
		/>
	) as UiNode;
	const widget = widgetFor(field);
	if (!widget) throw new Error("OMP's terminal editor widget is unavailable.");
	const fieldContext = () => widgetContext([field], { focus() { }, pageRows: DRAFT_ROWS });

	function rule(width: number, label?: string, accent = false) {
		if (!label) return theme.fg("dim", box.horizontal.repeat(width));
		const title = ` ${label} `;
		const dashes = box.horizontal.repeat(Math.max(0, width - visibleWidth(title) - 1));
		const activeRule = drag === "upper" && label === titles.tools;
		return theme.fg(activeRule ? "accent" : "dim", box.horizontal) +
			theme.fg(accent || activeRule ? "accent" : "muted", title) + theme.fg(activeRule ? "accent" : "dim", dashes);
	}

	function rowsFor(pane: Pane, width: number, rows: number): string[] {
		const entries = [...state.panels.entries[pane].values()];
		const chunks = entries.map(entry => {
			let cache = wrapped.get(entry);
			if (cache?.width !== width) {
				cache = { width, lines: wrap(replaceTabs(entry.text), width) };
				wrapped.set(entry, cache);
			}
			return cache.lines;
		});
		if (pane === "summary") {
			const notes = entries.length ? [] : ["No reasoning summaries yet. Models that send only raw thinking leave this pane empty."];
			const progress = state.panels.progress;
			if (progress) notes.push(progress);
			for (const note of notes) chunks.push(wrap(note, width).map(line => theme.fg("muted", line)));
		}
		let total = Math.max(0, chunks.length - 1);
		for (const chunk of chunks) total += chunk.length;
		viewport[pane] = { total, rows };
		const { start } = scroll[pane].window(total, rows);
		const result: string[] = [];
		let offset = 0;
		for (const chunk of chunks) {
			const end = offset + chunk.length;
			if (end >= start) {
				for (let i = Math.max(0, start - offset); i < chunk.length && result.length < rows; i++) result.push(chunk[i]!);
				if (end >= start && result.length < rows) result.push("");
			}
			if (result.length >= rows) break;
			offset = end + 1;
		}
		return result;
	}

	function draftRows(width: number): string[] {
		// Leave one cell for the caret after a row that fills its wrap width.
		const text = state.draft;
		const layout = layoutText(text, width - 3);
		const caret = caretCell(text, layout, state.cursor);
		const top = Math.max(0, caret.row - DRAFT_ROWS + 1);
		return layout.slice(top, top + DRAFT_ROWS).map((row, index) => {
			const prefix = top + index === 0 ? theme.fg("accent", "› ") : "  ";
			if (top + index !== caret.row) return prefix + replaceTabs(text.slice(row.start, row.textEnd));
			const at = Math.min(state.cursor, row.textEnd);
			const selected = graphemes(text, at, row.textEnd)[0]?.text;
			return prefix + replaceTabs(text.slice(row.start, at)) + theme.inverse(selected ? replaceTabs(selected) : " ") +
				replaceTabs(text.slice(at + (selected?.length ?? 0), row.textEnd));
		});
	}

	function paint(width: number): string[] {
		revision();
		const height = ui.size().rows;
		if (!size || size.left + size.right + 3 !== width || size.upper + size.lower + 3 !== height) drag = undefined;
		size = geometry(width, height, state.split);
		if (!size) return [truncate("Resize to at least 60×12 · Esc to exit", width)];
		const { left, right, upper, lower } = size;
		const input = draftRows(left - 2);
		const chatHeight = height - input.length - 3;
		const chat = rowsFor("chat", left - 2, chatHeight);
		const reasoning = rowsFor("summary", right - 2, upper);
		const tools = rowsFor("tools", right - 2, lower);
		const edge = theme.fg("dim", box.vertical);
		const dividerColor = drag === "left" ? "accent" : "dim";
		const divider = theme.fg(dividerColor, box.vertical);
		const escape = state.busy() ? "Esc: interrupt" : "Esc: native composer";
		const controls = `Drag borders · Alt+arrows · Alt+0 reset · Alt+Enter: queue · ${escape}`;
		const hint = state.notice ?? (visibleWidth(controls) <= left - 3 ? controls : escape);
		const cell = (text: string | undefined, w: number) => ` ${padTo(text ?? "", w - 2)} `;
		const frame = [theme.fg("dim", box.topLeft) + rule(left, titles.chat, target === "chat") +
			theme.fg("dim", box.teeDown) + rule(right, titles.summary, target === "summary") + theme.fg("dim", box.topRight)];
		for (let row = 0; row < height - 2; row++) {
			const atPrompt = row === chatHeight;
			const atTools = row === upper;
			const leftCell = atPrompt ? rule(left, truncate(clean(hint), left - 3)) :
				cell(row < chatHeight ? chat[row] : input[row - chatHeight - 1], left);
			const rightCell = atTools ? rule(right, titles.tools, target === "tools") :
				cell(row < upper ? reasoning[row] : tools[row - upper - 1], right);
			frame.push((atPrompt ? theme.fg("dim", box.teeRight) : edge) + leftCell +
				(atPrompt || atTools ? theme.fg(dividerColor, atPrompt && atTools ? box.cross : atPrompt ? box.teeLeft : box.teeRight) : divider) +
				rightCell + (atTools ? theme.fg("dim", box.teeLeft) : edge));
		}
		frame.push(theme.fg("dim", box.bottomLeft + box.horizontal.repeat(left) + box.teeUp + box.horizontal.repeat(right) + box.bottomRight));
		return frame;
	}

	function move(pane: Pane, delta: number) {
		const { total, rows } = viewport[pane];
		scroll[pane].move(delta, total, rows);
		state.refresh?.();
	}

	return <canvas
		paint={width => {
			try {
				return paint(width);
			} catch (error) {
				queueMicrotask(() => state.fail(error));
				return [];
			}
		}}
		onKey={key => {
			if (key.kind === "release") return true;
			// Esc matches the native composer: it interrupts a running turn, and closes the panels when idle.
			if (key.id === "escape") state.busy() ? state.interrupt() : state.exit();
			else if (key.id === "ctrl+c") state.interrupt();
			else if (!size) return true;
			else if (key.id === "alt+0") {
				Object.assign(state.split, DEFAULT_SPLIT);
				state.refresh?.();
			} else if (key.id === "alt+left" || key.id === "alt+right" || key.id === "alt+up" || key.id === "alt+down") {
				const axis = key.id === "alt+left" || key.id === "alt+right" ? "left" : "upper";
				const current = geometry(size.left + size.right + 3, size.upper + size.lower + 3, state.split)!;
				const step = key.id === "alt+left" ? -2 : key.id === "alt+right" ? 2 : key.id === "alt+up" ? -1 : 1;
				if (resizeSplit(state.split, current, axis, current[axis] + 1 + step)) state.refresh?.();
			} else if (key.id === "tab" || key.id === "shift+tab") {
				target = panes[(panes.indexOf(target) + (key.id === "tab" ? 1 : 2)) % panes.length]!;
				state.refresh?.();
			} else if (key.id === "pageUp" || key.id === "pageDown") {
				move(target, Math.max(1, viewport[target].rows - 1) * (key.id === "pageUp" ? -1 : 1));
			} else if (key.id === "end" && (target !== "chat" || !state.draft)) {
				scroll[target].follow();
				state.refresh?.();
			} else if (key.id === "alt+enter") {
				if (key.kind === "press") state.submit(true);
			} else if (key.id === "enter" && key.raw !== "\n") {
				if (key.kind === "press") state.submit();
			} else widget.key?.(field, key, fieldContext());
			return true;
		}}
		onPaste={paste => {
			if (size) widget.paste?.(field, paste, fieldContext());
			return true;
		}}
		onMouse={mouse => {
			if (!size) return false;
			const { left, right, upper, lower } = size;
			if (mouse.action === "drag" && drag) {
				if (resizeSplit(state.split, size, drag, drag === "left" ? mouse.col : mouse.row)) state.refresh?.();
				return true;
			}
			if (mouse.action !== "press" && mouse.action !== "release") return false;
			const previous = drag;
			drag = undefined;
			if (mouse.action === "press" && mouse.button === "left") {
				if (mouse.col === left + 1 && mouse.row > 0 && mouse.row < upper + lower + 2) drag = "left";
				else if (mouse.row === upper + 1 && mouse.col > left + 1 && mouse.col < left + right + 2) drag = "upper";
			}
			if (previous !== drag) state.refresh?.();
			if (drag || mouse.action === "release") return Boolean(drag || previous);
			if (mouse.button !== "wheel-up" && mouse.button !== "wheel-down") return false;
			const pane = mouse.col <= left + 1 ? "chat" : mouse.row <= upper + 1 ? "summary" : "tools";
			move(pane, mouse.button === "wheel-up" ? -3 : 3);
			return true;
		}}
	/>;
}
