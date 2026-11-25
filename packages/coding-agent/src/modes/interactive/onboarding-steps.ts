import type { Api, KnownProvider, Model } from "@relay/ai";
import { formatNoModelsAvailableMessage } from "../../core/auth-guidance.js";
import { catalogUnavailableReason } from "../../core/model-registry.js";
import { defaultModelPerProvider } from "../../core/model-resolver.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../core/plan-usage/budget.js";
import type { OrgPolicy } from "../../core/queue/policy.js";
import { isRelayModelProvider } from "../../core/relay-credits/gateway.js";
import type { AuthSelectorProvider } from "./components/oauth-selector.js";

/**
 * The steps first run can show, in order. Since 23 Nov 2026 (auto-setup.ts) it sets itself up, and a step is shown only
 * when nothing can answer it for the person:
 *
 * 1. The Relay account ("relay"), on a machine not signed in, with sign in first on (the default): the sign-in starts
 *    by itself and opens the browser, where the person approves it. It is required (`RelaySignInOptions.required`).
 * 2. The picker ("connect", "Which AI should do the work?"), only when this computer has no AI to use and Relay's
 *    models are not ready for the account: one list (Relay's models first whenever they are on, then Claude, ChatGPT,
 *    an API key, Something else). With credits on Relay's models there is no picker at all (spec §4, product call 3).
 * 3. The model ("choose"), only when one cannot be chosen for the AI connected.
 *
 * The agents (claude and codex), the repository and its rules are no steps any more: claude and codex are used when
 * they are signed in, the repository is the folder Relay started in, and the rules keep their defaults. No spend-cap
 * question: the cap is set without asking where one applies, and /settings changes it.
 *
 * With sign in first off (RELAY_SIGN_IN_FIRST=0) the Relay account is no step: D-71 asks for it after $20 of work.
 */
