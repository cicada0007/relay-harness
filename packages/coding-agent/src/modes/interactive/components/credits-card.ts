/**
 * HOW A TASK ON RELAY'S MODELS WILL RUN, AND WHAT IT MAY COST (pricing v5, the canvas's "4 · The first task" and "6 · At
 * zero"; plan.md phase 4, steps 5 and 6; D-118).
 *
 * The task card asks `creditsGate` once it has read the request. A task runs on Relay's models when the queue would
 * work it with Relay's own agent (no claude or codex of the person's own takes it: `draft.route` is Relay's) and the
 * model that agent runs on is one of Relay's (`/model`'s choice, the `relay` provider). For such a task:
 *
 * - **At zero** (`zero`): the card does not start it. AtZero's block says nothing was charged, what keeps working, and
 *   offers to run it on the person's own plan (when claude or codex is connected), to top up and run it, or to leave
 *   it for later.
 * - **Otherwise** (`run`): FirstTask's rows go under the card (the model, about what it will cost, the limit it stops
 *   at, that the work is kept), and the task starts on its own unless its estimate is over $1 (`credits.askOverUsd`),
 *   when the card asks first, with the estimate as a range. The task is added with the limit as its spend budget.
 *
 * Every other task (the person's own plan or key) gets none of this: nothing about credits is said where none are spent.
 */

import { relaySlugOf, relayTaskEstimateUsd } from "@relay/ai";
import { atZeroLines, taskRunRows } from "../../../cli/plan-screens/credits-sheet.js";
import type { Line } from "../../../cli/plan-screens/paint.js";
import { getAgentDir } from "../../../config.js";
import type { TaskDifficulty } from "../../../core/meta/types.js";
import { cachedPlan, type RelayPlanName } from "../../../core/relay-account/plan.js";
import { cachedCredits } from "../../../core/relay-credits/credits.js";
import { isRelayModelProvider } from "../../../core/relay-credits/gateway.js";
import {
	askOverUsd,
	asksFirst,
	estimateRange,
	type TaskLimitSetting,
	taskLimitUsd,
} from "../../../core/relay-credits/limits.js";
import { relayTaskPicks } from "../../../core/relay-models/picks.js";
import { type RelayModelOffer, type RelayModelsState, relayModelsState } from "../../../core/relay-models/roster.js";
import { SettingsManager } from "../../../core/settings-manager.js";
import type { TaskDraft } from "../../../core/tasks/draft.js";

export type CreditsGate =
	| {
			kind: "run";
			/** FirstTask's rows, under the card. */
			rows: Line[];
			/** The task's spend limit, its budget in the queue. */
			limitUsd: number;
			/** Over the threshold: the card asks before it starts. */
			asks: boolean;
	  }
	| {
			kind: "zero";
			/** AtZero's block for the choice selected. */
			lines: (selected: number) => Line[];
			/** The choices' ids, in order. */
			choices: readonly ("own" | "topup" | "later")[];
			/** The agent the first choice runs it on, when there is one. */
			ownAgent?: string;
	  };

/** What the gate reads; the real ones read this machine's files, tests give their own. */
export interface CreditsGateInput {
	/** The model Relay's own agent runs on, `provider/id`, or undefined. */
	model: string | undefined;
	balance: number | undefined;
	refillsOn?: string;
	plan: RelayPlanName;
	cloud: boolean;
	taskLimitSetting?: TaskLimitSetting;
	askOverSetting?: number;
	/** The agents of the person's own that are signed in: "claude" → "Claude". */
	ownPlans?: readonly { agent: string; name: string }[];
	/** Relay's models as this machine knows them (D-117's roster, live prices when the site answered). */
	state?: RelayModelsState;
}

/**
 * The Relay model a task will run on: the one picked with /model, else auto's coder for a task this hard (D-117's
 * picks), else the first this account may use.
 */
export function relayOfferFor(
	id: string,
	difficulty: TaskDifficulty,
	state: Extract<RelayModelsState, { on: true }>,
): RelayModelOffer | undefined {
	const allowed = state.models.filter((offer) => offer.allowed);
	const find = (name: string | undefined) =>
		name ? allowed.find((offer) => offer.slug === relaySlugOf(name)) : undefined;
	if (id && id !== "auto") return find(id) ?? allowed[0];
	return find(relayTaskPicks(state, difficulty)?.coder) ?? allowed[0];
}

