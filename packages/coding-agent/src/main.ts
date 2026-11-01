/**
 * Main entry point for the coding agent CLI.
 *
 * This file handles CLI argument parsing and translates them into
 * createAgentSession() options. The SDK does the heavy lifting.
 */

import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { type Api, type ImageContent, type Model, modelsAreEqual } from "@relay/ai";
import { registerBuiltinMcpOAuthProviders } from "@relay/ai/mcp";
import { ProcessTerminal, setKeybindings, TUI } from "@relay/tui";
import chalk from "chalk";
import { type Args, type Mode, parseArgs } from "./cli/args.js";
import { formatTopLevelHelp } from "./cli/command-registry.js";
import {
	ensureInteractiveDaemonRunning,
	isDaemonLaunchUnderWay,
	isDaemonSessionSummary,
	listActiveDaemonSessionSummaries,
	NewerDaemonRunningError,
	probeRunningDaemonSessions,
	StaleDaemonError,
	shutdownDaemonAndWait,
} from "./cli/daemon-launch.js";
import {
	daemonNoAnswerNotice,
	daemonUnavailableNotice,
	isDaemonNoAnswer,
	logDaemonUnavailable,
	waitForInteractiveDaemon,
} from "./cli/daemon-startup-wait.js";
import { promptYesNoWithDefault } from "./cli/daemon-stop-confirm.js";
import { launchDaemonUpdateRestartCoordinator } from "./cli/daemon-update-restart.js";
import { processFileArguments } from "./cli/file-processor.js";
import { buildInitialMessage } from "./cli/initial-message.js";
import { listModels } from "./cli/list-models.js";
import { installOwnedSessionRecoveryTracking, isOwnedSessionWorkerProcess } from "./cli/owned-session-worker.js";
import { handlePublicCommand } from "./cli/public-command.js";
import { findRelayInstalls, secondInstallNoticeOnce } from "./cli/relay-installs.js";
import { openRepoScreens } from "./cli/repo-screens.js";
import {
	looksLikeSessionPath,
	resolveSessionPath,
	SessionSelectorError,
	SessionSelectorNotFoundError,
} from "./cli/session-resolver.js";
import { takeOverStaleDaemon } from "./cli/stale-daemon-takeover.js";
import { defaultWindowPorts, launchWindow, windowLaunchDecision } from "./cli/window-launch.js";
import { APP_NAME, expandTildePath, getAgentDir, getSessionDirEnvOverride, VERSION } from "./config.js";
import {
	type AgentExecutionMode,
	type AgentSessionRuntimeConfig,
	mergeAgentSessionRuntimeConfig,
	mergeAutonomousConfig,
} from "./core/agent-session-config.js";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "./core/agent-session-runtime.js";
import {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./core/agent-session-services.js";
import { anthropicSignInRemovedMessage, anthropicSignInWasRemoved } from "./core/anthropic-subscription.js";
import { formatNoModelsAvailableMessage, isNoModelsAvailableMessage } from "./core/auth-guidance.js";
import { AuthStorage } from "./core/auth-storage.js";
import { describeClaudePlanSwitchRemap, remapAfterClaudePlanSwitch } from "./core/claude-plan/migrate.js";
import { isClaudePlanEnabled } from "./core/claude-plan/runtime.js";
import {
	type ClaudePlanInstallListener,
	claudePlanInstallToStderr,
	configureClaudePlanSession,
	configureClaudePlanStream,
	forgetClaudePlanSession,
} from "./core/claude-plan/stream.js";
import { claudePlanExtensionHookWarning } from "./core/claude-plan/unattended.js";
import {
	configureUsageCounts,
	countBlocked,
	establishCountsBaseline,
	installCrashCount,
	markCounted,
	setCountsProcessRole,
	startUsageCounts,
} from "./core/counts/sender.js";
import { exportFromFile } from "./core/export-html/index.js";
import type { ExtensionFactory } from "./core/extensions/types.js";
import { KeybindingsManager } from "./core/keybindings.js";
import { installFileLogSink, setLogContext } from "./core/logging.js";
import { getModelCatalogCachePath, ModelCatalogUpdater, resolveModelCatalogUrl } from "./core/model-catalog-cache.js";
import { ModelRegistry } from "./core/model-registry.js";
import {
	RequestedModelError,
	resolveModelScope,
	resolveRequestedModel,
	type ScopedModel,
} from "./core/model-resolver.js";
import { ModelHealth } from "./core/model-team.js";
import { restoreStdout, takeOverStdout } from "./core/output-guard.js";
import {
	formatProjectTrustPrompt,
	formatUntrustedProjectNotice,
	PROJECT_TRUST_CHOICES,
	type ProjectCode,
	trustProjectCode,
} from "./core/project-trust.js";
import { cachedPlan, refreshPlanIfStale } from "./core/relay-account/plan.js";
import { signInFirstEnabled } from "./core/relay-account/sign-in-first.js";
import {
	backfillSpendOnce,
	noteSignInFirst,
	personPresent,
	readSpendLedger,
	SPEND_GATE_EXIT_CODE,
	spendGateRefusalLines,
	spendGateWarning,
	spendRunVerdict,
} from "./core/relay-account/spend.js";
import { reportSessionUsageInBackground } from "./core/relay-account/usage.js";
import type { CreateAgentSessionOptions } from "./core/sdk.js";
import {
	formatMissingSessionCwdPrompt,
	getMissingSessionCwdIssue,
	MissingSessionCwdError,
	type SessionCwdIssue,
} from "./core/session-cwd.js";
import { canonicalSessionPath, SessionAlreadyActiveError } from "./core/session-lease.js";
import { SessionManager } from "./core/session-manager.js";
import { SettingsManager } from "./core/settings-manager.js";
import { chooseStartupModel } from "./core/startup-model.js";
import { isTelemetryEnabled } from "./core/telemetry.js";
import { thinkingOffUnavailableMessage } from "./core/thinking-levels.js";
import { printTimings, resetTimings, time } from "./core/timings.js";
import { windowEnabled } from "./core/window/switch.js";
import { createWorkflowExtension } from "./core/workflows/extension.js";
import { workflowsEnabled } from "./core/workflows/switch.js";
import { runMigrations, showDeprecationWarnings } from "./migrations.js";
import { isDaemonCatalogProcess, runDaemonCatalogProcess } from "./modes/daemon/daemon-catalog-process.js";
import { DaemonSessionCreateError, deserializeDaemonCreateError } from "./modes/daemon/daemon-errors.js";
import { collectDaemonClientEnv, collectDaemonLaunchEnv } from "./modes/daemon/daemon-protocol.js";
import {
	DAEMON_WORKER_ACTIVE_SESSION_ID_ENV,
	daemonWorkerInstanceId,
	isDaemonWorkerProcess,
	requireDaemonWorkerAuthenticationToken,
	waitForDaemonWorkerStartupGate,
} from "./modes/daemon/daemon-worker-protocol.js";
import {
	type AgentConnection,
	type AgentsViewScopeKey,
	ClientPromptStashStore,
	createInteractiveModeLocalSessionHost,
	createInteractiveModeUiServicesFromServices,
	createReplyDiagnostics,
	DaemonAgentConnection,
	DaemonCapabilityUnavailableError,
	DaemonClient,
	defaultDaemonSocketPath,
	InProcessAgentConnection,
	InteractiveMode,
	normalizeSocketPath,
	PromptDraftFiles,
	resolveAttachModelFallbackMessage,
	runAcpMode,
	runAcpModeWithConnection,
	runAgentsViewMode,
	runDaemonMode,
	runDaemonSupervisorMode,
	runPrintMode,
	runPrintModeWithConnection,
	runRpcMode,
	runRpcModeWithConnection,
	type SessionSummary,
} from "./modes/index.js";
import { ExtensionSelectorComponent } from "./modes/interactive/components/extension-selector.js";
import { shouldRunOnboarding } from "./modes/interactive/onboarding.js";
import { initTheme, preloadCodeHighlighter, stopThemeWatcher } from "./modes/interactive/theme/theme.js";
import { handleConfigCommand } from "./package-manager-cli.js";
import { ignoreHomeRepository } from "./utils/git.js";
import { isLocalPath } from "./utils/paths.js";
import { comparePackageVersions } from "./utils/version-check.js";
import { yesNoAnswer } from "./utils/yes-no.js";

/**
 * Read all content from piped stdin.
 * Returns undefined if stdin is a TTY (interactive terminal).
 */
async function readPipedStdin(): Promise<string | undefined> {
	// If stdin is a TTY, we're running interactively - don't read stdin
	if (process.stdin.isTTY) {
		return undefined;
	}

	return new Promise((resolve) => {
		let data = "";
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => {
			data += chunk;
		});
		process.stdin.on("end", () => {
			resolve(data.trim() || undefined);
		});
		process.stdin.resume();
	});
}

function collectSettingsDiagnostics(
	settingsManager: SettingsManager,
	context: string,
): AgentSessionRuntimeDiagnostic[] {
	return settingsManager.drainErrors().map(({ scope, error }) => ({
		type: "warning",
		message: `(${context}, ${scope} settings) ${error.message}`,
	}));
}

function reportDiagnostics(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const color = diagnostic.type === "error" ? chalk.red : diagnostic.type === "warning" ? chalk.yellow : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(color(`${prefix}${diagnostic.message}`));
	}
}

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (!value) return false;
	return value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes";
}

/**
 * The downloaded model catalogue for an interactive terminal. It is asked in the background as the terminal starts (at
 * most hourly, never blocking, and not at all offline or from a source checkout), and again when the /model list opens.
 */
function createInteractiveModelCatalog(agentDir: string): ModelCatalogUpdater {
	return new ModelCatalogUpdater({
		cachePath: getModelCatalogCachePath(agentDir),
		url: resolveModelCatalogUrl(),
		fetch: (input, init) => fetch(input, init),
	});
}

