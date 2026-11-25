import type { ServiceTier, Transport } from "@relay/ai";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import lockfile from "proper-lockfile";
import { CONFIG_DIR_NAME, getAgentDir } from "../config.js";
import {
	findProjectTrust,
	inspectProjectCode,
	type ProjectCode,
	type ProjectCommandSettingKey,
	type ProjectTrustScope,
	trustProjectCode,
} from "./project-trust.js";
import { readTaskLimitSetting, type TaskLimitSetting } from "./relay-credits/limits.js";

const RECENT_MODELS_LIMIT = 20;
export const DEFAULT_IDLE_EVICTION_MINUTES = 90;

export interface CompactionSettings {
	enabled?: boolean; // default: true
	reserveTokens?: number; // default: 16384
	keepRecentTokens?: number; // default: 20000
	agentCallable?: boolean; // default: true - expose the compact skill so the model can request compaction
}

export interface BranchSummarySettings {
	reserveTokens?: number; // default: 16384 (tokens reserved for prompt + LLM response)
	skipPrompt?: boolean; // default: false - when true, skips "Summarize branch?" prompt and defaults to no summary
}

export interface AutoRefineSettings {
	enabled?: boolean; // default: true
	turnInterval?: number; // default: 25 assistant turns
	compact?: boolean; // default: true
	cooldownMs?: number; // default: 20 minutes
}

/**
 * Safe local learning (D-90). Read from the global settings file only: a repository's settings can neither turn the gate
 * off nor give learning more to spend.
 */
export interface LearningSettings {
	proposals?: boolean; // default: false. On: a new or changed lesson is a proposal, used only once it passes the gate
	sessionUsd?: number; // default: 0.25. Learning's own ceiling per session, with proposals on
	dayUsd?: number; // default: 1. Learning's own ceiling per UTC day on this machine, with proposals on
	replay?: {
		capUsd?: number; // default: 0, which means no replay. Replay runs only under a cap given here
		tasks?: number; // default: 5. How many recorded tasks a proposal is replayed against
	};
}

export interface ProviderRetrySettings {
	timeoutMs?: number; // SDK/provider request timeout in milliseconds
	maxRetries?: number; // SDK/provider retry attempts
	maxRetryDelayMs?: number; // default: 60000 (max server-requested delay before failing)
	idleTimeoutMs?: number; // default: 300000 (stop and retry a model response that sends nothing for this long; 0 disables)
}

export interface RetrySettings {
	enabled?: boolean; // default: true
	maxRetries?: number; // default: 10 (M04)
	baseDelayMs?: number; // default: 8000 (backoff: 8s, 16s, then the cap)
	maxDelayMs?: number; // default: 30000 (cap on the backoff between retries)
	unattendedBudgetMs?: number; // default: 7200000 (how long an autonomous run or active goal keeps retrying; 0 stops at maxRetries)
	provider?: ProviderRetrySettings;
}

export interface TerminalSettings {
	showImages?: boolean; // default: true (show image type and dimensions)
	clearOnShrink?: boolean; // default: false (clear empty rows when content shrinks)
	showTerminalProgress?: boolean; // default: false (OSC 9;4 terminal progress indicators)
	fullscreen?: boolean; // default: false (inline). Opt-in alternate-screen rendering with a scrollable transcript
	motion?: "full" | "reduced" | "off"; // default: unset (RELAY_MOTION, then macOS Reduce motion, then full)
	fullscreenMouse?: boolean; // default: true
}

export interface ImageSettings {
	autoResize?: boolean; // default: true (resize images to 2000x2000 max for better model compatibility)
	blockImages?: boolean; // default: false - when true, prevents all images from being sent to LLM providers
}

export interface ThinkingBudgetsSettings {
	minimal?: number;
	low?: number;
	medium?: number;
	high?: number;
}

export type MermaidRenderingMode = "off" | "final" | "streaming";

export interface MarkdownSettings {
	codeBlockIndent?: string; // default: "  "
	mermaid?: MermaidRenderingMode; // default: "streaming"
}

export interface BundledSkillsSettings {
	websearch?: boolean; // default: true
}

/** The Claude plan route (on unless RELAY_CLAUDE_PLAN=0). */
export interface ClaudePlanSettings {
	/**
	 * An absolute path to a Claude Code binary to run instead of the one Relay's Claude Agent SDK runtime ships. Read from
	 * the global settings only: it names a program, so a project's settings cannot set it.
	 */
	executable?: string;
	/**
	 * Lets autonomous mode, /unattended and relay queue run on Claude plan models, which count against the plan's limits.
	 * Off unless true; read from the global settings only, so a project cannot opt a person in.
	 */
	allowUnattended?: boolean;
}

export interface WarningSettings {
	anthropicExtraUsage?: boolean; // default: true
}

export type TransportSetting = Transport;

/**
 * Package source for npm/git packages.
 * - String form: load all resources from the package
 * - Object form: filter which resources to load
 */
export type PackageSource =
	| string
	| {
			source: string;
			extensions?: string[];
			skills?: string[];
			prompts?: string[];
			themes?: string[];
	  };

/**
 * Remote/local MCP server an integration connects to. Built-in integrations
 * (Linear/Notion) are defined in the ai/mcp catalog; this is for user-declared
 * servers. The kernel-side integration package reads creds from auth.json
 * (`mcp:<name>`); login/refresh run host-side.
 */
export type McpServerConfig =
	| {
			type: "http";
			url: string;
			headers?: Record<string, string>;
			/** Env var holding a static bearer token (skips OAuth). */
			bearerTokenEnvVar?: string;
			/** Use the generic OAuth login flow for this server. */
			oauth?: boolean;
			/** Force-disable even when credentials exist. */
			enabled?: boolean;
			enabledTools?: string[];
			disabledTools?: string[];
			startupTimeoutMs?: number;
			callTimeoutMs?: number;
	  }
	| {
			type: "stdio";
			command: string;
			args?: string[];
			cwd?: string;
			/** Environment variables resolved from the kernel environment. */
			env?: Record<string, { env: string }>;
			enabled?: boolean;
			enabledTools?: string[];
			disabledTools?: string[];
			startupTimeoutMs?: number;
			callTimeoutMs?: number;
	  };

/** How thinking blocks render in chat: one collapsed line, the full block, or nothing. */
export type ThinkingDisplay = "collapsed" | "expanded" | "hidden";

