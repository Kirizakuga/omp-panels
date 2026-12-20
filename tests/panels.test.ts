import { expect, test } from "bun:test";
import { Panels, resultText } from "../extensions/panels";

const tools = (panels: Panels) => [...panels.tools.values()].map(tool => `${tool.state} · ${tool.name}${tool.target ? ` ${tool.target}` : ""}${tool.output ? `\n${tool.output}` : ""}`);

test("streaming and replay agree on thinking, summary and tool cards", () => {
	const user = { role: "user", timestamp: 1, content: "Fix the parser" };
	const assistant = {
		role: "assistant", timestamp: 2, content: [
			{ type: "thinking", thinking: "Look at the tokenizer first." },
			{ type: "thinking", narration: true, thinking: "I’ll check." },
			{ type: "redactedThinking", data: "opaque" },
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "src/parse.ts", i: "Reading parser" } },
			{ type: "toolCall", id: "b", name: "bash", arguments: { command: "bun test\nmore" } },
		],
	};
	const read = { toolCallId: "a", toolName: "read", args: { path: "src/parse.ts" }, intent: "Reading parser" };
	const bash = { toolCallId: "b", toolName: "bash", args: { command: "bun test\nmore" } };
	const readMessage = { role: "toolResult", ...read, content: [{ type: "text", text: "file contents" }] };
	const bashMessage = { role: "toolResult", ...bash, isError: true, content: [{ type: "text", text: "\x1b[31mexit 1\x1b[0m" }, { type: "image", data: "base64" }] };
	const answer = { role: "assistant", timestamp: 3, content: [{ type: "text", text: "Fixed the tokenizer.\n\nAll tests pass." }] };

	const live = new Panels();
	live.message(user, true);
	live.start();
	live.message({ ...assistant, content: [{ type: "thinking", thinking: "Look at" }] }, false);
	expect(live.thinking).toBe("Look at");
	live.message(assistant, true);
	live.toolStart(read);
	live.toolStart(bash);
	live.toolUpdate({ ...bash, partialResult: "partial" });
	live.toolEnd({ ...read, result: readMessage });
	live.toolEnd({ ...bash, result: bashMessage, isError: true });
	live.toolUpdate({ ...bash, partialResult: "late partial" });
	live.message(readMessage, true);
	live.message(bashMessage, true);
	live.message(answer, true);
	expect(live.summary).toBe("");
	live.end(true);
	expect(live.summary).toBe("");
	live.end();

	expect(live.thinking).toBe("Look at the tokenizer first.");
	expect(live.summary).toBe("All tests pass.");
	expect(tools(live)).toEqual(["Done · read src/parse.ts\nfile contents", "Failed · bash bun test\nexit 1\n[image attachment]"]);
	expect(live.tools.get("a")!.intent).toBe("Reading parser");

	const replay = new Panels();
	for (const message of [user, assistant, bashMessage, readMessage, answer]) replay.message(message, true);
	replay.end();
	expect(replay.snapshot()).toEqual(live.snapshot());

	live.message({ role: "user", timestamp: 4, content: "Next" }, true);
	expect(live.thinking).toBe("");
	expect(live.summary).toBe("All tests pass.");
});

test("thinking blocks lose the trailing blank lines that would fill the box", () => {
	const panels = new Panels();
	panels.message({ role: "assistant", timestamp: 1, content: [{ type: "thinking", thinking: "First.\n\n" }, { type: "thinking", thinking: "\n\n" }, { type: "thinking", thinking: "Second.\n\n" }] }, true);
	expect(panels.thinking).toBe("First.\n\nSecond.");
});

test("status tracks running tools and continued turns", () => {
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
	expect(panels.progress).toBeUndefined();
});

test("thinking from messages sharing a timestamp, or lacking one, stays separate", () => {
	const panels = new Panels();
	const think = (text: string, timestamp?: number) => ({ role: "assistant", timestamp, content: [{ type: "thinking", thinking: text }] });
	panels.message(think("first", 5), false);
	panels.message(think("first", 5), true);
	panels.message(think("second", 5), true);
	panels.message(think("third"), true);
	panels.message(think("fourth"), true);
	expect(panels.thinking).toBe("first\n\nsecond\n\nthird\n\nfourth");
});

test("snapshots stay small however much a session produced", () => {
	const panels = new Panels();
	panels.message({ role: "assistant", timestamp: 1, content: [{ type: "thinking", thinking: `start ${"x".repeat(20_000)} end` }] }, true);
	const output = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
	for (let i = 0; i < 40; i++) panels.toolEnd({ toolCallId: `t${i}`, toolName: "bash", result: output });
	const snapshot = panels.snapshot();
	expect(snapshot.thinking.length).toBe(8_000);
	expect(snapshot.thinking.endsWith(" end")).toBe(true);
	expect(snapshot.tools.length).toBe(30);
	expect(snapshot.tools[0]!.output!.split("\n")).toEqual(Array.from({ length: 8 }, (_, i) => `line ${42 + i}`));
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

test("the panel keeps the newest hundred tools", () => {
	const panels = new Panels();
	for (let i = 0; i < 105; i++) panels.toolEnd({ toolCallId: `t${i}`, toolName: "bash", result: "ok" });
	const ids = [...panels.tools.keys()];
	expect(ids.length).toBe(100);
	expect(ids[0]).toBe("t5");
});
