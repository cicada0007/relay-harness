import { getProviders, type OAuthProviderId, type OAuthSelectPrompt } from "@relay/ai";
import { type DeviceCodeEnded, scrubSecrets } from "@relay/ai/oauth";
import type { OverlayHandle, SelectItem, TUI } from "@relay/tui";
import { getAuthPath } from "../../config.js";
import {
	anthropicSignInRemovedMessage,
	isAnthropicSubscriptionToken,
	RETIRED_SIGN_INS,
} from "../../core/anthropic-subscription.js";
import { formatAuthRemoveFailure, formatAuthSaveFailure } from "../../core/auth-storage.js";
import {
	CLAUDE_CODE_LOGOUT_QUESTION,
	CLAUDE_NOT_SIGNED_IN,
	CLAUDE_PLAN_NOTICE,
	type ClaudeInteractiveRunner,
	ClaudePlanAuthError,
	claudePlanConfirmLines,
	claudePlanSignedInLine,
	defaultClaudeInteractiveRunner,
	describeClaudePlanFailure,
	openClaudeSignInPage,
	removeClaudePlanMarker,
	signInToClaudePlan,
	signOutOfClaudeCode,
} from "../../core/claude-plan/auth.js";
import {
	CLAUDE_PLAN_LOGIN_COMMAND,
	CLAUDE_PLAN_LOGIN_LABEL,
	CLAUDE_PLAN_LOGIN_SHORT_LABEL,
	CLAUDE_PLAN_PROVIDER,
	CLAUDE_PLAN_PROVIDER_NAME,
} from "../../core/claude-plan/provider.js";
import { ClaudePlanRuntimeError } from "../../core/claude-plan/runtime.js";
import { claudeSignInBlocker } from "../../core/counts/codes.js";
import { countBlocked } from "../../core/counts/sender.js";
import { getModelCatalogCachePath } from "../../core/model-catalog-cache.js";
import type { ModelRegistry } from "../../core/model-registry.js";
import {
	describeProviderCheck,
	PROVIDER_CHECK_TIMEOUT_MS,
	type ProviderCheck,
	type ProviderCheckRunOptions,
	providerCheckHeadline,
} from "../../core/provider-check.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "../../core/provider-display-names.js";
import { SERPER_CREDENTIAL_ID, SERPER_CREDENTIAL_NAME } from "../../core/websearch-credential.js";
import type { ClipboardTarget } from "../../utils/clipboard.js";
import { describeNoBrowser, type NoBrowser } from "../../utils/headless.js";
import { showFullPaneOverlay } from "./components/centered-overlay.js";
import { ExtensionSelectorComponent } from "./components/extension-selector.js";
import { deviceCodeFrom, LoginDialogComponent } from "./components/login-dialog.js";
import {
	type AuthSelectorCategory,
	type AuthSelectorProvider,
	compareAuthSelectorProviders,
	OAuthSelectorComponent,
	placeListedAfter,
} from "./components/oauth-selector.js";
import { theme } from "./theme/theme.js";

export type AuthenticationResult =
	| {
			status: "success";
			providerId: string;
			providerName: string;
			authType: "oauth" | "api_key" | "external";
			/** "service" credentials (e.g. web search) don't affect model selection. */
			kind?: "provider" | "service";
			/** The test request made right after connecting (PROV-03), when the host runs one and it ran. */
			check?: ProviderCheck;
			/** The line the sign-in ended on, for a screen that covers the status line (first run). */
			message?: string;
	  }
	| { status: "cancelled" }
	| { status: "failed" };

export const BEDROCK_PROVIDER_ID = "amazon-bedrock";

/**
 * Shown under a model provider's API-key prompt. Someone choosing between a subscription and a key should know which
 * bill a key lands on before pasting one.
 */
export const API_KEY_BILLING_NOTE = "Note: this bills your platform account, not a subscription.";

/** Where the API-key path is, in words that hold on every screen that names it. */
const API_KEY_PATH = "/connect, then an API key";

/**
 * Where "use an API key instead" goes after a subscription sign-in fails its test: the platform that sells keys for
 * the same models. A provider missing here (Copilot) has no key of its own, so the list of key providers opens.
 */
const API_KEY_INSTEAD: Readonly<Record<string, string>> = {
	"openai-codex": "openai",
	[CLAUDE_PLAN_PROVIDER]: "anthropic",
};

/**
 * What a device code asks for, said when it expired or was declined (PLAN §8: "show what was requested and why"). The
 * scope is Copilot's own device request (`read:user`), which the sign-in exchanges for a Copilot token.
 */
const DEVICE_CODE_REQUESTS: Readonly<Record<string, string>> = {
	"github-copilot":
		"It asked GitHub to let Relay use your Copilot subscription on this machine. It reads your GitHub profile and nothing else.",
};

/** The name a browser-only subscription goes by where the screen says it has no device code. */
const SUBSCRIPTION_NAMES: Readonly<Record<string, string>> = {
	"openai-codex": "ChatGPT",
};

/**
 * Why no browser, and what the order below means, where no browser can be used. First run says this much: its API-key
 * row is on the same screen.
 */
export function noBrowserLead(reason: NoBrowser): string {
	return `${describeNoBrowser(reason)} Sign-ins with a device code come first.`;
}

/** The `/login` list's subtitle where no browser can be used: the lead, and the way in that works anywhere. */
export function noBrowserSubtitle(reason: NoBrowser): string {
	return `${noBrowserLead(reason)} An API key works anywhere.`;
}

/** What a connection test leaves for the rest of the flow. */
interface ConnectionTest {
	check?: ProviderCheck;
	/** Added to the status line: the timed result, and what became of the credential when the test did not pass. */
	note: string;
	next: "continue" | "replace_key" | "another_provider" | "api_key";
}

/**
 * The removal notice when the Anthropic key in use is a Claude subscription token (`sk-ant-oat…`), which Relay no
 * longer signs in with and Anthropic answers with a 401 as an API key. Undefined for any other model or key.
 */
export async function getAnthropicSubscriptionTokenWarning(
	modelRegistry: ModelRegistry,
	model: { provider: string } | undefined,
): Promise<string | undefined> {
	if (!model || model.provider !== "anthropic") {
		return undefined;
	}
	try {
		const apiKey = await modelRegistry.getApiKeyForProvider(model.provider);
		if (isAnthropicSubscriptionToken(apiKey)) {
			return anthropicSignInRemovedMessage();
		}
	} catch {
		// Ignore auth lookup failures for warning-only checks.
	}
	return undefined;
}