export type ClientMode = AgentExecutionMode;
/** Compatibility view of the CLI's internal daemon process entrypoint. */
export type AppMode = ClientMode | "daemon";

export function shouldRejectNonInteractiveAttach(attachAgent: string | undefined, appMode: AppMode): boolean {
	return attachAgent !== undefined && appMode !== "interactive";
}

export function shouldRejectNonInteractiveBareResume(resume: true | string | undefined, appMode: AppMode): boolean {
	return resume === true && appMode !== "interactive";
}

function resolveAppMode(parsed: Args, stdinIsTTY: boolean): AppMode {
	if (parsed.mode === "daemon") {
		return "daemon";
	}
	if (parsed.mode === "rpc") {
		return "rpc";
	}
	if (parsed.mode === "acp") {
		return "acp";
	}
	if (parsed.mode === "json") {
		return "json";
	}
	if (parsed.print || !stdinIsTTY) {
		return "print";
	}
	return "interactive";
}

function toPrintOutputMode(appMode: AppMode): Exclude<Mode, "rpc" | "acp" | "daemon"> {
	return appMode === "json" ? "json" : "text";
}

export function isClientOwnedDaemonSession(appMode: AppMode, noSession?: boolean): boolean {
	return appMode !== "acp" || noSession === true;
}

// `<command> agents` opens the agents view directly.
export function parseAgentsViewCommand(args: string[]): { explicitAgentsView: boolean; args: string[] } {
	if (args[0] === "agents") {
		return { explicitAgentsView: true, args: args.slice(1) };
	}
	return { explicitAgentsView: false, args };
}

export interface DaemonClientStartupDecision {
	appMode: AppMode;
	startupBenchmark: boolean;
	noSession?: boolean;
	help?: boolean;
	listModels?: string | true;
}

export type InteractiveDaemonStartupDecision = DaemonClientStartupDecision;

/** Retained for callers that only classify persistent interactive startup. */
export function shouldUseDaemonInteractive(options: DaemonClientStartupDecision): boolean {
	return (
		options.appMode === "interactive" &&
		!options.startupBenchmark &&
		!options.noSession &&
		options.listModels === undefined
	);
}

export function shouldUseDaemonClient(options: DaemonClientStartupDecision): boolean {
	return (
		options.appMode !== "daemon" && !options.startupBenchmark && !options.help && options.listModels === undefined
	);
}

export function shouldUseDaemonClientRuntime(
	options: DaemonClientStartupDecision & {
		ownedSessionWorker?: boolean;
		hasProcessLocalExtensionFactories?: boolean;
	},
): boolean {
	return shouldUseDaemonClient(options) && !options.ownedSessionWorker && !options.hasProcessLocalExtensionFactories;
}

export function shouldEnsureInteractiveDaemonForStartup(
	useDaemonInteractive: boolean,
	attachAgent: string | undefined,
): boolean {
	return useDaemonInteractive && attachAgent === undefined;
}

export interface AgentsViewStartupDecision {
	useDaemonInteractive: boolean;
	needsOnboarding: boolean;
	explicitAgentsView?: boolean;
	resume?: true | string;
	continue?: boolean;
	fork?: string;
}

export function shouldOpenAgentsViewForDaemonInteractive(options: AgentsViewStartupDecision): boolean {
	const bareResume = options.resume === true;
	const requestsAgentsView = bareResume || (options.explicitAgentsView && !options.needsOnboarding);
	return (
		options.useDaemonInteractive &&
		// A selector, continuation, or fork must open its target directly rather than the agents view.
		!!requestsAgentsView &&
		typeof options.resume !== "string" &&
		!options.continue &&
		!options.fork
	);
}

export interface DaemonInteractiveSessionManagerDecision {
	resume?: true | string;
	continue?: boolean;
	fork?: string;
	hasActiveDaemonSession?: boolean;
}

export function shouldUseEphemeralSessionManagerForDaemonInteractive(
	options: DaemonInteractiveSessionManagerDecision,
): boolean {
	return (
		!options.hasActiveDaemonSession &&
		(options.resume === undefined || options.resume === true) &&
		!options.continue &&
		!options.fork
	);
}

export interface DaemonActiveSessionLookupDecision {
	useDaemonInteractive: boolean;
	resumeSelector?: string;
	explicitAttach?: boolean;
}

export function shouldEnsureDaemonBeforeActiveSessionLookup(options: DaemonActiveSessionLookupDecision): boolean {
	return (
		options.useDaemonInteractive &&
		options.resumeSelector !== undefined &&
		(options.explicitAttach || !looksLikeSessionPath(options.resumeSelector))
	);
}

interface ActiveDaemonSessionSummaryLookupOptions {
	fallbackOnError?: boolean;
}

async function findActiveDaemonSessionSummaryForInteractiveStartup(
	socketPath: string,
	selector: string,
	options: ActiveDaemonSessionSummaryLookupOptions = {},
): Promise<SessionSummary | undefined> {
	try {
		return await findActiveDaemonSessionSummary(socketPath, selector);
	} catch (error) {
		if (options.fallbackOnError === false) {
			throw error;
		}
		return undefined;
	}
}

async function prepareInitialMessage(
	parsed: Args,
	autoResizeImages: boolean,
	stdinContent?: string,
): Promise<{
	initialMessage?: string;
	initialImages?: ImageContent[];
}> {
	if (parsed.fileArgs.length === 0) {
		return buildInitialMessage({ parsed, stdinContent });
	}

	const { text, images } = await processFileArguments(parsed.fileArgs, { autoResizeImages });
	return buildInitialMessage({
		parsed,
		fileText: text,
		fileImages: images,
		stdinContent,
	});
}

/** Prompt user for yes/no confirmation */
async function promptConfirm(message: string): Promise<boolean> {
	return new Promise((resolve) => {
		const rl = createInterface({
			input: process.stdin,
			output: process.stdout,
		});
		rl.question(`${message} [y/N] `, (answer) => {
			rl.close();
			resolve(yesNoAnswer(answer, false));
		});
	});
}

// The promise to keep after awaiting readiness. Wrapped in an object so it
// survives `await` (which would otherwise flatten a returned Promise to void).
type DaemonReadyResult = { ready: Promise<void> | undefined };

// A stale-version daemon couldn't be taken over automatically because it is
// busy. The default restarts it with this version and brings its sessions back
// (see stale-daemon-takeover.ts); returns the fresh ready promise so callers
// stop re-handling the original rejection.
async function takeOverStaleDaemonOrExit(error: StaleDaemonError): Promise<DaemonReadyResult> {
	const { socketPath } = error;
	const outcome = await takeOverStaleDaemon(socketPath, error.hello?.appVersion, {
		appName: APP_NAME,
		clientVersion: VERSION,
		isTTY: process.stdin.isTTY === true,
		probe: probeRunningDaemonSessions,
		confirm: promptYesNoWithDefault,
		restartWithSessions: (path) =>
			launchDaemonUpdateRestartCoordinator({ socketPath: path, agentDir: getAgentDir(), cwd: process.cwd() }),
		stop: (path) => shutdownDaemonAndWait(path),
		print: (line) => console.log(chalk.dim(line)),
		printError: (line) => console.error(chalk.yellow(line)),
		compareVersions: comparePackageVersions,
	});
	if (outcome.kind === "exit") {
		process.exit(outcome.code);
	}
	const ready = ensureInteractiveDaemonRunning(socketPath);
	try {
		await ready;
	} catch (startError) {
		const message = startError instanceof Error ? (startError.stack ?? startError.message) : String(startError);
		countBlocked("DAEMON_START_FAILED");
		logDaemonUnavailable(socketPath, "failed", message);
		console.error(chalk.red(`Relay's background service could not start. Run ${APP_NAME} again in a moment.`));
		process.exit(1);
	}
	return { ready };
}

// Resolves the daemon-ready promise, returning the promise to keep (the same
// one on success, or the fresh one from a stale-daemon takeover) so repeat
// calls don't re-handle the original rejection.
async function awaitDaemonReady(daemonReady: Promise<void> | undefined): Promise<DaemonReadyResult> {
	if (!daemonReady) {
		return { ready: daemonReady };
	}
	try {
		await daemonReady;
		return { ready: daemonReady };
	} catch (error) {
		if (error instanceof StaleDaemonError) {
			return takeOverStaleDaemonOrExit(error);
		}
		// D-72: the background service would not start. The error still ends the run as it did; counted once, here.
		countBlocked("DAEMON_START_FAILED");
		markCounted(error);
		throw error;
	}
}

/**
 * The interactive chat's wait for the background service: ready, an older service taken over as before, or, when it
 * fails or has not answered within 5 seconds, a one-sentence notice and `undefined`, so the caller runs the chat in
 * this terminal instead of leaving a blank screen. The error itself goes to the client log.
 */
async function awaitInteractiveDaemonOrRunInTerminal(
	daemonReady: Promise<void> | undefined,
	socketPath: string,
): Promise<DaemonReadyResult | { runInTerminal: string }> {
	if (!daemonReady) return { ready: daemonReady };
	const outcome = await waitForInteractiveDaemon(daemonReady, undefined, {
		stillStarting: () => isDaemonLaunchUnderWay(socketPath),
	});
	if (outcome.kind === "ready") return { ready: daemonReady };
	if (outcome.kind === "stale" && outcome.error instanceof NewerDaemonRunningError) {
		// Never replace a newer service: the chat runs here, and says which command settles the two installs.
		logDaemonUnavailable(socketPath, "failed", `${outcome.error.message} (${outcome.error.detail})`);
		return { runInTerminal: `${outcome.error.message} This chat runs in this terminal only until then.` };
	}
	if (outcome.kind === "stale") return takeOverStaleDaemonOrExit(outcome.error);
	// D-72: counted once, here, where the person is told: in the chat, as its first line.
	countBlocked("DAEMON_START_FAILED");
	logDaemonUnavailable(socketPath, outcome.why, outcome.detail);
	return { runInTerminal: daemonUnavailableNotice(outcome.why) };
}

