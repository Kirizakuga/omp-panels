import { expect, test } from "bun:test";
import { Panels, resultText } from "../extensions/panels";

const tools = (panels: Panels) => [...panels.tools.values()].map(tool => `${tool.state} · ${tool.name}${tool.output ? `\n${tool.output}` : ""}`);

test("streaming and replay agree on summaries and tool output", () => {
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
	const live = new Panels();
	live.start();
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
	live.end();

	expect([...live.summaries.values()]).toEqual(["Checking parser"]);
	expect(tools(live)).toEqual(["Done · read\nfile contents", "Failed · bash\nexit 1\n[image attachment]"]);

	const replay = new Panels();
	for (const message of [assistant, bashMessage, readMessage]) replay.message(message, true);
	expect(replay.summaries).toEqual(live.summaries);
	expect(tools(replay)).toEqual(tools(live));
	expect(replay.progress).toBeUndefined();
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

test("summaries from messages sharing a timestamp, or lacking one, stay separate", () => {
	const panels = new Panels();
	const say = (text: string, timestamp?: number) => ({ role: "assistant", timestamp, content: [{ type: "thinking", summary: true, thinking: text }] });
	panels.message(say("first", 5), false);
	panels.message(say("first", 5), true);
	panels.message(say("second", 5), true);
	panels.message(say("third"), true);
	panels.message(say("fourth"), true);
	expect([...panels.summaries.values()]).toEqual(["first", "second", "third", "fourth"]);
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
