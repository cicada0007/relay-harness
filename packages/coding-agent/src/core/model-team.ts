/**
 * The model team (D-60): top models plan and decide, lighter models execute.
 *
 * Three roles, named as `relay queue` already names them (D-46):
 * - `decider`, the planner: the session a person talks to, and the queue's Decider;
 * - `strong`, the worker: a child agent doing an implementation task;
 * - `fast`, the light worker: a child doing a small, mechanical task.
 *
 * A role pinned in `models.tiers` uses that model. An unpinned role takes the first candidate below that this machine's
 * sign-ins can run and that has not been refused recently. When a provider refuses a model the team chose (an
 * unsupported model, a model the plan does not include, a usage limit that outlasts the wait), the model is set aside for
 * a while and the next candidate takes over, so a team keeps working without anyone editing settings.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type Api,
	type AssistantMessage,
	isRelayModelName,
	type Model,
	RELAY_MODELS_ERROR_PREFIX,
	RELAY_MODELS_PROVIDER,
	relayModelLabel,
} from "@relay/ai";
import { getAgentDir } from "../config.js";
import { RELAY_ARCH } from "./arch/relay-arch.generated.js";
import { CLAUDE_PLAN_PROVIDER, claudePlanClaudeCodeVersion } from "./claude-plan/provider.js";
import type { ModelRegistry } from "./model-registry.js";
import { ModelWatch, modelWatchEnabled } from "./model-watch.js";
import type { SettingsManager } from "./settings-manager.js";

export type TeamRole = "decider" | "strong" | "fast";

export const TEAM_ROLES: readonly TeamRole[] = ["decider", "strong", "fast"];

/**
 * Candidates per role, best first, from relay.arch (D-91). A candidate the model catalog does not know, or that no
 * sign-in on this machine can run, is skipped, so a list can name models before they reach every account.
 */
export const TEAM_CANDIDATES: Readonly<Record<TeamRole, readonly string[]>> = RELAY_ARCH.routing.tiers;

/** What a person or a planner may write for a role. */
const ROLE_ALIASES: Readonly<Record<string, TeamRole>> = {
	decider: "decider",
	planner: "decider",
	top: "decider",
	strong: "strong",
	worker: "strong",
	executor: "strong",
	fast: "fast",
	light: "fast",
	small: "fast",
};

/** A role from a name or an alias, or undefined. */
export function teamRoleFromName(value: unknown): TeamRole | undefined {
	return typeof value === "string" ? ROLE_ALIASES[value.trim().toLowerCase()] : undefined;
}

/** How long a refused model is set aside when the provider gives no time of its own, from relay.arch (D-91). */
export const DEFAULT_REFUSAL_HOLD_MS = RELAY_ARCH.routing.refusalHoldHours * 60 * 60 * 1000;

/**
 * How long a claude-plan model refused as needing a newer Claude Code is set aside. The hold is keyed to the binary's
 * version and lifts as soon as that changes, so this only bounds a hold nothing ever lifts.
 */
export const CLAUDE_CODE_VERSION_HOLD_MS = 30 * 24 * 60 * 60 * 1000;

interface HealthRecord {
	until: number;
	reason: string;
	/** The Claude Code version a claude_code_version_too_old refusal was for; the hold lifts when the binary changes. */
	claudeCodeVersion?: string;
}

export interface ModelHealthOptions {
	/** The Claude Code version the claude-plan route runs now. Defaults to the one last resolved in this process. */
	claudeCodeVersion?: () => string;
}

interface HealthFile {
	version: 1;
	models: Record<string, HealthRecord>;
}

/**
 * Models a provider refused, and until when. Kept in `model-health.json` beside the settings so every session and every
 * child on the machine skips a refused model, not only the one that hit the refusal.
 */
export class ModelHealth {
	private readonly claudeCodeVersion: () => string;

	private constructor(
		private readonly file: string | undefined,
		private records: Record<string, HealthRecord>,
		options: ModelHealthOptions,
	) {
		this.claudeCodeVersion = options.claudeCodeVersion ?? claudePlanClaudeCodeVersion;
	}