function safeSecondInstallNotice(): string | undefined {
	try {
		return secondInstallNoticeOnce(findRelayInstalls());
	} catch {
		return undefined;
	}
}

function validateForkFlags(parsed: Args): void {
	if (!parsed.fork) return;

	const conflictingFlags = [
		parsed.continue ? "--continue" : undefined,
		parsed.resume ? "--resume" : undefined,
		parsed.noSession ? "--no-session" : undefined,
	].filter((flag): flag is string => flag !== undefined);

	if (conflictingFlags.length > 0) {
		console.error(chalk.red(`Error: --fork cannot be combined with ${conflictingFlags.join(", ")}`));
		process.exit(1);
	}
}

function forkSessionOrExit(sourcePath: string, cwd: string, sessionDir?: string): SessionManager {
	try {
		return SessionManager.forkFrom(sourcePath, cwd, sessionDir);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(chalk.red(`Error: ${message}`));
		process.exit(1);
	}
}

function getResumeSelector(parsed: Pick<Args, "resume">): string | undefined {
	return typeof parsed.resume === "string" ? parsed.resume : undefined;
}

export async function createSessionManager(
	parsed: Args,
	cwd: string,
	sessionDir: string | undefined,
): Promise<SessionManager> {
	const explicitCwdOverride = parsed.cwd ? cwd : undefined;

	if (parsed.noSession) {
		return SessionManager.inMemory();
	}

	if (parsed.fork) {
		const resolved = await resolveSessionPath(parsed.fork, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
			case "global":
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
		}
	}

	const resumeSelector = getResumeSelector(parsed);
	if (resumeSelector) {
		const resolved = await resolveSessionPath(resumeSelector, cwd, sessionDir);

		switch (resolved.type) {
			case "path":
			case "local":
				return SessionManager.open(resolved.path, sessionDir, explicitCwdOverride);

			case "global": {
				console.log(chalk.yellow(`Session found in different project: ${resolved.cwd}`));
				const shouldFork = await promptConfirm("Fork this session into current directory?");
				if (!shouldFork) {
					console.log(chalk.dim("Aborted."));
					process.exit(0);
				}
				return forkSessionOrExit(resolved.path, cwd, sessionDir);
			}
		}
	}

	if (parsed.continue) {
		return SessionManager.continueRecent(cwd, sessionDir);
	}

	return SessionManager.create(cwd, sessionDir);
}

