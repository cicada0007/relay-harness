/**
 * First-run setup in `relay panel` (D-54): which models are connected, the default model, the Relay account, and the
 * steps a new machine goes through. Every step is measured from what is on disk, never remembered.
 *
 * Sign-ins run here, in the panel's process, and the page follows them. Subscription sign-ins come first, as in the
 * terminal's onboarding; an API key is the last row, never the one offered first (D-64 amends D-54's "subscription
 * only"), and its field is masked. A sign-in or a key is tested with one small request before the page calls it done
 * (PROV-03), and a test that fails leaves it saved and says so.
 */

import { randomBytes } from "node:crypto";
import type { OAuthProviderId, OAuthSelectPrompt } from "@relay/ai";
import { scrubSecrets } from "@relay/ai/oauth";
import { VERSION } from "../config.js";
import {
	anthropicSignInRemovedMessage,
	isAnthropicSubscriptionToken,
	RETIRED_SIGN_INS,
} from "../core/anthropic-subscription.js";
import type { AuthStorage } from "../core/auth-storage.js";
import { CLAUDE_PLAN_NOTICE } from "../core/claude-plan/auth.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, CLAUDE_PLAN_PROVIDER } from "../core/claude-plan/provider.js";
import type { ModelRegistry } from "../core/model-registry.js";
import { describeProviderCheck, type ProviderCheck, type ProviderCheckRunOptions } from "../core/provider-check.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../core/provider-display-names.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import type { DeviceLoginPorts } from "../core/relay-account/device-login.js";
import { describeRelayLogout, logOutOfRelay } from "../core/relay-account/logout.js";
import { isRelayAccountLinked, loadRelayAccount } from "../core/relay-account/store.js";
import type { SettingsManager } from "../core/settings-manager.js";
import {
	API_KEY_ROW,
	FIRST_RUN_API_KEY_PROVIDERS,
	firstRunWelcome,
	getRecommendedModels,
	NEVER_BILLS_FOR_MODELS,
	RECOMMENDED_CONNECT_PROVIDERS,
	SKIP_ROW,
} from "../modes/interactive/onboarding-steps.js";
import { RelaySignInDriver } from "../modes/interactive/relay-sign-in-flow.js";
import type {
	OnboardingStep,
	PanelKeyProvider,
	PanelModel,
	PanelProvider,
	PanelProviderCheck,
	PanelRelaySignOut,
	PanelSetup,
	ProviderSignInView,
	RelaySignInView,
} from "./api-types.js";
import type { PanelState } from "./state.js";

export interface SetupServices {
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settingsManager: SettingsManager;
	state: PanelState;
	/** The account file; tests point it elsewhere. */
	accountPath?: string;
	env?: NodeJS.ProcessEnv;
}

/** What to know about a provider while it is connected through a subscription sign-in. None today. */
const SUBSCRIPTION_NOTICES: Record<string, string> = {};

