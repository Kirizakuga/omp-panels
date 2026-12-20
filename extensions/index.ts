import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, ExtensionTheme } from "@oh-my-pi/pi-coding-agent";
import { Panels } from "./panels";
import type { Frame, Palette } from "./sidebar";

const DIR = join(tmpdir(), "omp-panels");
const SIDEBAR = fileURLToPath(new URL("./sidebar.ts", import.meta.url));
// Share of omp's pane the sidebar takes unless `/panels` names a size.
const DEFAULT_PANE_PERCENT = 30;
const USAGE = "Usage: /panels [-v | -h] [size%], e.g. /panels -h 40";
const WRITE_DELAY_MS = 80;
// Windows Terminal focuses a new pane; hand focus back to omp once it exists.
const REFOCUS_DELAY_MS = 400;

function palette(theme: ExtensionTheme): Palette {
	const sgr = (color: string) => (theme.has(color) ? theme.fgSgr(color) : "");
	return {
		accent: sgr("accent"), muted: sgr("muted"), dim: sgr("dim"), success: sgr("success"), error: sgr("error"),
		box: theme.symbols.box,
	};
}

function launch(args: string[], ctx: ExtensionContext) {
	spawn("wt.exe", args, { detached: true, stdio: "ignore" })
		.on("error", error => ctx.ui.notify(`Panels: could not run Windows Terminal: ${error.message}`, "error"))
		.unref();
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
			if (!process.env.WT_SESSION) {
				ctx.ui.notify("Panels: the sidebar needs Windows Terminal.", "error");
				return;
			}
			mkdirSync(DIR, { recursive: true });
			const launcher = join(DIR, "sidebar.cmd");
			writeFileSync(launcher, `@echo off\r\nset BUN_BE_BUN=1\r\n"${process.execPath}" "${SIDEBAR}" %1\r\n`);
			// A fresh file per opening, so a closing sidebar never deletes the next one's state.
			open = { state: join(DIR, `${process.pid}-${++opened}.json`), theme: palette(ctx.ui.theme) };
			load(ctx);
			write();
			launch(["-w", "0", "split-pane", below ? "-H" : "-V", "-s", String(percent / 100), "--title", "omp-panels", "cmd", "/c", launcher, open.state], ctx);
			setTimeout(() => launch(["-w", "0", "move-focus", below ? "up" : "left"], ctx), REFOCUS_DELAY_MS);
		},
	});
}