export const ONBOARDING_STEPS = ["relay", "connect", "choose"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/** The steps this machine's first run can show: the Relay account first only when it is needed and asked for first. */
export function onboardingSteps(signedInToRelay: boolean, signInFirst = false): OnboardingStep[] {
	const rest: OnboardingStep[] = ["connect", "choose"];
	return signedInToRelay || !signInFirst ? rest : ["relay", ...rest];
}

export interface OnboardingFlowOutcome {
	/** Reached the end: an AI is set up (or was asked for and put off), and the machine is signed in. */
	completed: boolean;
	/**
	 * Put off on purpose: Esc ("not now") on Connect AI. Settles first run as surely as finishing it does; only leaving
	 * part-way (the terminal closed) brings it back.
	 */
	notNow: boolean;
	/** Furthest step reached, so an abort says where the person gave up. */
	lastStep: OnboardingStep;
	/** A provider was signed in to during the flow. */
	providerConnected: boolean;
}

/**
 * Where first run opens: the Relay account while it is needed, else the AI, which is decided again from what this
 * computer has now. A step saved by an older first run (the agents, the repo, its rules, the spend cap) opens there too.
 */
export function resumeOnboardingStep(steps: ReadonlyArray<OnboardingStep> = ONBOARDING_STEPS): OnboardingStep {
	return steps[0] === "relay" ? "relay" : "connect";
}

/** First run's welcome line (PLAN F1), in the terminal and in the panel's Get started. */
export function firstRunWelcome(version: string): string {
	return `Welcome to Relay v${version}`;
}

/**
 * First run's promise about money (PLAN F1), for an AI of the person's own. Amended 20 Nov 2026: it said "Relay never
 * bills for models", which stopped being true the day Relay's own models launched (they are paid from Relay credits).
 * What stays true is that an AI of the person's own is billed by its vendor, never by Relay.
 */
export const OWN_AI_BILLING = "This uses your own account, so Relay bills nothing for it.";

/**
 * Who sees the code and the prompts (20 Nov 2026). On the person's own Claude or ChatGPT plan or API key nothing goes
 * through Relay. On Relay's models the prompts and the code the model reads go through Relay to Amazon Bedrock; Relay
 * keeps token counts and cost, never the text. Every first-run screen that speaks of privacy says both halves.
 */
export const OWN_AI_PRIVACY = "On your own plan or API key, Relay never sees your code or prompts.";
export const RELAY_MODELS_PRIVACY = "On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.";

/**
 * The first-run API-key row (D-64). Listed after every subscription sign-in and never the one selected when the list
 * opens: a first run still leads with signing in to an account the person already has, and a key is the visible way
 * on when that is not possible or not wanted. It opens the masked key entry, whose prompt says the same thing. The
 * panel's Get started shows it as it is; the terminal's picker words it as PICKER_API_KEY_ROW.
 */
export const API_KEY_ROW = { label: "API key", detail: "bills your platform account" } as const;

/**
 * The API-key row as the terminal's picker says it (the TUI craft spec §3.3, 25 Nov 2026): the platforms whose keys it
 * takes. Which bill a key lands on is said where the key is typed.
 */
export const PICKER_API_KEY_ROW = { label: "An API key", detail: "Anthropic, OpenAI or Google" } as const;

/**
 * What the chat says when first run is put off (Skip or Esc). With no model yet it says how to connect one; with one, that
 * the chat is ready.
 */
export function firstRunPutOffLine(
	modelReady: boolean,
	relayModels: "off" | "ready" | "needs-credits" | "no-answer" = "off",
): string {
	return modelReady
		? "Setup closed. Your AI is connected, so start typing."
		: formatNoModelsAvailableMessage({ relayModels });
}

/** The Skip row: first run is put off, not failed, and says where to pick it up. */
export const SKIP_ROW = { label: "Skip", detail: "I will connect AI later with /login" } as const;

/**
 * The providers the panel's API-key row offers, in order: the platforms PLAN F1 names. Every other key provider stays
 * one step away in the terminal's /login.
 */
export const FIRST_RUN_API_KEY_PROVIDERS: ReadonlyArray<string> = ["anthropic", "openai", "google"];

/**
 * The sign-in options offered first, in display order.
 *
 * A first run should not open on 32 providers. These are the ones a new user is
 * most likely to already have, and every other provider stays one keypress away
 * behind the full list.
 *
 * SUBSCRIPTION SIGN-INS FIRST. The two API-key rows that used to sit here —
 * `anthropic` and `openai` — asked a brand-new user to go and find a secret,
 * paste it into a terminal, and then own the consequences of where it ended up,
 * before anyone had seen the product work. Signing in to an account somebody
 * already has asks for nothing they have to look after.
 *
 * A key is still one visible row away (D-64 amends D-54's "subscription only"):
 * API_KEY_ROW sits after these, is never pre-selected, and leads to the masked
 * key entry that says which bill it lands on. `--api-key` exists for CI, where no
 * browser can complete a sign-in.
 *
 * amazon-bedrock and google-vertex are deliberately absent: their real setup runs
 * outside this process (`gcloud auth application-default login`, AWS credentials),
 * so offering them here would promise a sign-in this dialog cannot finish.
 *
 * Claude Pro/Max is not here: it is the Claude plan route's own row, which leads the list
 * while the route is on (onboardingConnectActions). Relay's old Claude OAuth sign-in was
 * removed in 0.6.103 (core/anthropic-subscription.ts); an Anthropic key is on the API-key row.
 *
 * First run shows three of these rows at most, then Other… (D-81, amended 24 Oct 2026):
 * Claude Pro/Max and ChatGPT while the Claude route is on, ChatGPT and GitHub Copilot while
 * it is off, then the API key.
 */
export const RECOMMENDED_CONNECT_PROVIDERS: ReadonlyArray<{ id: string; authType: "oauth" | "api_key" }> = [
	{ id: "openai-codex", authType: "oauth" },
	{ id: "github-copilot", authType: "oauth" },
];

/** How many models one provider may contribute to the recommended list. */
const MAX_MODELS_PER_PROVIDER = 3;

/**
 * Narrow the full provider list to the recommended few, preserving the order
 * declared above rather than the order the caller supplied.
 */
export function getConnectProviderOptions(
	all: ReadonlyArray<AuthSelectorProvider>,
	limit: number = RECOMMENDED_CONNECT_PROVIDERS.length,
): AuthSelectorProvider[] {
	const options: AuthSelectorProvider[] = [];
	for (const wanted of RECOMMENDED_CONNECT_PROVIDERS) {
		const match = all.find((option) => option.id === wanted.id && option.authType === wanted.authType);
		if (match) options.push(match);
	}
	return options.slice(0, Math.max(0, limit));
}

/**
 * Rank a provider's remaining models once its default has been taken.
 *
 * Reasoning models first — this is a coding harness, and that is the capability
 * that decides whether a model is useful here at all. Then the larger context
 * window, because the work is reading real repositories. Cost breaks ties toward
 * the cheaper model, and the id makes the order total so the list is stable
 * across runs.
 */
function compareCandidates(left: Model<Api>, right: Model<Api>): number {
	if (left.reasoning !== right.reasoning) return left.reasoning ? -1 : 1;
	if (left.contextWindow !== right.contextWindow) return right.contextWindow - left.contextWindow;
	if (left.cost.output !== right.cost.output) return left.cost.output - right.cost.output;
	return left.id.localeCompare(right.id);
}

/**
 * The short list of models offered after a provider is connected.
 *
 * Derived, never enumerated. A hand-written table of "good" model ids would be
 * wrong within one catalogue refresh — the ids move (`claude-sonnet-4.5` exists
 * for github-copilot but not for anthropic, which ships `claude-sonnet-4-6`), and
 * this repository has been bitten repeatedly by constants that stopped matching
 * what shipped. The ordering instead comes from data already maintained for other
 * reasons: `defaultModelPerProvider` is the codebase's own answer to "the model to
 * use for this provider", and the catalogue carries the capability fields used to
 * rank what follows it.
 *
 * Providers appear in `defaultModelPerProvider` key order, which is the same
 * priority ranking `findPreferredDefaultModel` walks. A connected provider with no
 * entry there — one added through models.json — still contributes its best model
 * rather than vanishing.
 */
export function getRecommendedModels(
	connectedProviders: ReadonlySet<string>,
	catalog: ReadonlyArray<Model<Api>>,
): Model<Api>[] {
	const byProvider = new Map<string, Model<Api>[]>();
	for (const model of catalog) {
		if (!connectedProviders.has(model.provider)) continue;
		// Recommended means it runs: a model the credential in use cannot run is listed elsewhere, never suggested.
		if (catalogUnavailableReason(model)) continue;
		const list = byProvider.get(model.provider);
		if (list) list.push(model);
		else byProvider.set(model.provider, [model]);
	}

	const ranked = (provider: string): Model<Api>[] => {
		const models = byProvider.get(provider);
		if (!models || models.length === 0) return [];
		const defaultId = defaultModelPerProvider[provider as KnownProvider];
		const preferred = defaultId ? models.find((model) => model.id === defaultId) : undefined;
		const rest = models.filter((model) => model !== preferred).sort(compareCandidates);
		return (preferred ? [preferred, ...rest] : rest).slice(0, MAX_MODELS_PER_PROVIDER);
	};

	const recommended: Model<Api>[] = [];
	const seen = new Set<string>();
	for (const provider of Object.keys(defaultModelPerProvider)) {
		if (!byProvider.has(provider)) continue;
		seen.add(provider);
		recommended.push(...ranked(provider));
	}
	// Providers from models.json are not KnownProvider and so are absent above.
	for (const provider of byProvider.keys()) {
		if (seen.has(provider)) continue;
		recommended.push(...ranked(provider));
	}
	return recommended;
}

/* THE SPEND CAP, WITHOUT A QUESTION.
   PLAN F1 asked one question with a default that Enter accepted: "Spend cap: $25 per task, $100 per day on your
   provider account." Since 24 Oct 2026 (D-81's amendment) first run asks nothing: it writes those defaults to the
   per-task and daily limits in policies.json, through core/queue/policy.ts like `relay policy --usd --day-usd`, unless
   one is set already, and the status line says "cap $25 a task"; /settings changes it. D-08 stands: a task's 80 turns
   are the budget that binds first, and these dollar figures are the outer limits around them. */

export interface SpendCap {
	perTaskUsd: number;
	perDayUsd: number;
}

/** PLAN F1's defaults: outer limits, well above what a task's 80 turns cost on a typical model. */
export const FIRST_RUN_SPEND_CAP: SpendCap = { perTaskUsd: 25, perDayUsd: 100 };

/**
 * What the question proposes: the ceilings already in policies.json where there are some, so Enter never lowers or
 * raises a cap somebody set on purpose, and PLAN F1's defaults for the rest. Neither default is proposed on the wrong
 * side of the other: a task never above the day.
 */
export function proposedSpendCap(policy: Pick<OrgPolicy, "maxUsdPerTask" | "maxUsdPerDay">): SpendCap {
	const perTaskUsd =
		policy.maxUsdPerTask ?? Math.min(FIRST_RUN_SPEND_CAP.perTaskUsd, policy.maxUsdPerDay ?? Number.POSITIVE_INFINITY);
	const perDayUsd = policy.maxUsdPerDay ?? Math.max(FIRST_RUN_SPEND_CAP.perDayUsd, perTaskUsd);
	return { perTaskUsd, perDayUsd };
}

/** "$25", or "$12.50" when there are cents. */
export function formatDollars(value: number): string {
	return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

/** The status line's spend cap (D-81, amended 24 Oct 2026): "cap $25 a task", or nothing when there is none. */
export function spendCapStatusLabel(perTaskUsd: number | undefined): string | undefined {
	return perTaskUsd === undefined ? undefined : `cap ${formatDollars(perTaskUsd)} a task`;
}

/**
 * The status line's limit for a task on Relay's own models (pricing v5, D-118; 20 Nov 2026): "limit $0.50 a task" on
 * Free, "limit $5 a task" on Pro. It is the limit the gateway stops a task at, so it is never shown as "cap $25 a task",
 * which is the person's own outer cap for a provider they pay.
 */
export function relayTaskLimitStatusLabel(limitUsd: number): string {
	return `limit ${formatDollars(limitUsd)} a task`;
}

/**
 * Which dollar figure the status line shows for a task (20 Nov 2026). When the chat's AI is one of Relay's own models,
 * or nothing of the person's own is connected and Relay's models are on (the chat and its tasks would run on them), the
 * plan's task limit (`planLimitUsd`, read from `relay-credits/limits.ts`, never a number of its own here); otherwise the
 * person's cap for their own provider as before, and nothing in dollars on a Claude or ChatGPT plan (decision 4). The
 * same account says the same thing in every folder: it never depends on whether the credits were read yet.
 */
export function taskSpendStatusLabel(input: {
	provider: string | undefined;
	/** Whether the chat's provider is the person's own and can run: a key, a login or models.json. */
	ownConnected: boolean;
	/** Whether Relay's models are on for this machine (signed in, offered by the gateway). */
	relayModelsOn: () => boolean;
	planLimitUsd: () => number;
	onPlan: boolean;
	capLabel: string | undefined;
}): string | undefined {
	if (isRelayModelProvider(input.provider)) return relayTaskLimitStatusLabel(input.planLimitUsd());
	if (!input.ownConnected && !input.onPlan && input.relayModelsOn()) {
		return relayTaskLimitStatusLabel(input.planLimitUsd());
	}
	return input.onPlan ? undefined : input.capLabel;
}

/**
 * The status line's budget on a plan (decision 4; first-run fixes, 30 Oct 2026): a task's share of the 5-hour window
 * and the week kept for the person, in place of "cap $25 a task", which is for an API key alone.
 */
export function planShareStatusLabel(): string {
	return `task ${PLAN_TASK_SHARE_PCT}% of 5h · ${PLAN_WEEK_RESERVE_PCT}% wk kept`;
}

/** "$25 per task, $100 per day". */
export function describeSpendCap(cap: SpendCap): string {
	return `${formatDollars(cap.perTaskUsd)} per task, ${formatDollars(cap.perDayUsd)} per day`;
}