export interface Settings {
	/**
	 * D-119: the default model is a Relay model that first run chose because the person had nothing of their own, not one
	 * they picked with /model. Any model a person picks clears it.
	 */
	relayAutoDefault?: boolean;
	onboardingShown?: boolean;
	onboardingCompleted?: boolean;
	/** The first-run step a person left without finishing or saying "not now", so the next start resumes there. */
	onboardingStep?: string;
	/** C01 (30 Oct 2026): the version the chat's welcome banner last showed for; it shows again only after an update. */
	lastWelcomeVersion?: string;
	defaultProvider?: string;
	defaultModel?: string;
	recentModels?: string[]; // "provider/id" keys, most-recently-used first
	defaultThinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	defaultServiceTier?: ServiceTier;
	rlmMaxDepth?: number; // default for new sessions; unset falls through to RLM_MAX_DEPTH, then 2
	rlmChildIdleTimeoutMs?: number; // a subagent silent this long is stopped; default: 1800000, 0 disables
	idleEvictionMinutes?: number | "off"; // global daemon policy; default: 90
	transport?: TransportSetting; // default: "auto"
	steeringMode?: "all" | "one-at-a-time";
	followUpMode?: "all" | "one-at-a-time";
	theme?: string;
	diffColors?: "default" | "colour-blind"; // diff palette; colour-blind is blue added, orange removed; default: "default"
	compaction?: CompactionSettings;
	autoRefine?: AutoRefineSettings;
	learning?: LearningSettings;
	agentTraces?: AgentTracesSettings;
	telemetry?: TelemetrySettings;
	branchSummary?: BranchSummarySettings;
	retry?: RetrySettings;
	thinkingDisplay?: ThinkingDisplay; // How thinking blocks render in chat; default: "hidden" (spec tweak 3, 25 Nov 2026)
	shellPath?: string; // Custom shell path (e.g., for Cygwin users on Windows)
	quietStartup?: boolean;
	/**
	 * Report what a session cost to the Relay account this machine is signed
	 * into. Default TRUE — opt-out, not opt-in.
	 *
	 * The default is deliberate and narrow. It applies only when somebody has
	 * signed in with /account login, which is itself a choice, and what it sends
	 * is counts and money — never a path, a prompt or a repository. A signed-out
	 * harness reports nothing regardless of this value, because there is no
	 * account to report to.
	 */
	relayUsageReporting?: boolean;
	sandboxChecks?: boolean; // Run relay queue checks in Relay's sandboxes when signed in (D-50); default: true
	e2bTasks?: boolean; // Run relay queue tasks and their checks in E2B with E2B_API_KEY (D-89); read from the global settings only; RELAY_E2B_TASKS wins; default: false
	dependencyCache?: boolean; // Give a new queue worktree a kept install when its lockfile matches (REPO-10); default: true
	dependencyCacheMaxGb?: number; // How much the dependency cache may hold, in GB (REPO-10); default: 10
	setupProposals?: boolean; // Ask the model for setup commands a repository's files do not name, and one fix for a failing one (REPO-05); default: true
	shellCommandPrefix?: string; // Prefix prepended to every bash command (e.g., "shopt -s expand_aliases" for alias support)
	npmCommand?: string[]; // Command used for npm package lookup/install operations, argv-style (e.g., ["mise", "exec", "node@20", "--", "npm"])
	claude?: ClaudePlanSettings; // The Claude plan route's settings
	mcpServers?: Record<string, McpServerConfig>; // User-declared MCP servers (name → config); built-ins are in the ai/mcp catalog
	packages?: PackageSource[]; // Array of npm/git package sources (string or object with filtering)
	extensions?: string[]; // Array of local extension file paths or directories
	skills?: string[]; // Array of local skill file paths or directories
	prompts?: string[]; // Array of local prompt template paths or directories
	themes?: string[]; // Array of local theme file paths or directories
	enableSkillCommands?: boolean; // default: true - register skills as /skill:name commands
	bundledSkills?: BundledSkillsSettings; // Configure built-in skills shipped with Relay
	enableBuiltinSkills?: boolean; // default: true - load built-in skills shipped with relay
	terminal?: TerminalSettings;
	images?: ImageSettings;
	enabledModels?: string[]; // Model patterns for cycling (same format as --models CLI flag)
	models?: ModelsSettings; // How relay queue routes tasks to models (D-46)
	meta?: MetaSettings; // The meta-harness's settings, used only while RELAY_META is on (D-98)
	credits?: CreditsSettings; // Tasks on Relay's models (pricing v5, D-118); read from the global settings only
	treeFilterMode?: "default" | "no-tools" | "user-only" | "labeled-only" | "all"; // Default: "user-only"
	thinkingBudgets?: ThinkingBudgetsSettings; // Custom token budgets for thinking levels
	editorPaddingX?: number; // Horizontal padding for input editor (default: 0)
	autocompleteMaxVisible?: number; // Max visible items in autocomplete dropdown (default: 5)
	showHardwareCursor?: boolean; // Show terminal cursor while still positioning it for IME
	markdown?: MarkdownSettings;
	warnings?: WarningSettings;
	sessionDir?: string; // Custom session storage directory (same format as --session-dir CLI flag)
}

/**
 * Tasks on Relay's models, paid with credits (pricing v5, D-118). Read from the global settings only: the money is the
 * person's, so a repository's settings cannot raise what a task may spend.
 */
export interface CreditsSettings {
	/**
	 * The spend limit on one task, in dollars, on Pro, Team and Enterprise ($5, $10, $10 unless set), or "off" for no
	 * limit (23 Nov 2026). Free's is $0.50.
	 */
	taskLimitUsd?: number | "off";
	/** A task whose estimate is over this many dollars asks before it starts. Default: 1. */
	askOverUsd?: number;
}

/** The meta-harness's settings (D-98), read only while its switch, RELAY_META, is on. */
export interface MetaSettings {
	/** How many Relay attempts work each queue task at once while the router is a stand-in. Default: 1. */
	attempts?: number;
	/**
	 * Added 17 Nov 2026 (D-116). Whether a hard task's attempts are worked at once (the router's table gives a hard task
	 * two). Default: false: every task starts one attempt, and the next only after the one before it failed Relay's own
	 * checks.
	 */
	race?: boolean;
	/**
	 * The most E2B machines the meta-harness runs at once on this machine, every task together (D-98, amended 25 Oct
	 * 2026). Read from the global settings only. Default: relay.arch's `limits.e2bMachines`.
	 */
	machines?: number;
	/**
	 * The most model calls the arms in E2B make at once to each provider, every task together (D-98, amended 25 Oct
	 * 2026). Read from the global settings only. Default: relay.arch's `limits.providerCalls`.
	 */
	providerCalls?: { anthropic?: number; openai?: number };
	/**
	 * Command-line harnesses of the person's own the meta-harness may start, each a declaration (D-98's amendment of 25
	 * Oct 2026, round 3; `core/meta/arms/declared.ts` reads them). Read from the global settings only: a repository's
	 * settings cannot declare a command for this machine to run.
	 */
	harnesses?: unknown[];
	/**
	 * Added 30 Oct 2026 (E8). More names a Claude Code, Codex or declared arm may take from this machine's environment,
	 * beside the allow-list every arm gets (`core/meta/arms/sandbox.ts`): a name, or a prefix ending in `*`. Read from
	 * the global settings only.
	 */
	armEnv?: string[];
	/**
	 * Added 30 Oct 2026 (E8). Lets Codex arms here reach the network (installs, fetches). Off by default; read from the
	 * global settings only, so a repository cannot turn it on.
	 */
	armNetwork?: boolean;
	/**
	 * Added 1 Nov 2026 (decision 20, /model). The model each official agent runs tasks on, as its own `--model` takes it
	 * ("opus", "gpt-5.5"). Unset or "default": the agent's own setting. Read from the global settings only.
	 */
	agentModels?: { claude?: string; codex?: string };
}

/**
 * How `relay queue` routes tasks to models (D-46). Tiers hold the `provider/id` of a model connected with /login; an
 * unset tier uses the default model.
 */
export interface ModelsSettings {
	tiers?: { decider?: string; strong?: string; fast?: string };
	/** Rows that replace the default suitability table. Checked when a run or a plan starts. */
	suitability?: unknown[];
	/** The Decider's share of a run's spend cap. Default: 0.15. */
	deciderShare?: number;
	/**
	 * A new session plans on the decider tier's model unless a model was chosen for it (D-60). Default: true. When
	 * false, a new session starts on the default model, as before.
	 */
	autoPlanner?: boolean;
}

export interface AgentTracesSettings {
	enabled?: boolean;
}

export interface TelemetrySettings {
	enabled?: boolean;
	noticeShown?: boolean;
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const result: Settings = { ...base };

	for (const key of Object.keys(overrides) as (keyof Settings)[]) {
		const overrideValue = overrides[key];
		const baseValue = base[key];

		if (overrideValue === undefined) {
			continue;
		}
		if (
			typeof overrideValue === "object" &&
			overrideValue !== null &&
			!Array.isArray(overrideValue) &&
			typeof baseValue === "object" &&
			baseValue !== null &&
			!Array.isArray(baseValue)
		) {
			(result as Record<string, unknown>)[key] = { ...baseValue, ...overrideValue };
		} else {
			(result as Record<string, unknown>)[key] = overrideValue;
		}
	}

	return result;
}

export type SettingsScope = "global" | "project";

/** Whether the project's own code may run: see project-trust.ts. */
export interface ProjectCodeTrust {
	trusted: boolean;
	/** What the project would run; undefined when it names no code. */
	code?: ProjectCode;
	scope?: ProjectTrustScope;
}

export interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

export interface SettingsError {
	scope: SettingsScope;
	error: Error;
}

export class FileSettingsStorage implements SettingsStorage {
	private globalSettingsPath: string;
	private projectSettingsPath: string;

	constructor(cwd: string, agentDir: string) {
		this.globalSettingsPath = join(agentDir, "settings.json");
		this.projectSettingsPath = join(cwd, CONFIG_DIR_NAME, "settings.json");
	}