export async function readSetup(services: SetupServices): Promise<PanelSetup> {
	const providers = listProviders(services);
	const available = services.modelRegistry.getAvailable();
	// Connected means a model can run, whether through a sign-in, a stored key or the environment.
	const connected = new Set(available.map((model) => model.provider as string));
	const defaultProvider = services.settingsManager.getDefaultProvider();
	const defaultModelId = services.settingsManager.getDefaultModel();
	const defaultModel =
		defaultProvider && defaultModelId
			? available.find((model) => model.provider === defaultProvider && model.id === defaultModelId)
			: undefined;
	const account = loadRelayAccount(services.accountPath);
	const relay = {
		signedIn: account !== undefined && isRelayAccountLinked(services.accountPath),
		...(account?.githubLogin ? { githubLogin: account.githubLogin } : {}),
		server: account?.server ?? relayServerOrigin(services.env),
		...(account?.linkedAt ? { since: account.linkedAt } : {}),
	};

	const queues = await services.state.queues();
	const taskCount = queues.reduce((total, queue) => total + Object.values(queue.counts).reduce((a, b) => a + b, 0), 0);
	const ranRun = queues.some((queue) => queue.lastRun !== undefined || queue.run !== undefined);

	const steps: OnboardingStep[] = [
		{
			id: "connect",
			// "Sign in" for providers; "connect" is for repositories (PLAN §9).
			title: "Sign in to a model provider",
			detail:
				"Sign in with a subscription you already have, or use an API key, which bills your platform account. Relay uses it to plan and to write code.",
			done: available.length > 0,
		},
		{
			id: "model",
			title: "Choose the default model",
			detail: defaultModel
				? `${defaultModel.provider}/${defaultModel.id}. Tasks run on it unless routing picks another tier.`
				: "The model new sessions and tasks start on.",
			done: defaultModel !== undefined,
		},
		{
			id: "relay",
			title: "Sign in to Relay",
			detail: relay.signedIn
				? `Signed in${relay.githubLogin ? ` as ${relay.githubLogin}` : ""}. Checks run in fresh sandboxes, and this machine's spend shows on ${relay.server}.`
				: "Free, and asked for once this machine has done $20 of work. Runs each task's checks in a fresh sandbox, and shows your machines and spend on the website. Counts and money only, never code.",
			done: relay.signedIn,
			optional: true,
		},
		{
			id: "repo",
			title: "Add a repository",
			detail:
				queues.length > 0
					? `${queues.length} ${queues.length === 1 ? "repository" : "repositories"}.`
					: "Point Relay at a git repository. It works out how to install, test, lint and build it.",
			done: queues.length > 0,
		},
		{
			id: "task",
			title: "Add the first task",
			detail: "Describe a change, or a whole request for the Decider to split into tasks.",
			done: taskCount > 0,
		},
		{
			id: "run",
			title: "Start a run",
			detail:
				// Not "in the background": on Free the run lives while the panel is open (D-64), which the step says itself.
				"The first task's contract says what it is held to and what comes back. Each task gets its own branch and is checked before it counts.",
			done: ranRun,
		},
	];

	return {
		welcome: { title: firstRunWelcome(VERSION), note: NEVER_BILLS_FOR_MODELS },
		rows: { apiKey: { ...API_KEY_ROW }, skip: { ...SKIP_ROW } },
		steps,
		complete: steps.every((step) => step.done || step.optional),
		providers,
		apiKeyProviders: listKeyProviders(services),
		...(defaultModel ? { defaultModel: `${defaultModel.provider}/${defaultModel.id}` } : {}),
		// Never recommends a model the credential in use cannot run.
		recommendedModels: getRecommendedModels(
			connected,
			services.modelRegistry.getAll().filter((model) => !services.modelRegistry.getUnavailableReason(model)),
		).map(toPanelModel),
		relay,
	};
}

export function listProviders(services: Pick<SetupServices, "authStorage" | "modelRegistry">): PanelProvider[] {
	const { authStorage } = services;
	const recommended = RECOMMENDED_CONNECT_PROVIDERS.map((entry) => entry.id);
	// Model providers only: an MCP integration signed in through the same store is not a way to run a model.
	const withModels = new Set(services.modelRegistry.getAll().map((model) => model.provider as string));
	const oauth = authStorage.getOAuthProviders().map((provider) => provider.id as string);
	// The registry's status, not only the sign-in store's: a provider set up in models.json (its own models, with a key
	// or a key command there) is connected too, and a machine whose only model is one is not "nothing connected".
	const statusOf = (id: string) => services.modelRegistry.getProviderAuthStatus(id);
	const configured = [...withModels].filter((id) => statusOf(id).configured);
	const ids = [...new Set([...recommended, ...oauth, ...authStorage.list(), ...configured])].filter(
		(id) => recommended.includes(id) || withModels.has(id),
	);
	// The registry lists claude-plan models only while that route is on (the default: not RELAY_CLAUDE_PLAN=0, not switched off).
	const claudePlan = withModels.has(CLAUDE_PLAN_PROVIDER);
	if (claudePlan && !ids.includes(CLAUDE_PLAN_PROVIDER)) ids.push(CLAUDE_PLAN_PROVIDER);
	return ids.map((id) => {
		if (id === CLAUDE_PLAN_PROVIDER) return claudePlanProvider(authStorage);
		const status = statusOf(id);
		const stored = authStorage.get(id);
		const via: PanelProvider["via"] = !status.configured
			? undefined
			: status.source === "stored"
				? stored?.type === "oauth"
					? "subscription"
					: "key"
				: status.source === "environment"
					? "environment"
					: "other";
		return {
			id,
			name:
				BUILT_IN_PROVIDER_DISPLAY_NAMES[id] ??
				authStorage.getOAuthProviders().find((provider) => provider.id === id)?.name ??
				services.modelRegistry.getProviderDisplayName(id),
			connected: status.configured,
			...(via ? { via } : {}),
			recommended: recommended.includes(id),
			...(via === "subscription" && SUBSCRIPTION_NOTICES[id] ? { notice: SUBSCRIPTION_NOTICES[id] } : {}),
		};
	});
}

/** The panel's name for the route, as /login and first run name it. */
const CLAUDE_PLAN_PANEL_NAME = "Claude Pro/Max";

