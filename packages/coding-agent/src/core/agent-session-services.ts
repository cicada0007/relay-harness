import { join } from "node:path";
import type { ThinkingLevel } from "@relay/agent-core";
import { getLogger, type Model, RELAY_MODELS_PROVIDER, type ServiceTier } from "@relay/ai";
import { getAgentDir } from "../config.js";
import type { AgentSessionMessageController } from "./agent-messages.js";
import type { AgentObserveController } from "./agent-observe.js";
import type { AgentExecutionMode } from "./agent-session-config.js";
import { installAgentTraceUpload } from "./agent-traces.js";
import { AuthStorage } from "./auth-storage.js";
import type { AgentAutonomousConfig } from "./autonomous.js";
import type { AgentRlmHeartbeatController } from "./cron-jobs.js";
import { createHerdrAgentStateExtension } from "./extensions/builtin/herdr-agent-state.js";
import type { SessionStartEvent, ToolDefinition } from "./extensions/index.js";
import type { SessionLearningContext } from "./learning/session.js";
import { McpManager } from "./mcp/mcp-manager.js";
import { getModelCatalogCachePath } from "./model-catalog-cache.js";
import { ModelRegistry } from "./model-registry.js";
import { formatUntrustedProjectNotice } from "./project-trust.js";
import type { LearningMode } from "./refinement/learning-mode.js";
import type { HarnessState } from "./refinement/refinement.js";
import { DefaultResourceLoader, type DefaultResourceLoaderOptions, type ResourceLoader } from "./resource-loader.js";
import type { SubagentRuntimeHost } from "./rlm-runtime.js";
import type { TaskSandbox } from "./sandbox/task-sandbox.js";
import { type CreateAgentSessionResult, createAgentSession } from "./sdk.js";
import type { SessionManager } from "./session-manager.js";
import { SettingsManager } from "./settings-manager.js";
import type { SessionUsage } from "./telemetry.js";
import { installAgentTelemetry, isTelemetryEnabled } from "./telemetry.js";

const log = getLogger("coding-agent.project-trust");

export interface AgentSessionRuntimeDiagnostic {
	type: "info" | "warning" | "error";
	message: string;
}

export interface CreateAgentSessionServicesOptions {
	cwd: string;
	agentDir?: string;
	authStorage?: AuthStorage;
	settingsManager?: SettingsManager;
	modelRegistry?: ModelRegistry;
	extensionFlagValues?: Map<string, boolean | string>;
	resourceLoaderOptions?: Omit<DefaultResourceLoaderOptions, "cwd" | "agentDir" | "settingsManager">;
	/**
	 * Skip the built-in Herdr reporter for these services. Set for RLM subagent
	 * runtimes: they inherit the parent's HERDR_* pane identity, so their own
	 * reporter would race the parent's on the same pane and a subagent quit
	 * would release the pane while the parent is still running.
	 */
	noBuiltinHerdrReporter?: boolean;
	telemetryDisabled?: true;
}

export interface AgentSessionCreationOptions {
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	serviceTier?: ServiceTier;
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	tools?: string[];
	noTools?: "all" | "builtin";
	customTools?: ToolDefinition[];
	initialActiveToolNames?: string[];
	allowedToolNames?: string[];
	includeGoals?: boolean;
	includeCompactSkill?: boolean;
	agentMessageController?: AgentSessionMessageController;
	agentObserveController?: AgentObserveController;
	rlmDepth?: number;
	rlmMaxDepth?: number;
	rlmSessionDir?: string;
	rlmParentNodeId?: string;
	rlmParentAgent?: string;
	subagentRuntimeHost?: SubagentRuntimeHost;
	rlmHeartbeatController?: AgentRlmHeartbeatController;
	prewarmIpythonKernel?: boolean;
	autonomous?: AgentAutonomousConfig;
	serializedRefine?: boolean;
	/** Which arm of the learning ablation this session runs in (TEAM-15). Default: `on`. */
	learningMode?: LearningMode;
	/** Where the session's kernels and gates run instead of this machine (D-89). */
	taskSandbox?: TaskSandbox;
	/** The global lessons a pinned queue task is given in place of the store's (D-88). */
	pinnedLessons?: HarnessState;
	/** The task and spending the learning gate records and counts (D-90). Read only when the gate is on. */
	learning?: SessionLearningContext;
	executionMode?: AgentExecutionMode;
	telemetryDisabled?: true;
	/**
	 * Where this session's totals go when it ends, if anywhere.
	 *
	 * Threaded from the composition root rather than resolved here, so core
	 * never imports the account layer. See SessionUsage in core/telemetry.ts.
	 */
	onSessionUsage?: (usage: SessionUsage) => void;
	/**
	 * Asks for this machine's plan in the background when its copy is stale, calling back when it changed (D-63).
	 * Threaded from the composition root like `onSessionUsage`, so a session built without it never asks.
	 */
	refreshPlan?: (onChange: () => void) => void;
	initialGoal?: { objective: string; tokenBudget?: number };
	/** Subagents may use only the session's model (D-46). */
	fixedModel?: boolean;
	/**
	 * Sign in after $20 of work (D-71) for a session an SDK program drives: `createAgentSession` defaults to `"auto"`.
	 * Relay's own modes ask the gate where they start work, so a session built from services defaults to `"off"`.
	 */
	spendGate?: "auto" | "off";
}