	private acquireLockSyncWithRetry(path: string): () => void {
		const maxAttempts = 10;
		const delayMs = 20;
		let lastError: unknown;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				return lockfile.lockSync(path, { realpath: false });
			} catch (error) {
				const code =
					typeof error === "object" && error !== null && "code" in error
						? String((error as { code?: unknown }).code)
						: undefined;
				if (code !== "ELOCKED" || attempt === maxAttempts) {
					throw error;
				}
				lastError = error;
				const start = Date.now();
				while (Date.now() - start < delayMs) {
					// Sleep synchronously to avoid changing callers to async.
				}
			}
		}

		throw (lastError as Error) ?? new Error("Failed to acquire settings lock");
	}

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const path = scope === "global" ? this.globalSettingsPath : this.projectSettingsPath;
		const dir = dirname(path);

		let release: (() => void) | undefined;
		try {
			const fileExists = existsSync(path);
			if (fileExists) {
				release = this.acquireLockSyncWithRetry(path);
			}
			const current = fileExists ? readFileSync(path, "utf-8") : undefined;
			const next = fn(current);
			if (next !== undefined) {
				if (!existsSync(dir)) {
					mkdirSync(dir, { recursive: true });
				}
				if (!release) {
					release = this.acquireLockSyncWithRetry(path);
				}
				const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
				try {
					writeFileSync(temporaryPath, next, { encoding: "utf-8", mode: 0o600 });
					renameSync(temporaryPath, path);
				} finally {
					if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
				}
			}
		} finally {
			if (release) {
				release();
			}
		}
	}
}

export class InMemorySettingsStorage implements SettingsStorage {
	private global: string | undefined;
	private project: string | undefined;

	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void {
		const current = scope === "global" ? this.global : this.project;
		const next = fn(current);
		if (next !== undefined) {
			if (scope === "global") {
				this.global = next;
			} else {
				this.project = next;
			}
		}
	}
}

export class SettingsManager {
	private storage: SettingsStorage;
	private globalSettings: Settings;
	private projectSettings: Settings;
	private settings: Settings;
	private runtimeOverrides: Settings = {};
	private modifiedFields = new Set<keyof Settings>(); // Track global fields modified during session
	private modifiedNestedFields = new Map<keyof Settings, Set<string>>(); // Track global nested field modifications
	private modifiedProjectFields = new Set<keyof Settings>(); // Track project fields modified during session
	private modifiedProjectNestedFields = new Map<keyof Settings, Set<string>>(); // Track project nested field modifications
	private globalSettingsLoadError: Error | null = null; // Track if global settings file had parse errors
	private projectSettingsLoadError: Error | null = null; // Track if project settings file had parse errors
	private writeQueue: Promise<void> = Promise.resolve();
	private errors: SettingsError[];
	private projectTrustContext: { cwd: string; agentDir: string } | undefined;
	private projectCodeTrust: ProjectCodeTrust | undefined;

	private constructor(
		storage: SettingsStorage,
		initialGlobal: Settings,
		initialProject: Settings,
		globalLoadError: Error | null = null,
		projectLoadError: Error | null = null,
		initialErrors: SettingsError[] = [],
	) {
		this.storage = storage;
		this.globalSettings = initialGlobal;
		this.projectSettings = initialProject;
		this.globalSettingsLoadError = globalLoadError;
		this.projectSettingsLoadError = projectLoadError;
		this.errors = [...initialErrors];
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
	}

	/** Create a SettingsManager that loads from files */
	static create(cwd: string, agentDir: string = getAgentDir()): SettingsManager {
		const storage = new FileSettingsStorage(cwd, agentDir);
		const manager = SettingsManager.fromStorage(storage);
		manager.projectTrustContext = { cwd, agentDir };
		return manager;
	}

	/** Create a SettingsManager from an arbitrary storage backend */
	static fromStorage(storage: SettingsStorage): SettingsManager {
		const globalLoad = SettingsManager.tryLoadFromStorage(storage, "global");
		const projectLoad = SettingsManager.tryLoadFromStorage(storage, "project");
		const initialErrors: SettingsError[] = [];
		if (globalLoad.error) {
			initialErrors.push({ scope: "global", error: globalLoad.error });
		}
		if (projectLoad.error) {
			initialErrors.push({ scope: "project", error: projectLoad.error });
		}

		return new SettingsManager(
			storage,
			globalLoad.settings,
			projectLoad.settings,
			globalLoad.error,
			projectLoad.error,
			initialErrors,
		);
	}

	/** Create an in-memory SettingsManager (no file I/O) */
	static inMemory(settings: Partial<Settings> = {}): SettingsManager {
		const storage = new InMemorySettingsStorage();
		const initialSettings = SettingsManager.migrateSettings(structuredClone(settings) as Record<string, unknown>);
		storage.withLock("global", () => JSON.stringify(initialSettings, null, 2));
		return SettingsManager.fromStorage(storage);
	}

	private static loadFromStorage(storage: SettingsStorage, scope: SettingsScope): Settings {
		let content: string | undefined;
		storage.withLock(scope, (current) => {
			content = current;
			return undefined;
		});

		if (!content) {
			return {};
		}
		const settings = JSON.parse(content);
		return SettingsManager.migrateSettings(settings);
	}

	private static tryLoadFromStorage(
		storage: SettingsStorage,
		scope: SettingsScope,
	): { settings: Settings; error: Error | null } {
		try {
			return { settings: SettingsManager.loadFromStorage(storage, scope), error: null };
		} catch (error) {
			return { settings: {}, error: error as Error };
		}
	}

	/** Migrate old settings format to new format */
	private static migrateSettings(settings: Record<string, unknown>): Settings {
		if ("queueMode" in settings && !("steeringMode" in settings)) {
			settings.steeringMode = settings.queueMode;
			delete settings.queueMode;
		}
		if (!("transport" in settings) && typeof settings.websockets === "boolean") {
			settings.transport = settings.websockets ? "websocket" : "sse";
			delete settings.websockets;
		}
		if (
			"skills" in settings &&
			typeof settings.skills === "object" &&
			settings.skills !== null &&
			!Array.isArray(settings.skills)
		) {
			const skillsSettings = settings.skills as {
				enableSkillCommands?: boolean;
				customDirectories?: unknown;
			};
			if (skillsSettings.enableSkillCommands !== undefined && settings.enableSkillCommands === undefined) {
				settings.enableSkillCommands = skillsSettings.enableSkillCommands;
			}
			if (Array.isArray(skillsSettings.customDirectories) && skillsSettings.customDirectories.length > 0) {
				settings.skills = skillsSettings.customDirectories;
			} else {
				delete settings.skills;
			}
		}
		if (
			"retry" in settings &&
			typeof settings.retry === "object" &&
			settings.retry !== null &&
			!Array.isArray(settings.retry)
		) {
			const retrySettings = settings.retry as Record<string, unknown>;
			const providerSettings =
				typeof retrySettings.provider === "object" && retrySettings.provider !== null
					? (retrySettings.provider as Record<string, unknown>)
					: undefined;
			if (
				typeof retrySettings.maxDelayMs === "number" &&
				(providerSettings?.maxRetryDelayMs === undefined || providerSettings?.maxRetryDelayMs === null)
			) {
				retrySettings.provider = {
					...(providerSettings ?? {}),
					maxRetryDelayMs: retrySettings.maxDelayMs,
				};
			}
			delete retrySettings.maxDelayMs;
		}

		/* hideThinkingBlock was a misnomer: TRUE rendered CollapsedThinkingRow — a
		   one-line recap — and FALSE rendered the full trace. Nothing was ever
		   hidden. So true maps to "collapsed" and false to "expanded"; reading the
		   old name literally would both vanish the traces of everyone who turned it
		   on and collapse the traces of everyone who left it off. Since 25 Nov 2026
		   (TUI craft spec, tweak 3) "hidden" is the default, but only for settings
		   files that never expressed a choice: an old choice is kept as it was. */
		if (!("thinkingDisplay" in settings) && typeof settings.hideThinkingBlock === "boolean") {
			settings.thinkingDisplay = settings.hideThinkingBlock ? "collapsed" : "expanded";
		}
		delete settings.hideThinkingBlock;
		if (
			settings.thinkingDisplay !== undefined &&
			settings.thinkingDisplay !== "collapsed" &&
			settings.thinkingDisplay !== "expanded" &&
			settings.thinkingDisplay !== "hidden"
		) {
			delete settings.thinkingDisplay;
		}

		if (typeof settings.telemetry === "boolean") {
			settings.telemetry = { enabled: settings.telemetry };
		} else if (
			settings.telemetry !== undefined &&
			(typeof settings.telemetry !== "object" || settings.telemetry === null || Array.isArray(settings.telemetry))
		) {
			delete settings.telemetry;
		}

		if (
			settings.models !== undefined &&
			(typeof settings.models !== "object" || settings.models === null || Array.isArray(settings.models))
		) {
			delete settings.models;
		}

		if (
			settings.markdown !== undefined &&
			(typeof settings.markdown !== "object" || settings.markdown === null || Array.isArray(settings.markdown))
		) {
			delete settings.markdown;
		}

		return settings as Settings;
	}

