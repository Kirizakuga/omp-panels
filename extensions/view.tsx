/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Panels, Tool } from "./panels";

const BODY_ROWS = 6;
const NARROW_BODY_ROWS = 3;
const SIDE_BY_SIDE_WIDTH = 72;
const OUTPUT_ROWS = 2;
const SHOWN_SUMMARIES = 3;

const marks: Record<Tool["state"], [mark: string, color: string]> = {
	Called: ["·", "muted"],
	Running: ["●", "accent"],
	Done: ["✓", "success"],
	Failed: ["✗", "error"],
};

/** A rounded box showing the tail of `body`; an active box gets an accent border and title. */
function box(theme: ExtensionTheme, title: string, body: string[], width: number, rows: number, active: boolean): string[] {
	const glyph = theme.symbols.box;
	const border = active ? "accent" : "dim";
	const inner = width - 4;
	const label = ` ${truncate(title, Math.max(0, width - 6))} `;
	const fill = glyph.horizontal.repeat(Math.max(0, width - 3 - visibleWidth(label)));
	const side = theme.style(border, glyph.vertical);
	const lines = body.slice(-rows);
	while (lines.length < rows) lines.push("");
	return [
		theme.style(border, glyph.topLeft + glyph.horizontal) + theme.style(active ? "accent strong" : "strong", label) +
			theme.style(border, fill + glyph.topRight),
		...lines.map(line => `${side} ${padTo(truncate(line, inner), inner)} ${side}`),
		theme.style(border, glyph.bottomLeft + glyph.horizontal.repeat(width - 2) + glyph.bottomRight),
	];
}

function reasoning(theme: ExtensionTheme, panels: Panels, inner: number): string[] {
	const summaries = [...panels.summaries.values()].slice(-SHOWN_SUMMARIES);
	const lines = summaries.length
		? summaries.flatMap((summary, i) => [...(i ? [""] : []), ...wrap(replaceTabs(summary), inner)])
		: [theme.style("muted", "No reasoning summaries yet.")];
	const progress = panels.progress;
	if (progress) lines.push(theme.style("muted", progress));
	return lines;
}

function tools(theme: ExtensionTheme, panels: Panels, rows: number): string[] {
	const calls = [...panels.tools.values()];
	const latest = calls.at(-1);
	if (!latest) return [theme.style("muted", "No tool calls yet.")];
	const output = (latest.output ?? "").split("\n").filter(line => line.trim()).slice(-OUTPUT_ROWS)
		.map(line => theme.style("dim", `  ${replaceTabs(line)}`));
	const list = calls.slice(-Math.max(1, rows - output.length)).map(tool => {
		const [mark, color] = marks[tool.state];
		return `${theme.style(color, mark)} ${theme.style("strong", tool.name)}${tool.intent ? theme.style("muted", ` ${tool.intent}`) : ""}`;
	});
	return [...list, ...output];
}

/** The dock above the composer: Reasoning and Tools side by side, stacked when the terminal is narrow. */
export function panelView(theme: ExtensionTheme, read: () => Panels): UiNode {
	return <canvas
		paint={(width: number) => {
			const panels = read();
			const running = [...panels.tools.values()].filter(tool => tool.state === "Running").length;
			const toolsTitle = running ? `Tools · ${running} running` : "Tools";
			if (width >= SIDE_BY_SIDE_WIDTH) {
				const left = Math.floor((width - 1) / 2);
				const right = width - 1 - left;
				const a = box(theme, "Reasoning", reasoning(theme, panels, left - 4), left, BODY_ROWS, panels.working);
				const b = box(theme, toolsTitle, tools(theme, panels, BODY_ROWS), right, BODY_ROWS, running > 0);
				return a.map((row, i) => `${row} ${b[i]}`);
			}
			return [
				...box(theme, "Reasoning", reasoning(theme, panels, width - 4), width, NARROW_BODY_ROWS, panels.working),
				...box(theme, toolsTitle, tools(theme, panels, NARROW_BODY_ROWS), width, NARROW_BODY_ROWS, running > 0),
			];
		}}
	/> as UiNode;
}
