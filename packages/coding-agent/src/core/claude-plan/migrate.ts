/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in (anthropic-subscription.ts). Runs on every
 * start and does nothing once done:
 * - a stored `anthropic` sign-in (type oauth) is deleted from auth.json; an Anthropic API key there is untouched, and
 *   the file stays mode 0600;
 * - holds in model-health.json on anthropic/* models that came from Anthropic refusing the sign-in's old Claude Code
 *   version are lifted, so an API key runs those models at once;
 * - the notice is recorded for the next interactive start to show once;
 * - the first interactive start after it asks one Y/n question, Yes by default (claudePlanSwitchQuestion): Yes runs the
 *   one-step Claude Pro/Max sign-in and moves saved anthropic/<id> choices onto the route (adoptClaudePlanModels). A no
 *   shows the notice with `relay login claude`;
 * - once the person signs in to the route some other way, any start moves saved anthropic/<id> choices onto it with one
 *   line and no question, since signing in to the route on such a machine is the switch (remapAfterClaudePlanSwitch).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@relay/ai";
import { APP_NAME, getAgentDir } from "../../config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
	anthropicSignInWasRemoved,
} from "../anthropic-subscription.js";
import { type AuthStorage, FileAuthStorageBackend } from "../auth-storage.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import type { ModelRegistry } from "../model-registry.js";
import { ModelHealth } from "../model-team.js";
import {
	type ClaudeAuthStatus,
	describeSubscription,
	findClaudePlanExecutable,
	hasClaudePlanMarker,
	isClaudeAccountLogin,
	readClaudeAuthStatus,
} from "./auth.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, isClaudePlanActive } from "./provider.js";
import {
	applyClaudePlanRemap,
	describeClaudePlanRemap,
	pickClaudePlanModel,
	planClaudePlanRemap,
	type RemapSettings,
} from "./remap.js";

export interface AnthropicSignInMigration {
	/** The stored sign-in was deleted by this run. */
	removedSignIn: boolean;
	/** model-health.json holds lifted by this run, as `anthropic/<id>`. */
	releasedHolds: string[];
}

interface RemovedRecord {
	removedAt: string;
	noticeShown: boolean;
}

/** A hold from Anthropic refusing the sign-in's Claude Code version: "Claude Code 2.1.75 does not support this model". */
function isVersionRefusalHold(name: string, reason: string): boolean {
	return name.toLowerCase().startsWith("anthropic/") && /\bClaude Code\b/i.test(reason);
}

function readRecord(file: string): RemovedRecord | undefined {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<RemovedRecord>;
		return {
			removedAt: typeof parsed.removedAt === "string" ? parsed.removedAt : "",
			noticeShown: parsed.noticeShown === true,
		};
	} catch {
		return undefined;
	}
}

function writeRecord(file: string, record: RemovedRecord): void {
	writeRecordFile(file, record);
}

function writeRecordFile(file: string, record: object): void {
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

/** Deletes the stored Claude sign-in, lifts its version-refusal holds and records the notice. Never throws. */
export function migrateRemovedAnthropicSignIn(
	agentDir: string = getAgentDir(),
	now: () => Date = () => new Date(),
): AnthropicSignInMigration {
	let removedSignIn = false;
	const authPath = join(agentDir, "auth.json");
	if (existsSync(authPath)) {
		try {
			// The same lock and write as AuthStorage, so a running Relay cannot race it, and the file is left 0600.
			removedSignIn = new FileAuthStorageBackend(authPath).withLock((current) => {
				const data = current ? (JSON.parse(current) as Record<string, { type?: unknown } | undefined>) : {};
				if (data.anthropic?.type !== "oauth") return { result: false };
				delete data.anthropic;
				return { result: true, next: JSON.stringify(data, null, 2) };
			});
		} catch {
			// An unreadable auth.json is AuthStorage's to report; the next start tries again.
		}
	}

	if (removedSignIn) {
		try {
			mkdirSync(agentDir, { recursive: true });
			writeRecord(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), {
				removedAt: now().toISOString(),
				noticeShown: false,
			});
		} catch {
			// Without the record the notice is not shown; the sign-in is still gone.
		}
	}

	let releasedHolds: string[] = [];
	if (existsSync(join(agentDir, "model-health.json"))) {
		releasedHolds = ModelHealth.create(agentDir).release(isVersionRefusalHold);
	}
	return { removedSignIn, releasedHolds };
}

/**
 * The removal notice, once: returned the first time it is asked for after the migration deleted a sign-in, and
 * recorded so it is not shown again. Undefined otherwise.
 */
export function takeAnthropicSignInRemovedNotice(
	agentDir: string = getAgentDir(),
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	return takeAnthropicSignInRemovedMoment(agentDir)
		? anthropicSignInRemovedNotice(env, getModelCatalogCachePath(agentDir))
		: undefined;
}