	getGlobalSettings(): Settings {
		return structuredClone(this.globalSettings);
	}

	getProjectSettings(): Settings {
		return structuredClone(this.projectSettings);
	}

	/**
	 * Whether the project's extensions, packages and command settings may run. Always trusted for settings that are not
	 * read from a project folder on disk.
	 */
	getProjectCodeTrust(): ProjectCodeTrust {
		const context = this.projectTrustContext;
		if (!context) {
			return { trusted: true };
		}
		if (!this.projectCodeTrust) {
			const code = inspectProjectCode(context.cwd, this.projectSettings);
			const scope = code ? findProjectTrust(context.agentDir, code) : undefined;
			this.projectCodeTrust = { trusted: !code || scope !== undefined, code, scope };
		}
		return this.projectCodeTrust;
	}

	/** A setting that names a program, from the project only when the project's code is trusted. */
	private getCommandSetting<K extends ProjectCommandSettingKey>(key: K): Settings[K] {
		if (this.projectSettings[key] !== undefined && !this.getProjectCodeTrust().trusted) {
			return this.runtimeOverrides[key] ?? this.globalSettings[key];
		}
		return this.settings[key];
	}

	/** After Relay itself changes a trusted project's settings, the new state stays trusted with the same scope. */
	private carryProjectTrust(before: ProjectCodeTrust): void {
		const context = this.projectTrustContext;
		if (!context || !before.trusted) return;
		const after = this.getProjectCodeTrust();
		if (after.trusted || !after.code) return;
		const scope = before.scope ?? "folder";
		trustProjectCode(context.agentDir, after.code, scope);
		this.projectCodeTrust = { ...after, trusted: true, scope };
	}

