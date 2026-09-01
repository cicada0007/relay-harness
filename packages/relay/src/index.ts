import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createStore, type Telemetry } from "./state/harness-state.js";
import { reduce } from "./state/reducers.js";
import { renderDebug } from "./ui/debug-widget.js";
import { createRelayFooter } from "./ui/footer.js";
import { PLAIN_PAINT } from "./ui/theme/paint.js";

const DEBUG_FLAG = "relay-debug";
const DEBUG_WIDGET = "relay.debug";
/** See the note in the session_start handler: measured, not guessed. */
const INSTALL_RETRY_MS = 750;
/** Fallback when the terminal does not report a width (piped or detached). */
const DEFAULT_WIDTH = 80;

/** Telemetry is read from ctx, not announced by an event, so it is sampled. */
function sampleTelemetry(ctx: ExtensionContext): Telemetry {
	let tokens = 0;
	let costUsd = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message as AssistantMessage;
		tokens += message.usage.input + message.usage.output;
		costUsd += message.usage.cost.total;
	}
	return {
		tokens,
		contextPct: ctx.getContextUsage()?.percent ?? null,
		costUsd,
		model: ctx.model?.id ?? null,
	};
}

/**
 * Relay harness entry point.
 *
 * The theme is not registered here: `ctx.ui.theme` is readonly and the
 * extension API has no registration call. It is contributed by the `pi`
 * manifest in package.json, which the package manager reads when resolving
 * `-e packages/relay`, alongside the extension entry itself.
 */
export default function relay(pi: ExtensionAPI): void {
	const store = createStore(reduce);

	pi.registerFlag(DEBUG_FLAG, {
		description: "Dump the Relay harness state tree above the editor",
		type: "boolean",
		default: false,
	});

	const debugEnabled = (): boolean => pi.getFlag(DEBUG_FLAG) === true;

	// Widgets are refreshed by re-setting their content; there is no
	// refreshWidgets() on the extension API despite the plan calling for one.
	let refresh: (() => void) | undefined;

	store.subscribe(() => refresh?.());

	pi.on("session_start", (event, ctx) => {
		store.dispatch(event);
		if (!ctx.hasUI) return;

		const install = (): void => {
			// The debug widget is installed FIRST on purpose. It is the surface you
			// reach for when something is wrong, so it must not be reachable only
			// when everything before it happened to succeed.
			//
			// It paints through PLAIN_PAINT, not ctx.ui.theme: that proxy throws
			// "Theme not initialized" this early, and the throw took the footer
			// registration down with it.
			//
			// It uses setWidget's string[] overload, not the component-factory one.
			// Measured on 0.8.1 with a minimal probe extension: a widget registered
			// through the factory overload never paints, while the same widget passed
			// as string[] paints immediately. Because the content is rendered eagerly,
			// the width has to come from the terminal rather than from the render
			// call, and the widget re-renders when the store changes rather than when
			// the terminal resizes.
			if (debugEnabled()) {
				const width = process.stdout.columns ?? DEFAULT_WIDTH;
				ctx.ui.setWidget(DEBUG_WIDGET, renderDebug(store.getState(), PLAIN_PAINT, width));
			}
			ctx.ui.setFooter(createRelayFooter(ctx));
		};

		refresh = install;
		install();

		// session_start fires BEFORE the interactive UI finishes building, and
		// anything registered on that tick is discarded. Measured against a probe
		// extension on 0.8.1: a widget set inside the handler is lost, so is one
		// set at setTimeout 0; one set at 250ms survives. So the install is
		// repeated once the UI exists. Re-setting is idempotent, and the delay is
		// generous rather than tuned, because the race is with startup work whose
		// duration is not ours to predict.
		setTimeout(install, INSTALL_RETRY_MS);
	});

	// Every event named in the plan's wiring, plus session_shutdown, which the
	// plan omits and which is the only signal that a session ended.
	pi.on("session_shutdown", (event) => store.dispatch(event));
	pi.on("agent_start", (event, ctx) => {
		store.dispatch(event);
		store.dispatch({ type: "relay.telemetry", telemetry: sampleTelemetry(ctx) });
	});
	pi.on("agent_end", (event, ctx) => {
		store.dispatch(event);
		store.dispatch({ type: "relay.telemetry", telemetry: sampleTelemetry(ctx) });
	});
	pi.on("turn_start", (event) => store.dispatch(event));
	pi.on("turn_end", (event, ctx) => {
		store.dispatch(event);
		store.dispatch({ type: "relay.telemetry", telemetry: sampleTelemetry(ctx) });
	});
	pi.on("tool_execution_start", (event) => store.dispatch(event));
	pi.on("tool_execution_update", (event) => store.dispatch(event));
	pi.on("tool_execution_end", (event) => store.dispatch(event));
	pi.on("refine_complete", (event) => store.dispatch(event));
}
