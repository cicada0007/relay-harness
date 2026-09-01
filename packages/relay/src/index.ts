import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assessToolCall } from "./approval/policy.js";
import { CONTRACT_FILENAME, loadContract } from "./contract/load.js";
import { createStore, type Telemetry } from "./state/harness-state.js";
import { reduce } from "./state/reducers.js";
import {
	selectContract,
	selectEvidence,
	selectGate,
	selectPlan,
	selectSchedule,
	selectTurnActivity,
} from "./state/selectors.js";
import { renderTurnSummary } from "./ui/cards/turn-summary.js";
import { renderDebug } from "./ui/debug-widget.js";
import { createRelayFooter } from "./ui/footer.js";
import { usablePaint } from "./ui/theme/paint.js";
import { renderContract } from "./ui/widgets/contract.js";
import { renderEvidence } from "./ui/widgets/evidence.js";
import { renderGate } from "./ui/widgets/gate.js";
import { renderPlan } from "./ui/widgets/plan.js";
import { renderSchedule } from "./ui/widgets/schedule.js";

const DEBUG_FLAG = "relay-debug";
const CARDS_FLAG = "relay-cards";
const APPROVAL_FLAG = "relay-approve";
const DEBUG_WIDGET = "relay.debug";
const CONTRACT_WIDGET = "relay.contract";
const SCHEDULE_WIDGET = "relay.schedule";
const PLAN_WIDGET = "relay.plan";
const GATE_WIDGET = "relay.gate";
const EVIDENCE_WIDGET = "relay.evidence";
/** See the note in the session_start handler: measured, not guessed. */
const INSTALL_RETRY_MS = 750;
/** Fallback when the terminal does not report a width (piped or detached). */
const DEFAULT_WIDTH = 80;
/** Columns the widget region takes for its own indent. Measured, not guessed. */
const WIDGET_MARGIN = 2;
/** Below this a framed card stops being readable; render narrow rather than wrap. */
const MIN_WIDGET_WIDTH = 20;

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

	/**
	 * Read relay.contract.json and put it in the store.
	 *
	 * `announce` is false at startup: a session with no contract is the normal
	 * case and should not open with a notification. It is true from /contract,
	 * where the person asked and silence would read as a failure.
	 */
	const bindContract = (ctx: ExtensionContext, announce: boolean): void => {
		const result = loadContract(ctx.cwd, ctx.sessionManager.getSessionId());
		if (result === null) {
			store.dispatch({ type: "relay.contract", contract: null, schedule: [], plan: [], gate: [] });
			if (announce && ctx.hasUI) ctx.ui.notify(`No ${CONTRACT_FILENAME} in ${ctx.cwd}`, "info");
			return;
		}
		if (!result.ok) {
			// A file that exists and cannot be used is the one case worth interrupting
			// for: somebody tried, and the panel would otherwise just stay empty.
			if (ctx.hasUI) ctx.ui.notify(result.error, "error");
			return;
		}
		store.dispatch({
			type: "relay.contract",
			contract: result.value.contract,
			schedule: result.value.schedule,
			plan: result.value.plan,
			gate: result.value.gate.map((spec) => ({
				name: spec.name,
				status: "wait" as const,
				command: spec.command,
				...(spec.note === undefined ? {} : { note: spec.note }),
			})),
		});
		if (announce && ctx.hasUI) ctx.ui.notify(`Contract bound: ${result.value.contract.goal}`, "info");
	};

	pi.registerCommand("contract", {
		description: `Re-read ${CONTRACT_FILENAME} and rebind the contract`,
		handler: async (_args, ctx) => {
			bindContract(ctx, true);
		},
	});

	pi.registerFlag(APPROVAL_FLAG, {
		description: "Ask before irreversible or remote actions (--relay-approve=false to disable)",
		type: "boolean",
		default: true,
	});

	pi.registerFlag(CARDS_FLAG, {
		description: "Emit an outcome card at the end of each turn (--relay-cards=false to disable)",
		type: "boolean",
		default: true,
	});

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
			// The widget region indents its content, so rendering at the full
			// terminal width wraps every framed line onto a second row. Measured
			// live at 80x24: an 80-column card wrapped; the region gives back
			// WIDGET_MARGIN fewer columns than the terminal reports.
			const width = Math.max(MIN_WIDGET_WIDTH, (process.stdout.columns ?? DEFAULT_WIDTH) - WIDGET_MARGIN);
			// The theme proxy throws until the core initialises it, so painting is
			// probed rather than assumed; colour appears as soon as it is live.
			const paint = usablePaint(ctx.ui.theme);
			const state = store.getState();

			if (debugEnabled()) {
				ctx.ui.setWidget(DEBUG_WIDGET, renderDebug(state, paint, width));
			}
			ctx.ui.setWidget(CONTRACT_WIDGET, renderContract(selectContract(state), paint, width), {
				placement: "aboveEditor",
			});
			ctx.ui.setWidget(SCHEDULE_WIDGET, renderSchedule(selectSchedule(state), paint, width), {
				placement: "aboveEditor",
			});
			ctx.ui.setWidget(PLAN_WIDGET, renderPlan(selectPlan(state), paint, width), {
				placement: "aboveEditor",
			});
			ctx.ui.setWidget(GATE_WIDGET, renderGate(selectGate(state), paint, width), {
				placement: "aboveEditor",
			});
			ctx.ui.setWidget(EVIDENCE_WIDGET, renderEvidence(selectEvidence(state), paint, width), {
				placement: "aboveEditor",
			});
			ctx.ui.setFooter(createRelayFooter(ctx));
		};

		refresh = install;

		// Bind the contract before the first render so the panels come up populated
		// rather than flashing their empty states first.
		bindContract(ctx, false);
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
		const items = selectTurnActivity(store.getState());
		store.dispatch(event);
		store.dispatch({ type: "relay.telemetry", telemetry: sampleTelemetry(ctx) });

		// The card is ADDITIVE, not a replacement: a Component handed across the
		// extension boundary is never painted on 0.8.1, so the default per-tool
		// output cannot be displaced. Pre-rendered text sent as a custom message
		// does paint, which is what this is.
		if (pi.getFlag(CARDS_FLAG) === false || !ctx.hasUI || items.length === 0) return;
		const width = Math.max(MIN_WIDGET_WIDTH, (process.stdout.columns ?? DEFAULT_WIDTH) - WIDGET_MARGIN);
		const lines = renderTurnSummary({ turnIndex: event.turnIndex, items }, usablePaint(ctx.ui.theme), width);
		if (lines.length > 0) {
			pi.sendMessage({ customType: "relay.turn", content: lines.join("\n"), display: true });
		}
	});
	pi.on("tool_execution_start", (event) => store.dispatch(event));
	pi.on("tool_execution_update", (event) => store.dispatch(event));
	pi.on("tool_execution_end", (event) => store.dispatch(event));
	pi.on("refine_complete", (event) => store.dispatch(event));

	/**
	 * The gate.
	 *
	 * Returning `{ block: true }` stops the tool before it runs, so a rejected
	 * push never happens rather than happening and being reported. When there is
	 * no UI to ask through -- print and RPC mode -- the action is BLOCKED rather
	 * than waved through: a gate that fails open is not a gate.
	 */
	pi.on("tool_call", async (event, ctx) => {
		if (pi.getFlag(APPROVAL_FLAG) === false) return;
		const rule = assessToolCall(event.toolName, event.input as Record<string, unknown>);
		if (rule === null) return;

		if (!ctx.hasUI) {
			return { block: true, reason: `${rule.title} needs approval, and there is no way to ask here.` };
		}

		store.dispatch({
			type: "relay.approval",
			approval: { id: rule.id, title: rule.title, detail: rule.detail },
		});
		const approved = await ctx.ui.confirm(rule.title, `${rule.detail}\n\nAllow it?`);
		store.dispatch({ type: "relay.approval", approval: null });

		if (approved) return;
		// The reason reaches the agent, so it learns why rather than retrying.
		return { block: true, reason: `Rejected by the human: ${rule.title.toLowerCase()}.` };
	});
}
