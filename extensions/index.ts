import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { signal } from "@oh-my-pi/pi-tui";
import { Panels } from "./panels";
import { panelView } from "./view";

const WIDGET = "omp-panels";

export default function extension(pi: ExtensionAPI) {
	let enabled = false;
	let panels = new Panels();
	// The dock repaints whenever this changes; the view reads it inside paint.
	const revision = signal(0);
	const refresh = () => revision.set(revision.peek() + 1);

	function update(ctx: ExtensionContext, apply: (panels: Panels) => void) {
		if (!enabled || ctx.agent.kind === "sub") return;
		apply(panels);
		refresh();
	}

	/** Rebuild from the session branch and (re)mount the dock; the host drops widgets on /new and /resume. */
	function show(ctx: ExtensionContext) {
		panels = new Panels();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "message") panels.message(entry.message, true);
		}
		if (!ctx.isIdle()) panels.start();
		refresh();
		ctx.ui.setWidget(WIDGET, (_ui, theme) => panelView(theme, () => (revision(), panels)), { placement: "aboveEditor" });
	}

	pi.on("message_start", ({ message }, ctx) => update(ctx, p => p.message(message, false)));
	pi.on("message_update", ({ message }, ctx) => update(ctx, p => p.message(message, false)));
	pi.on("message_end", ({ message }, ctx) => update(ctx, p => p.message(message, true)));
	pi.on("agent_start", (_event, ctx) => update(ctx, p => p.start()));
	pi.on("agent_end", (event, ctx) => update(ctx, p => p.end(event.willContinue)));
	pi.on("tool_execution_start", (event, ctx) => update(ctx, p => p.toolStart(event)));
	pi.on("tool_execution_update", (event, ctx) => update(ctx, p => p.toolUpdate(event)));
	pi.on("tool_execution_end", (event, ctx) => update(ctx, p => p.toolEnd(event)));

	const remount = (_event: unknown, ctx: ExtensionContext) => {
		if (enabled && ctx.agent.kind !== "sub") show(ctx);
	};
	pi.on("session_switch", remount);
	pi.on("session_clear", remount);
	pi.on("session_branch", remount);
	pi.on("session_tree", remount);

	pi.registerCommand("panels", {
		description: "Toggle the Reasoning and Tools panel above the composer",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent.kind === "sub") return;
			enabled = !enabled;
			if (enabled) show(ctx);
			else ctx.ui.setWidget(WIDGET, undefined);
		},
	});
}