/**
 * The Claude plan route as the panel shows it: signed in or not, and the terminal command that signs in, since the
 * panel cannot open Claude's browser sign-in itself.
 */
function claudePlanProvider(authStorage: AuthStorage): PanelProvider {
	const connected = authStorage.get(CLAUDE_PLAN_PROVIDER)?.type === "external";
	return {
		id: CLAUDE_PLAN_PROVIDER,
		name: CLAUDE_PLAN_PANEL_NAME,
		connected,
		...(connected ? { via: "subscription" as const } : {}),
		recommended: false,
		notice: connected
			? `Signed in with your Claude account. ${CLAUDE_PLAN_NOTICE}`
			: `Not signed in. Run ${CLAUDE_PLAN_LOGIN_COMMAND} in a terminal to sign in with your Claude account. ${CLAUDE_PLAN_NOTICE}`,
		signInCommand: CLAUDE_PLAN_LOGIN_COMMAND,
	};
}

/** The API-key row's platforms that this build has models for, in PLAN F1's order. */
export function listKeyProviders(services: Pick<SetupServices, "authStorage" | "modelRegistry">): PanelKeyProvider[] {
	const withModels = new Set(services.modelRegistry.getAll().map((model) => model.provider as string));
	return FIRST_RUN_API_KEY_PROVIDERS.filter((id) => withModels.has(id)).map((id) => ({
		id,
		name: BUILT_IN_PROVIDER_DISPLAY_NAMES[id] ?? id,
		connected: services.authStorage.getAuthStatus(id).configured,
	}));
}

export function setDefaultModel(services: SetupServices, spec: string): string {
	const [provider, ...rest] = spec.split("/");
	const id = rest.join("/");
	const model = services.modelRegistry
		.getAvailable()
		.find((candidate) => candidate.provider === provider && candidate.id === id);
	if (!provider || !id || !model) {
		throw new Error(`${spec} is not a model this machine can use. Connect its provider first.`);
	}
	services.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
	return `${model.provider}/${model.id}`;
}

function toPanelModel(model: ReturnType<ModelRegistry["getAll"]>[number]): PanelModel {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		contextWindow: model.contextWindow,
		costPerMillion: { input: model.cost.input, output: model.cost.output },
	};
}

/** The Relay device sign-in, run in the panel's process and followed by the page. */
export class RelaySignIn {
	private view: RelaySignInView = { phase: "idle" };
	private driver: RelaySignInDriver | undefined;

	constructor(private readonly ports: DeviceLoginPorts = defaultPorts()) {}

	current(): RelaySignInView {
		return { ...this.view };
	}

	start(): RelaySignInView {
		if (this.view.phase === "starting" || this.view.phase === "waiting") {
			return this.current();
		}
		this.driver?.dispose();
		const driver = new RelaySignInDriver({
			ports: this.ports,
			reason: "first-run",
			// The page shows the code and a button that opens the page; it opens nothing by itself.
			openUrl: () => {},
			setState: (state) => {
				if (this.driver !== driver) return;
				switch (state.phase) {
					case "waiting":
						this.view = {
							phase: "waiting",
							userCode: state.userCode,
							verificationUri: state.verificationUri,
							...(state.verificationUriComplete
								? { verificationUriComplete: state.verificationUriComplete }
								: {}),
							secondsRemaining: state.secondsRemaining,
						};
						break;
					case "linked":
						this.view = { phase: "linked", account: state.account };
						break;
					case "failed":
						this.view = { phase: "failed", message: state.message };
						break;
					default:
						// The panel never starts the terminal's email way (it opens the site's page instead).
						this.view = { phase: state.phase === "email" ? "starting" : state.phase };
				}
			},
		});
		this.driver = driver;
		this.view = { phase: "starting" };
		void driver.start();
		return this.current();
	}

	cancel(): RelaySignInView {
		this.driver?.cancel();
		this.view = { phase: "idle" };
		return this.current();
	}

	/**
	 * Signs out the way the terminal does (core/relay-account/logout.ts): the server revokes the token, then the account
	 * goes from this machine whatever it answered. Here because the ports are, so a test's fake server sees the request.
	 */
	async signOut(accountPath?: string): Promise<PanelRelaySignOut> {
		const result = await logOutOfRelay({
			...(accountPath === undefined ? {} : { accountPath }),
			fetch: this.ports.fetch,
		});
		return {
			kind: result.kind,
			revoked: result.kind === "signed-out" && result.revoked,
			message: describeRelayLogout(result),
		};
	}

	dispose(): void {
		this.driver?.dispose();
	}
}