const BUILT_IN_MODEL_PROVIDERS = new Set<string>(getProviders());

export function isApiKeyLoginProvider(
	providerId: string,
	oauthProviderIds: ReadonlySet<string>,
	builtInProviderIds: ReadonlySet<string> = BUILT_IN_MODEL_PROVIDERS,
): boolean {
	if (BUILT_IN_PROVIDER_DISPLAY_NAMES[providerId]) {
		return true;
	}
	if (builtInProviderIds.has(providerId)) {
		return false;
	}
	return !oauthProviderIds.has(providerId);
}

export interface ProviderAuthFlowsHost {
	readonly ui: TUI;
	readonly modelRegistry: ModelRegistry;
	showStatus(message: string): void;
	showError(message: string): void;
	/** Models currently visible to the host; used to detect providers configured via external credentials. */
	getAvailableModels(): Promise<ReadonlyArray<{ provider: string }>>;
	/** Invoked after stored credentials change so the host can refresh dependent UI. */
	onAuthChanged?(): void | Promise<void>;
	/** Invoked after a successful login (e.g. to surface billing warnings). */
	onLoginCompleted?(): void;
	/**
	 * One small request to a model provider just connected, timed and recorded (PROV-03). Only the interactive host
	 * passes it, so nothing unattended spends a request on it; without it a connection is saved untested, as before.
	 */
	checkProvider?(providerId: string, options: ProviderCheckRunOptions): Promise<ProviderCheck | undefined>;
	/**
	 * Set where no browser can be used (SSH, CI, no display) or the person asked for a device code (`/login --device`):
	 * device-code sign-ins come first, nothing opens a browser here, and a browser-only sign-in says it has no device code
	 * and offers an API key first (PROV-06).
	 */
	readonly noBrowser?: NoBrowser;
	/**
	 * Puts a device code on the clipboard, and says where it went; undefined when it did not (a script, CI, no clipboard).
	 * Only the interactive host passes it, and a test passes a stand-in: nothing here touches a clipboard of its own.
	 */
	copyDeviceCode?(code: string): Promise<ClipboardTarget | undefined>;
	/** What the Claude plan sign-in needs from a host with a terminal (used while the route is on). */
	readonly claudePlan?: ClaudePlanAuthHost;
	/**
	 * Right after a Claude Pro/Max sign-in, with no question: moves saved anthropic/<id> picks and a missing or
	 * unrunnable model (the default and the open session) to the plan. Returns the model now used when it changed, by
	 * name ("Claude Sonnet 5.5"), and the one summary line of moved picks.
	 */
	adoptClaudePlan?(): Promise<{ using?: string; moved?: string }>;
}

/** The Claude plan sign-in's needs: where Relay keeps its files, two settings, and the terminal itself. */
export interface ClaudePlanAuthHost {
	readonly agentDir: string;
	/** The `claude.executable` setting. */
	executableOverride(): string | undefined;
	/** The `npmCommand` setting, for the runtime install. */
	npmCommand(): readonly string[] | undefined;
	/** Runs `run` with the TUI stopped and the terminal handed over, then restores the TUI. */
	runInTerminal<T>(run: () => Promise<T>): Promise<T>;
	/** Defaults to process.env. */
	readonly env?: NodeJS.ProcessEnv;
	/** Test seams. */
	readonly signIn?: typeof signInToClaudePlan;
	readonly signOut?: typeof signOutOfClaudeCode;
	readonly openSignInPage?: typeof openClaudeSignInPage;
}

export interface ProviderLoginOptions {
	authType?: "oauth" | "api_key";
	initialCategory?: AuthSelectorCategory;
	/** Model providers only: no MCP connections or service keys, and so no tab bar. */
	modelProvidersOnly?: boolean;
	title?: string;
	subtitle?: string;
}

/** Shared auth dialogs: host-specific refresh and billing effects remain outside the flow. */
export class ProviderAuthFlows {
	constructor(private readonly host: ProviderAuthFlowsHost) {}

	/**
	 * Run the OAuth login flow for an MCP integration server.
	 *
	 * The provider must already be registered (the McpManager does this as
	 * `mcp:<server>`). On success the credentials land in auth.json and the
	 * caller should reload resources so the integration's skill enables.
	 */
	runMcpLogin(server: string, label?: string): Promise<AuthenticationResult> {
		const providerId = `mcp:${server}`;
		const provider = this.host.modelRegistry.authStorage.getOAuthProviders().find((p) => p.id === providerId);
		if (!provider) {
			this.host.showError(`Unknown MCP integration: ${server}`);
			return Promise.resolve({ status: "failed" });
		}
		return this.showLoginDialog(providerId, label ?? provider.name, "service");
	}

	runLogin(options: ProviderLoginOptions = {}): Promise<AuthenticationResult> {
		const { authType, initialCategory, modelProvidersOnly, title, subtitle } = options;
		const providerOptions = this.getLoginProviderOptions(authType).filter(
			(option) => !modelProvidersOnly || (option.category ?? "provider") === "provider",
		);
		if (providerOptions.length === 0) {
			this.host.showStatus(
				authType === "oauth"
					? "No subscription providers available."
					: authType === "api_key"
						? "No API key providers available."
						: "No providers available.",
			);
			return Promise.resolve({ status: "failed" });
		}

		return new Promise((resolve) => {
			let handle: OverlayHandle | undefined;
			const close = () => {
				handle?.hide();
				this.host.ui.requestRender();
			};
			const selector = new OAuthSelectorComponent(
				"login",
				this.host.modelRegistry.authStorage,
				providerOptions,
				async (providerOption: AuthSelectorProvider) => {
					close();
					resolve(await this.loginProvider(providerOption));
				},
				() => {
					close();
					resolve({ status: "cancelled" });
				},
				(providerId) => this.host.modelRegistry.getProviderAuthStatus(providerId),
				{
					getRows: () => this.host.ui.terminal.rows,
					initialCategory,
					...(title === undefined ? {} : { title }),
					...(subtitle === undefined
						? this.host.noBrowser
							? { subtitle: noBrowserSubtitle(this.host.noBrowser) }
							: {}
						: { subtitle }),
					preferDeviceCode: this.host.noBrowser !== undefined,
				},
			);
			handle = showFullPaneOverlay(this.host.ui, selector, 78);
		});
	}

