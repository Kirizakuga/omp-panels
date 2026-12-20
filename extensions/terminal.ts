/**
 * How to open the sidebar next to omp in the terminal it runs in. Multiplexers come first, since they
 * run inside a terminal emulator and own the panes there; herdr also hides the outer terminal's markers.
 */

export interface Placement {
	/** Below omp instead of beside it. */
	below: boolean;
	/** The sidebar's share of omp's pane, 10–90. */
	percent: number;
}

export interface Step {
	/** The command; a function gets the previous step's stdout, for terminals that return the new pane's id. */
	argv: string[] | ((previous: string) => string[]);
	/** Milliseconds to wait before running this step, for terminals that create the pane after their CLI returns. */
	delay?: number;
	/** Refocusing omp: the sidebar is open even when this fails. */
	optional?: boolean;
	/** Opens a console window (Windows): no pipes the window could inherit, and no hidden window state. */
	window?: boolean;
}

export interface Split {
	terminal: string;
	steps: Step[];
	/** Shown once the sidebar opened, when it did not open where `/panels` asked. */
	note?: string;
}

// Windows Terminal and Zellij focus a new pane; hand focus back to omp once it exists.
const REFOCUS_DELAY_MS = 400;
/** Set in a herdr pane opened for the sidebar, so the launcher closes that pane when the sidebar exits. */
export const HERDR_PANE_MARKER = "OMP_PANELS_HERDR_PANE";

/**
 * The steps that open `command` next to omp; undefined when this terminal has no way to, and the user
 * runs `command` in another terminal.
 */
export function split(env: Record<string, string | undefined>, { below, percent }: Placement, command: string[], windows: boolean): Split | undefined {
	if (env.TMUX) {
		const target = env.TMUX_PANE ? ["-t", env.TMUX_PANE] : [];
		return { terminal: "tmux", steps: [{ argv: ["tmux", "split-window", "-d", below ? "-v" : "-h", "-l", `${percent}%`, ...target, ...command] }] };
	}
	if (env.ZELLIJ !== undefined) {
		// `zellij run` takes no size for tiled panes.
		return {
			terminal: "Zellij",
			steps: [
				{ argv: ["zellij", "run", "--close-on-exit", "--name", "omp-panels", "--direction", below ? "down" : "right", "--", ...command] },
				{ argv: ["zellij", "action", "move-focus", below ? "up" : "left"], delay: REFOCUS_DELAY_MS, optional: true },
			],
		};
	}
	if (env.HERDR_PANE_ID) {
		// herdr splits into a shell and leaves focus on omp; the sidebar then runs in that shell.
		const herdr = env.HERDR_BIN_PATH || "herdr";
		return {
			terminal: "herdr",
			steps: [
				{
					argv: [herdr, "pane", "split", "--pane", env.HERDR_PANE_ID, "--direction", below ? "down" : "right", "--ratio", String((100 - percent) / 100), "--env", `${HERDR_PANE_MARKER}=1`, "--no-focus"],
				},
				{ argv: previous => [herdr, "pane", "run", JSON.parse(previous).result.pane.pane_id, commandLine(command, windows)] },
			],
		};
	}
	if (env.WT_SESSION) {
		return {
			terminal: "Windows Terminal",
			steps: [
				{ argv: ["wt.exe", "-w", "0", "split-pane", below ? "-H" : "-V", "-s", String(percent / 100), "--title", "omp-panels", ...command] },
				{ argv: ["wt.exe", "-w", "0", "move-focus", below ? "up" : "left"], delay: REFOCUS_DELAY_MS, optional: true },
			],
		};
	}
	if (env.WEZTERM_PANE) {
		const pane = ["--pane-id", env.WEZTERM_PANE];
		return {
			terminal: "WezTerm",
			steps: [
				{ argv: ["wezterm", "cli", "split-pane", ...pane, below ? "--bottom" : "--right", "--percent", String(percent), "--", ...command] },
				{ argv: ["wezterm", "cli", "activate-pane", ...pane], optional: true },
			],
		};
	}
	if (env.KITTY_WINDOW_ID) {
		// Needs `allow_remote_control` in kitty.conf; the splits follow kitty's `splits` layout.
		const argv = ["kitty", "@", "launch", "--type=window", "--keep-focus", "--title", "omp-panels"];
		argv.push(`--location=${below ? "hsplit" : "vsplit"}`, "--bias", String(percent), ...command);
		return { terminal: "kitty", steps: [{ argv }] };
	}
	if (windows) {
		// Any other Windows terminal: `start` gives the sidebar a console window of its own; "" is the window title.
		return {
			terminal: "a new window",
			steps: [{ argv: ["cmd", "/c", "start", "", ...command], window: true }],
			note: "this terminal cannot split, so the sidebar opened in a new window.",
		};
	}
	return undefined;
}

/** `argv` as one line to paste into a shell: cmd/PowerShell-style double quotes on Windows, POSIX single quotes elsewhere. */
export function commandLine(argv: string[], windows: boolean): string {
	return argv
		.map(arg => {
			if (/^[\w./:\\-]+$/.test(arg)) return arg;
			return windows ? `"${arg}"` : `'${arg.replaceAll("'", `'\\''`)}'`;
		})
		.join(" ");
}