interface ProviderSession {
	view: ProviderSignInView;
	abort: AbortController;
	answer?: (value: string) => void;
	finished: boolean;
	/** When the running test started, for the page's "Testing… 3 s". */
	testingSince?: number;
	/** The model the running test asks, once chosen. */
	testingModel?: string;
}

/** Longer than any provider's key; a paste this long is something else. */
const MAX_KEY_LENGTH = 1024;

/** Runs the one test request for a provider just signed in to (core/provider-check.ts in the panel's process). */
export type ProviderCheckRunner = (
	providerId: string,
	options: ProviderCheckRunOptions,
) => Promise<ProviderCheck | undefined>;

/** Provider subscription sign-ins, one at a time per provider, followed by the page. */
export class ProviderSignIns {
	private readonly sessions = new Map<string, ProviderSession>();

	constructor(
		private readonly authStorage: AuthStorage,
		private readonly onConnected: () => void,
		/** Unset, a sign-in is saved untested, as before the test existed. */
		private readonly check?: ProviderCheckRunner,
		private readonly now: () => number = Date.now,
	) {}

	start(providerId: string): ProviderSignInView {
		if (RETIRED_SIGN_INS.has(providerId)) {
			throw new Error(anthropicSignInRemovedMessage());
		}
		if (providerId === CLAUDE_PLAN_PROVIDER) {
			throw new Error(`Claude Pro/Max signs in from a terminal: run ${CLAUDE_PLAN_LOGIN_COMMAND}.`);
		}
		const provider = this.authStorage.getOAuthProviders().find((candidate) => candidate.id === providerId);
		if (!provider) {
			throw new Error(`${providerId} has no subscription sign-in.`);
		}
		for (const session of this.sessions.values()) {
			if (session.view.provider === providerId && !session.finished) {
				return { ...session.view };
			}
		}
		const id = randomBytes(9).toString("base64url");
		const session: ProviderSession = {
			view: { id, provider: providerId, phase: "starting", acceptsCode: provider.usesCallbackServer === true },
			abort: new AbortController(),
			finished: false,
		};
		this.sessions.set(id, session);
		const ask = (prompt: { message: string; placeholder?: string }): Promise<string> =>
			new Promise<string>((resolve, reject) => {
				session.view = {
					...session.view,
					phase: "prompt",
					prompt: { message: prompt.message, ...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}) },
				};
				session.answer = resolve;
				session.abort.signal.addEventListener("abort", () => reject(new Error("Sign-in cancelled.")), {
					once: true,
				});
			});
		void this.authStorage
			.login(providerId as OAuthProviderId, {
				signal: session.abort.signal,
				onAuth: (info) => {
					session.view = {
						...session.view,
						phase: "open",
						url: info.url,
						...(info.instructions ? { instructions: info.instructions } : {}),
					};
				},
				onPrompt: (prompt) => ask(prompt),
				onProgress: (message) => {
					session.view = { ...session.view, progress: message };
				},
				onManualCodeInput: () =>
					new Promise<string>((resolve, reject) => {
						session.answer = resolve;
						session.abort.signal.addEventListener("abort", () => reject(new Error("Sign-in cancelled.")), {
							once: true,
						});
					}),
				onSelect: (prompt: OAuthSelectPrompt) => Promise.resolve(prompt.options[0]?.id),
			})
			.then(
				() => {
					// The registry must see the new sign-in before the test can resolve it.
					this.onConnected();
					void this.test(session);
				},
				(error: unknown) => {
					session.finished = true;
					session.view = {
						...session.view,
						phase: "failed",
						message: error instanceof Error ? error.message : String(error),
					};
				},
			);
		return { ...session.view };
	}

	current(id: string): ProviderSignInView | undefined {
		const session = this.sessions.get(id);
		if (!session) return undefined;
		if (session.view.phase === "testing" && session.testingSince !== undefined) {
			const seconds = Math.max(0, Math.floor((this.now() - session.testingSince) / 1000));
			return {
				...session.view,
				progress: `Testing${session.testingModel ? ` ${session.testingModel}` : ""}… ${seconds} s`,
			};
		}
		return { ...session.view };
	}

	/**
	 * Test a finished sign-in again, as the page's "Test again" asks after a failure. The sign-in itself is not redone:
	 * what is saved is what gets tested.
	 */
	retest(id: string): ProviderSignInView {
		const session = this.sessions.get(id);
		if (!session) {
			throw new Error("That sign-in has ended. Start it again.");
		}
		if (session.view.phase !== "done" || !this.check) {
			throw new Error("Only a finished sign-in can be tested again.");
		}
		session.abort = new AbortController();
		void this.test(session);
		return this.current(id) ?? { ...session.view };
	}

	/** The one test request after a sign-in; the sign-in stays saved whatever it answers. */
	private async test(session: ProviderSession): Promise<void> {
		const check = this.check;
		if (!check) {
			session.finished = true;
			session.view = { ...session.view, phase: "done" };
			return;
		}
		session.finished = false;
		session.testingSince = this.now();
		session.testingModel = undefined;
		// The sign-in's own progress lines and any earlier test are over; the page shows the test's clock instead.
		const { check: _earlier, progress: _signInProgress, ...rest } = session.view;
		session.view = { ...rest, phase: "testing" };
		let result: ProviderCheck | undefined;
		try {
			result = await check(session.view.provider, {
				signal: session.abort.signal,
				onModel: (modelId) => {
					session.testingModel = modelId;
				},
			});
		} catch {
			// The test never throws by design; if it does, the sign-in still stands, untested.
			result = undefined;
		}
		session.finished = true;
		session.testingSince = undefined;
		session.view = { ...session.view, phase: "done", ...(result ? { check: toPanelCheck(result) } : {}) };
	}

	/**
	 * An API key from the page's masked field (the API-key row, D-64): saved where `/login` saves one, then tested as a
	 * sign-in is. The key goes nowhere else: not into the view, the audit log, or an error.
	 */
	saveKey(providerId: string, key: string): ProviderSignInView {
		if (!FIRST_RUN_API_KEY_PROVIDERS.includes(providerId)) {
			throw new Error(
				`The panel takes a key for ${FIRST_RUN_API_KEY_PROVIDERS.join(", ")}. Use /connect in the terminal for ${providerId}.`,
			);
		}
		const value = key.trim();
		if (!value) {
			throw new Error("Paste the key first.");
		}
		if (/\s/.test(value) || value.length > MAX_KEY_LENGTH) {
			throw new Error("That does not look like one API key. Paste the key alone, with nothing around it.");
		}
		// A Claude subscription token is not an Anthropic API key: refuse it with the fix, before it is saved.
		if (providerId === "anthropic" && isAnthropicSubscriptionToken(value)) {
			throw new Error(anthropicSignInRemovedMessage());
		}
		for (const session of this.sessions.values()) {
			if (session.view.provider === providerId && !session.finished) {
				throw new Error(`A sign-in to ${providerId} is still running. Cancel it first, or let it finish.`);
			}
		}
		const saved = this.authStorage.set(providerId, { type: "api_key", key: value });
		if (!saved.saved) {
			throw new Error(`The key was not saved: ${scrubSecrets(saved.error.message, [value])}`);
		}
		// The registry must see the key before the test can resolve it.
		this.onConnected();
		const id = randomBytes(9).toString("base64url");
		const session: ProviderSession = {
			view: { id, provider: providerId, phase: "testing", acceptsCode: false },
			abort: new AbortController(),
			finished: false,
		};
		this.sessions.set(id, session);
		void this.test(session);
		return this.current(id) ?? { ...session.view };
	}

	/** An answer to the provider's prompt, or the code pasted from its page. */
	answer(id: string, value: string): ProviderSignInView {
		const session = this.sessions.get(id);
		if (!session || session.finished) {
			throw new Error("That sign-in has ended. Start it again.");
		}
		const answer = session.answer;
		if (!answer) {
			throw new Error("The sign-in is not waiting for an answer yet.");
		}
		session.answer = undefined;
		session.view = { ...session.view, phase: "open" };
		delete session.view.prompt;
		answer(value);
		return { ...session.view };
	}

	cancel(id: string): void {
		const session = this.sessions.get(id);
		if (session && !session.finished) {
			session.abort.abort();
		}
	}

	dispose(): void {
		for (const session of this.sessions.values()) {
			session.abort.abort();
		}
	}
}

function toPanelCheck(check: ProviderCheck): PanelProviderCheck {
	return {
		...(check.model ? { model: check.model } : {}),
		outcome: check.outcome,
		latencyMs: check.latencyMs,
		...(check.error ? { error: check.error } : {}),
		checkedAt: check.checkedAt,
		summary: describeProviderCheck(check),
	};
}

function defaultPorts(): DeviceLoginPorts {
	return {
		fetch: globalThis.fetch,
		now: Date.now,
		sleep: (ms, signal) =>
			new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, ms);
				signal?.addEventListener(
					"abort",
					() => {
						clearTimeout(timer);
						resolve();
					},
					{ once: true },
				);
			}),
	};
}