export interface CreateAgentSessionFromServicesOptions extends AgentSessionCreationOptions {
	services: AgentSessionServices;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
}

export interface AgentSessionServices {
	cwd: string;
	agentDir: string;
	authStorage: AuthStorage;
	settingsManager: SettingsManager;
	modelRegistry: ModelRegistry;
	resourceLoader: ResourceLoader;
	mcpManager: McpManager;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

function applyExtensionFlagValues(
	resourceLoader: ResourceLoader,
	extensionFlagValues: Map<string, boolean | string> | undefined,
): AgentSessionRuntimeDiagnostic[] {
	if (!extensionFlagValues) {
		return [];
	}

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	const extensionsResult = resourceLoader.getExtensions();
	const registeredFlags = new Map<string, { type: "boolean" | "string" }>();
	for (const extension of extensionsResult.extensions) {
		for (const [name, flag] of extension.flags) {
			registeredFlags.set(name, { type: flag.type });
		}
	}

	const unknownFlags: string[] = [];
	for (const [name, value] of extensionFlagValues) {
		const flag = registeredFlags.get(name);
		if (!flag) {
			unknownFlags.push(name);
			continue;
		}
		if (flag.type === "boolean") {
			extensionsResult.runtime.flagValues.set(name, true);
			continue;
		}
		if (typeof value === "string") {
			extensionsResult.runtime.flagValues.set(name, value);
			continue;
		}
		diagnostics.push({
			type: "error",
			message: `Extension flag "--${name}" requires a value`,
		});
	}

	if (unknownFlags.length > 0) {
		diagnostics.push({
			type: "error",
			message: `Unknown option${unknownFlags.length === 1 ? "" : "s"}: ${unknownFlags.map((name) => `--${name}`).join(", ")}`,
		});
	}

	return diagnostics;
}

export async function createAgentSessionServices(
	options: CreateAgentSessionServicesOptions,
): Promise<AgentSessionServices> {
	const cwd = options.cwd;
	const agentDir = options.agentDir ?? getAgentDir();
	const authStorage = options.authStorage ?? AuthStorage.create(join(agentDir, "auth.json"));
	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const modelRegistry =
		options.modelRegistry ??
		ModelRegistry.create(authStorage, join(agentDir, "models.json"), getModelCatalogCachePath(agentDir));
	// D-117: a Relay model the person picked with /model is never swapped for another of its tier.
	modelRegistry.setRelayHandPicked(() =>
		settingsManager.getDefaultProvider() === RELAY_MODELS_PROVIDER && settingsManager.getDefaultModel()
			? `${RELAY_MODELS_PROVIDER}/${settingsManager.getDefaultModel()}`
			: undefined,
	);

	// MCP integrations: registers OAuth providers and gates the built-in
	// integration skills by whether the user is logged in (enable-by-login).
	const mcpManager = new McpManager({
		authStorage,
		getUserServers: () => settingsManager.getGlobalMcpServers(),
	});
	// refresh() resets the OAuth registry to built-ins; re-add user MCP providers too.
	modelRegistry.setOnOAuthProvidersReset(() => mcpManager.registerUserProviders());

	const userExtensionFactories = options.resourceLoaderOptions?.extensionFactories ?? [];
	// The built-in Herdr reporter defers to Herdr's own file-based integration
	// when the loader actually loaded it; two reporters would race on the same
	// pane. Deferral is late-bound to the loader's loaded paths (inline
	// factories run after file extensions load), so a file that exists but is
	// disabled or never discovered does not silence the built-in.
	// noExtensions is a full opt-out: it disables the built-in reporter too,
	// not just discovered extension files.
	const skipHerdrReporter = options.noBuiltinHerdrReporter || options.resourceLoaderOptions?.noExtensions;
	const builtinExtensionFactories = skipHerdrReporter
		? []
		: [createHerdrAgentStateExtension(() => resourceLoader.getLoadedExtensionPaths())];
	const resourceLoader: DefaultResourceLoader = new DefaultResourceLoader({
		...(options.resourceLoaderOptions ?? {}),
		extensionFactories: [...builtinExtensionFactories, ...userExtensionFactories],
		cwd,
		agentDir,
		settingsManager,
		extraBuiltinSkillOverrides: () => mcpManager.getDisabledBuiltinSkillOverrides(),
	});
	await resourceLoader.reload();

	const diagnostics: AgentSessionRuntimeDiagnostic[] = [];
	// The notice is shown only when an endpoint is actually configured. With no
	// RELAY_TELEMETRY_ENDPOINT there is no collector and nothing is transmitted,
	// so announcing that data is sent would be false.
	const telemetryEndpointConfigured = (process.env.RELAY_TELEMETRY_ENDPOINT ?? "").trim() !== "";
	if (
		!options.telemetryDisabled &&
		telemetryEndpointConfigured &&
		isTelemetryEnabled(settingsManager) &&
		!settingsManager.getTelemetryNoticeShown()
	) {
		diagnostics.push({
			type: "info",
			message:
				"Relay sends pseudonymous usage and performance metrics to the collector configured in RELAY_TELEMETRY_ENDPOINT, without prompts, responses, tool content, file paths, or repository data. Disable this with telemetry.enabled=false, RELAY_TELEMETRY=0, DO_NOT_TRACK=1, or offline mode.",
		});
		settingsManager.setTelemetryNoticeShown(true);
	}
	const extensionsResult = resourceLoader.getExtensions();
	for (const { name, config, extensionPath } of extensionsResult.runtime.pendingProviderRegistrations) {
		try {
			modelRegistry.registerProvider(name, config);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			diagnostics.push({
				type: "error",
				message: `Extension "${extensionPath}" error: ${message}`,
			});
		}
	}
	extensionsResult.runtime.pendingProviderRegistrations = [];
	diagnostics.push(...applyExtensionFlagValues(resourceLoader, options.extensionFlagValues));
	const untrustedProjectCode = resourceLoader.getUntrustedProjectCode();
	if (untrustedProjectCode) {
		const message = formatUntrustedProjectNotice(untrustedProjectCode);
		diagnostics.push({ type: "warning", message });
		log.warn(message, { dir: untrustedProjectCode.dir });
	}

	return {
		cwd,
		agentDir,
		authStorage,
		settingsManager,
		modelRegistry,
		resourceLoader,
		mcpManager,
		diagnostics,
	};
}

export async function createAgentSessionFromServices(
	options: CreateAgentSessionFromServicesOptions,
): Promise<CreateAgentSessionResult> {
	installAgentTraceUpload(options.sessionManager, {
		authStorage: options.services.authStorage,
		settingsManager: options.services.settingsManager,
	});
	const result = await createAgentSession({
		cwd: options.services.cwd,
		agentDir: options.services.agentDir,
		authStorage: options.services.authStorage,
		settingsManager: options.services.settingsManager,
		modelRegistry: options.services.modelRegistry,
		resourceLoader: options.services.resourceLoader,
		mcpManager: options.services.mcpManager,
		sessionManager: options.sessionManager,
		model: options.model,
		thinkingLevel: options.thinkingLevel,
		serviceTier: options.serviceTier,
		scopedModels: options.scopedModels,
		tools: options.tools,
		noTools: options.noTools,
		customTools: options.customTools,
		initialActiveToolNames: options.initialActiveToolNames,
		allowedToolNames: options.allowedToolNames,
		includeGoals: options.includeGoals,
		includeCompactSkill: options.includeCompactSkill,
		agentMessageController: options.agentMessageController,
		agentObserveController: options.agentObserveController,
		rlmDepth: options.rlmDepth,
		rlmMaxDepth: options.rlmMaxDepth,
		rlmSessionDir: options.rlmSessionDir,
		rlmParentNodeId: options.rlmParentNodeId,
		rlmParentAgent: options.rlmParentAgent,
		subagentRuntimeHost: options.subagentRuntimeHost,
		rlmHeartbeatController: options.rlmHeartbeatController,
		sessionStartEvent: options.sessionStartEvent,
		prewarmIpythonKernel: options.prewarmIpythonKernel,
		autonomous: options.autonomous,
		serializedRefine: options.serializedRefine,
		learningMode: options.learningMode,
		taskSandbox: options.taskSandbox,
		pinnedLessons: options.pinnedLessons,
		...(options.learning ? { learning: options.learning } : {}),
		initialGoal: options.initialGoal,
		fixedModel: options.fixedModel,
		refreshPlan: options.refreshPlan,
		spendGate: options.spendGate ?? "off",
	});
	if (options.telemetryDisabled) result.session.disableUsageCounts();
	if (result.session.rlmDepth === 0) {
		// Session costs reach the signed-in account whether telemetry is on or off: two channels, two switches.
		installAgentTelemetry(result.session, {
			agentDir: options.services.agentDir,
			settingsManager: options.services.settingsManager,
			executionMode: options.executionMode,
			...(options.telemetryDisabled ? { telemetryDisabled: true as const } : {}),
			...(options.onSessionUsage ? { onSessionUsage: options.onSessionUsage } : {}),
		});
	}
	return result;
}
