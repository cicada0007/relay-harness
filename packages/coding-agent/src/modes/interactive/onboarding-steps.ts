import type { Api, KnownProvider, Model } from "@relay/ai";
import { catalogUnavailableReason } from "../../core/model-registry.js";
import { defaultModelPerProvider } from "../../core/model-resolver.js";
import type { OrgPolicy } from "../../core/queue/policy.js";
import type { AuthSelectorProvider } from "./components/oauth-selector.js";

/**
 * The decisions first-run onboarding walks a user through, in order: sign in to a model provider, choose a model,
 * set a spend cap, sign in to Relay, confirm.
 *
 * The Relay account ("relay") is the one optional step, and only a machine not signed in to Relay is shown it
 * (onboardingSteps). It links the machine to relayevals.com, so its plan and machines show up there; Relay runs
 * without it, so skipping it, Esc, and a sign-in that is stopped all go on to the last step; one that fails offers Try
 * again beside Skip for now.
 *
 * With sign in first on (D-81), a machine that is not signed in walks the Relay account first: sign in, then connect a
 * model, and the rest as before. It is still never a dead end: Not now goes on to the next step, and the first new
 * prompt waits for the sign-in instead (spend-gate.ts).
 *
 * Still absent, deliberately: the mockup also drew a scan for other coding agents
 * to orchestrate. This product does not drive other agents, and a step that cannot
 * do what it says is worse than no step.
 */
