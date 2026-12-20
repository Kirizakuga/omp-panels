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

test("a tall pane stacks the three regions and a wide one puts them side by side, within limits", () => {
	const tall = layout(40, 40, [0.4, 0.2]);
	expect(tall.columns).toBe(false);
	expect(tall.rects).toEqual({
		thinking: { x: 0, y: 0, w: 40, h: 16 }, summary: { x: 0, y: 16, w: 40, h: 8 }, tools: { x: 0, y: 24, w: 40, h: 16 },
	});
	const wide = layout(180, 12, [0.4, 0.2]);
	expect(wide.columns).toBe(true);
	expect([wide.rects.thinking.w, wide.rects.summary.w, wide.rects.tools.w]).toEqual([72, 36, 72]);
	expect(layout(40, 40, [0.95, 0.5]).rects.tools.h).toBe(4);
});

test("thinking and summary keep every turn's history under its prompt", () => {
	const lines = plain(render(frame(0), createView(), 40, 60));
	const at = (text: string) => lines.findIndex(line => line.includes(text));
	expect(at("Thinking")).toBe(0);
	expect(at("▸ second prompt")).toBeGreaterThan(0);
	expect(lines[22]).toContain("late 19");
	expect(lines[23]).toContain("of 43");
	const summary = lines.slice(24, 36).join("\n");
	expect(summary).toContain("▸ first prompt");
	expect(summary).toContain("first answer");
	expect(summary).toContain("▸ second prompt");
	expect(summary).toContain("second answer");
});

test("each region scrolls on its own and the thinking history can be read back to the start", () => {
	const view = createView();
	render(frame(), view, 40, 60);
	scroll(view, "thinking", -Infinity);
	let lines = plain(render(frame(), view, 40, 60));
	expect(lines[1]).toContain("▸ first prompt");
	expect(lines[2]).toContain("early 0");
	expect(lines[23]).toContain("1–22 of 43");

	scroll(view, "tools", -8);
	lines = plain(render(frame(), view, 40, 60));
	expect(lines.at(-1)).toContain("↓ 8 more lines");
	// New tools do not move a list the user scrolled up.
	expect(plain(render(frame(14), view, 40, 60))[37]).toBe(lines[37]);
});

test("the mouse scrolls and focuses the region under it and drags both boundaries", () => {
	const view = createView();
	render(frame(), view, 40, 60);
	expect(mouse(view, 64, 5, 30, true, 40, 60)).toBe(true);
	expect(view.focus).toBe("summary");

	mouse(view, 0, 5, 24, true, 40, 60);
	expect(view.dragging).toBe(0);
	mouse(view, 32, 5, 30, true, 40, 60);
	mouse(view, 0, 5, 30, false, 40, 60);
	expect(view.dragging).toBeUndefined();
	expect(view.sizes[0]).toBe(0.5);
	// The boundary below Summary stays where it was.
	expect(Math.round(60 * (view.sizes[0] + view.sizes[1]))).toBe(36);

	render(frame(), view, 40, 60);
	mouse(view, 0, 5, 37, true, 40, 60);
	expect(view.dragging).toBe(1);
	mouse(view, 32, 5, 45, true, 40, 60);
	expect(Math.round(60 * (view.sizes[0] + view.sizes[1]))).toBe(45);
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
	const tools = plain(render(frame(), createView(), 40, 60)).slice(36);
	// 12 cards of 3 rows in 24 rows: the window starts at row 12, which is a card start.
	expect(tools[0]).toContain("step 4");
	const cut = plain(render(frame(), createView(), 40, 61)).slice(36);
	// 25 rows start at row 11, inside a card: the pointer counts the 12 rows above the next whole card.
	expect(cut[0]).toBe(" ↑ 12 more lines");
	expect(cut[1]).toContain("step 4");
});