/**
 * The first interactive start after the migration deleted a sign-in: true once, and recorded so it is not due again.
 * That start asks to continue on the Claude plan (claudePlanSwitchQuestion), or shows the notice.
 */
export function takeAnthropicSignInRemovedMoment(agentDir: string = getAgentDir()): boolean {
	const file = join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE);
	const record = readRecord(file);
	if (!record || record.noticeShown) return false;
	try {
		writeRecord(file, { ...record, noticeShown: true });
	} catch {
		// A record that could not be written means the moment may come again; it still comes now.
	}
	return true;
}

/** The first interactive start's question when Claude's login on this computer is not known. Yes is the default. */
export const CLAUDE_PLAN_SWITCH_QUESTION = "Relay's Claude sign-in changed. Sign in with your Claude Pro/Max plan now?";

/**
 * The question, one keypress with Yes first: when Claude is already signed in here with a Claude account
 * (readExistingClaudePlanLogin), it says with which plan.
 */
export function claudePlanSwitchQuestion(existing?: Pick<ClaudeAuthStatus, "subscriptionType">): string {
	if (!existing) return CLAUDE_PLAN_SWITCH_QUESTION;
	const plan = describeSubscription(existing.subscriptionType);
	return plan
		? `Relay's Claude sign-in changed. Use your Claude ${plan} plan?`
		: "Relay's Claude sign-in changed. Use your Claude account?";
}

export interface ExistingClaudePlanLoginOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The `claude.executable` setting. */
	executableOverride?: string;
}

/**
 * Claude Code's claude.ai login on this machine, read with `claude auth status` from the route's binary (the installed
 * runtime, or `claude.executable`) without installing anything. Undefined when there is no binary yet, no login, a
 * login that is not a Claude subscription, or the route is off. Never throws.
 */
export async function readExistingClaudePlanLogin(
	options: ExistingClaudePlanLoginOptions = {},
): Promise<ClaudeAuthStatus | undefined> {
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const env = options.env ?? process.env;
		const found = await findClaudePlanExecutable({
			agentDir,
			env,
			...(options.executableOverride !== undefined ? { executableOverride: options.executableOverride } : {}),
		});
		if (!found) return undefined;
		const status = await readClaudeAuthStatus(found.executable.path, { agentDir, env });
		return isClaudeAccountLogin(status) ? status : undefined;
	} catch {
		return undefined;
	}
}

export interface ClaudePlanSwitchRemapOptions {
	settings: RemapSettings;
	/** For Relay's Claude plan marker and an Anthropic credential. */
	authStorage: Pick<AuthStorage, "get" | "hasAuth">;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The downloaded catalogue, for the route's remote switch. Defaults to getModelCatalogCachePath(agentDir). */
	catalogPath?: string;
}

/**
 * A machine that used the removed sign-in and has since signed in to the Claude plan has switched: its saved
 * anthropic/<id> choices move to claude-plan/<id> without a question, so a run without a terminal (`relay -p`, the
 * daemon, `relay queue`) keeps working on the plan, and `relay login claude` finishes the switch. Only while the route
 * is on, with Relay's marker stored, no Anthropic credential to keep using, and no earlier answer to the remap question
 * (a no at a terminal stands). Returns what moved, or undefined when nothing did. Never throws.
 */
export function remapAfterClaudePlanSwitch(options: ClaudePlanSwitchRemapOptions): string[] | undefined {
	try {
		const agentDir = options.agentDir ?? getAgentDir();
		const env = options.env ?? process.env;
		const catalogPath = options.catalogPath ?? getModelCatalogCachePath(agentDir);
		if (!anthropicSignInWasRemoved(agentDir, env)) return undefined;
		if (!isClaudePlanActive({ env, catalogPath })) return undefined;
		if (!hasClaudePlanMarker(options.authStorage)) return undefined;
		if (options.authStorage.hasAuth("anthropic")) return undefined;
		const askedFile = join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE);
		if (existsSync(askedFile)) return undefined;
		const plan = planClaudePlanRemap(options.settings);
		const changes = describeClaudePlanRemap(plan);
		if (changes.length === 0) return undefined;
		applyClaudePlanRemap(options.settings, plan);
		try {
			mkdirSync(agentDir, { recursive: true });
			writeRecordFile(askedFile, { askedAt: new Date().toISOString(), outcome: "remapped", by: "switch" });
		} catch {
			// The choices moved; without the record a later start may offer what is already done, and finds nothing.
		}
		return changes;
	} catch {
		return undefined;
	}
}