const PLAN_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "ChatGPT" };

/** The gate for a task, from what the machine knows; undefined when the task does not run on Relay's models. */
export function creditsGateFor(draft: TaskDraft, input: CreditsGateInput): CreditsGate | undefined {
	if (draft.route.some((row) => row.agent !== "relay")) return undefined;
	const [provider, ...rest] = (input.model ?? "").split("/");
	if (!isRelayModelProvider(provider) || input.balance === undefined) return undefined;
	const id = rest.join("/");
	if (input.balance <= 0) {
		const own = input.ownPlans?.[0];
		const zero = {
			...(own ? { ownPlan: { agent: own.agent, name: own.name } } : {}),
			...(input.refillsOn ? { refillsOn: input.refillsOn } : {}),
			cloud: input.cloud,
			plan: input.plan,
		};
		return {
			kind: "zero",
			lines: (selected) => atZeroLines(zero, selected),
			choices: [...(own ? (["own"] as const) : []), "topup", "later"],
			...(own ? { ownAgent: own.agent } : {}),
		};
	}
	// D-117's one estimate, on the model the task will run on, at the live roster's price (the built-in one's until
	// the site has answered).
	const offer = input.state?.on ? relayOfferFor(id, draft.profile.difficulty, input.state) : undefined;
	if (!offer) return undefined;
	const estimate = estimateRange(relayTaskEstimateUsd(offer, draft.profile.difficulty));
	const limitUsd = taskLimitUsd(input.plan, input.taskLimitSetting);
	const asks = asksFirst(estimate, input.askOverSetting);
	return {
		kind: "run",
		rows: taskRunRows({
			model: offer.label,
			estimate,
			limit: limitUsd,
			plan: input.plan,
			asks,
			askOver: askOverUsd(input.askOverSetting),
		}),
		limitUsd,
		asks,
	};
}

/**
 * The gate from this machine: the queue's model (the global settings' default, as `relay queue run` reads it), the
 * credits and plan as last read, the person's settings, and, at zero, which of claude and codex are signed in.
 */
export async function creditsGate(draft: TaskDraft, cwd: string): Promise<CreditsGate | undefined> {
	const agentDir = getAgentDir();
	const settings = SettingsManager.create(cwd, agentDir);
	const provider = settings.getDefaultProvider();
	const id = settings.getDefaultModel();
	const model = provider ? `${provider}/${id ?? ""}` : undefined;
	if (!isRelayModelProvider(provider)) return undefined;
	const credits = cachedCredits(agentDir);
	const state = relayModelsState({ agentDir });
	const plan = cachedPlan(agentDir).plan;
	const input: CreditsGateInput = {
		model,
		balance: credits?.credits.balance,
		...(credits?.credits.refillsOn ? { refillsOn: credits.credits.refillsOn } : {}),
		plan: plan.plan,
		cloud: plan.sandbox !== null,
		state,
		...(settings.getCreditsTaskLimitUsd() !== undefined
			? { taskLimitSetting: settings.getCreditsTaskLimitUsd() }
			: {}),
		...(settings.getCreditsAskOverUsd() !== undefined ? { askOverSetting: settings.getCreditsAskOverUsd() } : {}),
	};
	if (credits && credits.credits.balance <= 0) {
		const { defaultAgentsPorts } = await import("../onboarding-agents.js");
		// Only `detect`: it runs each CLI's version and login checks quietly, and hands the terminal to nothing.
		const ports = defaultAgentsPorts({ agentDir, runInTerminal: async () => null, runOnTerminal: async () => null });
		const found = await Promise.all(
			(["claude", "codex"] as const).map((name) => ports.detect(name).catch(() => undefined)),
		);
		input.ownPlans = found
			.filter((status) => status?.signedIn && !status.notAccount)
			.map((status) => ({ agent: status?.name ?? "claude", name: PLAN_NAMES[status?.name ?? "claude"] ?? "own" }));
	}
	return creditsGateFor(draft, input);
}