	async reload(): Promise<void> {
		await this.writeQueue;
		const globalLoad = SettingsManager.tryLoadFromStorage(this.storage, "global");
		if (!globalLoad.error) {
			this.globalSettings = globalLoad.settings;
			this.globalSettingsLoadError = null;
		} else {
			this.globalSettingsLoadError = globalLoad.error;
			this.recordError("global", globalLoad.error);
		}

		this.modifiedFields.clear();
		this.modifiedNestedFields.clear();
		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();

		const projectLoad = SettingsManager.tryLoadFromStorage(this.storage, "project");
		if (!projectLoad.error) {
			this.projectSettings = projectLoad.settings;
			this.projectSettingsLoadError = null;
		} else {
			this.projectSettingsLoadError = projectLoad.error;
			this.recordError("project", projectLoad.error);
		}

		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);
		this.projectCodeTrust = undefined;
	}

	/** Apply additional overrides on top of current settings */
	applyOverrides(overrides: Partial<Settings>): void {
		this.runtimeOverrides = deepMergeSettings(this.runtimeOverrides, overrides);
		this.settings = deepMergeSettings(this.settings, overrides);
	}

	/** Mark a global field as modified during this session */
	private markModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedFields.add(field);
		if (nestedKey) {
			if (!this.modifiedNestedFields.has(field)) {
				this.modifiedNestedFields.set(field, new Set());
			}
			this.modifiedNestedFields.get(field)!.add(nestedKey);
		}
	}

	/** Mark a project field as modified during this session */
	private markProjectModified(field: keyof Settings, nestedKey?: string): void {
		this.modifiedProjectFields.add(field);
		if (nestedKey) {
			if (!this.modifiedProjectNestedFields.has(field)) {
				this.modifiedProjectNestedFields.set(field, new Set());
			}
			this.modifiedProjectNestedFields.get(field)!.add(nestedKey);
		}
	}

	private recordError(scope: SettingsScope, error: unknown): void {
		const normalizedError = error instanceof Error ? error : new Error(String(error));
		this.errors.push({ scope, error: normalizedError });
	}

	private clearModifiedScope(scope: SettingsScope): void {
		if (scope === "global") {
			this.modifiedFields.clear();
			this.modifiedNestedFields.clear();
			return;
		}

		this.modifiedProjectFields.clear();
		this.modifiedProjectNestedFields.clear();
	}

	private enqueueWrite(scope: SettingsScope, task: () => void): void {
		this.writeQueue = this.writeQueue
			.then(() => {
				task();
				this.clearModifiedScope(scope);
			})
			.catch((error) => {
				this.recordError(scope, error);
			});
	}

	private cloneModifiedNestedFields(source: Map<keyof Settings, Set<string>>): Map<keyof Settings, Set<string>> {
		const snapshot = new Map<keyof Settings, Set<string>>();
		for (const [key, value] of source.entries()) {
			snapshot.set(key, new Set(value));
		}
		return snapshot;
	}

	private persistScopedSettings(
		scope: SettingsScope,
		snapshotSettings: Settings,
		modifiedFields: Set<keyof Settings>,
		modifiedNestedFields: Map<keyof Settings, Set<string>>,
	): void {
		this.storage.withLock(scope, (current) => {
			const currentFileSettings = current
				? SettingsManager.migrateSettings(JSON.parse(current) as Record<string, unknown>)
				: {};
			const mergedSettings: Settings = { ...currentFileSettings };
			for (const field of modifiedFields) {
				const value = snapshotSettings[field];
				if (modifiedNestedFields.has(field) && typeof value === "object" && value !== null) {
					const nestedModified = modifiedNestedFields.get(field)!;
					const baseNested = (currentFileSettings[field] as Record<string, unknown>) ?? {};
					const inMemoryNested = value as Record<string, unknown>;
					const mergedNested = { ...baseNested };
					for (const nestedKey of nestedModified) {
						mergedNested[nestedKey] = inMemoryNested[nestedKey];
					}
					(mergedSettings as Record<string, unknown>)[field] = mergedNested;
				} else {
					(mergedSettings as Record<string, unknown>)[field] = value;
				}
			}

			return JSON.stringify(mergedSettings, null, 2);
		});
	}

	private save(): void {
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.globalSettingsLoadError) {
			this.recordError(
				"global",
				new Error(
					`Global settings not saved: settings file failed to parse: ${this.globalSettingsLoadError.message}`,
				),
			);
			return;
		}

		const snapshotGlobalSettings = structuredClone(this.globalSettings);
		const modifiedFields = new Set(this.modifiedFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedNestedFields);

		this.enqueueWrite("global", () => {
			this.persistScopedSettings("global", snapshotGlobalSettings, modifiedFields, modifiedNestedFields);
		});
	}

	private saveProjectSettings(settings: Settings): void {
		const trustBefore = this.projectTrustContext ? this.getProjectCodeTrust() : undefined;
		this.projectSettings = structuredClone(settings);
		this.projectCodeTrust = undefined;
		if (trustBefore) {
			this.carryProjectTrust(trustBefore);
		}
		this.settings = deepMergeSettings(this.globalSettings, this.projectSettings);

		if (this.projectSettingsLoadError) {
			this.recordError(
				"project",
				new Error(
					`Project settings not saved: settings file failed to parse: ${this.projectSettingsLoadError.message}`,
				),
			);
			return;
		}

		const snapshotProjectSettings = structuredClone(this.projectSettings);
		const modifiedFields = new Set(this.modifiedProjectFields);
		const modifiedNestedFields = this.cloneModifiedNestedFields(this.modifiedProjectNestedFields);
		this.enqueueWrite("project", () => {
			this.persistScopedSettings("project", snapshotProjectSettings, modifiedFields, modifiedNestedFields);
		});
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}

	drainErrors(scope?: SettingsScope): SettingsError[] {
		if (!scope) {
			const drained = [...this.errors];
			this.errors = [];
			return drained;
		}
		const drained = this.errors.filter((entry) => entry.scope === scope);
		this.errors = this.errors.filter((entry) => entry.scope !== scope);
		return drained;
	}

	/** D-119: the default model is a Relay model auto chose at first run, not one the person picked. */
	getRelayAutoDefault(): boolean {
		return this.settings.relayAutoDefault === true;
	}

	setRelayAutoDefault(auto: boolean): void {
		this.globalSettings.relayAutoDefault = auto;
		this.markModified("relayAutoDefault");
		this.save();
	}

	/**
	 * D-119: the Relay model the person picked by hand with /model (`relay/<slug>`), never swapped for another; undefined
	 * when their default is not a Relay model, or is one auto chose for them.
	 */
	getRelayHandPicked(): string | undefined {
		const provider = this.getDefaultProvider();
		const model = this.getDefaultModel();
		if (provider !== "relay" || !model || this.getRelayAutoDefault()) return undefined;
		return `relay/${model}`;
	}

	getOnboardingShown(): boolean {
		return this.settings.onboardingShown ?? this.settings.onboardingCompleted ?? false;
	}

	setOnboardingShown(shown: boolean): void {
		this.globalSettings.onboardingShown = shown;
		this.markModified("onboardingShown");
		this.save();
	}

	/** C01: the version the welcome banner last showed for, or undefined before the first run's banner. */
	getLastWelcomeVersion(): string | undefined {
		return this.settings.lastWelcomeVersion;
	}

	setLastWelcomeVersion(version: string): void {
		this.globalSettings.lastWelcomeVersion = version;
		this.markModified("lastWelcomeVersion");
		this.save();
	}

	/** The first-run step to resume at, when first-run setup was left part-way. */
	getOnboardingStep(): string | undefined {
		return this.settings.onboardingStep;
	}

	/** Remembers the step first-run setup is on; undefined forgets it, once setup is finished or put off. */
	setOnboardingStep(step: string | undefined): void {
		this.globalSettings.onboardingStep = step;
		this.markModified("onboardingStep");
		this.save();
	}

	getSessionDir(): string | undefined {
		const sessionDir = this.settings.sessionDir;
		if (!sessionDir) {
			return sessionDir;
		}
		if (sessionDir === "~") {
			return homedir();
		}
		if (sessionDir.startsWith("~/")) {
			return join(homedir(), sessionDir.slice(2));
		}
		return sessionDir;
	}

	getDefaultProvider(): string | undefined {
		return this.settings.defaultProvider;
	}

	getDefaultModel(): string | undefined {
		return this.settings.defaultModel;
	}

	setDefaultProvider(provider: string): void {
		this.globalSettings.defaultProvider = provider;
		this.markModified("defaultProvider");
		this.save();
	}

	setDefaultModel(modelId: string): void {
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultModel");
		this.save();
	}

	setDefaultModelAndProvider(provider: string, modelId: string): void {
		this.globalSettings.defaultProvider = provider;
		this.globalSettings.defaultModel = modelId;
		this.markModified("defaultProvider");
		this.markModified("defaultModel");
		// A model picked by hand is the person's own (D-119).
		if (this.globalSettings.relayAutoDefault) {
			this.globalSettings.relayAutoDefault = false;
			this.markModified("relayAutoDefault");
		}
		this.recordModelUseInternal(provider, modelId);
		this.markModified("recentModels");
		this.save();
	}

	getRecentModels(): string[] {
		return this.settings.recentModels ?? [];
	}

	private recordModelUseInternal(provider: string, modelId: string): void {
		const key = `${provider}/${modelId}`;
		const next = [key, ...this.getRecentModels().filter((k) => k !== key)];
		this.globalSettings.recentModels = next.slice(0, RECENT_MODELS_LIMIT);
	}

	getSteeringMode(): "all" | "one-at-a-time" {
		return this.settings.steeringMode || "one-at-a-time";
	}

	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.steeringMode = mode;
		this.markModified("steeringMode");
		this.save();
	}

	getFollowUpMode(): "all" | "one-at-a-time" {
		return this.settings.followUpMode || "one-at-a-time";
	}

	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.globalSettings.followUpMode = mode;
		this.markModified("followUpMode");
		this.save();
	}

	getTheme(): string | undefined {
		return this.settings.theme;
	}

	/** The diff palette: green/red, or blue/orange for colour-blind safety (M05). */
	getDiffColors(): "default" | "colour-blind" | undefined {
		return this.settings.diffColors;
	}

	setTheme(theme: string): void {
		this.globalSettings.theme = theme;
		this.markModified("theme");
		this.save();
	}

	/** `/theme auto` (M05): no theme set, so Relay follows the terminal's background. */
	clearTheme(): void {
		delete this.globalSettings.theme;
		this.markModified("theme");
		this.save();
	}

	/** `/theme colour-blind` and `/theme default` (M05): the diff palette. */
	setDiffColors(value: "default" | "colour-blind"): void {
		this.globalSettings.diffColors = value;
		this.markModified("diffColors");
		this.save();
	}

	getDefaultThinkingLevel(): "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | undefined {
		return this.settings.defaultThinkingLevel;
	}

	setDefaultThinkingLevel(level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"): void {
		this.globalSettings.defaultThinkingLevel = level;
		this.markModified("defaultThinkingLevel");
		this.save();
	}

	getDefaultServiceTier(): ServiceTier {
		return this.settings.defaultServiceTier ?? "default";
	}

	setDefaultServiceTier(serviceTier: ServiceTier): void {
		this.globalSettings.defaultServiceTier = serviceTier;
		this.markModified("defaultServiceTier");
		this.save();
	}

	/**
	 * The `models` settings (D-46), the project's over the global ones key by key, so a project that sets one tier keeps
	 * the global value of the others.
	 */
	/**
	 * `meta.attempts` (D-98): how many Relay attempts the meta-harness's stand-in router sends at each queue task, from 1
	 * to 5. Undefined when unset or not a whole number in that range. Each attempt gets an equal share of the task's
	 * budget, so more attempts never spend more.
	 */
	getMetaAttempts(): number | undefined {
		const attempts = this.projectSettings.meta?.attempts ?? this.globalSettings.meta?.attempts;
		return typeof attempts === "number" && Number.isInteger(attempts) && attempts >= 1 && attempts <= 5
			? attempts
			: undefined;
	}

	/**
	 * `meta.race` (D-116, 17 Nov 2026): whether a hard task's attempts are worked at once, as the router's starting table
	 * plans them (the founder's decision 17). Off unless set to true, here or in the project's settings: a task then
	 * starts one attempt, and the next one in its plan only after the one before it failed Relay's own checks.
	 */
	/** `credits.taskLimitUsd` (D-118): the person's own spend limit on one task, from the global settings only. */
	getCreditsTaskLimitUsd(): TaskLimitSetting | undefined {
		return readTaskLimitSetting(this.globalSettings.credits?.taskLimitUsd);
	}

	/** `credits.askOverUsd` (D-118): ask before a task whose estimate is over this, from the global settings only. */
	getCreditsAskOverUsd(): number | undefined {
		const value = this.globalSettings.credits?.askOverUsd;
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
	}

	/** Sets `credits.taskLimitUsd` in the global settings: "continue with a higher limit" (D-118). */
	setCreditsTaskLimitUsd(value: TaskLimitSetting): void {
		this.globalSettings.credits = { ...this.globalSettings.credits, taskLimitUsd: value };
		this.markModified("credits", "taskLimitUsd");
		this.save();
	}

	getMetaRace(): boolean {
		return (this.projectSettings.meta?.race ?? this.globalSettings.meta?.race) === true;
	}

	/**
	 * `meta.machines` (D-98, amended 25 Oct 2026): the most E2B machines the meta-harness runs at once on this machine, a
	 * whole number from 1. From the global settings only, since the limit is the machine's, not a repository's.
	 */
	getMetaMachines(): number | undefined {
		return wholeAtLeastOne(this.globalSettings.meta?.machines);
	}

	/**
	 * `meta.providerCalls` (D-98, amended 25 Oct 2026): the most model calls at once to each provider from the arms in
	 * E2B, each a whole number from 1. From the global settings only.
	 */
	getMetaProviderCalls(): { anthropic?: number; openai?: number } | undefined {
		const calls = this.globalSettings.meta?.providerCalls;
		if (!calls || typeof calls !== "object") return undefined;
		const anthropic = wholeAtLeastOne(calls.anthropic);
		const openai = wholeAtLeastOne(calls.openai);
		if (anthropic === undefined && openai === undefined) return undefined;
		return { ...(anthropic === undefined ? {} : { anthropic }), ...(openai === undefined ? {} : { openai }) };
	}

	/**
	 * `meta.harnesses` (D-98's amendment of 25 Oct 2026, round 3): the person's declared harnesses, from the global
	 * settings alone, never the project's, since each is a command this machine runs. Empty when unset.
	 */
	getMetaHarnesses(): unknown[] {
		const harnesses = this.globalSettings.meta?.harnesses;
		return Array.isArray(harnesses) ? structuredClone(harnesses) : [];
	}

	/** `meta.agentModels` (decision 20): the model each official agent runs tasks on; unset is the agent's own. */
	getAgentModels(): { claude?: string; codex?: string } {
		const models = this.globalSettings.meta?.agentModels;
		const pick = (value: unknown) =>
			typeof value === "string" && value.trim() && value !== "default" ? value.trim() : undefined;
		const claude = pick(models?.claude);
		const codex = pick(models?.codex);
		return { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) };
	}

	/** Sets one agent's model (`/model claude opus`); "default" or undefined goes back to the agent's own setting. */
	setAgentModel(agent: "claude" | "codex", model: string | undefined): void {
		if (!this.globalSettings.meta) this.globalSettings.meta = {};
		const models = { ...(this.globalSettings.meta.agentModels ?? {}) };
		if (!model || model === "default") delete models[agent];
		else models[agent] = model;
		this.globalSettings.meta.agentModels = models;
		this.markModified("meta", "agentModels");
		this.save();
	}

	/**
	 * `meta.armEnv` (E8, 30 Oct 2026): more names an arm may take from this machine's environment, each a variable's
	 * name or a prefix ending in `*`. From the global settings only, never a repository's. Empty when unset.
	 */
	getMetaArmEnv(): string[] {
		const names = this.globalSettings.meta?.armEnv;
		return Array.isArray(names)
			? names.filter(
					(each): each is string => typeof each === "string" && /^[A-Za-z_][A-Za-z0-9_()]*\*?$/u.test(each),
				)
			: [];
	}

	/**
	 * `meta.armNetwork` (E8, 30 Oct 2026): whether Codex arms here may reach the network. From the global settings only,
	 * so a repository cannot turn it on. False when unset.
	 */
	getMetaArmNetwork(): boolean {
		return this.globalSettings.meta?.armNetwork === true;
	}

	getModelsSettings(): ModelsSettings {
		const global = this.globalSettings.models;
		const project = this.projectSettings.models;
		const tiers = { ...global?.tiers, ...project?.tiers };
		const suitability = project?.suitability ?? global?.suitability;
		const deciderShare = project?.deciderShare ?? global?.deciderShare;
		const autoPlanner = project?.autoPlanner ?? global?.autoPlanner;
		return {
			...(Object.keys(tiers).length > 0 ? { tiers } : {}),
			...(suitability === undefined ? {} : { suitability: structuredClone(suitability) }),
			...(deciderShare === undefined ? {} : { deciderShare }),
			...(autoPlanner === undefined ? {} : { autoPlanner }),
		};
	}

	/** Whether a new session plans on the decider tier's model (D-60). */
	getAutoPlanner(): boolean {
		return this.getModelsSettings().autoPlanner !== false;
	}

	/**
	 * Replaces the global model tiers (D-46). A tier given empty is removed, so it falls back to the default model; the
	 * rest of the `models` settings are kept.
	 */
	setModelTiers(tiers: { decider?: string; strong?: string; fast?: string }): void {
		const kept: NonNullable<ModelsSettings["tiers"]> = {};
		for (const tier of ["decider", "strong", "fast"] as const) {
			const model = tiers[tier]?.trim();
			if (model) {
				kept[tier] = model;
			}
		}
		const models: ModelsSettings = { ...this.globalSettings.models };
		if (Object.keys(kept).length > 0) {
			models.tiers = kept;
		} else {
			delete models.tiers;
		}
		this.globalSettings.models = models;
		this.markModified("models", "tiers");
		this.save();
	}

	getRlmMaxDepth(): number | undefined {
		return this.globalSettings.rlmMaxDepth;
	}

	/** How long a subagent may send nothing before it is stopped. 0 disables the limit. */
	getRlmChildIdleTimeoutMs(): number {
		const timeoutMs = this.settings.rlmChildIdleTimeoutMs;
		return typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 30 * 60 * 1000;
	}

	setRlmMaxDepth(maxDepth: number): void {
		this.globalSettings.rlmMaxDepth = maxDepth;
		this.markModified("rlmMaxDepth");
		this.save();
	}

	getIdleEvictionMinutes(): number | "off" {
		const value: unknown = this.globalSettings.idleEvictionMinutes;
		if (value === "off" || value === "none") return "off";
		return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : DEFAULT_IDLE_EVICTION_MINUTES;
	}

	setIdleEvictionMinutes(value: number | "off"): void {
		if (value !== "off" && (!Number.isFinite(value) || value <= 0)) {
			throw new Error("Idle eviction minutes must be a positive number or off");
		}
		this.globalSettings.idleEvictionMinutes = value;
		this.markModified("idleEvictionMinutes");
		this.save();
	}

	getTransport(): TransportSetting {
		return this.settings.transport ?? "auto";
	}

	setTransport(transport: TransportSetting): void {
		this.globalSettings.transport = transport;
		this.markModified("transport");
		this.save();
	}

	getCompactionEnabled(): boolean {
		return this.settings.compaction?.enabled ?? true;
	}

	setCompactionEnabled(enabled: boolean): void {
		if (!this.globalSettings.compaction) {
			this.globalSettings.compaction = {};
		}
		this.globalSettings.compaction.enabled = enabled;
		this.markModified("compaction", "enabled");
		this.save();
	}

	getAgentTracesEnabled(): boolean {
		return this.settings.agentTraces?.enabled ?? false;
	}

	setAgentTracesEnabled(enabled: boolean): void {
		if (!this.globalSettings.agentTraces) {
			this.globalSettings.agentTraces = {};
		}
		this.globalSettings.agentTraces.enabled = enabled;
		this.markModified("agentTraces", "enabled");
		this.save();
	}

	getTelemetryEnabled(): boolean {
		const globalEnabled = this.globalSettings.telemetry?.enabled ?? true;
		const projectEnabled = this.projectSettings.telemetry?.enabled ?? true;
		const runtimeEnabled = this.runtimeOverrides.telemetry?.enabled ?? true;
		return globalEnabled && projectEnabled && runtimeEnabled;
	}

	private getOrCreateGlobalTelemetrySettings(): TelemetrySettings {
		const telemetry = this.globalSettings.telemetry;
		if (typeof telemetry !== "object" || telemetry === null || Array.isArray(telemetry)) {
			this.globalSettings.telemetry = {};
		}
		return this.globalSettings.telemetry!;
	}

	setTelemetryEnabled(enabled: boolean): void {
		this.getOrCreateGlobalTelemetrySettings().enabled = enabled;
		this.markModified("telemetry", "enabled");
		this.save();
	}

	getTelemetryNoticeShown(): boolean {
		return this.runtimeOverrides.telemetry?.noticeShown ?? this.globalSettings.telemetry?.noticeShown ?? false;
	}

	setTelemetryNoticeShown(shown: boolean): void {
		this.getOrCreateGlobalTelemetrySettings().noticeShown = shown;
		this.markModified("telemetry", "noticeShown");
		this.save();
	}

	getCompactionReserveTokens(): number {
		return this.settings.compaction?.reserveTokens ?? 16384;
	}

	getCompactionKeepRecentTokens(): number {
		return this.settings.compaction?.keepRecentTokens ?? 20000;
	}

	getCompactionAgentCallable(): boolean {
		return this.settings.compaction?.agentCallable ?? true;
	}

	getCompactionSettings(): { enabled: boolean; reserveTokens: number; keepRecentTokens: number } {
		return {
			enabled: this.getCompactionEnabled(),
			reserveTokens: this.getCompactionReserveTokens(),
			keepRecentTokens: this.getCompactionKeepRecentTokens(),
		};
	}

	getAutoRefineSettings(): { enabled: boolean; turnInterval: number; compact: boolean; cooldownMs: number } {
		const turnInterval = this.settings.autoRefine?.turnInterval;
		const cooldownMs = this.settings.autoRefine?.cooldownMs;
		return {
			enabled: this.settings.autoRefine?.enabled ?? true,
			turnInterval: Math.max(
				1,
				typeof turnInterval === "number" && Number.isFinite(turnInterval) ? turnInterval : 25,
			),
			compact: this.settings.autoRefine?.compact ?? true,
			cooldownMs: Math.max(
				0,
				typeof cooldownMs === "number" && Number.isFinite(cooldownMs) ? cooldownMs : 20 * 60_000,
			),
		};
	}

	/**
	 * Safe local learning's settings (D-90), from the global settings file alone. The switch is off unless that file
	 * turns it on; an unreadable number falls back to its default.
	 */
	getLearningSettings(): LearningSettings {
		return structuredClone(this.globalSettings.learning ?? {});
	}

	/** Turns automatic refinement on or off globally, keeping its other settings. */
	setAutoRefineEnabled(enabled: boolean): void {
		if (!this.globalSettings.autoRefine) {
			this.globalSettings.autoRefine = {};
		}
		this.globalSettings.autoRefine.enabled = enabled;
		this.markModified("autoRefine", "enabled");
		this.save();
	}

	getBranchSummarySettings(): { reserveTokens: number; skipPrompt: boolean } {
		return {
			reserveTokens: this.settings.branchSummary?.reserveTokens ?? 16384,
			skipPrompt: this.settings.branchSummary?.skipPrompt ?? false,
		};
	}

	getBranchSummarySkipPrompt(): boolean {
		return this.settings.branchSummary?.skipPrompt ?? false;
	}

	getRetryEnabled(): boolean {
		return this.settings.retry?.enabled ?? true;
	}

	setRetryEnabled(enabled: boolean): void {
		if (!this.globalSettings.retry) {
			this.globalSettings.retry = {};
		}
		this.globalSettings.retry.enabled = enabled;
		this.markModified("retry", "enabled");
		this.save();
	}

	getRetrySettings(): {
		enabled: boolean;
		maxRetries: number;
		baseDelayMs: number;
		maxDelayMs: number;
		unattendedBudgetMs: number;
	} {
		return {
			enabled: this.getRetryEnabled(),
			// M04: 8 s, 16 s, then 30 s between attempts, for up to 10 attempts.
			maxRetries: this.settings.retry?.maxRetries ?? 10,
			baseDelayMs: this.settings.retry?.baseDelayMs ?? 8000,
			maxDelayMs: this.settings.retry?.maxDelayMs ?? 30000,
			unattendedBudgetMs: this.settings.retry?.unattendedBudgetMs ?? 7200000,
		};
	}

	getProviderRetrySettings(): {
		timeoutMs?: number;
		maxRetries?: number;
		maxRetryDelayMs: number;
		idleTimeoutMs: number;
	} {
		return {
			timeoutMs: this.settings.retry?.provider?.timeoutMs,
			maxRetries: this.settings.retry?.provider?.maxRetries,
			maxRetryDelayMs: this.settings.retry?.provider?.maxRetryDelayMs ?? 60000,
			idleTimeoutMs: this.settings.retry?.provider?.idleTimeoutMs ?? 300000,
		};
	}

	/** Raw thinking is hidden unless the person chose otherwise; the busy line says "Thinking" while it thinks. */
	getThinkingDisplay(): ThinkingDisplay {
		return this.settings.thinkingDisplay ?? "hidden";
	}

	setThinkingDisplay(mode: ThinkingDisplay): void {
		this.globalSettings.thinkingDisplay = mode;
		this.markModified("thinkingDisplay");
		this.save();
	}

	getShellPath(): string | undefined {
		return this.getCommandSetting("shellPath");
	}

	setShellPath(path: string | undefined): void {
		this.globalSettings.shellPath = path;
		this.markModified("shellPath");
		this.save();
	}

	getQuietStartup(): boolean {
		return this.settings.quietStartup ?? false;
	}

	setQuietStartup(quiet: boolean): void {
		this.globalSettings.quietStartup = quiet;
		this.markModified("quietStartup");
		this.save();
	}

	/**
	 * Whether `relay queue` checks may run in Relay's sandboxes when this machine is signed in (D-50). Absent means on;
	 * each sandbox check sends the commit's tracked files and its diff to E2B.
	 */
	getSandboxChecks(): boolean {
		return this.settings.sandboxChecks ?? true;
	}

	/**
	 * The `e2bTasks` setting (D-89), from the global settings only: a repository's own settings cannot send its tasks,
	 * and the person's E2B account, anywhere. Undefined when unset; `e2bTasksEnabled` decides with the switch.
	 */
	getE2BTasks(): boolean | undefined {
		return this.globalSettings.e2bTasks;
	}

	/**
	 * Whether a new `relay queue` task worktree may take a kept install in place of running `initialize` (REPO-10).
	 * Absent means on: the cache is used only where skipping `initialize` loses nothing.
	 */
	getDependencyCache(): boolean {
		return this.settings.dependencyCache ?? true;
	}

	/** The dependency cache's cap in bytes: the setting in GB, 10 when it is absent or not a positive number. */
	getDependencyCacheMaxBytes(): number {
		const gb = this.settings.dependencyCacheMaxGb;
		return (typeof gb === "number" && Number.isFinite(gb) && gb > 0 ? gb : 10) * 1024 ** 3;
	}

	/**
	 * Whether setup may ask the model for the commands a repository's files do not name, and for one fix to a command
	 * that fails (REPO-05). Absent means on: every proposal is guarded and tried before it is kept, and nothing is asked
	 * without a model signed in.
	 */
	getSetupProposals(): boolean {
		return this.settings.setupProposals ?? true;
	}

	/** Opt-out: absent means on. See the field's own note for why. */
	getRelayUsageReporting(): boolean {
		return this.settings.relayUsageReporting ?? true;
	}

	setRelayUsageReporting(enabled: boolean): void {
		this.globalSettings.relayUsageReporting = enabled;
		this.markModified("relayUsageReporting");
		this.save();
	}

	getShellCommandPrefix(): string | undefined {
		return this.getCommandSetting("shellCommandPrefix");
	}

	setShellCommandPrefix(prefix: string | undefined): void {
		this.globalSettings.shellCommandPrefix = prefix;
		this.markModified("shellCommandPrefix");
		this.save();
	}

	getNpmCommand(): string[] | undefined {
		const command = this.getCommandSetting("npmCommand");
		return command ? [...command] : undefined;
	}

	setNpmCommand(command: string[] | undefined): void {
		this.globalSettings.npmCommand = command ? [...command] : undefined;
		this.markModified("npmCommand");
		this.save();
	}

	/** `claude.executable`, from the global settings only. */
	getClaudeExecutable(): string | undefined {
		const executable = this.globalSettings.claude?.executable;
		return typeof executable === "string" && executable.trim() !== "" ? executable : undefined;
	}

	setClaudeExecutable(executable: string | undefined): void {
		if (!this.globalSettings.claude) {
			this.globalSettings.claude = {};
		}
		this.globalSettings.claude.executable = executable;
		this.markModified("claude", "executable");
		this.save();
	}

	/** `claude.allowUnattended`, from the global settings only. */
	getClaudeAllowUnattended(): boolean {
		return this.globalSettings.claude?.allowUnattended === true;
	}

	setClaudeAllowUnattended(allow: boolean | undefined): void {
		if (!this.globalSettings.claude) {
			this.globalSettings.claude = {};
		}
		this.globalSettings.claude.allowUnattended = allow;
		this.markModified("claude", "allowUnattended");
		this.save();
	}

	getPackages(): PackageSource[] {
		return [...(this.settings.packages ?? [])];
	}

	setPackages(packages: PackageSource[]): void {
		this.globalSettings.packages = packages;
		this.markModified("packages");
		this.save();
	}

	setProjectPackages(packages: PackageSource[]): void {
		const projectSettings = structuredClone(this.projectSettings);
		projectSettings.packages = packages;
		this.markProjectModified("packages");
		this.saveProjectSettings(projectSettings);
	}

	getExtensionPaths(): string[] {
		return [...(this.settings.extensions ?? [])];
	}

	setExtensionPaths(paths: string[]): void {
		this.globalSettings.extensions = paths;
		this.markModified("extensions");
		this.save();
	}

	setProjectExtensionPaths(paths: string[]): void {
		const projectSettings = structuredClone(this.projectSettings);
		projectSettings.extensions = paths;
		this.markProjectModified("extensions");
		this.saveProjectSettings(projectSettings);
	}

	getSkillPaths(): string[] {
		return [...(this.settings.skills ?? [])];
	}

	setSkillPaths(paths: string[]): void {
		this.globalSettings.skills = paths;
		this.markModified("skills");
		this.save();
	}

	setProjectSkillPaths(paths: string[]): void {
		const projectSettings = structuredClone(this.projectSettings);
		projectSettings.skills = paths;
		this.markProjectModified("skills");
		this.saveProjectSettings(projectSettings);
	}

	getPromptTemplatePaths(): string[] {
		return [...(this.settings.prompts ?? [])];
	}

	setPromptTemplatePaths(paths: string[]): void {
		this.globalSettings.prompts = paths;
		this.markModified("prompts");
		this.save();
	}

	setProjectPromptTemplatePaths(paths: string[]): void {
		const projectSettings = structuredClone(this.projectSettings);
		projectSettings.prompts = paths;
		this.markProjectModified("prompts");
		this.saveProjectSettings(projectSettings);
	}

	getThemePaths(): string[] {
		return [...(this.settings.themes ?? [])];
	}

	setThemePaths(paths: string[]): void {
		this.globalSettings.themes = paths;
		this.markModified("themes");
		this.save();
	}

	setProjectThemePaths(paths: string[]): void {
		const projectSettings = structuredClone(this.projectSettings);
		projectSettings.themes = paths;
		this.markProjectModified("themes");
		this.saveProjectSettings(projectSettings);
	}

	getEnableSkillCommands(): boolean {
		return this.settings.enableSkillCommands ?? true;
	}

	setEnableSkillCommands(enabled: boolean): void {
		this.globalSettings.enableSkillCommands = enabled;
		this.markModified("enableSkillCommands");
		this.save();
	}

	getBundledSkills(): { websearch: boolean } {
		return {
			websearch: this.settings.bundledSkills?.websearch ?? true,
		};
	}

	getBundledWebsearchEnabled(): boolean {
		return this.getBundledSkills().websearch;
	}

	getEnableBuiltinSkills(): boolean {
		return this.settings.enableBuiltinSkills ?? true;
	}

	setEnableBuiltinSkills(enabled: boolean): void {
		this.globalSettings.enableBuiltinSkills = enabled;
		this.markModified("enableBuiltinSkills");
		this.save();
	}

	getThinkingBudgets(): ThinkingBudgetsSettings | undefined {
		return this.settings.thinkingBudgets;
	}

	getShowImages(): boolean {
		return this.settings.terminal?.showImages ?? true;
	}

	setShowImages(show: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showImages = show;
		this.markModified("terminal", "showImages");
		this.save();
	}

	getClearOnShrink(): boolean {
		if (this.settings.terminal?.clearOnShrink !== undefined) {
			return this.settings.terminal.clearOnShrink;
		}
		return (process.env.RELAY_CLEAR_ON_SHRINK ?? process.env.PI_CLEAR_ON_SHRINK) === "1";
	}

	setClearOnShrink(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.clearOnShrink = enabled;
		this.markModified("terminal", "clearOnShrink");
		this.save();
	}

	/**
	 * Whether the chat draws on the alternate screen. Inline is the default
	 * (T00 rule 1, M07 §06): fullscreen is opt-in, through this setting,
	 * RELAY_FULLSCREEN=1, RELAY_SCREEN=fullscreen, `--fullscreen` or
	 * `/screen fullscreen`.
	 */
	getFullscreen(): boolean {
		const screen = process.env.RELAY_SCREEN?.trim().toLowerCase();
		if (screen === "fullscreen" || screen === "inline") {
			return screen === "fullscreen";
		}
		if ((process.env.RELAY_FULLSCREEN ?? process.env.PI_FULLSCREEN) !== undefined) {
			return (process.env.RELAY_FULLSCREEN ?? process.env.PI_FULLSCREEN) === "1";
		}
		return this.settings.terminal?.fullscreen ?? false;
	}

	setFullscreen(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.fullscreen = enabled;
		this.markModified("terminal", "fullscreen");
		this.save();
	}

	/** `motion` from settings, when set (M01). Flags, RELAY_MOTION and the OS are weighed elsewhere. */
	getMotion(): "full" | "reduced" | "off" | undefined {
		const value = this.settings.terminal?.motion;
		return value === "full" || value === "reduced" || value === "off" ? value : undefined;
	}

	setMotion(mode: "full" | "reduced" | "off"): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.motion = mode;
		this.markModified("terminal", "motion");
		this.save();
	}

	getFullscreenMouse(): boolean {
		return this.settings.terminal?.fullscreenMouse ?? true;
	}

	setFullscreenMouse(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.fullscreenMouse = enabled;
		this.markModified("terminal", "fullscreenMouse");
		this.save();
	}

	getShowTerminalProgress(): boolean {
		return this.settings.terminal?.showTerminalProgress ?? false;
	}

	setShowTerminalProgress(enabled: boolean): void {
		if (!this.globalSettings.terminal) {
			this.globalSettings.terminal = {};
		}
		this.globalSettings.terminal.showTerminalProgress = enabled;
		this.markModified("terminal", "showTerminalProgress");
		this.save();
	}

	getImageAutoResize(): boolean {
		return this.settings.images?.autoResize ?? true;
	}

	setImageAutoResize(enabled: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.autoResize = enabled;
		this.markModified("images", "autoResize");
		this.save();
	}

	getBlockImages(): boolean {
		return this.settings.images?.blockImages ?? false;
	}

	setBlockImages(blocked: boolean): void {
		if (!this.globalSettings.images) {
			this.globalSettings.images = {};
		}
		this.globalSettings.images.blockImages = blocked;
		this.markModified("images", "blockImages");
		this.save();
	}

	getEnabledModels(): string[] | undefined {
		return this.settings.enabledModels;
	}

	/** MCP execution is intentionally restricted to user/global settings. */
	getGlobalMcpServers(): Record<string, McpServerConfig> | undefined {
		return structuredClone(this.globalSettings.mcpServers);
	}

	setGlobalMcpServer(name: string, config: McpServerConfig, force = false): void {
		if (this.globalSettings.mcpServers?.[name] && !force) {
			throw new Error(`MCP server "${name}" already exists. Use --force to replace it.`);
		}
		this.globalSettings.mcpServers = { ...(this.globalSettings.mcpServers ?? {}), [name]: structuredClone(config) };
		this.markModified("mcpServers", name);
		this.save();
	}

	removeGlobalMcpServer(name: string): boolean {
		if (!this.globalSettings.mcpServers?.[name]) return false;
		const servers = { ...this.globalSettings.mcpServers };
		delete servers[name];
		this.globalSettings.mcpServers = servers;
		this.markModified("mcpServers", name);
		this.save();
		return true;
	}

	setEnabledModels(patterns: string[] | undefined): void {
		this.globalSettings.enabledModels = patterns;
		this.markModified("enabledModels");
		this.save();
	}

	getTreeFilterMode(): "default" | "no-tools" | "user-only" | "labeled-only" | "all" {
		const mode = this.settings.treeFilterMode;
		const valid = ["default", "no-tools", "user-only", "labeled-only", "all"];
		return mode && valid.includes(mode) ? mode : "user-only";
	}

	setTreeFilterMode(mode: "default" | "no-tools" | "user-only" | "labeled-only" | "all"): void {
		this.globalSettings.treeFilterMode = mode;
		this.markModified("treeFilterMode");
		this.save();
	}

	getShowHardwareCursor(): boolean {
		return (
			this.settings.showHardwareCursor ??
			(process.env.RELAY_HARDWARE_CURSOR ?? process.env.PI_HARDWARE_CURSOR) === "1"
		);
	}

	setShowHardwareCursor(enabled: boolean): void {
		this.globalSettings.showHardwareCursor = enabled;
		this.markModified("showHardwareCursor");
		this.save();
	}

	getEditorPaddingX(): number {
		return this.settings.editorPaddingX ?? 0;
	}

	setEditorPaddingX(padding: number): void {
		this.globalSettings.editorPaddingX = Math.max(0, Math.min(3, Math.floor(padding)));
		this.markModified("editorPaddingX");
		this.save();
	}

	getAutocompleteMaxVisible(): number {
		return this.settings.autocompleteMaxVisible ?? 5;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		this.globalSettings.autocompleteMaxVisible = Math.max(3, Math.min(20, Math.floor(maxVisible)));
		this.markModified("autocompleteMaxVisible");
		this.save();
	}

	getCodeBlockIndent(): string {
		return this.settings.markdown?.codeBlockIndent ?? "  ";
	}

	getMermaidRenderingMode(): MermaidRenderingMode {
		const mode = this.settings.markdown?.mermaid;
		return mode === "off" || mode === "final" ? mode : "streaming";
	}

	setMermaidRenderingMode(mode: MermaidRenderingMode): void {
		this.globalSettings.markdown ??= {};
		this.globalSettings.markdown.mermaid = mode;
		this.markModified("markdown", "mermaid");
		this.save();
	}

	getWarnings(): WarningSettings {
		return { ...(this.settings.warnings ?? {}) };
	}

	setWarnings(warnings: WarningSettings): void {
		this.globalSettings.warnings = { ...warnings };
		this.markModified("warnings");
		this.save();
	}
}

/** A whole number from 1, or undefined. */
function wholeAtLeastOne(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}