export const ONBOARDING_STEPS = ["connect", "choose", "cap", "relay", "ready"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

/**
 * The steps this machine's first run walks: every one, less the Relay account when the machine is signed in. With sign
 * in first (D-81), a machine that is not signed in starts with the Relay account.
 */
export function onboardingSteps(signedInToRelay: boolean, signInFirst = false): OnboardingStep[] {
	const steps = ONBOARDING_STEPS.filter((step) => step !== "relay" || !signedInToRelay);
	if (!signInFirst || signedInToRelay) return steps;
	return ["relay", ...steps.filter((step) => step !== "relay")];
}

/** The step after `step` in this run's order, if any. */
export function nextOnboardingStep(
	steps: ReadonlyArray<OnboardingStep>,
	step: OnboardingStep,
): OnboardingStep | undefined {
	const index = steps.indexOf(step);
	return index >= 0 ? steps[index + 1] : undefined;
}

/** The step before `step` in this run's order, if any. */
export function previousOnboardingStep(
	steps: ReadonlyArray<OnboardingStep>,
	step: OnboardingStep,
): OnboardingStep | undefined {
	const index = steps.indexOf(step);
	return index > 0 ? steps[index - 1] : undefined;
}

export interface OnboardingFlowOutcome {
	/** Reached the final step and confirmed it. */
	completed: boolean;
	/**
	 * Put off on purpose: Skip, or Esc ("not now"). Settles first run as surely as finishing it does; only leaving
	 * part-way (the terminal closed) brings it back at the same step.
	 */
	notNow: boolean;
	/** Furthest step reached, so an abort says where the user gave up. */
	lastStep: OnboardingStep;
	/** A provider was signed in to during the flow. */
	providerConnected: boolean;
}

export function isOnboardingStep(value: unknown): value is OnboardingStep {
	return ONBOARDING_STEPS.some((step) => step === value);
}

/**
 * Where first run opens: the step it was left on, when that step still makes sense, else the first one it needs.
 *
 * Every step after "connect" needs a model provider; one signed out since, or a step name from another version, opens
 * on "connect" instead. With nothing saved, a provider already there (a key in the environment, a sign-in from before)
 * skips straight to choosing a model. A step this run does not walk (the Relay account, on a machine signed in since
 * it was left there) opens on the next one it does.
 *
 * With sign in first (D-81) the run starts with the Relay account, and opens there unless it was left on a later step.
 */
export function resumeOnboardingStep(
	saved: string | undefined,
	hasProvider: boolean,
	steps: ReadonlyArray<OnboardingStep> = ONBOARDING_STEPS,
): OnboardingStep {
	if (steps[0] === "relay" && (saved === undefined || saved === "relay" || !isOnboardingStep(saved))) return "relay";
	if (!hasProvider) return "connect";
	if (saved === undefined || !isOnboardingStep(saved)) return "choose";
	return ONBOARDING_STEPS.slice(ONBOARDING_STEPS.indexOf(saved)).find((step) => steps.includes(step)) ?? "ready";
}

/** First run's welcome line (PLAN F1), in the terminal and in the panel's Get started. */
export function firstRunWelcome(version: string): string {
	return `Welcome to Relay v${version}`;
}

/** First run's promise about money (PLAN F1). Relay is never the one billing for a model. */
export const NEVER_BILLS_FOR_MODELS = "Relay never bills for models; this uses your own account.";

/**
 * The first-run API-key row (D-64). Listed after every subscription sign-in and never the one selected when the list
 * opens: a first run still leads with signing in to an account the person already has, and a key is the visible way
 * on when that is not possible or not wanted. It opens the masked key entry, whose prompt says the same thing.
 */
export const API_KEY_ROW = { label: "API key", detail: "bills your platform account" } as const;

/**
 * What the chat says when first run is put off (Skip or Esc). With no model yet it says how to connect one; with one, that
 * the chat is ready.
 */
export function firstRunPutOffLine(modelReady: boolean): string {
	return modelReady ? "Setup closed. Your model is ready, so start typing." : "No model yet. Connect one with /login.";
}

/** The Skip row: first run is put off, not failed, and says where to pick it up. */
export const SKIP_ROW = { label: "Skip", detail: "I will sign in later with /login" } as const;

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
 * Relay's Claude Pro/Max sign-in was removed in 0.6.103 (core/anthropic-subscription.ts).
 * Anthropic is on the API-key row.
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
export function getConnectProviderOptions(all: ReadonlyArray<AuthSelectorProvider>): AuthSelectorProvider[] {
	const options: AuthSelectorProvider[] = [];
	for (const wanted of RECOMMENDED_CONNECT_PROVIDERS) {
		const match = all.find((option) => option.id === wanted.id && option.authType === wanted.authType);
		if (match) options.push(match);
	}
	return options;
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

/* THE SPEND CAP, IN ONE LINE.
   PLAN F1 asks one question with a default that Enter accepts: "Spend cap: $25 per task, $100 per day on your
   provider account." The answer is the organization's per-task and daily ceilings in policies.json, written through
   core/queue/policy.ts like `relay policy --usd --day-usd`, so every queue on the machine is held to it and the panel's
   Budgets & Policies page shows it. D-08 stands: a task's 80 turns are the budget that binds first, and these dollar
   figures are the outer limits around them. */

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

export type SpendCapAnswer = { kind: "cap"; cap: SpendCap } | { kind: "none" } | { kind: "invalid"; message: string };

/** "$25", or "$12.50" when there are cents. */
export function formatDollars(value: number): string {
	return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

/** "$25 per task, $100 per day". */
export function describeSpendCap(cap: SpendCap): string {
	return `${formatDollars(cap.perTaskUsd)} per task, ${formatDollars(cap.perDayUsd)} per day`;
}

/**
 * Reads the answer to the spend-cap question. Empty takes the defaults shown; "none" sets no cap; one amount changes
 * the per-task cap and keeps the daily one; two amounts are per task, then per day, with or without dollar signs and
 * commas. A per-task cap above the daily one is refused, since the day would stop the task first.
 */
export function parseSpendCapAnswer(text: string, defaults: SpendCap): SpendCapAnswer {
	const answer = text.trim().toLowerCase();
	if (answer === "") return { kind: "cap", cap: defaults };
	if (answer === "none" || answer === "no" || answer === "off") return { kind: "none" };
	const amounts = answer
		.replace(/[,$]/g, " ")
		.split(/\s+/)
		.filter((part) => part !== "")
		.map(Number);
	const invalid = `Type one or two amounts in US dollars, such as 10 50, or none. Enter alone keeps ${describeSpendCap(defaults)}.`;
	if (amounts.length === 0 || amounts.length > 2 || amounts.some((value) => !Number.isFinite(value) || value <= 0)) {
		return { kind: "invalid", message: invalid };
	}
	const cap: SpendCap = { perTaskUsd: amounts[0] ?? defaults.perTaskUsd, perDayUsd: amounts[1] ?? defaults.perDayUsd };
	if (cap.perTaskUsd > cap.perDayUsd) {
		return {
			kind: "invalid",
			message: `The per-task cap of ${formatDollars(cap.perTaskUsd)} is above the daily cap of ${formatDollars(cap.perDayUsd)}. Give the day at least as much.`,
		};
	}
	return { kind: "cap", cap };
}
