import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createStore, type Telemetry } from "./state/harness-state.js";
import { reduce } from "./state/reducers.js";
import { renderDebug } from "./ui/debug-widget.js";
import { createRelayFooter } from "./ui/footer.js";

const DEBUG_FLAG = "relay-debug";
const DEBUG_WIDGET = "relay.debug";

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

		ctx.ui.setFooter(createRelayFooter(ctx));

		if (!debugEnabled()) return;
		refresh = () => {
			ctx.ui.setWidget(DEBUG_WIDGET, (_tui, theme) => ({
				render: (width: number) => renderDebug(store.getState(), theme, width),
				// Component requires invalidate(); the widget caches nothing, so it
				// has nothing to discard.
				invalidate(): void {},
			}));
		};
		refresh();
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
