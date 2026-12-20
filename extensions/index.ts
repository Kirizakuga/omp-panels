import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_SPLIT, Panels, restoreDraft } from "./panels";
import type { panelView as PanelView, ViewState } from "./view";

export default function extension(pi: ExtensionAPI) {
	let active: { state: ViewState; close(transfer: boolean): void; closing: boolean } | undefined;
	let generation = 0;
	const split = { ...DEFAULT_SPLIT };

	function update(ctx: ExtensionContext, apply: (panels: Panels) => void) {
		if (ctx.agent.kind === "sub" || !active || active.closing) return;
		apply(active.state.panels);
		active.state.refresh?.();
	}

	pi.on("message_start", ({ message }, ctx) => update(ctx, panels => panels.message(message, false)));
	pi.on("message_update", ({ message }, ctx) => update(ctx, panels => panels.message(message, false)));
	pi.on("message_end", ({ message }, ctx) => update(ctx, panels => panels.message(message, true)));
	pi.on("agent_start", (_event, ctx) => update(ctx, panels => panels.start()));
	pi.on("agent_end", (event, ctx) => update(ctx, panels => panels.end(event.willContinue)));
	pi.on("tool_execution_start", (event, ctx) => update(ctx, panels => panels.toolStart(event)));
	pi.on("tool_execution_update", (event, ctx) => update(ctx, panels => panels.toolUpdate(event)));
	pi.on("tool_execution_end", (event, ctx) => update(ctx, panels => panels.toolEnd(event)));

	pi.on("tool_approval_requested", (_event, ctx) => {
		if (ctx.agent.kind !== "sub") active?.close(true);
	});
	pi.on("tool_call", (event, ctx) => {
		if (event.toolName === "ask" && ctx.agent.kind !== "sub") active?.close(true);
	});
	function reset() {
		generation++;
		active?.close(false);
	}
	pi.on("session_switch", reset);
	pi.on("session_clear", reset);
	pi.on("session_branch", reset);
	pi.on("session_tree", reset);
	pi.on("session_shutdown", reset);

	pi.registerCommand("panels", {
		description: "Open three-pane chat, reasoning and tool results",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent.kind === "sub" || active) return;
			// The view uses omp's internal editor modules; loading it lazily keeps the extension loadable when they move.
			let panelView: typeof PanelView;
			try {
				({ panelView } = await import("./view"));
			} catch (error) {
				ctx.ui.notify(`Panels needs omp 19.8.x; its view failed to load: ${String(error)}`, "error");
				return;
			}
			if (active) return;
			const panels = new Panels();
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type === "message") panels.message(entry.message, true, true);
			}
			if (!ctx.isIdle()) panels.start();

			const epoch = generation;
			const abort = new AbortController();
			let done: ((result: void) => void) | undefined;
			let transfer = true;
			let closed = false;

			const state: ViewState = {
				panels, split, draft: "", cursor: 0,
				exit: () => view.close(true),
				interrupt() {
					if (!ctx.isIdle()) ctx.abort();
				},
				busy: () => !ctx.isIdle(),
				fail(error) {
					if (view.closing) return;
					view.close(true);
					ctx.ui.notify(`Panels: ${String(error)}`, "error");
				},
				submit(followUp) {
					const text = state.draft;
					if (!text.trim() || view.closing) return;
					if (/^\s*[/!$]/.test(text)) {
						view.close(true);
						return;
					}
					state.draft = "";
					state.cursor = 0;
					state.notice = undefined;
					state.refresh?.();
					// While a turn runs, Enter steers it and Alt+Enter queues a follow-up, as in the native composer.
					void pi.sendUserMessage(text, followUp ? { deliverAs: "followUp" } : undefined).catch(error => {
						if (epoch !== generation) return;
						const notice = `Send failed: ${String(error)}`;
						if (closed) {
							ctx.ui.setEditorText(restoreDraft(text, ctx.ui.getEditorText()));
							ctx.ui.notify(notice, "error");
						} else {
							state.draft = restoreDraft(text, state.draft);
							state.cursor = state.draft.length;
							state.notice = notice;
							state.refresh?.();
						}
					});
				},
			};
			const view = {
				state, closing: false,
				close(keepDraft: boolean) {
					transfer &&= keepDraft;
					if (view.closing) return;
					view.closing = true;
					state.refresh = undefined;
					if (done) done(undefined);
					else abort.abort();
				},
			};
			active = view;
			void ctx.ui.custom<void>((ui, theme, _keybindings, finish) => {
				done = finish;
				return panelView(ui, theme, state);
			}, { overlay: true, fullscreen: true, mouse: "drag", signal: abort.signal })
				.catch(error => {
					if (!abort.signal.aborted) ctx.ui.notify(`Panels: ${String(error)}`, "error");
				})
				.finally(() => {
					closed = true;
					state.refresh = undefined;
					if (active === view) active = undefined;
					if (transfer && epoch === generation && state.draft) {
						ctx.ui.setEditorText(restoreDraft(ctx.ui.getEditorText(), state.draft));
					}
				});
		},
	});
}
