import { expect, test } from "bun:test";
import { commandLine, HERDR_PANE_MARKER, split } from "../extensions/terminal";

const command = ["sh", "/tmp/omp-panels/sidebar.sh", "/tmp/omp-panels/1-1.json"];
const beside = { below: false, percent: 30 };

test("a multiplexer wins over the terminal it runs in, and splits omp's own pane without taking focus", () => {
	const pane = split({ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3", WT_SESSION: "x" }, beside, command, false);
	expect(pane?.terminal).toBe("tmux");
	expect(pane?.steps.map(step => step.argv)).toEqual([["tmux", "split-window", "-d", "-h", "-l", "30%", "-t", "%3", ...command]]);
	expect(split({ ZELLIJ: "0", KITTY_WINDOW_ID: "1" }, { below: true, percent: 30 }, command, false)?.terminal).toBe("Zellij");
});

test("herdr splits into a marked shell, then runs the sidebar in the pane its reply names", () => {
	const winCommand = ["cmd", "/c", "C:\\Users\\a b\\sidebar.cmd", "C:\\T\\1-1.json"];
	const pane = split({ HERDR_PANE_ID: "w1:p2", HERDR_BIN_PATH: "C:\\herdr\\herdr.exe", WT_SESSION: "x" }, { below: true, percent: 40 }, winCommand, true)!;
	expect(pane.terminal).toBe("herdr");
	const [splitStep, runStep] = pane.steps;
	// herdr's ratio is the share kept by the original pane.
	expect(splitStep!.argv).toEqual(["C:\\herdr\\herdr.exe", "pane", "split", "--pane", "w1:p2", "--direction", "down", "--ratio", "0.6", "--env", `${HERDR_PANE_MARKER}=1`, "--no-focus"]);
	const reply = JSON.stringify({ id: "1", result: { type: "pane_info", pane: { pane_id: "w1:p5" } } });
	expect((runStep!.argv as (previous: string) => string[])(reply)).toEqual(["C:\\herdr\\herdr.exe", "pane", "run", "w1:p5", `cmd /c "C:\\Users\\a b\\sidebar.cmd" C:\\T\\1-1.json`]);
});

test("each terminal places the pane where asked", () => {
	const wt = split({ WT_SESSION: "x" }, { below: true, percent: 40 }, command, true)!;
	expect((wt.steps[0]!.argv as string[]).slice(4, 7)).toEqual(["-H", "-s", "0.4"]);
	expect(wt.steps[1]!.optional).toBe(true);

	const wezterm = split({ WEZTERM_PANE: "7" }, { below: false, percent: 25 }, command, false)!;
	expect(wezterm.steps.map(step => step.argv)).toEqual([
		["wezterm", "cli", "split-pane", "--pane-id", "7", "--right", "--percent", "25", "--", ...command],
		["wezterm", "cli", "activate-pane", "--pane-id", "7"],
	]);

	const kitty = split({ KITTY_WINDOW_ID: "1" }, { below: true, percent: 50 }, command, false)!.steps[0]!.argv;
	expect(kitty).toContain("--location=hsplit");
	expect(kitty).toContain("--keep-focus");
});

test("other terminals open a window on Windows and get a command to paste elsewhere", () => {
	const window = split({ TERM_PROGRAM: "vscode" }, beside, ["cmd", "/c", "x.cmd", "s.json"], true)!;
	expect(window.steps).toEqual([{ argv: ["cmd", "/c", "start", "", "cmd", "/c", "x.cmd", "s.json"], window: true }]);
	expect(split({ TERM_PROGRAM: "Apple_Terminal" }, beside, command, false)).toBeUndefined();
	expect(commandLine(["sh", "/tmp/my dir/sidebar.sh", "it's.json"], false)).toBe(`sh '/tmp/my dir/sidebar.sh' 'it'\\''s.json'`);
});