	loginProvider(providerOption: AuthSelectorProvider): Promise<AuthenticationResult> {
		const kind = providerOption.category === "service" ? "service" : "provider";
		if (providerOption.authType === "oauth" && RETIRED_SIGN_INS.has(providerOption.id)) {
			this.host.showError(anthropicSignInRemovedMessage());
			return Promise.resolve({ status: "failed" });
		}
		if (providerOption.authType === "external" && providerOption.id === CLAUDE_PLAN_PROVIDER) {
			return this.signInToClaudePlan();
		}
		if (providerOption.authType === "oauth") {
			return this.showLoginDialog(providerOption.id, providerOption.name, kind);
		}
		if (providerOption.id === BEDROCK_PROVIDER_ID) {
			return this.showBedrockSetupDialog(providerOption.id, providerOption.name);
		}
		return this.showApiKeyLoginDialog(providerOption.id, providerOption.name, kind);
	}

	runLogout(): Promise<string | null> {
		const providerOptions = this.getLogoutProviderOptions();
		if (providerOptions.length === 0) {
			this.host.showStatus(
				"No stored credentials to remove. /logout only removes credentials saved by /connect; environment variables and models.json config are unchanged.",
			);
			return Promise.resolve(null);
		}

		return new Promise((resolve) => {
			let handle: OverlayHandle | undefined;
			const close = () => {
				handle?.hide();
				this.host.ui.requestRender();
			};
			const selector = new OAuthSelectorComponent(
				"logout",
				this.host.modelRegistry.authStorage,
				providerOptions,
				async (providerOption: AuthSelectorProvider) => {
					close();

					try {
						const removed = this.host.modelRegistry.authStorage.logout(providerOption.id);
						// Said after the status line, which would replace it otherwise.
						const reportRemoveFailure = () => {
							if (!removed.saved) this.host.showError(formatAuthRemoveFailure(removed.error));
						};
						this.host.modelRegistry.refresh();
						await this.host.onAuthChanged?.();
						if (providerOption.authType === "external" && providerOption.id === CLAUDE_PLAN_PROVIDER) {
							await this.afterClaudePlanLogout();
							reportRemoveFailure();
							resolve(providerOption.id);
							return;
						}
						const message =
							providerOption.authType === "oauth"
								? `Logged out of ${providerOption.name}`
								: `Removed stored API key for ${providerOption.name}. Environment variables and models.json config are unchanged.`;
						this.host.showStatus(message);
						reportRemoveFailure();
						resolve(providerOption.id);
					} catch (error: unknown) {
						this.host.showError(`Logout failed: ${error instanceof Error ? error.message : String(error)}`);
						resolve(null);
					}
				},
				() => {
					close();
					resolve(null);
				},
				undefined,
				{ getRows: () => this.host.ui.terminal.rows },
			);
			handle = showFullPaneOverlay(this.host.ui, selector, 78);
		});
	}

	getLoginProviderOptions(authType?: "oauth" | "api_key"): AuthSelectorProvider[] {
		const authStorage = this.host.modelRegistry.authStorage;
		const oauthProviders = authStorage.getOAuthProviders();
		const oauthProviderIds = new Set(oauthProviders.map((provider) => provider.id));
		// The removed Claude sign-in is never offered, even if an extension registers one; its API key still is.
		const options: AuthSelectorProvider[] = oauthProviders
			.filter((provider) => !RETIRED_SIGN_INS.has(provider.id))
			.map((provider) => ({
				id: provider.id,
				name: provider.name,
				authType: "oauth",
				signIn: provider.usesDeviceCode ? "device-code" : "browser",
				// MCP integrations (mcp:<server>) are services, not model providers.
				...(provider.id.startsWith("mcp:") ? { category: "service" as const } : {}),
			}));

		const modelProviders = new Set(this.host.modelRegistry.getAll().map((model) => model.provider));
		for (const providerId of modelProviders) {
			if (providerId === CLAUDE_PLAN_PROVIDER) {
				// The registry lists claude-plan models only while the route is on (the default: not RELAY_CLAUDE_PLAN=0, not switched off).
				options.push({
					id: CLAUDE_PLAN_PROVIDER,
					name: CLAUDE_PLAN_LOGIN_LABEL,
					shortName: CLAUDE_PLAN_LOGIN_SHORT_LABEL,
					authType: "external",
					signIn: "browser",
					listedAfter: { id: "anthropic", authType: "api_key" },
				});
				continue;
			}
			if (!isApiKeyLoginProvider(providerId, oauthProviderIds)) {
				continue;
			}
			options.push({
				id: providerId,
				name: this.host.modelRegistry.getProviderDisplayName(providerId),
				authType: "api_key",
			});
		}

		// Serper is a skill credential, not a model provider, so add it manually.
		options.push({
			id: SERPER_CREDENTIAL_ID,
			name: SERPER_CREDENTIAL_NAME,
			authType: "api_key",
			category: "service",
		});

		// A sign-in another program owns is a subscription too.
		const filteredOptions = authType
			? options.filter((option) =>
					authType === "oauth" ? option.authType !== "api_key" : option.authType === authType,
				)
			: options;
		return placeListedAfter(filteredOptions.sort(compareAuthSelectorProviders));
	}

	private getLogoutProviderOptions(): AuthSelectorProvider[] {
		const authStorage = this.host.modelRegistry.authStorage;
		const options: AuthSelectorProvider[] = [];

		const oauthProvidersById = new Map(authStorage.getOAuthProviders().map((p) => [p.id, p]));
		for (const providerId of authStorage.list()) {
			const credential = authStorage.get(providerId);
			if (!credential) {
				continue;
			}
			const isSerper = providerId === SERPER_CREDENTIAL_ID;
			const isMcp = providerId.startsWith("mcp:");
			const name = isSerper
				? SERPER_CREDENTIAL_NAME
				: isMcp
					? (oauthProvidersById.get(providerId)?.name ?? providerId.slice("mcp:".length))
					: this.host.modelRegistry.getProviderDisplayName(providerId);
			options.push({
				id: providerId,
				name,
				authType: credential.type,
				category: isSerper || isMcp ? "service" : "provider",
			});
		}

		return options.sort((a, b) => a.name.localeCompare(b.name));
	}

