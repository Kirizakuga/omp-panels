import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { createView, type Frame, layout, mouse, render, Scroll, scroll } from "../extensions/sidebar";

const theme = { accent: "", muted: "", dim: "", success: "", error: "", box: { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", horizontal: "─", vertical: "│" } };
const frame = (tools = 12): Frame => ({
	owner: 1, theme, working: false, summary: "",
	thinking: Array.from({ length: 40 }, (_, i) => `thought ${i}`).join("\n"),
	tools: Array.from({ length: tools }, (_, i) => ({ name: "bash", target: `step ${i}`, state: "Done" as const, output: "ok" })),
});
const plain = (lines: string[]) => lines.map(line => stripVTControlCharacters(line));

test("a scrolled region stays put while content grows, and follows again at its end", () => {
	const tail = new Scroll("end");
	tail.move(-4, 20, 6);
	expect(tail.window(24, 6)).toBe(10);
	tail.move(Infinity, 24, 6);
	expect(tail.window(30, 6)).toBe(24);

	const head = new Scroll("start");
	head.move(3, 20, 6);
	expect(head.window(25, 6)).toBe(3);
	head.move(-Infinity, 25, 6);
	expect(head.window(40, 6)).toBe(0);
});

test("a tall pane stacks the regions and a wide one puts them side by side, within limits", () => {
	expect(layout(40, 30, 0.45)).toEqual({ columns: false, reasoning: { x: 0, y: 0, w: 40, h: 14 }, tools: { x: 0, y: 14, w: 40, h: 16 } });
	expect(layout(160, 12, 0.45)).toEqual({ columns: true, reasoning: { x: 0, y: 0, w: 72, h: 12 }, tools: { x: 72, y: 0, w: 88, h: 12 } });
	expect(layout(40, 30, 0.99).reasoning.h).toBe(27);
	expect(layout(160, 12, 0.01).reasoning.w).toBe(24);
});

test("thinking and tools scroll on their own and show what is out of view", () => {
	const view = createView();
	let lines = plain(render(frame(), view, 40, 30));
	expect(lines[12]).toContain("thought 39");
	expect(lines[13]).toContain("29–40 of 40");
	expect(lines.at(-3)).toContain("step 11");

	scroll(view, "reasoning", -5);
	scroll(view, "tools", -8);
	lines = plain(render(frame(), view, 40, 30));
	expect(lines[12]).toContain("thought 34");
	expect(lines.at(-1)).toContain("↓ 8 more lines");
	// New tools do not move a list the user scrolled up.
	expect(plain(render(frame(14), view, 40, 30))[14]).toBe(lines[14]);
});

test("a tool card cut at the top of the list shows as a pointer, not a stray border", () => {
	const view = createView();
	// 12 cards of 3 rows in 16 rows: the window starts one row into a card.
	const tools = plain(render(frame(), view, 40, 30)).slice(14);
	expect(tools[0]).toBe(" ↑ 21 more lines");
	expect(tools[1]).toContain("step 7");
});

test("the mouse scrolls the region under it, drags the boundary and picks tabs", () => {
	const view = createView();
	render(frame(), view, 40, 30);
	mouse(view, 64, 5, 5, true, 40, 30);
	expect(plain(render(frame(), view, 40, 30))[12]).toContain("thought 36");

	expect(mouse(view, 0, 5, 14, true, 40, 30).changed).toBe(true);
	mouse(view, 32, 5, 20, true, 40, 30);
	mouse(view, 0, 5, 20, false, 40, 30);
	expect(view.split).toBe(20 / 30);
	expect(view.dragging).toBe(false);
	expect(render(frame(), view, 40, 30).length).toBe(30);

	expect(mouse(view, 0, 17, 1, true, 40, 30)).toEqual({ changed: true, picked: true });
	expect(view.tab).toBe("summary");
	mouse(view, 0, 6, 1, true, 40, 30);
	expect(view.tab).toBe("thinking");
});