	static create(agentDir: string, options: ModelHealthOptions = {}): ModelHealth {
		const file = join(agentDir, "model-health.json");
		return new ModelHealth(file, ModelHealth.read(file), options);
	}

	static inMemory(records: Record<string, HealthRecord> = {}, options: ModelHealthOptions = {}): ModelHealth {
		return new ModelHealth(undefined, { ...records }, options);
	}

	private static read(file: string): Record<string, HealthRecord> {
		try {
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (!parsed || typeof parsed !== "object") return {};
			const models = (parsed as { models?: unknown }).models;
			if (!models || typeof models !== "object") return {};
			const records: Record<string, HealthRecord> = {};
			for (const [name, value] of Object.entries(models as Record<string, unknown>)) {
				const until = (value as { until?: unknown } | null)?.until;
				const reason = (value as { reason?: unknown } | null)?.reason;
				const claudeCodeVersion = (value as { claudeCodeVersion?: unknown } | null)?.claudeCodeVersion;
				if (typeof until === "number" && Number.isFinite(until)) {
					records[name] = {
						until,
						reason: typeof reason === "string" ? reason.slice(0, 300) : "",
						...(typeof claudeCodeVersion === "string" ? { claudeCodeVersion } : {}),
					};
				}
			}
			return records;
		} catch {
			return {};
		}
	}

	private reload(): void {
		if (this.file) this.records = ModelHealth.read(this.file);
	}

	/** Whether a record still holds: not expired, and for a version refusal, still the same Claude Code. */
	private holds(record: HealthRecord, now: number): boolean {
		if (record.until <= now) return false;
		return record.claudeCodeVersion === undefined || record.claudeCodeVersion === this.claudeCodeVersion();
	}

	/** Why a model is set aside right now, or undefined when it may be used. */
	refusal(name: string, now = Date.now()): string | undefined {
		this.reload();
		const record = this.records[name];
		return record && this.holds(record, now) ? record.reason || "refused recently" : undefined;
	}

	/**
	 * Sets a model aside until `until`. With `claudeCodeVersion` (a claude_code_version_too_old refusal), the hold also
	 * lifts once the route runs another Claude Code.
	 */
	markRefused(name: string, reason: string, until: number, now = Date.now(), claudeCodeVersion?: string): void {
		this.reload();
		const kept: Record<string, HealthRecord> = {};
		for (const [key, record] of Object.entries(this.records)) {
			if (this.holds(record, now)) kept[key] = record;
		}
		kept[name] = { until, reason: reason.slice(0, 300), ...(claudeCodeVersion ? { claudeCodeVersion } : {}) };
		this.save(kept);
	}

	/** Sets a model aside for a refusal modelRefusal() found. */
	hold(name: string, refusal: ModelRefusal, now = Date.now()): void {
		this.markRefused(name, refusal.reason, refusal.until, now, refusal.claudeCodeVersion);
	}

	/** Lifts the holds `matches` picks, so those models may be chosen again. Returns the names it lifted. */
	release(matches: (name: string, reason: string) => boolean): string[] {
		this.reload();
		const kept: Record<string, HealthRecord> = {};
		const released: string[] = [];
		for (const [key, record] of Object.entries(this.records)) {
			if (matches(key, record.reason)) released.push(key);
			else kept[key] = record;
		}
		if (released.length > 0) this.save(kept);
		return released;
	}

	private save(kept: Record<string, HealthRecord>): void {
		this.records = kept;
		if (!this.file) return;
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			const temp = `${this.file}.${process.pid}.tmp`;
			const body: HealthFile = { version: 1, models: kept };
			writeFileSync(temp, `${JSON.stringify(body, null, "\t")}\n`, { mode: 0o600 });
			renameSync(temp, this.file);
		} catch {
			// A record that could not be saved still holds for this process.
		}
	}
}