function buildSessionOptions(
	config: AgentSessionRuntimeConfig,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
	/** Why the model the person named cannot run; the session must not start on another one. */
	modelError?: string;
	/** That error as the anonymous counts name it (D-72). */
	modelErrorBlocker?: "MODEL_NOT_FOUND" | "NO_CREDENTIAL";
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	let cliThinkingFromModel = false;

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	let modelError: string | undefined;
	let modelErrorBlocker: "MODEL_NOT_FOUND" | "NO_CREDENTIAL" | undefined;
	if (config.model) {
		const resolved = resolveRequestedModel({
			cliProvider: config.provider,
			cliModel: config.model,
			modelRegistry,
			apiKey: config.apiKey,
			// Print, JSON and RPC runs have no way to sign in, so a named model without credentials is refused at startup.
			requireCredentials:
				config.executionMode === "print" || config.executionMode === "json" || config.executionMode === "rpc",
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			modelError = resolved.error;
			modelErrorBlocker = resolved.missingCredentials ? "NO_CREDENTIAL" : "MODEL_NOT_FOUND";
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!config.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
				cliThinkingFromModel = true;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!config.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!config.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (config.thinking) {
		options.thinkingLevel = config.thinking;
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (config.noTools) {
		options.noTools = "all";
	} else if (config.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (config.tools) {
		options.tools = [...config.tools];
	}
	if (config.autonomous) {
		options.autonomous = mergeAutonomousConfig(undefined, config.autonomous);
	}

	return { options, cliThinkingFromModel, diagnostics, modelError, modelErrorBlocker };
}

function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolve(cwd, value) : value));
}

function runtimeAutonomousConfigFromArgs(parsed: Args): AgentSessionRuntimeConfig["autonomous"] {
	const hasAutonomousOptions =
		parsed.autonomous === true ||
		parsed.autonomousGates !== undefined ||
		parsed.autonomousGateRetries !== undefined ||
		parsed.autonomousGateTimeoutMs !== undefined ||
		parsed.autonomousMaxContinuations !== undefined ||
		parsed.autonomousMaxTurns !== undefined ||
		parsed.autonomousMaxTokens !== undefined ||
		parsed.autonomousTimeoutMs !== undefined;
	if (!hasAutonomousOptions) {
		return undefined;
	}
	const hasGateOptions =
		parsed.autonomousGates !== undefined ||
		parsed.autonomousGateRetries !== undefined ||
		parsed.autonomousGateTimeoutMs !== undefined;
	return {
		enabled: true,
		maxContinuations: parsed.autonomousMaxContinuations,
		maxTurns: parsed.autonomousMaxTurns,
		maxTokens: parsed.autonomousMaxTokens,
		timeoutMs: parsed.autonomousTimeoutMs,
		gates: hasGateOptions
			? {
					commands: parsed.autonomousGates,
					maxRetries: parsed.autonomousGateRetries,
					timeoutMs: parsed.autonomousGateTimeoutMs,
				}
			: undefined,
	};
}

function runtimeConfigFromArgs(
	parsed: Args,
	cwd: string,
	agentDir: string,
	sessionDir: string | undefined,
	appMode: AppMode,
	telemetryDisabled?: true,
): AgentSessionRuntimeConfig {
	return {
		cwd,
		agentDir,
		sessionDir,
		provider: parsed.provider,
		model: parsed.model,
		apiKey: parsed.apiKey,
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt,
		thinking: parsed.thinking,
		models: parsed.models,
		tools: parsed.tools,
		noTools: parsed.noTools,
		noBuiltinTools: parsed.noBuiltinTools,
		extensions: resolveCliPaths(cwd, parsed.extensions),
		noExtensions: parsed.noExtensions,
		skills: resolveCliPaths(cwd, parsed.skills),
		noSkills: parsed.noSkills,
		promptTemplates: resolveCliPaths(cwd, parsed.promptTemplates),
		noPromptTemplates: parsed.noPromptTemplates,
		themes: resolveCliPaths(cwd, parsed.themes),
		noThemes: parsed.noThemes,
		noContextFiles: parsed.noContextFiles,
		autonomous: runtimeAutonomousConfigFromArgs(parsed),
		extensionFlagValues: parsed.unknownFlags.size > 0 ? Object.fromEntries(parsed.unknownFlags.entries()) : undefined,
		executionMode: appMode === "daemon" ? undefined : appMode,
		telemetryDisabled,
		// Serialized refine for print/json/rpc: the client's appMode is NOT
		// "daemon" here — it's "print", "json", or "rpc". The daemon worker
		// receives this flag via AgentSessionRuntimeConfig and uses it
		// instead of its own appMode="daemon".
		serializedRefine: appMode !== "interactive" && appMode !== "daemon",
		initialGoal: parsed.goal ? { objective: parsed.goal, tokenBudget: parsed.goalTokenBudget } : undefined,
	};
}

interface PreparedRuntimeServices {
	services: AgentSessionServices;
	scopedModels: ScopedModel[];
	sessionOptions: CreateAgentSessionOptions;
	cliThinkingFromModel: boolean;
	diagnostics: AgentSessionRuntimeDiagnostic[];
	modelError?: string;
	modelErrorBlocker?: "MODEL_NOT_FOUND" | "NO_CREDENTIAL";
}

export function daemonServerDefaultSessionConfig(config: AgentSessionRuntimeConfig): AgentSessionRuntimeConfig {
	return { ...config, initialGoal: undefined };
}

export function resolveRuntimeSessionOptions(
	sessionOptions: CreateAgentSessionOptions,
	runtimeSessionOptions?: CreateAgentSessionOptions,
): CreateAgentSessionOptions {
	return {
		model: runtimeSessionOptions?.model ?? sessionOptions.model,
		thinkingLevel: runtimeSessionOptions?.thinkingLevel ?? sessionOptions.thinkingLevel,
		serviceTier: runtimeSessionOptions?.serviceTier ?? sessionOptions.serviceTier,
		scopedModels: runtimeSessionOptions?.scopedModels ?? sessionOptions.scopedModels,
		tools: runtimeSessionOptions?.tools ?? sessionOptions.tools,
		noTools: runtimeSessionOptions?.noTools ?? sessionOptions.noTools,
		customTools: runtimeSessionOptions?.customTools ?? sessionOptions.customTools,
		initialActiveToolNames: runtimeSessionOptions?.initialActiveToolNames,
		allowedToolNames: runtimeSessionOptions?.allowedToolNames,
		includeGoals: runtimeSessionOptions?.includeGoals,
		includeCompactSkill: runtimeSessionOptions?.includeCompactSkill,
		rlmHeartbeatController: runtimeSessionOptions?.rlmHeartbeatController,
		agentMessageController: runtimeSessionOptions?.agentMessageController,
		agentObserveController: runtimeSessionOptions?.agentObserveController,
		autonomous:
			(runtimeSessionOptions?.rlmDepth ?? 0) > 0
				? mergeAutonomousConfig(sessionOptions.autonomous, { ...runtimeSessionOptions?.autonomous, enabled: false })
				: mergeAutonomousConfig(sessionOptions.autonomous, runtimeSessionOptions?.autonomous),
		rlmDepth: runtimeSessionOptions?.rlmDepth,
		rlmMaxDepth: runtimeSessionOptions?.rlmMaxDepth,
		rlmSessionDir: runtimeSessionOptions?.rlmSessionDir,
		rlmParentNodeId: runtimeSessionOptions?.rlmParentNodeId,
		rlmParentAgent: runtimeSessionOptions?.rlmParentAgent,
		subagentRuntimeHost: runtimeSessionOptions?.subagentRuntimeHost,
	};
}

async function prepareRuntimeServices(options: {
	config: AgentSessionRuntimeConfig;
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	extensionFactories?: ExtensionFactory[];
	sessionOptionsOverride?: CreateAgentSessionOptions;
}): Promise<PreparedRuntimeServices> {
	const { config, sessionManager } = options;
	const effectiveAgentDir = config.agentDir ?? options.agentDir;
	const authStorage = AuthStorage.create(join(effectiveAgentDir, "auth.json"));
	const services = await createAgentSessionServices({
		cwd: options.cwd,
		agentDir: effectiveAgentDir,
		authStorage,
		extensionFlagValues: new Map(Object.entries(config.extensionFlagValues ?? {})),
		// Subagents share the parent's Herdr pane; their own reporter would race
		// the parent's and a subagent quit would release the still-active pane.
		noBuiltinHerdrReporter: (options.sessionOptionsOverride?.rlmDepth ?? 0) > 0,
		telemetryDisabled: config.telemetryDisabled,
		resourceLoaderOptions: {
			additionalExtensionPaths: config.extensions,
			additionalSkillPaths: config.skills,
			additionalPromptTemplatePaths: config.promptTemplates,
			additionalThemePaths: config.themes,
			noExtensions: config.noExtensions,
			noSkills: config.noSkills,
			noPromptTemplates: config.noPromptTemplates,
			noThemes: config.noThemes,
			noContextFiles: config.noContextFiles,
			systemPrompt: config.systemPrompt,
			appendSystemPrompt: config.appendSystemPrompt,
			// D-97: `/workflow` exists only while saved workflows are switched on.
			extensionFactories: [
				...(workflowsEnabled() && !config.noExtensions && (options.sessionOptionsOverride?.rlmDepth ?? 0) === 0
					? [createWorkflowExtension()]
					: []),
				...(options.extensionFactories ?? []),
			],
		},
	});
	const { settingsManager, modelRegistry, resourceLoader } = services;
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [
		...services.diagnostics,
		...collectSettingsDiagnostics(settingsManager, "runtime creation"),
		...resourceLoader.getExtensions().errors.map(({ path, error }) => ({
			type: "error" as const,
			message: `Failed to load extension "${path}": ${error}`,
		})),
	];

	const modelPatterns = config.models ?? settingsManager.getEnabledModels();
	const scopedModels =
		modelPatterns && modelPatterns.length > 0 ? await resolveModelScope(modelPatterns, modelRegistry) : [];
	const {
		options: sessionOptions,
		cliThinkingFromModel,
		diagnostics: sessionOptionDiagnostics,
		modelError,
		modelErrorBlocker,
	} = buildSessionOptions(
		config,
		scopedModels,
		sessionManager.buildSessionContext().messages.length > 0,
		modelRegistry,
		settingsManager,
	);
	diagnostics.push(...sessionOptionDiagnostics);

	const effectiveSessionModel = options.sessionOptionsOverride?.model ?? sessionOptions.model;
	if (config.apiKey) {
		if (!effectiveSessionModel) {
			diagnostics.push({
				type: "error",
				message: "--api-key requires a model to be specified via --model, --provider/--model, or --models",
			});
		} else {
			authStorage.setRuntimeApiKey(effectiveSessionModel.provider, config.apiKey);
		}
	}

	return {
		services,
		scopedModels,
		sessionOptions,
		cliThinkingFromModel,
		diagnostics,
		modelError,
		modelErrorBlocker,
	};
}

async function resolvePreparedStartupModel(options: {
	prepared: PreparedRuntimeServices;
	sessionManager: SessionManager;
}): Promise<{ model: Model<Api> | undefined; modelFallbackMessage: string | undefined }> {
	const { prepared, sessionManager } = options;
	const { modelRegistry, settingsManager } = prepared.services;
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0;

	let model = prepared.sessionOptions.model;
	let modelFallbackMessage: string | undefined;

	// The same choice the daemon makes when it creates or restores the session (core/startup-model.ts).
	if (!model) {
		const choice = await chooseStartupModel({
			registry: modelRegistry,
			settings: settingsManager,
			health: ModelHealth.create(prepared.services.agentDir),
			sessionModel: existingSession.model,
			plannerAllowed: !hasExistingSession && prepared.scopedModels.length === 0 && settingsManager.getAutoPlanner(),
			routerInPlan: () => cachedPlan(prepared.services.agentDir).plan.limits.router,
		});
		model = choice.model;
		modelFallbackMessage = model ? choice.fallbackMessage : formatNoModelsAvailableMessage();
	}

	return { model, modelFallbackMessage };
}

/**
 * Why a run without a terminal (`-p`, rpc, acp) has no model. On a machine that used Relay's removed Claude sign-in
 * and has no other Anthropic credential, the one-line fix; otherwise the general help.
 */
function formatNoModelForRun(authStorage: Pick<AuthStorage, "hasAuth"> = AuthStorage.create()): string {
	return anthropicSignInWasRemoved() && !authStorage.hasAuth("anthropic")
		? anthropicSignInRemovedMessage()
		: formatNoModelsAvailableMessage();
}

async function promptForMissingSessionCwd(
	issue: SessionCwdIssue,
	settingsManager: SettingsManager,
): Promise<string | undefined> {
	initTheme(settingsManager.getTheme());
	setKeybindings(KeybindingsManager.create());

	return new Promise((resolve) => {
		const ui = new TUI(new ProcessTerminal(), settingsManager.getShowHardwareCursor());
		ui.setClearOnShrink(settingsManager.getClearOnShrink());

		let settled = false;
		const finish = (result: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			ui.stop();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			formatMissingSessionCwdPrompt(issue),
			["Continue", "Cancel"],
			(option) => finish(option === "Continue" ? issue.fallbackCwd : undefined),
			() => finish(undefined),
			{ tui: ui },
		);
		ui.addChild(selector);
		ui.setFocus(selector);
		ui.start();
	});
}

/**
 * Asks before a folder's own code runs: the first time relay starts in a folder whose `.relay/agent` names code, and
 * again whenever that code changes. Nothing is recorded for a no or an Escape, and services leave the code out.
 */
async function askProjectTrustAtStart(cwd: string, agentDir: string, settingsManager: SettingsManager): Promise<void> {
	const trust = SettingsManager.create(cwd, agentDir).getProjectCodeTrust();
	if (trust.trusted || !trust.code) {
		return;
	}
	const choice = await promptForProjectTrust(trust.code, settingsManager);
	if (choice === PROJECT_TRUST_CHOICES.always) {
		trustProjectCode(agentDir, trust.code, "folder");
	} else if (choice === PROJECT_TRUST_CHOICES.once) {
		trustProjectCode(agentDir, trust.code, "session");
	}
}

async function promptForProjectTrust(code: ProjectCode, settingsManager: SettingsManager): Promise<string | undefined> {
	initTheme(settingsManager.getTheme());
	setKeybindings(KeybindingsManager.create());

	return new Promise((resolve) => {
		const ui = new TUI(new ProcessTerminal(), settingsManager.getShowHardwareCursor());
		ui.setClearOnShrink(settingsManager.getClearOnShrink());

		let settled = false;
		const finish = (result: string | undefined) => {
			if (settled) {
				return;
			}
			settled = true;
			ui.stop();
			resolve(result);
		};

		const selector = new ExtensionSelectorComponent(
			formatProjectTrustPrompt(code),
			[PROJECT_TRUST_CHOICES.once, PROJECT_TRUST_CHOICES.always, PROJECT_TRUST_CHOICES.no],
			(option) => finish(option),
			() => finish(undefined),
			{ tui: ui },
		);
		ui.addChild(selector);
		ui.setFocus(selector);
		ui.start();
	});
}

function getDaemonSummaryActiveSessionId(summary: SessionSummary): string {
	return summary.activeSessionId ?? summary.id;
}

function isUnknownActiveSessionError(message: string): boolean {
	return message.startsWith("Unknown active session:");
}

async function findActiveDaemonSessionSummary(
	socketPath: string,
	selector: string,
): Promise<SessionSummary | undefined> {
	const client = new DaemonClient(socketPath);
	await client.connect(250);

	try {
		const response = await client.request({ type: "get_state", activeSessionId: selector }, 3000);
		if (!response.success) {
			if (isUnknownActiveSessionError(response.error)) {
				return undefined;
			}
			throw new Error(response.error);
		}
		if (!isDaemonSessionSummary(response.data)) {
			throw new Error("Daemon returned an invalid active session summary");
		}
		return response.data;
	} finally {
		client.close();
	}
}

function createSessionManagerForActiveDaemonSummary(summary: SessionSummary, fallbackCwd: string): SessionManager {
	const cwd = summary.cwd || fallbackCwd;
	if (summary.sessionFile) {
		try {
			return SessionManager.open(summary.sessionFile, undefined, cwd);
		} catch {
			return SessionManager.inMemory(cwd);
		}
	}
	return SessionManager.inMemory(cwd);
}

function getInteractiveDaemonSessionPath(parsed: Args, sessionManager: SessionManager): string | undefined {
	if (!parsed.resume && !parsed.continue && !parsed.fork) {
		return undefined;
	}
	return sessionManager.getSessionFile();
}

export function findActiveDaemonSessionSummaryForSessionFile(
	summaries: readonly SessionSummary[],
	sessionPath: string,
): SessionSummary | undefined {
	const resolvedSessionPath = canonicalSessionPath(sessionPath);
	return summaries.find(
		(summary) =>
			summary.activeSessionId !== undefined &&
			summary.sessionFile !== undefined &&
			canonicalSessionPath(summary.sessionFile) === resolvedSessionPath,
	);
}

async function createDaemonClientConnection(options: {
	socketPath: string;
	config: AgentSessionRuntimeConfig;
	sessionPath?: string;
	continueRecent?: boolean;
	activeSessionId?: string;
	clientOwned?: boolean;
	noSession?: boolean;
	supportsExtensionUi?: boolean;
}): Promise<{ connection: DaemonAgentConnection; summary: SessionSummary }> {
	// Caller must have awaited ensureInteractiveDaemonRunning for this socket.
	const client = new DaemonClient(options.socketPath);
	await client.connect();

	try {
		const attach = async (summary: SessionSummary) => {
			const connection = await DaemonAgentConnection.attach(client, getDaemonSummaryActiveSessionId(summary), {
				closeClientOnDispose: true,
				sendClientEnv: true,
				ownedSession: options.clientOwned,
				ownedSessionRecoveryConfig: options.clientOwned ? options.config : undefined,
				residentRecoveryConfig: options.clientOwned ? undefined : options.config,
				supportsExtensionUi: options.supportsExtensionUi,
				recoverDaemon: () => ensureInteractiveDaemonRunning(options.socketPath),
				telemetryDisabled: options.config.telemetryDisabled,
			});
			return { connection, summary };
		};

		if (options.activeSessionId) {
			const summary = await findAttachedDaemonSessionSummary(client, options.activeSessionId);
			return await attach(summary);
		}

		if (options.sessionPath && !options.clientOwned) {
			const activeSummary = findActiveDaemonSessionSummaryForSessionFile(
				await listActiveDaemonSessionSummaries(client),
				options.sessionPath,
			);
			if (activeSummary && activeSummary.workerState !== "failed") {
				return await attach(activeSummary);
			}
		}
		if (options.clientOwned) {
			await client.waitForHello();
			if (!client.supportsServerCapability("client_owned_sessions")) {
				throw new DaemonCapabilityUnavailableError("create", "client_owned_sessions");
			}
		}

		const response = await client.request({
			type: "create",
			config: options.config,
			sessionPath: options.sessionPath,
			continueRecent: options.continueRecent,
			noSession: options.noSession,
			env: collectDaemonClientEnv(),
			lifecycle: options.clientOwned ? "client_owned" : "resident",
			launchEnv: collectDaemonLaunchEnv(),
		});
		if (!response.success) {
			throw deserializeDaemonCreateError(response);
		}
		if (!isDaemonSessionSummary(response.data)) {
			throw new Error("Daemon returned an invalid create response");
		}
		const summary = response.data;
		return await attach(summary);
	} catch (error) {
		client.close();
		throw error;
	}
}

async function findAttachedDaemonSessionSummary(
	client: DaemonClient,
	activeSessionId: string,
): Promise<SessionSummary> {
	const response = await client.request({ type: "get_state", activeSessionId });
	if (!response.success) {
		throw new Error(response.error);
	}
	if (!isDaemonSessionSummary(response.data)) {
		throw new Error("Daemon returned an invalid active session summary");
	}
	return response.data;
}

export interface MainOptions {
	extensionFactories?: ExtensionFactory[];
}

export async function main(args: string[], options?: MainOptions) {
	// What the person typed, before a command (`relay agents`, `relay attach`) rewrites it.
	const typedArgs = [...args];
	resetTimings();
	if (isDaemonWorkerProcess()) {
		waitForDaemonWorkerStartupGate();
	}
	installFileLogSink();
	if (isDaemonCatalogProcess()) {
		await runDaemonCatalogProcess();
		return;
	}
	// The home folder is never a project, even as a git repository: no git command of this process or what it starts
	// walks up into it (1 Nov 2026; `findGitPaths` covers ~ itself).
	ignoreHomeRepository();
	// Client and daemon are separate processes; both need these in their registry.
	registerBuiltinMcpOAuthProviders();
	const offlineMode =
		args.includes("--offline") || isTruthyEnvFlag(process.env.RELAY_OFFLINE ?? process.env.PI_OFFLINE);
	if (offlineMode) {
		process.env.RELAY_OFFLINE = "1";
		process.env.RELAY_SKIP_VERSION_CHECK = "1";
	}
	// D-72: this process's anonymous counts. Off with telemetry; sends, in the background, what earlier runs queued.
	installCrashCount();
	startUsageCounts({ agentDir: getAgentDir(), ...(isDaemonWorkerProcess() ? { role: "daemon" as const } : {}) });

	const publicCommand = await handlePublicCommand(args);
	if (publicCommand.handled) {
		return;
	}
	args = publicCommand.args;

	if (await handleConfigCommand(args)) {
		return;
	}

	// D-82: `relay` typed alone at a desktop opens the Relay window, behind its switch (off by default). Enter there, or
	// any other start, is the terminal exactly as before.
	if (
		windowLaunchDecision(
			{
				args: typedArgs,
				env: process.env,
				platform: process.platform,
				stdinIsTTY: process.stdin.isTTY === true,
				stdoutIsTTY: process.stdout.isTTY === true,
			},
			windowEnabled(),
		).open
	) {
		if ((await launchWindow(defaultWindowPorts(process.cwd()))) === "exit") {
			process.exit(0);
		}
	}

	const explicitAgentsView = publicCommand.explicitAgentsView;

	const parsed = parseArgs(args);
	if (parsed.diagnostics.length > 0) {
		for (const d of parsed.diagnostics) {
			const color = d.type === "error" ? chalk.red : chalk.yellow;
			console.error(color(`${d.type === "error" ? "Error" : "Warning"}: ${d.message}`));
		}
		if (parsed.diagnostics.some((d) => d.type === "error")) {
			process.exit(1);
		}
	}
	time("parseArgs");
	const appMode = resolveAppMode(parsed, process.stdin.isTTY);

	if (shouldRejectNonInteractiveAttach(publicCommand.attachAgent, appMode)) {
		console.error(chalk.red("Error: attach requires an interactive terminal"));
		process.exit(1);
	}
	if (shouldRejectNonInteractiveBareResume(parsed.resume, appMode)) {
		console.error(chalk.red("Error: --resume without a session selector requires an interactive terminal"));
		process.exit(1);
	}
	setLogContext({ mode: appMode });
	const shouldTakeOverStdout = appMode !== "interactive";
	if (shouldTakeOverStdout) {
		takeOverStdout();
	}

	if (parsed.version) {
		console.log(VERSION);
		process.exit(0);
	}
	if (parsed.help) {
		console.log(formatTopLevelHelp());
		process.exit(0);
	}

	if (parsed.export) {
		let result: string;
		try {
			const outputPath = parsed.messages.length > 0 ? parsed.messages[0] : undefined;
			result = await exportFromFile(parsed.export, outputPath);
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : "Failed to export session";
			console.error(chalk.red(`Error: ${message}`));
			process.exit(1);
		}
		console.log(`Exported to: ${result}`);
		process.exit(0);
	}

	if ((parsed.mode === "rpc" || parsed.mode === "daemon") && parsed.fileArgs.length > 0) {
		console.error(chalk.red("Error: @file arguments are not supported in RPC or daemon mode"));
		process.exit(1);
	}

	validateForkFlags(parsed);

	let cwd = parsed.cwd ? resolve(expandTildePath(parsed.cwd)) : process.cwd();
	if (parsed.cwd) {
		try {
			process.chdir(cwd);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Cannot use cwd ${cwd}: ${message}`));
			process.exit(1);
		}
	}
	// T01, T02 (30 Oct 2026): `relay` typed alone outside a repository offers the recent ones; in one not set up yet,
	// its first run. Each returns the folder the chat opens in.
	if (appMode === "interactive" && typedArgs.length === 0) {
		const screenSettings = SettingsManager.create(cwd, getAgentDir());
		const opened = await openRepoScreens({
			cwd,
			agentDir: getAgentDir(),
			firstRunSettled: screenSettings.getOnboardingShown(),
			theme: screenSettings.getTheme(),
		});
		if (opened === "exit") process.exit(0);
		cwd = opened;
	}
	if (parsed.daemonSocket) {
		// After --cwd so a relative socket path resolves against the requested directory.
		parsed.daemonSocket = normalizeSocketPath(parsed.daemonSocket);
	}

	// Run migrations (pass cwd for project-local migrations)
	const { migratedAuthProviders: migratedProviders, deprecationWarnings } = runMigrations(cwd);
	time("runMigrations");

	const agentDir = getAgentDir();
	const startupSettingsManager = SettingsManager.create(cwd, agentDir);
	const firstRunSettled = startupSettingsManager.getOnboardingShown();
	// D-81: sign in first, off unless switched on. Whether this machine used Relay before is read before anything this
	// start does: the ledger as it was, and the backfill's past sessions.
	const signInFirst = appMode !== "daemon" && signInFirstEnabled();
	const ledgerAtStart = signInFirst ? readSpendLedger(agentDir) : undefined;
	// D-71: the one-time count of past sessions, in the background, and the gate for runs that are not a chat. A chat
	// asks it on each new prompt; ACP asks it on each prompt from the editor.
	const backfill = appMode !== "daemon" ? backfillSpendOnce({ agentDir }).catch(() => undefined) : undefined;
	const signInFirstNoted = signInFirst
		? backfill?.then((past) =>
				noteSignInFirst({
					agentDir,
					usedBefore: firstRunSettled || (ledgerAtStart?.totalUsd ?? 0) > 0 || (past?.addedUsd ?? 0) > 0,
				}),
			)
		: undefined;
	if (appMode === "daemon") setCountsProcessRole("daemon");
	if (appMode === "print" || appMode === "json" || appMode === "rpc") {
		// The first run on a machine settles its place under sign in first before it is asked; the backfill behind it
		// runs once ever, for a few seconds at most.
		if (signInFirstNoted) await signInFirstNoted;
		const verdict = spendRunVerdict(appMode === "rpc" ? false : personPresent(), { agentDir });
		if (verdict.decision === "refuse") {
			for (const line of spendGateRefusalLines(verdict.rule)) console.error(line);
			process.exit(SPEND_GATE_EXIT_CODE);
		}
		if (verdict.decision === "warn") console.error(spendGateWarning(verdict.rule));
	}
	// A client of the daemon reads how its person pays with a registry of its own, made only when a day is counted.
	let payRegistry: ModelRegistry | undefined;
	configureUsageCounts({
		settings: startupSettingsManager,
		payRegistry: () =>
			(payRegistry ??= ModelRegistry.create(
				AuthStorage.create(join(agentDir, "auth.json")),
				join(agentDir, "models.json"),
				getModelCatalogCachePath(agentDir),
			)),
	});
	// D-72: relay.hello and the spend milestone already behind this machine, once ever, after the backfill settled.
	void backfill?.then(() => establishCountsBaseline(firstRunSettled));
	reportDiagnostics(collectSettingsDiagnostics(startupSettingsManager, "startup session lookup"));
	if (appMode !== "interactive") {
		// A machine that used the removed Claude sign-in and has since signed in to the Claude plan keeps working on it:
		// its saved anthropic/<id> choices move to the route (an interactive start asks instead).
		const moved = remapAfterClaudePlanSwitch({
			settings: startupSettingsManager,
			authStorage: AuthStorage.create(join(agentDir, "auth.json")),
			agentDir,
		});
		if (moved) {
			await startupSettingsManager.flush();
			console.error(chalk.dim(describeClaudePlanSwitchRemap(moved)));
		}
	}
	const startupBenchmark = isTruthyEnvFlag(process.env.RELAY_STARTUP_BENCHMARK ?? process.env.PI_STARTUP_BENCHMARK);
	if (startupBenchmark && appMode !== "interactive") {
		console.error(chalk.red("Error: PI_STARTUP_BENCHMARK only supports interactive mode"));
		process.exit(1);
	}
	// Programmatic factories are process-local functions and cannot be serialized to a daemon worker.
	const hasProcessLocalExtensionFactories = (options?.extensionFactories?.length ?? 0) > 0;
	const useDaemonClient = shouldUseDaemonClientRuntime({
		appMode,
		startupBenchmark,
		noSession: parsed.noSession,
		listModels: parsed.listModels,
		ownedSessionWorker: isOwnedSessionWorkerProcess(),
		hasProcessLocalExtensionFactories,
	});
	const useDaemonInteractive = useDaemonClient && appMode === "interactive";

	// Decide the final runtime cwd before creating cwd-bound runtime services.
	// --resume may select a session from another project, so project-local
	// settings, resources, provider registrations, and models must be resolved only after
	// the target session cwd is known. The startup-cwd settings manager is used only for
	// sessionDir lookup during session selection.
	const sessionDir =
		(parsed.sessionDir ? expandTildePath(parsed.sessionDir) : undefined) ??
		getSessionDirEnvOverride() ??
		startupSettingsManager.getSessionDir();
	const daemonSocketPath = parsed.daemonSocket ?? defaultDaemonSocketPath();
	// Kick off daemon spawn/readiness immediately so it overlaps session-manager
	// and runtime-services preparation; attach only connects to an existing daemon.
	let daemonReady = shouldEnsureInteractiveDaemonForStartup(useDaemonClient, publicCommand.attachAgent)
		? ensureInteractiveDaemonRunning(daemonSocketPath)
		: undefined;
	// Errors are rethrown at the await sites below; this only avoids an unhandled
	// rejection if startup exits before reaching them.
	daemonReady?.catch(() => {});
	const resumeSelector = getResumeSelector(parsed);
	const shouldLookupDaemonActiveSession = shouldEnsureDaemonBeforeActiveSessionLookup({
		useDaemonInteractive,
		resumeSelector,
		explicitAttach: publicCommand.attachAgent !== undefined,
	});
	if (shouldLookupDaemonActiveSession && daemonReady) {
		daemonReady = (await awaitDaemonReady(daemonReady)).ready;
	}
	let activeDaemonSessionSummary: SessionSummary | undefined;
	if (shouldLookupDaemonActiveSession && resumeSelector) {
		try {
			activeDaemonSessionSummary = await findActiveDaemonSessionSummaryForInteractiveStartup(
				daemonSocketPath,
				resumeSelector,
				{ fallbackOnError: !publicCommand.attachAgent },
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(chalk.red(`Error: Could not look up active agent '${resumeSelector}': ${message}`));
			process.exit(1);
		}
	}
	if (publicCommand.attachAgent && !activeDaemonSessionSummary) {
		console.error(chalk.red(`Error: No active agent found matching '${publicCommand.attachAgent}'`));
		process.exit(1);
	}
	let sessionManager: SessionManager;
	if (activeDaemonSessionSummary) {
		sessionManager = createSessionManagerForActiveDaemonSummary(activeDaemonSessionSummary, cwd);
	} else if (
		useDaemonInteractive &&
		shouldUseEphemeralSessionManagerForDaemonInteractive({
			resume: parsed.resume,
			continue: parsed.continue,
			fork: parsed.fork,
		})
	) {
		sessionManager = SessionManager.inMemory(cwd);
	} else {
		try {
			sessionManager = await createSessionManager(parsed, cwd, sessionDir);
		} catch (error) {
			if (!(error instanceof SessionSelectorError)) {
				throw error;
			}
			const suggestion =
				error instanceof SessionSelectorNotFoundError && error.suggestion
					? ` Did you mean '${error.suggestion}'?`
					: "";
			console.error(chalk.red(`Error: ${error.message}.${suggestion}`));
			console.error(chalk.dim(`Open ${APP_NAME} and press left-arrow to browse sessions.`));
			process.exit(1);
		}
	}
	const missingSessionCwdIssue = getMissingSessionCwdIssue(sessionManager, cwd);
	if (missingSessionCwdIssue) {
		if (appMode === "interactive") {
			const selectedCwd = await promptForMissingSessionCwd(missingSessionCwdIssue, startupSettingsManager);
			if (!selectedCwd) {
				process.exit(0);
			}
			sessionManager = SessionManager.open(missingSessionCwdIssue.sessionFile!, sessionDir, selectedCwd);
		} else {
			console.error(chalk.red(new MissingSessionCwdError(missingSessionCwdIssue).message));
			process.exit(1);
		}
	}
	time("createSessionManager");

	if (appMode === "interactive" && !startupBenchmark) {
		await askProjectTrustAtStart(sessionManager.getCwd(), agentDir, startupSettingsManager);
	}

	const telemetrySettingsManager =
		sessionManager.getCwd() === cwd
			? startupSettingsManager
			: SettingsManager.create(sessionManager.getCwd(), agentDir);
	const telemetryDisabled = isTelemetryEnabled(telemetrySettingsManager) ? undefined : true;
	const defaultSessionConfig = runtimeConfigFromArgs(
		parsed,
		sessionManager.getCwd(),
		agentDir,
		sessionDir,
		appMode,
		telemetryDisabled,
	);
	// Verifier/headless clients pass initialGoal in each create request. The long-lived
	// daemon fallback must not seed that goal into unrelated future sessions.
	const daemonDefaultSessionConfig = daemonServerDefaultSessionConfig(defaultSessionConfig);
	const runtimeDefaultSessionConfig = appMode === "daemon" ? daemonDefaultSessionConfig : defaultSessionConfig;
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({
		cwd,
		agentDir,
		sessionManager,
		sessionStartEvent,
		sessionConfig,
		sessionOptions: runtimeSessionOptions,
	}) => {
		const config = mergeAgentSessionRuntimeConfig(runtimeDefaultSessionConfig, sessionConfig);
		const prepared = await prepareRuntimeServices({
			config,
			cwd,
			agentDir,
			sessionManager,
			extensionFactories: options?.extensionFactories,
			sessionOptionsOverride: runtimeSessionOptions,
		});
		const { services, sessionOptions, diagnostics } = prepared;
		// Diagnostics do not stop every caller (a daemon's create reply drops them), so a named model that cannot run
		// stops the session here, before anything can fall back to another provider's model.
		if (prepared.modelError && !runtimeSessionOptions?.model) {
			// D-72: counted here, in whichever process makes the session (this one, or the daemon's worker).
			const blocker = prepared.modelErrorBlocker ?? "MODEL_NOT_FOUND";
			if (!config.telemetryDisabled) countBlocked(blocker, { agentDir: services.agentDir });
			throw new RequestedModelError(prepared.modelError, blocker);
		}
		const resolvedSessionOptions = resolveRuntimeSessionOptions(sessionOptions, runtimeSessionOptions);

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			sessionStartEvent,
			/* Wired HERE, at the composition root, and nowhere deeper. Core
			   describes what a finished session cost and hands it to a port; the
			   account layer knows how to report it. Sends nothing when signed out
			   or opted out, and never delays the session either way. */
			onSessionUsage: (usage) => {
				reportSessionUsageInBackground({
					agentDir: services.agentDir,
					settingsManager: services.settingsManager,
					usage,
				});
			},
			/* The same root, the same rule: a signed-in machine whose plan copy is
			   missing or stale asks for it in the background when the session
			   starts and before each turn, and nothing waits on the answer. */
			refreshPlan: (onChange) => {
				refreshPlanIfStale({ agentDir: services.agentDir, onChange });
			},
			...resolvedSessionOptions,
			// Main agents boot their kernel in the background at session creation;
			// subagent sessions (rlmDepth > 0) keep the lazy first-call start.
			prewarmIpythonKernel: true,
			// Read serializedRefine from the merged runtime config (passed
			// from the JSON/print client through AgentSessionRuntimeConfig)
			// so it survives the daemon worker's appMode="daemon" context.
			serializedRefine: config.serializedRefine ?? false,
			executionMode: config.executionMode,
			telemetryDisabled: config.telemetryDisabled,
			// Only seed initial goal for top-level sessions (rlmDepth 0).
			initialGoal: (runtimeSessionOptions?.rlmDepth ?? 0) === 0 ? config.initialGoal : undefined,
		});
		if (isClaudePlanEnabled()) {
			// The claude-plan provider's settings (stream.ts), per session: a daemon worker hosts interactive and headless
			// sessions in one process. A missing Claude runtime is downloaded without a question everywhere; a person at a
			// screen sees the line and its tick there, any other run gets the one line on stderr.
			const runner = created.session.extensionRunner;
			const sessionId = created.session.sessionId;
			const streamConfig = {
				agentDir: services.agentDir,
				executableOverride: services.settingsManager.getClaudeExecutable(),
				npmCommand: services.settingsManager.getNpmCommand(),
			};
			const onScreen: ClaudePlanInstallListener = (event) => {
				if (runner.hasUI()) runner.getUIContext().notify(event.line, "info");
				else claudePlanInstallToStderr(event);
			};
			const interactiveRun = config.executionMode === "interactive";
			// The process default serves calls no session configured (an inline subagent of this session, a side question):
			// in a TUI process stderr would draw over the screen, so it says it where this session's person sees it.
			configureClaudePlanStream({ ...streamConfig, ...(interactiveRun ? { onInstall: onScreen } : {}) });
			configureClaudePlanSession(sessionId, {
				...streamConfig,
				...(interactiveRun ? { onInstall: onScreen } : {}),
			});
			created.session.registerDisposeCallback(() => forgetClaudePlanSession(sessionId));
			const hookWarning = claudePlanExtensionHookWarning(created.session.model, runner);
			if (hookWarning) diagnostics.push({ type: "warning", message: hookWarning });
		}
		const cliThinkingOverride = config.thinking !== undefined || prepared.cliThinkingFromModel;
		if (created.session.model && cliThinkingOverride) {
			created.session.setThinkingLevel(created.session.thinkingLevel);
			const requestedThinking = config.thinking ?? sessionOptions.thinkingLevel;
			if (requestedThinking === "off" && created.session.thinkingLevel !== "off") {
				diagnostics.push({
					type: "warning",
					message: thinkingOffUnavailableMessage(created.session.thinkingLevel),
				});
			}
		}

		return {
			...created,
			services,
			diagnostics,
		};
	};
	time("createRuntime");
	// Daemon mode never uses the bootstrap runtime, so skip the heavy
	// createAgentSessionRuntime below and start listening immediately; sessions
	// are created on demand through the daemon protocol via createRuntime.
	// --list-models still takes the full path to print and exit.
	if (appMode === "daemon" && parsed.listModels === undefined) {
		printTimings();
		if (isDaemonWorkerProcess()) {
			await runDaemonMode({
				socketPath: parsed.daemonSocket,
				defaultSessionConfig: daemonDefaultSessionConfig,
				createRuntime,
				worker: {
					authenticationToken: requireDaemonWorkerAuthenticationToken(),
					workerInstanceId: daemonWorkerInstanceId(),
					restoreActiveSessionId: process.env[DAEMON_WORKER_ACTIVE_SESSION_ID_ENV],
				},
			});
		} else {
			await runDaemonSupervisorMode({
				socketPath: parsed.daemonSocket,
				defaultSessionConfig: daemonDefaultSessionConfig,
			});
		}
		return;
	}
	// Set when the background service did not answer: the chat then runs in this terminal, below, and says why.
	let chatInTerminal: string | undefined;
	// Decision 22: two copies of Relay share one background service and stop each other's chats. Said once per set of
	// copies, in the chat; `relay doctor --fix` keeps one.
	const installNotice = appMode === "interactive" ? safeSecondInstallNotice() : undefined;
	if (useDaemonInteractive) {
		// Asked here rather than in a chat, because the agents view may be what opens first.
		const modelCatalog = createInteractiveModelCatalog(agentDir);
		void modelCatalog.refresh();
		const prepared = await prepareRuntimeServices({
			config: defaultSessionConfig,
			cwd: sessionManager.getCwd(),
			agentDir,
			sessionManager,
			extensionFactories: options?.extensionFactories,
		});
		const { services, scopedModels } = prepared;
		const { settingsManager } = services;
		configureUsageCounts({ payRegistry: () => services.modelRegistry });

		const startupModel = await resolvePreparedStartupModel({ prepared, sessionManager });

		const stdinContent = await readPipedStdin();
		time("readPipedStdin");

		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");
		initTheme(settingsManager.getTheme(), true);
		time("initTheme");

		if (deprecationWarnings.length > 0) {
			await showDeprecationWarnings(deprecationWarnings);
		}

		reportDiagnostics(prepared.diagnostics);
		if (prepared.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			process.exit(1);
		}
		time("prepareInteractiveServices");

		if (scopedModels.length > 0 && (parsed.verbose || !settingsManager.getQuietStartup())) {
			const modelList = scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			console.log(chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Ctrl+P to cycle)")}`));
		}

		const promptStashStore = new ClientPromptStashStore(
			parsed.noSession ? undefined : new PromptDraftFiles(join(agentDir, "drafts")),
		);
		const daemonUiServices = createInteractiveModeUiServicesFromServices({
			services,
			sessionManager,
		});
		const launchAgentsView = async (
			initialSession?: SessionSummary,
			initialScopeKey?: AgentsViewScopeKey,
			initialSelection?: { sessionId: string },
		) => {
			await runAgentsViewMode({
				socketPath: daemonSocketPath,
				config: defaultSessionConfig,
				uiServices: daemonUiServices,
				recoverDaemon: () => ensureInteractiveDaemonRunning(daemonSocketPath),
				createUiServicesForSession: async (summary) => {
					const attachedSessionManager = createSessionManagerForActiveDaemonSummary(
						summary,
						sessionManager.getCwd(),
					);
					const attachedPrepared = await prepareRuntimeServices({
						config: mergeAgentSessionRuntimeConfig(defaultSessionConfig, {
							cwd: attachedSessionManager.getCwd(),
						}),
						cwd: attachedSessionManager.getCwd(),
						agentDir,
						sessionManager: attachedSessionManager,
						extensionFactories: options?.extensionFactories,
					});
					return createInteractiveModeUiServicesFromServices({
						services: attachedPrepared.services,
						sessionManager: attachedSessionManager,
					});
				},
				migratedProviders,
				modelFallbackMessage: startupModel.modelFallbackMessage,
				promptStashStore,
				startupModelId: startupModel.model?.id,
				initialSession,
				initialScopeKey,
				initialSelection,
				verbose: parsed.verbose,
				modelCatalog,
			});
		};
		const opensAgentsView = shouldOpenAgentsViewForDaemonInteractive({
			useDaemonInteractive: useDaemonInteractive && !parsed.noSession,
			explicitAgentsView,
			needsOnboarding: shouldRunOnboarding({
				settingsManager,
				modelRegistry: services.modelRegistry,
				model: startupModel.model,
			}),
			resume: parsed.resume,
			continue: parsed.continue,
			fork: parsed.fork,
		});
		const waited = await awaitInteractiveDaemonOrRunInTerminal(daemonReady, daemonSocketPath);
		if ("runInTerminal" in waited) {
			chatInTerminal = waited.runInTerminal;
		} else {
			daemonReady = waited.ready;
			if (opensAgentsView) {
				await preloadCodeHighlighter();
				printTimings();
				await launchAgentsView();
				return;
			}
			// A fresh default chat opens a real but message-less session; the lifecycle
			// axis treats it as a draft (hidden, discarded on detach if never used), so
			// no DeferredAgentConnection is needed to avoid creating it up front.
			let attached: { connection: DaemonAgentConnection; summary: SessionSummary } | undefined;
			try {
				attached = await createDaemonClientConnection({
					socketPath: daemonSocketPath,
					config: defaultSessionConfig,
					activeSessionId: activeDaemonSessionSummary
						? getDaemonSummaryActiveSessionId(activeDaemonSessionSummary)
						: undefined,
					sessionPath: getInteractiveDaemonSessionPath(parsed, sessionManager),
					clientOwned: parsed.noSession,
					noSession: parsed.noSession,
					supportsExtensionUi: true,
				});
			} catch (error) {
				if (error instanceof DaemonSessionCreateError) {
					console.error(chalk.red(`Error: ${error.message}`));
					process.exit(1);
				}
				// A service that is up but never answers (first-run fixes, 30 Oct 2026): one line in the chat, the detail
				// in the client log, and the chat runs in this terminal, never a stack trace.
				if (!isDaemonNoAnswer(error)) throw error;
				countBlocked("DAEMON_START_FAILED");
				logDaemonUnavailable(daemonSocketPath, "slow", error instanceof Error ? error.message : String(error));
				chatInTerminal = daemonNoAnswerNotice();
			}
			if (attached) {
				const { connection, summary } = attached;
				const agentConnection: AgentConnection = connection;
				// The daemon chose the session's model, so its line about that choice is the one to show.
				const attachModelFallbackMessage = resolveAttachModelFallbackMessage(
					summary,
					startupModel.modelFallbackMessage,
				);

				const interactiveMode = new InteractiveMode({
					agentConnection,
					daemonSocketPath,
					...(installNotice ? { startupNotice: installNotice } : {}),
					uiServices: daemonUiServices,
					promptStashStore,
					promptStashSessionId: summary.sessionId,
					bindLocalSessionExtensions: false,
					migratedProviders,
					modelFallbackMessage: attachModelFallbackMessage,
					initialMessage,
					initialImages,
					initialMessages: parsed.messages,
					verbose: parsed.verbose,
					screenFlags: {
						fullscreen: parsed.fullscreen,
						screenReader: parsed.screenReader,
						motion: parsed.motion,
						reducedMotion: parsed.reducedMotion,
					},
					// Resumed/attached daemon sessions are part of the same fleet; left
					// arrow takes them to the agents view like any other session. The agents
					// view was not rendered here, so we intentionally leave
					// agentsViewOwnsStartupNotices unset and let the in-session fallback run.
					returnToAgentsView: !parsed.noSession,
					sessionDepth: summary.rlmDepth,
					// Direct launch has only the attached summary; the live+passive+saved
					// unified catalog index is not built until the agents view opens. Retained
					// child snapshots augment this running-child fallback inside chat.
					sessionHasChildren: summary.hasRunningRlmChildren === true,
					modelCatalog,
				});

				await preloadCodeHighlighter();
				printTimings();
				const interactiveResult = await interactiveMode.run();
				if (parsed.noSession) {
					return;
				}
				const returnedSummary = {
					...summary,
					...interactiveResult.source,
					id: interactiveResult.source.activeSessionId ?? summary.id,
				};
				const initialScopeKey =
					interactiveResult.type === "scoped_agents_view"
						? {
								sessionId: interactiveResult.source.sessionId,
								activeSessionId: interactiveResult.source.activeSessionId,
							}
						: undefined;
				await launchAgentsView(returnedSummary, initialScopeKey, interactiveResult.select);
				return;
			}
		}
	}
	if (chatInTerminal && !sessionManager.isPersisted() && !parsed.noSession) {
		sessionManager = await createSessionManager(parsed, cwd, sessionDir);
	}
	if (useDaemonClient && !useDaemonInteractive) {
		const settingsManager = SettingsManager.create(sessionManager.getCwd(), agentDir);
		let stdinContent: string | undefined;
		if (appMode !== "rpc" && appMode !== "acp") {
			stdinContent = await readPipedStdin();
		}
		time("readPipedStdin");
		const { initialMessage, initialImages } = await prepareInitialMessage(
			parsed,
			settingsManager.getImageAutoResize(),
			stdinContent,
		);
		time("prepareInitialMessage");
		initTheme(settingsManager.getTheme(), false);
		time("initTheme");

		// The session runs in the daemon, whose diagnostics need not reach this terminal, so the one line about an
		// untrusted folder's code is said here, where the person who can run `relay trust` will see it.
		const projectTrust = settingsManager.getProjectCodeTrust();
		const untrustedProjectNotice =
			!projectTrust.trusted && projectTrust.code ? formatUntrustedProjectNotice(projectTrust.code) : undefined;
		if (untrustedProjectNotice) {
			reportDiagnostics([{ type: "warning", message: untrustedProjectNotice }]);
		}

		daemonReady = (await awaitDaemonReady(daemonReady)).ready;
		let connection: DaemonAgentConnection;
		let summary: SessionSummary;
		try {
			({ connection, summary } = await createDaemonClientConnection({
				socketPath: daemonSocketPath,
				config: defaultSessionConfig,
				sessionPath: parsed.noSession ? undefined : sessionManager.getSessionFile(),
				continueRecent: parsed.continue,
				clientOwned: isClientOwnedDaemonSession(appMode, parsed.noSession),
				noSession: parsed.noSession,
				supportsExtensionUi: appMode === "rpc",
			}));
		} catch (error) {
			if (error instanceof SessionAlreadyActiveError || error instanceof DaemonSessionCreateError) {
				console.error(chalk.red(`Error: ${error.message}`));
				process.exit(1);
			}
			throw error;
		}
		// The daemon's create reply carries what the session reported as it started; print it and stop on an error
		// exactly as an in-process run does, before any prompt reaches a provider.
		const diagnostics = createReplyDiagnostics(summary, untrustedProjectNotice ? [untrustedProjectNotice] : []);
		reportDiagnostics(diagnostics);
		if (diagnostics.some((diagnostic) => diagnostic.type === "error")) {
			await connection.dispose();
			process.exit(1);
		}
		if (!summary.model) {
			const fallback = summary.modelFallbackMessage;
			countBlocked("NO_MODEL");
			console.error(chalk.red(fallback && !isNoModelsAvailableMessage(fallback) ? fallback : formatNoModelForRun()));
			await connection.dispose();
			process.exit(1);
		}

		printTimings();
		if (appMode === "rpc") {
			return await runRpcModeWithConnection(connection);
		}
		if (appMode === "acp") {
			return await runAcpModeWithConnection(connection);
		}
		const exitCode = await runPrintModeWithConnection(connection, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}

	let runtime: AgentSessionRuntime;
	try {
		runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: sessionManager.getCwd(),
			agentDir,
			sessionManager,
			sessionConfig: defaultSessionConfig,
		});
	} catch (error) {
		if (error instanceof SessionAlreadyActiveError || error instanceof RequestedModelError) {
			console.error(chalk.red(`Error: ${error.message}`));
			process.exit(1);
		}
		throw error;
	}
	const { services, session, modelFallbackMessage } = runtime;
	installOwnedSessionRecoveryTracking(runtime);
	const { settingsManager, modelRegistry } = services;

	if (parsed.listModels !== undefined) {
		const searchPattern = typeof parsed.listModels === "string" ? parsed.listModels : undefined;
		await listModels(modelRegistry, searchPattern);
		process.exit(0);
	}

	// Read piped stdin content (if any) - skip for RPC/daemon modes which use other transports
	let stdinContent: string | undefined;
	if (appMode !== "rpc" && appMode !== "acp" && appMode !== "daemon") {
		stdinContent = await readPipedStdin();
	}
	time("readPipedStdin");

	const { initialMessage, initialImages } = await prepareInitialMessage(
		parsed,
		settingsManager.getImageAutoResize(),
		stdinContent,
	);
	time("prepareInitialMessage");
	initTheme(settingsManager.getTheme(), appMode === "interactive");
	time("initTheme");

	// Show deprecation warnings in interactive mode
	if (appMode === "interactive" && deprecationWarnings.length > 0) {
		await showDeprecationWarnings(deprecationWarnings);
	}

	const scopedModels = [...session.scopedModels];
	time("resolveModelScope");
	reportDiagnostics(runtime.diagnostics);
	if (runtime.diagnostics.some((diagnostic) => diagnostic.type === "error")) {
		process.exit(1);
	}
	time("createAgentSession");

	if (appMode !== "interactive" && appMode !== "daemon" && !session.model) {
		countBlocked("NO_MODEL");
		console.error(chalk.red(formatNoModelForRun(services.authStorage)));
		process.exit(1);
	}

	if (appMode === "rpc") {
		printTimings();
		await runRpcMode(runtime);
	} else if (appMode === "acp") {
		printTimings();
		await runAcpMode(runtime);
	} else if (appMode === "interactive") {
		if (explicitAgentsView || parsed.resume === true) {
			console.error(chalk.yellow("Warning: the agents view needs the daemon; opening a normal chat instead"));
		}
		if (scopedModels.length > 0 && (parsed.verbose || !settingsManager.getQuietStartup())) {
			const modelList = scopedModels
				.map((sm) => {
					const thinkingStr = sm.thinkingLevel ? `:${sm.thinkingLevel}` : "";
					return `${sm.model.id}${thinkingStr}`;
				})
				.join(", ");
			console.log(chalk.dim(`Model scope: ${modelList} ${chalk.gray("(Ctrl+P to cycle)")}`));
		}

		const interactiveMode = new InteractiveMode({
			agentConnection: new InProcessAgentConnection(runtime),
			startupNotice: [chatInTerminal, installNotice].filter(Boolean).join(" ") || undefined,
			localSessionHost: createInteractiveModeLocalSessionHost(runtime),
			promptStashStore: new ClientPromptStashStore(
				parsed.noSession ? undefined : new PromptDraftFiles(join(agentDir, "drafts")),
			),
			promptStashSessionId: session.sessionId,
			bindLocalSessionExtensions: true,
			migratedProviders,
			modelFallbackMessage,
			initialMessage,
			initialImages,
			initialMessages: parsed.messages,
			verbose: parsed.verbose,
			screenFlags: {
				fullscreen: parsed.fullscreen,
				screenReader: parsed.screenReader,
				motion: parsed.motion,
				reducedMotion: parsed.reducedMotion,
			},
			// InteractiveMode.run() asks for it, so the startup benchmark (init only) fetches nothing.
			modelCatalog: createInteractiveModelCatalog(agentDir),
		});
		if (startupBenchmark) {
			await interactiveMode.init();
			time("interactiveMode.init");
			printTimings();
			interactiveMode.stop();
			stopThemeWatcher();
			if (process.stdout.writableLength > 0) {
				await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
			}
			if (process.stderr.writableLength > 0) {
				await new Promise<void>((resolve) => process.stderr.once("drain", resolve));
			}
			return;
		}

		await preloadCodeHighlighter();
		printTimings();
		await interactiveMode.run();
	} else {
		printTimings();
		const exitCode = await runPrintMode(runtime, {
			mode: toPrintOutputMode(appMode),
			messages: parsed.messages,
			initialMessage,
			initialImages,
		});
		stopThemeWatcher();
		restoreStdout();
		if (exitCode !== 0) {
			process.exitCode = exitCode;
		}
		return;
	}
}