	private async completeProviderAuthentication(
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key" | "external",
		options: { statusSuffix?: string; kind?: "provider" | "service"; check?: ProviderCheck } = {},
	): Promise<AuthenticationResult> {
		const { statusSuffix, kind = "provider", check } = options;
		this.host.modelRegistry.refresh();

		const actionLabel =
			authType === "oauth"
				? `Signed in to ${providerName}. Credentials saved to ${getAuthPath()}`
				: authType === "external"
					? `Connected ${providerName}; ${getAuthPath()} only notes it`
					: `Saved API key for ${providerName}. Credentials saved to ${getAuthPath()}`;
		await this.host.onAuthChanged?.();
		this.host.showStatus(`${actionLabel}${statusSuffix ? `. ${statusSuffix}` : ""}`);
		this.host.onLoginCompleted?.();
		return {
			status: "success",
			providerId,
			providerName,
			authType,
			kind,
			...(check ? { check } : {}),
		};
	}

	/**
	 * The connection is saved; say so, with its test, then go where the person asked when the test did not pass.
	 * Choosing another provider or a key never removes what was saved: the status line says it is still there.
	 */
	/** A sign-in that works now but was not written to auth.json: said once, after the connection line. */
	private reportSaveFailure(error: Error | undefined, secrets: string[] = []): void {
		if (!error) return;
		this.host.showError(formatAuthSaveFailure(new Error(scrubSecrets(error.message, secrets))));
	}

	private async finishConnection(
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key" | "external",
		kind: "provider" | "service",
		test: ConnectionTest | undefined,
	): Promise<AuthenticationResult> {
		const result = await this.completeProviderAuthentication(providerId, providerName, authType, {
			kind,
			...(test ? { statusSuffix: test.note } : {}),
			...(test?.check ? { check: test.check } : {}),
		});
		if (test?.next === "another_provider") {
			return this.runLogin();
		}
		if (test?.next === "api_key") {
			return this.useApiKeyInstead(providerId);
		}
		return result;
	}

	/**
	 * The API-key path offered where a subscription sign-in failed or its test did not pass: the key entry for the
	 * platform selling the same models, or the list of key providers when there is none (Copilot).
	 */
	private useApiKeyInstead(providerId: string): Promise<AuthenticationResult> {
		const keyProvider = API_KEY_INSTEAD[providerId];
		const option = keyProvider
			? this.getLoginProviderOptions("api_key").find(
					(candidate) => candidate.id === keyProvider && (candidate.category ?? "provider") === "provider",
				)
			: undefined;
		return option ? this.loginProvider(option) : this.runLogin({ authType: "api_key", modelProvidersOnly: true });
	}

	/**
	 * Test a model provider just connected, on the dialog that connected it (PROV-03). While the one request is out the
	 * dialog counts the seconds; a pass closes it with the timed line. A failure or a timeout keeps the person here with
	 * the provider's words, scrubbed, and four ways on: try again, another key or an API key, another provider, or keep
	 * it and continue. Nothing here removes the credential.
	 */
	private async testConnection(
		dialog: LoginDialogComponent,
		providerId: string,
		providerName: string,
		authType: "oauth" | "api_key" | "external",
	): Promise<ConnectionTest | undefined> {
		const checkProvider = this.host.checkProvider;
		if (!checkProvider) return undefined;
		// The registry must see the credential just saved before it can resolve it for the request.
		this.host.modelRegistry.refresh();
		const credential = authType === "api_key" ? "key" : "sign-in";
		for (;;) {
			const clock = dialog.showConnectionTest(providerName, PROVIDER_CHECK_TIMEOUT_MS);
			let check: ProviderCheck | undefined;
			let problem: string | undefined;
			try {
				check = await checkProvider(providerId, {
					signal: dialog.signal,
					onModel: (modelId) => clock.setModel(modelId),
				});
			} catch (error: unknown) {
				problem = scrubSecrets(error instanceof Error ? error.message : String(error));
			} finally {
				clock.stop();
			}
			if (dialog.signal.aborted) {
				return { note: "Not tested: the test was skipped", next: "continue" };
			}
			if (!check) {
				return {
					note: problem ? `Not tested: ${problem}` : `Not tested: no ${providerName} model to ask`,
					next: "continue",
				};
			}
			if (check.outcome === "ok") {
				return { check, note: providerCheckHeadline(check), next: "continue" };
			}
			// D-72: signed in, and the test request the person is now looking at did not pass.
			countBlocked("PROVIDER_CHECK_FAILED");

			const kept = `The ${providerName} ${credential} is still saved; nothing was removed.`;
			const lines = [
				theme.fg("error", providerCheckHeadline(check)),
				...(check.error ? [theme.fg("text", `${providerName} said: ${check.error}`)] : []),
				...(check.outcome === "timeout"
					? [theme.fg("muted", `${providerName} may be slow or out of reach from here.`)]
					: []),
				theme.fg("muted", kept),
			];
			// A provider whose key lives where its sign-in does: pasting a key replaces the sign-in.
			const keyReplaces = API_KEY_INSTEAD[providerId] === providerId;
			const choices: SelectItem[] = [
				{ value: "retry", label: "Try again", description: "send the test request once more" },
				authType === "api_key"
					? { value: "replace_key", label: "Paste a different key", description: "replaces this key" }
					: {
							value: "api_key",
							label: "Use an API key instead",
							// The key prompt that follows carries the billing note; this line only says what happens to the sign-in.
							description: keyReplaces ? "replaces this sign-in" : "keeps this sign-in",
						},
				{ value: "another_provider", label: "Choose another provider", description: `keeps this ${credential}` },
				{ value: "skip", label: "Keep it and continue", description: "fix it later with /connect" },
			];
			const choice = await dialog.showConnectionTestFailed(lines, choices, "skip");
			if (choice === "retry") continue;
			const failure = describeProviderCheck(check);
			if (choice === "replace_key") {
				return { check, note: failure, next: "replace_key" };
			}
			if (choice === "api_key") {
				return { check, note: failure, next: "api_key" };
			}
			if (choice === "another_provider") {
				return {
					check,
					note: `${failure}. The ${credential} is still saved; /logout removes it`,
					next: "another_provider",
				};
			}
			return {
				check,
				note: `${failure}. The ${credential} is still saved: /connect replaces it, /logout removes it`,
				next: "continue",
			};
		}
	}