export function modelName(model: Pick<Model<Api>, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

export interface TeamChoiceOptions {
	registry: ModelRegistry;
	settings: SettingsManager;
	health: ModelHealth;
	/** Models not to choose, such as the one just refused. */
	exclude?: readonly string[];
	now?: number;
	/**
	 * New models wait for the exam (D-93): the team never chooses one by itself until a pass is recorded. Default: this
	 * machine's model watch while its switch is on, else none; null for none.
	 */
	watch?: ModelWatch | null;
}

/** This machine's model watch while its switch is on, with the catalogue it reads now recorded. */
export function machineModelWatch(): ModelWatch | undefined {
	if (!modelWatchEnabled()) return undefined;
	const watch = ModelWatch.forAgentDir(getAgentDir());
	watch.observeCatalogue();
	return watch;
}

export interface TeamChoice {
	model: Model<Api>;
	/** "pinned" when `models.tiers` names the model, "auto" when the candidate list chose it. */
	source: "pinned" | "auto";
}

/**
 * The model a role uses now: the pinned one when it can run and was not refused, else the first runnable candidate.
 * Undefined when nothing on the list can run, so the caller keeps its own fallback.
 */
export async function chooseTeamModel(role: TeamRole, options: TeamChoiceOptions): Promise<TeamChoice | undefined> {
	const { registry, settings, health } = options;
	const now = options.now ?? Date.now();
	const excluded = new Set((options.exclude ?? []).map((name) => name.toLowerCase()));
	const executable = new Set((await registry.getExecutableModels()).map((model) => modelName(model).toLowerCase()));
	// D-93: a model the catalogue added waits for a passing exam before the team chooses it by itself.
	const watch = options.watch === undefined ? machineModelWatch() : (options.watch ?? undefined);
	const exams = watch?.recorded ? watch.exams() : undefined;
	const runnable = (model: Model<Api> | undefined, auto: boolean): Model<Api> | undefined => {
		if (!model) return undefined;
		const key = modelName(model).toLowerCase();
		if (excluded.has(key) || !executable.has(key) || !registry.hasConfiguredAuth(model)) return undefined;
		if (health.refusal(modelName(model), now)) return undefined;
		// D-117: Relay models sat Relay's own exam before they joined the roster, so model watch does not hold them.
		if (auto && watch && exams && model.provider !== RELAY_MODELS_PROVIDER && watch.held(model, exams))
			return undefined;
		return model;
	};
	const usable = (name: string, auto: boolean): Model<Api> | undefined => {
		const slash = name.indexOf("/");
		if (slash <= 0) return undefined;
		const provider = name.slice(0, slash);
		const id = name.slice(slash + 1);
		const model = registry.find(provider, id);
		const direct = runnable(model, auto);
		if (direct || provider !== "anthropic") return direct;
		// No Anthropic credential (or only the removed Claude sign-in): the same model through the Claude plan route,
		// which the registry lists only while the route is on, and runs only when signed in and the binary is new enough.
		if (model && registry.hasConfiguredAuth(model)) return undefined;
		return runnable(registry.find(CLAUDE_PLAN_PROVIDER, id), auto);
	};
	const pinned = settings.getModelsSettings().tiers?.[role]?.trim();
	if (pinned) {
		// A person's own model: model watch never holds it.
		const model = usable(pinned, false);
		if (model) return { model, source: "pinned" };
	}
	for (const candidate of TEAM_CANDIDATES[role]) {
		const model = usable(candidate, true);
		if (model) return { model, source: "auto" };
	}
	return undefined;
}

/** A provider's refusal of a model: when to try the model again, and the provider's words. */
export interface ModelRefusal {
	until: number;
	reason: string;
	/** For a claude-plan model refused as needing a newer Claude Code: the version refused, which keys the hold. */
	claudeCodeVersion?: string;
}

const MODEL_REFUSAL =
	/(does not|doesn't|do not|cannot|can't) (support|access|use)[^.]{0,40}model|model[^.]{0,60}(not (found|supported|available|allowed|enabled)|does not exist|unsupported|unavailable|deprecated|retired)|(unknown|unsupported|invalid|unavailable) model|model_not_found|not_found_error|no access to (this )?model/i;

/**
 * Whether an assistant error means the model itself cannot be used from here, as opposed to a transient failure the
 * retry loop should wait out. Returns when to try the model again, or undefined when the error is not a refusal.
 */
export function modelRefusal(
	message: AssistantMessage,
	now = Date.now(),
	claudeCodeVersion: () => string = claudePlanClaudeCodeVersion,
): ModelRefusal | undefined {
	if (message.stopReason !== "error" || !message.errorMessage) return undefined;
	const failure = message.diagnostics?.find((diagnostic) => diagnostic.type === "provider_stream_failure");
	const details = (failure?.details ?? {}) as {
		kind?: unknown;
		status?: unknown;
		retryAt?: unknown;
		providerErrorType?: unknown;
	};
	const kind = typeof details.kind === "string" ? details.kind : undefined;
	const text = message.errorMessage;
	const reason = text.replace(/\s+/g, " ").trim().slice(0, 300);
	const type = typeof details.providerErrorType === "string" ? details.providerErrorType : "";
	// Another Relay process holds the session (claude-plan lock): nothing is wrong with the model.
	if (type === "claude_plan_session_locked") return undefined;
	// D-117: a Relay models error is about the account (credits, plan, the task's limit) or is already handled by the
	// provider moving to the next model of the tier. Holding the model for hours would outlast a top-up.
	if (type.startsWith(RELAY_MODELS_ERROR_PREFIX)) return undefined;
	if (message.provider === CLAUDE_PLAN_PROVIDER && type === "claude_code_version_too_old") {
		// Anthropic refuses this model from this Claude Code; a newer binary (a Relay update or claude.executable) may run it.
		return { until: now + CLAUDE_CODE_VERSION_HOLD_MS, reason, claudeCodeVersion: claudeCodeVersion() };
	}
	if (kind === "quota" || /usage_not_included/i.test(type)) {
		// A plan that does not include the model, or an allowance spent until a stated time.
		const retryAt = typeof details.retryAt === "number" && details.retryAt > now ? details.retryAt : undefined;
		return { until: retryAt ?? now + DEFAULT_REFUSAL_HOLD_MS, reason };
	}
	if ((kind === "invalid_request" || kind === "auth" || kind === undefined) && MODEL_REFUSAL.test(text)) {
		return { until: now + DEFAULT_REFUSAL_HOLD_MS, reason };
	}
	if (details.status === 404 && /model/i.test(text)) {
		return { until: now + DEFAULT_REFUSAL_HOLD_MS, reason };
	}
	return undefined;
}

/** A short name for a model: "Fable 5.1", "GPT-5.6 Sol". */
export function shortModelName(name: string): string {
	// D-117: a Relay model by its roster label, "Kimi K3.1".
	if (isRelayModelName(name)) return relayModelLabel(name);
	const id = name.slice(name.indexOf("/") + 1);
	const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id);
	if (claude) {
		const family = claude[1] ?? "";
		return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
	}
	const gpt = /^gpt-([\d.]+)(?:-([a-z]+))?$/.exec(id);
	if (gpt) {
		const variant = gpt[2] ? ` ${gpt[2].charAt(0).toUpperCase()}${gpt[2].slice(1)}` : "";
		return `GPT-${gpt[1]}${variant}`;
	}
	return id;
}

/** "Sonnet 5.5, then Sonnet 5, Opus 4.7, GPT-5.6 Sol, GPT-5.6 Terra": a role's candidates in words. */
export function describeCandidates(role: TeamRole): string {
	const names = [...new Set(TEAM_CANDIDATES[role].map(shortModelName))];
	const [first, ...rest] = names;
	return rest.length > 0 ? `${first}, then ${rest.join(", ")}` : (first ?? "");
}
