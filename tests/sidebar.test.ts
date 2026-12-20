import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { createView, type Frame, layout, mouse, render, resize, Scroll, scroll } from "../extensions/sidebar";

const theme = { accent: "", muted: "", dim: "", success: "", error: "", box: { topLeft: "╭", topRight: "╮", bottomLeft: "╰", bottomRight: "╯", horizontal: "─", vertical: "│" } };
const frame = (tools = 12): Frame => ({
	owner: 1, theme, working: false,
	turns: [
		{ prompt: "first prompt", thinking: Array.from({ length: 20 }, (_, i) => `early ${i}`).join("\n"), summary: "first answer" },
		{ prompt: "second prompt", thinking: Array.from({ length: 20 }, (_, i) => `late ${i}`).join("\n"), summary: "second answer" },
	],
	tools: Array.from({ length: tools }, (_, i) => ({ name: "bash", target: `step ${i}`, state: "Done" as const, output: "ok" })),
});
const plain = (lines: string[]) => lines.map(line => stripVTControlCharacters(line));

test("a scrolled region stays put while content grows, and follows again at its end", () => {
	const tail = new Scroll("end");
	tail.move(-4, 20, 6);
	expect(tail.window(24, 6)).toBe(10);
	tail.move(Infinity, 24, 6);
	expect(tail.window(30, 6)).toBe(24);
});

test("a tall pane stacks the three regions between two dividers; a wide one puts them side by side", () => {
	expect(layout(40, 40, [0.4, 0.2])).toEqual({
		columns: false,
		rects: { thinking: { x: 0, y: 0, w: 40, h: 15 }, summary: { x: 0, y: 16, w: 40, h: 8 }, tools: { x: 0, y: 25, w: 40, h: 15 } },
		dividers: [15, 24],
	});
	const wide = layout(180, 12, [0.4, 0.2]);
	expect(wide.columns).toBe(true);
	expect([wide.rects.thinking.w, wide.rects.summary.w, wide.rects.tools.w]).toEqual([71, 36, 71]);
	expect(wide.dividers).toEqual([71, 108]);
	expect(layout(40, 40, [0.95, 0.5]).rects.tools.h).toBe(4);
});

test("dividers separate Thinking, Summary and Tools, and the one above the tools names them", () => {
	const view = createView();
	const lines = plain(render(frame(0), view, 40, 60));
	const [first, second] = view.layout!.dividers;
	expect(lines[first - 1]).toMatch(/^╰/);
	expect(lines[first]).toBe("━".repeat(40));
	expect(lines[first + 1]).toContain("Summary");
	expect(lines[second]).toBe(`━━ Tools ${"━".repeat(31)}`);
	expect(lines[second + 1]).toContain("No tool calls yet.");
	expect(lines.length).toBe(60);

	const wide = plain(render(frame(0), createView(), 180, 12));
	expect(wide.every(row => row[71] === "┃" && row[108] === "┃")).toBe(true);
});

test("thinking and summary keep every turn's history under its prompt", () => {
	const view = createView();
	const lines = plain(render(frame(0), view, 40, 60));
	const { thinking, summary } = view.layout!.rects;
	const bottom = thinking.h - 1;
	expect(lines[bottom - 1]).toContain("late 19");
	expect(lines[bottom]).toContain("of 43");
	const answers = lines.slice(summary.y, summary.y + summary.h).join("\n");
	expect(answers).toContain("▸ first prompt");
	expect(answers).toContain("first answer");
	expect(answers).toContain("▸ second prompt");
	expect(answers).toContain("second answer");
});

test("each region scrolls on its own and the thinking history can be read back to the start", () => {
	const view = createView();
	render(frame(), view, 40, 60);
	scroll(view, "thinking", -Infinity);
	let lines = plain(render(frame(), view, 40, 60));
	expect(lines[1]).toContain("▸ first prompt");
	expect(lines[2]).toContain("early 0");

	const tools = view.layout!.rects.tools;
	scroll(view, "tools", -8);
	lines = plain(render(frame(), view, 40, 60));
	expect(lines.at(-1)).toContain("↓ 8 more lines");
	// New tools do not move a list the user scrolled up.
	expect(plain(render(frame(14), view, 40, 60))[tools.y + 1]).toBe(lines[tools.y + 1]);
});

test("the mouse scrolls and focuses the region under it and drags either divider", () => {
	const view = createView();
	render(frame(), view, 40, 60);
	const [first, second] = view.layout!.dividers;
	expect(mouse(view, 64, 5, first + 3, true, 40, 60)).toBe(true);
	expect(view.focus).toBe("summary");

	mouse(view, 0, 5, first + 1, true, 40, 60);
	expect(view.dragging).toBe(0);
	mouse(view, 32, 5, first + 6, true, 40, 60);
	mouse(view, 0, 5, first + 6, false, 40, 60);
	expect(view.dragging).toBeUndefined();
	render(frame(), view, 40, 60);
	// The dragged divider follows the pointer and the other one stays where it was.
	expect(view.layout!.dividers).toEqual([first + 5, second]);

	mouse(view, 0, 5, second + 1, true, 40, 60);
	expect(view.dragging).toBe(1);
	mouse(view, 32, 5, second + 9, true, 40, 60);
	render(frame(), view, 40, 60);
	expect(view.layout!.dividers).toEqual([first + 5, second + 8]);
	expect(render(frame(), view, 40, 60).length).toBe(60);
});

test("keys resize the focused region against its neighbour", () => {
	const view = createView();
	resize(view, 0.05);
	expect(view.sizes.map(size => Math.round(size * 100))).toEqual([45, 15]);
	view.focus = "tools";
	resize(view, 0.05);
	expect(view.sizes.map(size => Math.round(size * 100))).toEqual([45, 10]);
});

test("a tool card cut at the top of the list shows as a pointer, not a stray border", () => {
	const view = createView();
	// 12 cards of 3 rows in 22 rows: the window starts inside a card.
	const lines = plain(render(frame(), view, 40, 60)).slice(view.layout!.rects.tools.y);
	expect(lines[0]).toBe(" ↑ 15 more lines");
	expect(lines.find(line => line.includes("◆"))).toContain("step 5");
	expect(lines.slice(0, lines.findIndex(line => line.includes("◆"))).some(line => line.includes("╰"))).toBe(false);
});
