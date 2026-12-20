import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { Panels } from "./panels";
import type { Frame, Palette } from "./sidebar";
import { commandLine, HERDR_PANE_MARKER, type Split, split } from "./terminal";

const DIR = join(tmpdir(), "omp-panels");
const SIDEBAR = fileURLToPath(new URL("./sidebar.ts", import.meta.url));
// Share of omp's pane the sidebar takes unless `/panels` names a size.
const DEFAULT_PANE_PERCENT = 30;
const USAGE = "Usage: /panels [-v | -h] [size%], e.g. /panels -h 40";
const WRITE_DELAY_MS = 80;
const WINDOWS = process.platform === "win32";

function palette(theme: ExtensionTheme): Palette {
	const sgr = (color: string) => (theme.has(color) ? theme.fgSgr(color) : "");
	return {
		accent: sgr("accent"), muted: sgr("muted"), dim: sgr("dim"), success: sgr("success"), error: sgr("error"),
		box: theme.symbols.box,
	};
}

/** Writes the script that runs the sidebar on a state file; returns the command that runs it. */
function launcher(state: string): string[] {
	mkdirSync(DIR, { recursive: true });
	if (WINDOWS) {
		const path = join(DIR, "sidebar.cmd");
		// A herdr pane opened for the sidebar holds a shell; close the pane with the sidebar.
		const herdr = `if defined ${HERDR_PANE_MARKER} "%HERDR_BIN_PATH%" pane close %HERDR_PANE_ID% >nul 2>&1`;
		writeFileSync(path, `@echo off\r\nset BUN_BE_BUN=1\r\n"${process.execPath}" "${SIDEBAR}" %1\r\n${herdr}\r\n`);
		return ["cmd", "/c", path, state];
	}
	const path = join(DIR, "sidebar.sh");
	const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
	const herdr = `[ -n "$${HERDR_PANE_MARKER}" ] && "$HERDR_BIN_PATH" pane close "$HERDR_PANE_ID" >/dev/null 2>&1`;
	writeFileSync(path, `#!/bin/sh\nBUN_BE_BUN=1 ${quote(process.execPath)} ${quote(SIDEBAR)} "$1"\n${herdr}\nexit 0\n`);
	chmodSync(path, 0o755);
	return ["sh", path, state];
}

/** Runs the split's steps in order, each given the previous one's stdout; resolves to an error message when a required step fails. */
async function launch({ terminal, steps }: Split): Promise<string | undefined> {
	let previous = "";
	for (const { argv: step, delay, optional, window } of steps) {
		if (delay) await Bun.sleep(delay);
		let argv: string[];
		try {
			argv = typeof step === "function" ? step(previous) : step;
		} catch (error) {
			return `unexpected reply from ${terminal}: ${(error as Error).message}`;
		}
		const { promise, resolve } = Promise.withResolvers<string | undefined>();
		let stdout = "";
		let stderr = "";
		const child = spawn(argv[0]!, argv.slice(1), window ? { stdio: "ignore" } : { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		child.stdout?.on("data", (data: Buffer) => (stdout += data));
		child.stderr?.on("data", (data: Buffer) => (stderr += data));
		child
			.on("error", error => resolve(`could not run ${terminal}: ${error.message}`))
			.on("close", code => resolve(code ? `${argv.slice(0, 3).join(" ")} exited with ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}` : undefined));
		const failure = await promise;
		if (failure && !optional) return failure;
		previous = stdout;
	}
}

export default function extension(pi: ExtensionAPI) {
	let panels = new Panels();
	let open: { state: string; theme: Palette } | undefined;
	let opened = 0;
	let timer: NodeJS.Timeout | undefined;

	function write(closed = false) {
		if (!open) return;
		const frame: Frame = { owner: process.pid, closed, theme: open.theme, ...panels.snapshot() };
		writeFileSync(open.state, JSON.stringify(frame));
	}

	function update(ctx: ExtensionContext, apply: (panels: Panels) => void) {
		if (!open || ctx.agent.kind === "sub") return;
		apply(panels);
		timer ??= setTimeout(() => {
			timer = undefined;
			write();
		}, WRITE_DELAY_MS);
	}

	/** Rebuilds the panels from the session branch, as after /resume or a branch switch. */
	function load(ctx: ExtensionContext) {
		panels = new Panels();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message") panels.message(entry.message, true);
		}
		if (ctx.isIdle()) panels.end();
		else panels.start();
	}

	function close() {
		clearTimeout(timer);
		timer = undefined;
		write(true);
		open = undefined;
	}

	pi.on("message_start", ({ message }, ctx) => update(ctx, p => p.message(message, false)));
	pi.on("message_update", ({ message }, ctx) => update(ctx, p => p.message(message, false)));
	pi.on("message_end", ({ message }, ctx) => update(ctx, p => p.message(message, true)));
	pi.on("agent_start", (_event, ctx) => update(ctx, p => p.start()));
	pi.on("agent_end", (event, ctx) => update(ctx, p => p.end(event.willContinue)));
	pi.on("tool_execution_start", (event, ctx) => update(ctx, p => p.toolStart(event)));
	pi.on("tool_execution_update", (event, ctx) => update(ctx, p => p.toolUpdate(event)));
	pi.on("tool_execution_end", (event, ctx) => update(ctx, p => p.toolEnd(event)));

	const reload = (_event: unknown, ctx: ExtensionContext) => {
		if (!open || ctx.agent.kind === "sub") return;
		load(ctx);
		write();
	};
	pi.on("session_switch", reload);
	pi.on("session_clear", reload);
	pi.on("session_branch", reload);
	pi.on("session_tree", reload);
	pi.on("session_shutdown", () => {
		if (open) close();
	});

	pi.registerCommand("panels", {
		description: "Toggle the Thinking, Summary and Tools sidebar: -v beside omp (default), -h below, optional size%",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent.kind === "sub") return;
			let below = false;
			let percent = DEFAULT_PANE_PERCENT;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			for (const token of tokens) {
				if (token === "-h" || token === "-v") below = token === "-h";
				else if (/^\d+%?$/.test(token) && Number.parseInt(token) >= 10 && Number.parseInt(token) <= 90) percent = Number.parseInt(token);
				else return ctx.ui.notify(USAGE, "error");
			}
			// The sidebar deletes its state file when it exits, also when its pane is closed by hand.
			if (open && existsSync(open.state)) {
				close();
				// Plain /panels closes; with options it reopens the sidebar where they say.
				if (!tokens.length) return;
			}
			// A fresh file per opening, so a closing sidebar never deletes the next one's state.
			open = { state: join(DIR, `${process.pid}-${++opened}.json`), theme: palette(ctx.ui.theme) };
			load(ctx);
			write();
			const { state } = open;
			const command = launcher(state);
			const pane = split(process.env, { below, percent }, command, WINDOWS);
			if (!pane) {
				// No pane this terminal can split: the sidebar runs in any other terminal instead.
				ctx.ui.notify(`Panels: run this in another terminal or pane: ${commandLine(command, WINDOWS)}`, "info");
				return;
			}
			const failure = await launch(pane);
			if (failure) {
				if (open?.state === state) close();
				rmSync(state, { force: true });
				ctx.ui.notify(`Panels: ${failure}`, "error");
			} else if (pane.note) ctx.ui.notify(`Panels: ${pane.note}`, "info");
		},
	});
}
