import { expect, test } from "bun:test";
import { DEFAULT_SPLIT, geometry, Panels, resizeSplit, restoreDraft, resultText, Scroll } from "../extensions/panels";

const values = (map: Map<string, { text: string }>) => [...map.values()].map(entry => entry.text);

test("stream and replay separate chat, marked summaries and tool output", () => {
	const user = { role: "user", timestamp: 1, content: "Question" };
	const assistant = {
		role: "assistant", timestamp: 2, content: [
			{ type: "thinking", summary: true, thinking: "Checking parser" },
			{ type: "thinking", thinking: "unknown provenance" },
			{ type: "thinking", summary: false, thinking: "raw" },
			{ type: "redactedThinking", summary: true, thinking: "opaque" },
			{ type: "thinking", summary: true, narration: true, thinking: "I’ll check." },
			{ type: "toolCall", id: "a", name: "read" },
			{ type: "toolCall", id: "b", name: "bash" },
		],
	};
	const read = { toolCallId: "a", toolName: "read" };
	const bash = { toolCallId: "b", toolName: "bash" };
	const readMessage = { role: "toolResult", ...read, content: [{ type: "text", text: "file contents" }] };
	const bashMessage = { role: "toolResult", ...bash, isError: true, content: [{ type: "text", text: "\x1b[31mexit 1\x1b[0m" }, { type: "image", data: "base64" }] };
	const answer = { role: "assistant", timestamp: 3, content: [{ type: "text", text: "Done" }] };
	const live = new Panels();
	live.start();
	for (const final of [false, true]) live.message(user, final);
	live.message({ ...assistant, content: [{ type: "thinking", summary: true, thinking: "Checking" }] }, false);
	live.message(assistant, true);
	live.toolStart(read);
	live.toolStart(bash);
	live.toolUpdate({ ...bash, partialResult: "partial" });
	live.toolEnd({ ...read, result: readMessage });
	live.toolEnd({ ...bash, result: bashMessage, isError: true });
	live.toolUpdate({ ...bash, partialResult: "late partial" });
	live.message(readMessage, true);
	live.message(bashMessage, true);
	live.message({ ...answer, content: [{ type: "text", text: "Do" }] }, false);
	live.message(answer, true);
	live.end();

	expect(values(live.entries.chat)).toEqual(["You\nQuestion", "Assistant\nI’ll check.", "Assistant\nDone"]);
	expect(values(live.entries.summary)).toEqual(["Checking parser"]);
	expect(values(live.entries.tools)).toEqual(["Done · read\nfile contents", "Failed · bash\nexit 1\n[image attachment]"]);

	const replay = new Panels();
	for (const message of [user, assistant, bashMessage, readMessage, answer]) replay.message(message, true, true);
	expect(replay.entries).toEqual(live.entries);
	expect(replay.progress).toBe("Idle");
});

test("status tracks a newer turn without a public summary", () => {
	const panels = new Panels();
	panels.start();
	expect(panels.progress).toBe("Working");
	const tool = { toolCallId: "a", toolName: "bash" };
	panels.toolStart(tool);
	expect(panels.progress).toBe("Running bash");
	panels.toolEnd({ ...tool, result: "output" });
	panels.end(true);
	expect(panels.progress).toBe("Working");
	panels.end();
	expect(panels.progress).toBe("Idle");
});

test("borders fit the drawing at normal and minimum sizes", () => {
	expect(geometry(120, 36)).toEqual({ left: 61, right: 56, upper: 14, lower: 19 });
	expect(geometry(60, 12)).toEqual({ left: 30, right: 27, upper: 4, lower: 5 });
	expect(geometry(59, 11)).toBeUndefined();
});

test("divider changes clamp without losing the preferred size on terminal resize", () => {
	const split = { ...DEFAULT_SPLIT };
	const size = geometry(120, 36)!;
	expect(resizeSplit(split, size, "left", 73)).toBe(true);
	expect(resizeSplit(split, size, "upper", 21)).toBe(true);
	expect(geometry(120, 36, split)).toEqual({ left: 72, right: 45, upper: 20, lower: 13 });
	expect(geometry(60, 12, split)).toEqual({ left: 33, right: 24, upper: 5, lower: 4 });
	expect(geometry(120, 36, split)).toEqual({ left: 72, right: 45, upper: 20, lower: 13 });
	resizeSplit(split, size, "left", 0);
	resizeSplit(split, size, "upper", 35);
	expect(geometry(120, 36, split)).toEqual({ left: 24, right: 93, upper: 30, lower: 3 });
	resizeSplit(split, size, "left", 119);
	resizeSplit(split, size, "upper", 0);
	const clamped = geometry(120, 36, split)!;
	expect(clamped).toEqual({ left: 93, right: 24, upper: 3, lower: 30 });
	expect(resizeSplit(split, clamped, "upper", 0)).toBe(false);
});

test("a pane scrolled away from its tail stays put when output grows", () => {
	const chat = new Scroll();
	const tools = new Scroll();
	chat.move(-4, 20, 6);
	expect(chat.window(24, 6).start).toBe(10);
	expect(tools.window(24, 6).start).toBe(18);
	chat.follow();
	expect(chat.window(25, 6).start).toBe(19);
});

test("messages sharing a role and timestamp, or lacking one, keep separate entries", () => {
	const panels = new Panels();
	const first = { role: "user", timestamp: 5, content: "first" };
	panels.message(first, false);
	panels.message(first, true);
	panels.message({ role: "user", timestamp: 5, content: "second" }, true);
	panels.message({ role: "user", content: "third" }, true);
	panels.message({ role: "user", content: "fourth" }, true);
	expect(values(panels.entries.chat)).toEqual(["You\nfirst", "You\nsecond", "You\nthird", "You\nfourth"]);
});

test("long tool output keeps only its cleaned tail", () => {
	const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
	const byLines = resultText(lines).split("\n");
	expect(byLines[0]).toBe("… earlier output trimmed");
	expect(byLines.length).toBe(201);
	expect(byLines.at(-1)).toBe("line 999");

	const colored = `\x1b[31m${"x".repeat(20_000)}\x1b[0m\nlast`;
	expect(resultText({ content: [{ type: "text", text: colored }] })).toBe("… earlier output trimmed\nlast");
	expect(resultText("short")).toBe("short");
});

test("the tools pane keeps the newest hundred tools", () => {
	const panels = new Panels();
	for (let i = 0; i < 105; i++) panels.toolEnd({ toolCallId: `t${i}`, toolName: "bash", result: "ok" });
	const ids = [...panels.entries.tools.keys()];
	expect(ids.length).toBe(100);
	expect(ids[0]).toBe("t5");
});

test("restoring a failed submission does not replace newer typing", () => {
	expect(restoreDraft("failed prompt", "next draft")).toBe("failed prompt\nnext draft");
	expect(restoreDraft("", "next draft")).toBe("next draft");
});