	private async completeExternalProviderSetup(
		providerId: string,
		providerName: string,
	): Promise<AuthenticationResult> {
		this.host.modelRegistry.refresh();
		await this.host.onAuthChanged?.();
		this.host.showStatus(`${providerName} uses external credentials. Select a model after configuring them.`);
		return {
			status: "success",
			providerId,
			providerName,
			authType: "api_key",
		};
	}

	private async hasAvailableProviderModels(providerId: string): Promise<boolean> {
		const models = await this.host.getAvailableModels();
		return models.some((model) => model.provider === providerId);
	}

	private async showBedrockSetupDialog(providerId: string, providerName: string): Promise<AuthenticationResult> {
		const dialog = new LoginDialogComponent(this.host.ui, providerId, () => {}, providerName, "Amazon Bedrock setup");
		const handle = showFullPaneOverlay(this.host.ui, dialog, 88);
		const closeDialog = () => {
			handle.hide();
			this.host.ui.requestRender();
		};

		try {
			await dialog.showContinueInfo([
				theme.fg("text", "Amazon Bedrock uses AWS credentials instead of a single API key."),
				theme.fg("text", "Set up an AWS profile, access keys, a bearer token or a role the way the AWS CLI does,"),
				theme.fg("text", "then press Enter and Relay looks for them."),
			]);
			closeDialog();
			if (!(await this.hasAvailableProviderModels(providerId))) {
				this.host.showStatus(`${providerName} credentials were not detected. Configure them, then reopen /model.`);
				return { status: "cancelled" };
			}
			return await this.completeExternalProviderSetup(providerId, providerName);
		} catch (error: unknown) {
			closeDialog();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.host.showError(`Failed to set up ${providerName}: ${errorMsg}`);
				return { status: "failed" };
			}
			return { status: "cancelled" };
		}
	}

	private async showApiKeyLoginDialog(
		providerId: string,
		providerName: string,
		kind: "provider" | "service" = "provider",
	): Promise<AuthenticationResult> {
		const dialog = new LoginDialogComponent(this.host.ui, providerId, (_success, _message) => {}, providerName);

		const handle = showFullPaneOverlay(this.host.ui, dialog, 88);

		const closeDialog = () => {
			handle.hide();
			this.host.ui.requestRender();
		};

		try {
			// Masked, so a key does not sit on screen for a screen share or a recording. The billing note is for model
			// providers only: a service key such as web search has no subscription to confuse it with.
			const askForKey = async (): Promise<string> =>
				(
					await dialog.showPrompt("Enter API key:", undefined, {
						masked: true,
						...(kind === "provider" ? { note: API_KEY_BILLING_NOTE } : {}),
					})
				).trim();
			let apiKey = await askForKey();
			if (!apiKey) {
				throw new Error("API key cannot be empty.");
			}
			// A Claude subscription token is not an Anthropic API key: refuse it with the fix, before it is saved.
			if (providerId === "anthropic" && isAnthropicSubscriptionToken(apiKey)) {
				throw new Error(anthropicSignInRemovedMessage());
			}

			for (;;) {
				const saved = this.host.modelRegistry.authStorage.set(providerId, { type: "api_key", key: apiKey });
				const saveFailure = saved.saved ? undefined : saved.error;
				const test =
					kind === "provider" ? await this.testConnection(dialog, providerId, providerName, "api_key") : undefined;
				if (test?.next === "replace_key") {
					// Esc here backs out of the new key, not out of the one already saved: it must not read as a
					// cancelled sign-in that says nothing about the key left behind.
					const replacement = await askForKey().catch((error: unknown) => {
						if (error instanceof Error && error.message === "Login cancelled") return "";
						throw error;
					});
					if (replacement) {
						apiKey = replacement;
						continue;
					}
					// An empty answer keeps the key already saved, and the line below says it did not pass.
					closeDialog();
					const kept = await this.finishConnection(providerId, providerName, "api_key", kind, {
						...test,
						note: `${test.note}. The key is still saved: /connect replaces it, /logout removes it`,
						next: "continue",
					});
					this.reportSaveFailure(saveFailure, [apiKey]);
					return kept;
				}
				closeDialog();
				const connected = await this.finishConnection(providerId, providerName, "api_key", kind, test);
				this.reportSaveFailure(saveFailure, [apiKey]);
				return connected;
			}
		} catch (error: unknown) {
			closeDialog();
			const errorMsg = error instanceof Error ? error.message : String(error);
			if (errorMsg !== "Login cancelled") {
				this.host.showError(`Failed to save API key for ${providerName}: ${errorMsg}`);
				return { status: "failed" };
			}
			return { status: "cancelled" };
		}
	}

	private showOAuthLoginSelect(dialogHandle: OverlayHandle, prompt: OAuthSelectPrompt): Promise<string | undefined> {
		return new Promise((resolve) => {
			dialogHandle.setHidden(true);
			let selectorHandle: OverlayHandle | undefined;
			const restoreDialog = () => {
				selectorHandle?.hide();
				dialogHandle.setHidden(false);
				dialogHandle.focus();
				this.host.ui.requestRender();
			};
			const labels = prompt.options.map((option) => option.label);
			const selector = new ExtensionSelectorComponent(
				prompt.message,
				labels,
				(optionLabel) => {
					restoreDialog();
					resolve(prompt.options.find((option) => option.label === optionLabel)?.id);
				},
				() => {
					restoreDialog();
					resolve(undefined);
				},
				{ getRows: () => this.host.ui.terminal.rows },
			);
			selectorHandle = showFullPaneOverlay(this.host.ui, selector, 76);
		});
	}

	private async showLoginDialog(
		providerId: string,
		providerName: string,
		kind: "provider" | "service" = "provider",
		noticeShown = false,
	): Promise<AuthenticationResult> {
		const providerInfo = this.host.modelRegistry.authStorage
			.getOAuthProviders()
			.find((provider) => provider.id === providerId);

		const usesCallbackServer = providerInfo?.usesCallbackServer ?? false;
		const noBrowser = this.host.noBrowser;

		const dialog = new LoginDialogComponent(
			this.host.ui,
			providerId,
			(_success, _message) => {},
			providerName,
			undefined,
			{
				openBrowser: noBrowser === undefined,
			},
		);

		const dialogHandle = showFullPaneOverlay(this.host.ui, dialog, {
			maxContentWidth: 88,
			suspendFullscreenMouse: true,
		});

		let manualCodeResolve: ((code: string) => void) | undefined;
		let manualCodeReject: ((err: Error) => void) | undefined;
		const manualCodePromise = new Promise<string>((resolve, reject) => {
			manualCodeResolve = resolve;
			manualCodeReject = reject;
		});

		const closeDialog = () => {
			dialogHandle.hide();
			this.host.ui.requestRender();
		};
		let signedIn = false;
		// The device code on screen, for the words when it expires or is declined.
		let shownCode: string | undefined;

		try {
			if (kind === "provider" && !noticeShown) {
				/* NO DEVICE CODE, SAID BEFORE ANYTHING STARTS (PROV-06). Where no browser can be used, a sign-in that
				   only works through one says so and offers the API key first. The sign-in itself is untouched:
				   choosing the link runs it exactly as it runs everywhere else, with nothing opened here. */
				if (noBrowser && usesCallbackServer) {
					const choice = await this.browserOnlySignIn(dialog, providerId, providerName, noBrowser);
					if (choice !== "link") {
						closeDialog();
						if (choice === "api_key") return this.useApiKeyInstead(providerId);
						if (choice === "another_provider") return this.runLogin();
						return { status: "cancelled" };
					}
				}
				noticeShown = true;
			}
			const saved = await this.host.modelRegistry.authStorage.login(providerId as OAuthProviderId, {
				onAuth: (info: { url: string; instructions?: string }) => {
					dialog.showAuth(info.url, info.instructions);
					// A device code goes on the clipboard as it appears (LOGIN_BUILD §3.2), and the line under it says so.
					const code = deviceCodeFrom(info.instructions);
					shownCode = code;
					if (code && this.host.copyDeviceCode) {
						void this.host
							.copyDeviceCode(code)
							.then((target) => {
								if (target) dialog.noteCodeCopied(code, target);
							})
							.catch(() => {});
					}

					if (usesCallbackServer) {
						dialog
							.showManualInput("Paste redirect URL below, or complete login in browser:")
							.then((value) => {
								if (value && manualCodeResolve) {
									manualCodeResolve(value);
									manualCodeResolve = undefined;
								}
							})
							.catch(() => {
								if (manualCodeReject) {
									manualCodeReject(new Error("Login cancelled"));
									manualCodeReject = undefined;
								}
							});
					} else if (providerInfo?.usesDeviceCode) {
						dialog.showWaiting("Waiting for the code to be entered and approved…");
					}
				},

				onPrompt: async (prompt: { message: string; placeholder?: string }) => {
					return dialog.showPrompt(prompt.message, prompt.placeholder);
				},

				onProgress: (message: string) => {
					dialog.showProgress(message);
				},

				onSelect: (prompt: OAuthSelectPrompt) => this.showOAuthLoginSelect(dialogHandle, prompt),

				// One key for a new code when this one expired or was declined; the sign-in asks nothing again.
				onDeviceCodeEnded: (ended: DeviceCodeEnded) =>
					dialog.showDeviceCodeEnded(this.deviceCodeEndedLines(providerId, providerName, shownCode, ended)),

				onManualCodeInput: () => manualCodePromise,

				signal: dialog.signal,
			});
			signedIn = true;

			const test =
				kind === "provider" ? await this.testConnection(dialog, providerId, providerName, "oauth") : undefined;
			closeDialog();
			const connected = await this.finishConnection(providerId, providerName, "oauth", kind, test);
			this.reportSaveFailure(saved.saved ? undefined : saved.error);
			return connected;
		} catch (error: unknown) {
			const errorMsg = scrubSecrets(error instanceof Error ? error.message : String(error));
			if (errorMsg === "Login cancelled" || dialog.signal.aborted) {
				closeDialog();
				return { status: "cancelled" };
			}
			// D-72: the ChatGPT plan's sign-in, or an app's, did not finish. Other providers are counted by first run.
			if (providerId === "openai-codex" && !signedIn) countBlocked("CHATGPT_SIGNIN_FAILED");
			else if (providerId.startsWith("mcp:")) countBlocked("MCP_SIGNIN_FAILED");
			// The failure screen is for a sign-in that did not finish. After it finished, the dialog may be gone already.
			if (kind !== "provider" || signedIn) {
				closeDialog();
				this.host.showError(`Could not sign in to ${providerName}: ${errorMsg}`);
				return { status: "failed" };
			}
			const next = await this.signInFailed(dialog, providerName, errorMsg);
			closeDialog();
			switch (next) {
				case "retry":
					return this.showLoginDialog(providerId, providerName, kind, noticeShown);
				case "api_key":
					return this.useApiKeyInstead(providerId);
				case "another_provider":
					return this.runLogin();
				default:
					this.host.showError(
						`Could not sign in to ${providerName}: ${errorMsg.replace(/\.$/, "")}. An API key works instead: ${API_KEY_PATH}.`,
					);
					return { status: "failed" };
			}
		}
	}

	/**
	 * Where no browser can be used, a sign-in that needs one (ChatGPT) says it has no device code, and offers what
	 * works without a browser first: an API key. Its link still works from another device, pasting back where the browser
	 * ends up, so that stays a choice. Resolves "api_key", "link", "another_provider" or, on Esc, "close".
	 */
	private browserOnlySignIn(
		dialog: LoginDialogComponent,
		providerId: string,
		providerName: string,
		noBrowser: NoBrowser,
	): Promise<string> {
		const name = SUBSCRIPTION_NAMES[providerId] ?? providerName;
		return dialog.showConnectionTestFailed(
			[
				theme.bold(theme.fg("text", `${name} has no device-code sign-in`)),
				theme.fg("text", `${describeNoBrowser(noBrowser)} ${name} signs in only through a browser.`),
				theme.fg("text", "An API key works without a browser. It bills your platform account, not a subscription."),
				theme.fg(
					"muted",
					"The sign-in link still works from another device: open it there, then paste back the address the browser ends on.",
				),
			],
			[
				{ value: "api_key", label: "Use an API key", description: "bills your platform account" },
				{ value: "link", label: "Sign in with a link", description: "open it on another device" },
				{ value: "another_provider", label: "Choose another provider", description: "back to the list" },
			],
			"close",
			"close",
		);
	}

	/**
	 * The Claude Pro/Max sign-in (on unless RELAY_CLAUDE_PLAN=0), in one step and with no question: Claude is downloaded
	 * the first time (one line, then a tick), Claude's own login on this computer is used when it is a Claude account,
	 * and with none the TUI hands the terminal to Claude's browser sign-in. A check with the binary, environment and
	 * folder chat uses follows (no model call), then the model switch (host.adoptClaudePlan), said in one line: "Signed
	 * in with your Claude Max plan. Using Claude Sonnet 5.5." If the check finds Claude signed out, the one fix is offered:
	 * Enter opens the sign-in page.
	 */
	connectClaudePlan(): Promise<AuthenticationResult> {
		return this.signInToClaudePlan();
	}

	/** The start-up switch's yes (interactive-mode): the same one-step sign-in. */
	connectClaudePlanConfirmed(): Promise<AuthenticationResult> {
		return this.signInToClaudePlan();
	}

	private async signInToClaudePlan(): Promise<AuthenticationResult> {
		const claudePlan = this.host.claudePlan;
		const name = CLAUDE_PLAN_PROVIDER_NAME;
		const title = "Claude Pro/Max";
		if (!claudePlan) {
			countBlocked("CLAUDE_SIGNIN_NO_TERMINAL");
			this.host.showError(`Signing in with your Claude account needs a terminal: run ${CLAUDE_PLAN_LOGIN_COMMAND}.`);
			return { status: "failed" };
		}
		const dialog = new LoginDialogComponent(this.host.ui, CLAUDE_PLAN_PROVIDER, () => {}, title, `${title} sign-in`);
		const handle = showFullPaneOverlay(this.host.ui, dialog, 88);
		const closeDialog = () => {
			handle.hide();
			this.host.ui.requestRender();
		};
		const progress = (message: string) => dialog.showProgress(message, "Signing in with your Claude account");
		// Claude's own browser sign-in gets the whole terminal; the dialog comes back after it.
		const runLogin: ClaudeInteractiveRunner = (binary, args, options) => {
			handle.setHidden(true);
			return claudePlan
				.runInTerminal(() => defaultClaudeInteractiveRunner(binary, args, options))
				.finally(() => {
					handle.setHidden(false);
					handle.focus();
					this.host.ui.requestRender();
				});
		};
		const where = {
			agentDir: claudePlan.agentDir,
			...(claudePlan.env ? { env: claudePlan.env } : {}),
			executableOverride: claudePlan.executableOverride(),
		};
		try {
			progress(CLAUDE_PLAN_NOTICE);
			const result = await (claudePlan.signIn ?? signInToClaudePlan)({
				authStorage: this.host.modelRegistry.authStorage,
				...where,
				catalogPath: getModelCatalogCachePath(claudePlan.agentDir),
				npmCommand: claudePlan.npmCommand(),
				signal: dialog.signal,
				runLogin,
				progress,
				// Nothing is downloaded and no browser opens before the person says so (first-run fixes, 30 Oct 2026).
				confirm: (request) =>
					dialog.showContinueInfo(claudePlanConfirmLines(request)).then(
						() => {
							progress(CLAUDE_PLAN_NOTICE);
							return true;
						},
						() => false,
					),
			});
			const check = await this.checkClaudePlan(dialog, progress, () =>
				(claudePlan.openSignInPage ?? openClaudeSignInPage)({ ...where, runLogin }),
			);
			if (check === "not_now") {
				closeDialog();
				// Claude is signed out after all: nothing would run, so nothing stays noted as signed in.
				const removed = removeClaudePlanMarker(this.host.modelRegistry.authStorage);
				this.host.modelRegistry.refresh();
				await this.host.onAuthChanged?.();
				this.host.showError(
					`${CLAUDE_NOT_SIGNED_IN} /connect, then Claude Pro/Max, opens the sign-in page.${removed.saved ? "" : ` ${formatAuthRemoveFailure(removed.error)}`}`,
				);
				return { status: "failed" };
			}
			closeDialog();
			this.host.modelRegistry.refresh();
			await this.host.onAuthChanged?.();
			const adopted = (await this.host.adoptClaudePlan?.().catch(() => undefined)) ?? {};
			const message = `${claudePlanSignedInLine(result.status.subscriptionType)}${adopted.using ? ` Using ${adopted.using}.` : ""}`;
			// One status entry: a second showStatus right after would replace the first line.
			this.host.showStatus(adopted.moved ? `${message}\n${adopted.moved}` : message);
			this.reportSaveFailure(result.saveFailure);
			this.host.onLoginCompleted?.();
			return {
				status: "success",
				providerId: CLAUDE_PLAN_PROVIDER,
				providerName: name,
				authType: "external",
				kind: "provider",
				...(check ? { check } : {}),
				message,
			};
		} catch (error: unknown) {
			if (dialog.signal.aborted) {
				closeDialog();
				return { status: "cancelled" };
			}
			// Esc at the question before the download or the browser: put off, not failed.
			if (error instanceof ClaudePlanRuntimeError && error.code === "consent_refused") {
				closeDialog();
				return { status: "cancelled" };
			}
			const errorMsg = scrubSecrets(describeClaudePlanFailure(error));
			if (errorMsg === "Login cancelled") {
				closeDialog();
				return { status: "cancelled" };
			}
			const code = error instanceof ClaudePlanAuthError ? error.code : undefined;
			countBlocked(claudeSignInBlocker(code));
			// Said in the dialog, not in the chat: /login's menu stays open over the chat, so a line there goes unseen
			// and the sign-in looks like it did nothing (14 Oct 2026).
			const next = await this.claudePlanSignInFailed(dialog, errorMsg, code === "wrong_credential");
			if (next === "claude_account") {
				progress("Opening the Claude sign-in page in your browser…");
				try {
					await (claudePlan.openSignInPage ?? openClaudeSignInPage)({ ...where, runLogin });
				} catch {
					// The sign-in that follows says what is still wrong.
				}
			}
			closeDialog();
			switch (next) {
				case "retry":
				case "claude_account":
					return this.signInToClaudePlan();
				case "api_key":
					return this.useApiKeyInstead(CLAUDE_PLAN_PROVIDER);
				default:
					this.host.showError(errorMsg);
					return { status: "failed" };
			}
		}
	}

	/**
	 * A Claude Pro/Max sign-in that did not finish, said in the sign-in dialog with what to do next. When Claude on this
	 * computer is signed in some other way (an API key, a gateway, a cloud provider), the first choice signs Claude in
	 * with the Claude account instead. Resolves "claude_account", "retry", "api_key" or, on Esc, "close".
	 */
	private claudePlanSignInFailed(
		dialog: LoginDialogComponent,
		errorMsg: string,
		signedInAnotherWay: boolean,
	): Promise<string> {
		return dialog.showConnectionTestFailed(
			[
				theme.fg("error", "Could not sign in to Claude Pro/Max."),
				theme.fg("text", errorMsg),
				theme.fg(
					"muted",
					"An Anthropic API key works instead. It bills your platform account, not your Claude plan.",
				),
			],
			[
				...(signedInAnotherWay
					? [
							{
								value: "claude_account",
								label: "Use your Claude account",
								description: "opens the Claude sign-in page; Claude here then uses your plan",
							},
						]
					: []),
				{ value: "retry", label: "Try again", description: "sign in again" },
				{ value: "api_key", label: "Use an API key instead", description: "bills your Anthropic platform account" },
				{ value: "close", label: "Close", description: "sign in later with /connect" },
			],
			"close",
			"close",
		);
	}

	/**
	 * The check after a Claude Pro/Max sign-in, through the host (recorded like every provider check): undefined when it
	 * was skipped or the host runs none. When Claude turns out to be signed out, the one fix: Enter opens the sign-in
	 * page, then the check runs again; "not_now" when the person declines. Any other failure offers Try again.
	 */
	private async checkClaudePlan(
		dialog: LoginDialogComponent,
		progress: (message: string) => void,
		openSignInPage: () => Promise<unknown>,
	): Promise<ProviderCheck | "not_now" | undefined> {
		const checkProvider = this.host.checkProvider;
		if (!checkProvider) return undefined;
		this.host.modelRegistry.refresh();
		for (;;) {
			progress("Checking that Claude is ready…");
			const check = await checkProvider(CLAUDE_PLAN_PROVIDER, { signal: dialog.signal }).catch(() => undefined);
			if (dialog.signal.aborted || !check || check.outcome === "ok") return check;
			countBlocked(check.error === CLAUDE_NOT_SIGNED_IN ? "CLAUDE_SIGNIN_NOT_SIGNED_IN" : "PROVIDER_CHECK_FAILED");
			if (check.error === CLAUDE_NOT_SIGNED_IN) {
				const choice = await dialog.showConnectionTestFailed(
					[theme.fg("error", `${CLAUDE_NOT_SIGNED_IN} Press Enter to open the sign-in page.`)],
					[
						{ value: "login", label: "Open the sign-in page", description: "sign in with your Claude account" },
						{ value: "not_now", label: "Not now", description: "sign in later with /connect" },
					],
					"not_now",
					"not now",
				);
				if (choice !== "login") return "not_now";
				await openSignInPage();
				continue;
			}
			const choice = await dialog.showConnectionTestFailed(
				[
					theme.fg("error", providerCheckHeadline(check)),
					...(check.error ? [theme.fg("text", scrubSecrets(check.error))] : []),
				],
				[
					{ value: "retry", label: "Try again", description: "ask Claude once more" },
					{ value: "continue", label: "Continue", description: "you are signed in; fix it later with /connect" },
				],
				"continue",
				"continue",
			);
			if (choice !== "retry") return check;
		}
	}

	/** After /logout removed the marker: Claude Code stays signed in unless the person asks to sign it out too. */
	private async afterClaudePlanLogout(): Promise<void> {
		this.host.showStatus(`Relay no longer uses your Claude account. You stay signed in to Claude on this computer.`);
		const claudePlan = this.host.claudePlan;
		if (!claudePlan) return;
		const keep = "Stay signed in to Claude";
		const signOut = "Sign out of Claude too";
		const answer = await new Promise<string | undefined>((resolve) => {
			let handle: OverlayHandle | undefined;
			const done = (value: string | undefined) => {
				handle?.hide();
				this.host.ui.requestRender();
				resolve(value);
			};
			const selector = new ExtensionSelectorComponent(
				CLAUDE_CODE_LOGOUT_QUESTION,
				[keep, signOut],
				(option) => done(option),
				() => done(undefined),
				{ getRows: () => this.host.ui.terminal.rows },
			);
			handle = showFullPaneOverlay(this.host.ui, selector, 76);
		});
		if (answer !== signOut) return;
		const result = await (claudePlan.signOut ?? signOutOfClaudeCode)({
			agentDir: claudePlan.agentDir,
			...(claudePlan.env ? { env: claudePlan.env } : {}),
			executableOverride: claudePlan.executableOverride(),
		});
		if (result.ok) this.host.showStatus(result.message);
		else this.host.showError(result.message);
	}

	/** What an expired or declined code was, what it asked for, and the provider's own words. */
	private deviceCodeEndedLines(
		providerId: string,
		providerName: string,
		code: string | undefined,
		ended: DeviceCodeEnded,
	): string[] {
		const which = code ? `The code ${code}` : "The code";
		return [
			theme.fg(
				"error",
				ended.reason === "expired"
					? `${which} expired before it was approved.`
					: `${which} was declined on ${providerName}'s page.`,
			),
			theme.fg(
				"text",
				DEVICE_CODE_REQUESTS[providerId] ?? `It asked ${providerName} to let Relay sign in on this machine.`,
			),
			theme.fg("muted", scrubSecrets(ended.message)),
			theme.fg("muted", "A new code asks for the same thing, and nothing else is asked again."),
		];
	}

	/**
	 * A subscription sign-in that did not finish, said on the dialog it failed on rather than behind it: the provider's
	 * words, and the ways on, the API key among them (PLAN §8: "the API-key option is in the same list; the message
	 * names it"). Nothing was saved, so there is nothing to keep or remove.
	 */
	private signInFailed(dialog: LoginDialogComponent, providerName: string, errorMsg: string): Promise<string> {
		return dialog.showConnectionTestFailed(
			[
				theme.fg("error", `Could not sign in to ${providerName}.`),
				theme.fg("text", `${providerName} said: ${errorMsg}`),
				theme.fg("muted", "An API key works instead. It bills your platform account, not a subscription."),
			],
			[
				{ value: "retry", label: "Try again", description: "sign in again" },
				{ value: "api_key", label: "Use an API key instead", description: "bills your platform account" },
				{ value: "another_provider", label: "Choose another provider", description: "back to the list" },
				{ value: "close", label: "Close", description: "sign in later with /connect" },
			],
			"close",
			"close",
		);
	}
}
