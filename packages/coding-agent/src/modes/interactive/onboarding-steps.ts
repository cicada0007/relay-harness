import type { Api, KnownProvider, Model } from "@relay/ai";
import { defaultModelPerProvider } from "../../core/model-resolver.js";
import type { AuthSelectorProvider } from "./components/oauth-selector.js";

/**
 * The decisions first-run onboarding walks a user through, in order.
 *
 * Sign-in comes first because identity is what plans and teams attach to, and
 * attaching them after the fact means asking people to authenticate a machine they
 * already set up. It is the one step that is optional: nothing in the agent needs
 * an account today, so it can be skipped and the rest still works.
 *
 * Still absent, deliberately: the mockup also drew a scan for other coding agents
 * to orchestrate. This product does not drive other agents, and a step that cannot
 * do what it says is worse than no step.
 */
export const ONBOARDING_STEPS = ["account", "connect", "choose", "ready"] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingFlowOutcome {
	/** Reached the final step and confirmed it. */
	completed: boolean;
	/** Furthest step reached, so an abort says where the user gave up. */
	lastStep: OnboardingStep;
	/** A provider was signed in to during the flow. */
	providerConnected: boolean;
	/** A Relay account was linked during this flow. */
	accountLinked: boolean;
	/** The sign-in step was offered and declined. */
	accountSkipped: boolean;
}

/**
 * The sign-in options offered first, in display order.
 *
 * A first run should not open on 32 providers. These are the ones a new user is
 * most likely to already have, and every other provider stays one keypress away
 * behind the full list.
 *
 * SUBSCRIPTION SIGN-INS ONLY. The two API-key rows that used to sit here —
 * `anthropic` and `openai` — asked a brand-new user to go and find a secret,
 * paste it into a terminal, and then own the consequences of where it ended up.
 * That is the worst possible first thirty seconds: the one step that can leak
 * something, demanded before anyone has seen the product work. Signing in to an
 * account somebody already has asks for nothing they have to look after.
 *
 * A key is still reachable — the full provider list is one keypress away, and
 * `--api-key` exists for CI, where no browser can complete a sign-in. What
 * changed is that nobody is ASKED for one.
 *
 * amazon-bedrock and google-vertex are deliberately absent: their real setup runs
 * outside this process (`gcloud auth application-default login`, AWS credentials),
 * so offering them here would promise a sign-in this dialog cannot finish.
 */
export const RECOMMENDED_CONNECT_PROVIDERS: ReadonlyArray<{ id: string; authType: "oauth" | "api_key" }> = [
	{ id: "anthropic", authType: "oauth" },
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