/**
 * After `relay update`: one line for a machine that still has the old Claude sign-in stored (the new version's first
 * start removes it) or whose first start has not yet asked about the Claude plan. Undefined otherwise, or while the
 * route is off. Reads only whether auth.json's `anthropic` entry is a sign-in, never a value. Never throws.
 */
export function claudePlanUpdateReminder(
	agentDir: string = getAgentDir(),
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	try {
		if (!isClaudePlanActive({ env, catalogPath: getModelCatalogCachePath(agentDir) })) return undefined;
		let stored = false;
		const authPath = join(agentDir, "auth.json");
		if (existsSync(authPath)) {
			const data = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, { type?: unknown } | undefined>;
			stored = data.anthropic?.type === "oauth";
		}
		const record = readRecord(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE));
		if (!stored && !(record && !record.noticeShown)) return undefined;
		return `Your old Claude Pro/Max sign-in was replaced. Run \`${CLAUDE_PLAN_LOGIN_COMMAND}\` once to keep using your Claude plan, or start ${APP_NAME} and it will ask.`;
	} catch {
		return undefined;
	}
}

/** The one line said when saved choices moved to the Claude plan route. */
export function describeClaudePlanSwitchRemap(changes: readonly string[]): string {
	return `Saved model choices now use your Claude plan: ${changes.join("; ")}`;
}

/** The once-only notice while the Claude plan route is on: the replacement first, then the other ways to Claude. */
export const ANTHROPIC_SIGN_IN_REPLACED_NOTICE = `Relay's old Claude Pro/Max sign-in has been replaced. Sign in again with your Claude account: /connect, then Claude Pro/Max (or \`${CLAUDE_PLAN_LOGIN_COMMAND}\`). An Anthropic API key, Bedrock or OpenRouter also work.`;

/**
 * The removal notice: the Claude plan route that replaces the sign-in, while it is on; with the route off
 * (RELAY_CLAUDE_PLAN=0, or switched off by the downloaded catalogue) the one-line fix without it.
 */
export function anthropicSignInRemovedNotice(
	env: NodeJS.ProcessEnv = process.env,
	catalogPath: string = getModelCatalogCachePath(),
): string {
	return isClaudePlanActive({ env, catalogPath })
		? ANTHROPIC_SIGN_IN_REPLACED_NOTICE
		: ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN;
}

/** Written under the agent folder once the remap question was asked, so it is asked once. */
export const CLAUDE_PLAN_REMAP_ASKED_FILE = "claude-plan-remap-asked.json";

export interface ClaudePlanAdoption {
	/** The model the default now names, set because the saved one was missing or could not run. */
	defaultModel?: Model<Api>;
	/** Saved anthropic/<id> picks moved to claude-plan/<id> (describeClaudePlanRemap lines). */
	moved: string[];
}

export interface AdoptClaudePlanOptions {
	settings: RemapSettings;
	/** Refreshed after the sign-in, so the claude-plan models read as runnable. */
	registry: Pick<ModelRegistry, "getAvailable" | "authStorage">;
	agentDir?: string;
}

/**
 * Right after a Claude Pro/Max sign-in, with no question: saved anthropic/<id> picks (the default and the tier pins)
 * move to claude-plan/<id> when Anthropic has no credential here to run them, and a default that is missing or cannot
 * run becomes Claude Sonnet 5.5 (or the best runnable claude-plan model). An Anthropic API key keeps its picks. The
 * caller flushes the settings, moves the open session and says it in one line. Never throws.
 */
export function adoptClaudePlanModels(options: AdoptClaudePlanOptions): ClaudePlanAdoption {
	const adoption: ClaudePlanAdoption = { moved: [] };
	try {
		const { settings, registry } = options;
		if (!registry.authStorage.hasAuth("anthropic")) {
			const plan = planClaudePlanRemap(settings);
			const changes = describeClaudePlanRemap(plan);
			if (changes.length > 0) {
				applyClaudePlanRemap(settings, plan);
				adoption.moved = changes;
				try {
					const agentDir = options.agentDir ?? getAgentDir();
					mkdirSync(agentDir, { recursive: true });
					writeRecordFile(join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE), {
						askedAt: new Date().toISOString(),
						outcome: "remapped",
						by: "sign-in",
					});
				} catch {
					// The picks moved; a later start finds nothing left to move.
				}
			}
		}
		const available = registry.getAvailable();
		const provider = settings.getDefaultProvider();
		const id = settings.getDefaultModel();
		const runnable = available.some((model) => model.provider === provider && model.id === id);
		if (!runnable) {
			const pick = pickClaudePlanModel(available);
			if (pick) {
				settings.setDefaultModelAndProvider(pick.provider, pick.id);
				adoption.defaultModel = pick;
			}
		}
	} catch {
		// Saved choices stay as they are; /model changes them.
	}
	return adoption;
}
