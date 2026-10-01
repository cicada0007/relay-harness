/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in (anthropic-subscription.ts). Runs on every
 * start and does nothing once done:
 * - a stored `anthropic` sign-in (type oauth) is deleted from auth.json; an Anthropic API key there is untouched, and
 *   the file stays mode 0600;
 * - holds in model-health.json on anthropic/* models that came from Anthropic refusing the sign-in's old Claude Code
 *   version are lifted, so an API key runs those models at once;
 * - the notice is recorded for the next interactive start to show once;
 * - the first interactive start after it offers to continue on the Claude plan route that replaces it, in one question
 *   (claudePlanSwitchQuestion); a yes signs in through Claude Code and moves saved anthropic/<id> choices onto the
 *   route without a second question. A no shows the notice with `relay login claude`;
 * - once the person signs in to the route some other way, an interactive start (or the /login itself) offers once,
 *   with their yes, to move saved anthropic/<id> choices onto it, and a run without a terminal (or `relay login
 *   claude`) moves them, since signing in to the route on such a machine is the switch (remapAfterClaudePlanSwitch).
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_NAME, getAgentDir } from "../../config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
	anthropicSignInWasRemoved,
} from "../anthropic-subscription.js";
import { type AuthStorage, FileAuthStorageBackend } from "../auth-storage.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import { ModelHealth } from "../model-team.js";
import {
	type ClaudeAuthStatus,
	claudePlanCredentialProblem,
	describeSubscription,
	findClaudePlanExecutable,
	hasClaudePlanMarker,
	readClaudeAuthStatus,
} from "./auth.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, CLAUDE_PLAN_PROVIDER_NAME, isClaudePlanActive } from "./provider.js";
import {
	applyClaudePlanRemap,
	type ClaudePlanRemapOutcome,
	describeClaudePlanRemap,
	type OfferClaudePlanRemapOptions,
	offerClaudePlanRemap,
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

/** The first interactive start's question when Claude Code's login on this machine is not known. */
export const CLAUDE_PLAN_SWITCH_QUESTION =
	"Relay's old Claude sign-in was replaced. Continue with your Claude plan through Claude Code?";

/**
 * The question, one keypress: when Claude Code is already signed in to claude.ai here (readExistingClaudePlanLogin), it
 * says with which plan.
 */
export function claudePlanSwitchQuestion(existing?: Pick<ClaudeAuthStatus, "subscriptionType">): string {
	if (!existing) return CLAUDE_PLAN_SWITCH_QUESTION;
	const plan = describeSubscription(existing.subscriptionType);
	return plan
		? `Relay's old Claude sign-in was replaced. Claude Code is signed in as your ${plan} plan — use it?`
		: "Relay's old Claude sign-in was replaced. Claude Code is signed in with your Claude account — use it?";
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
		return status.loggedIn && !claudePlanCredentialProblem(status) ? status : undefined;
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
	return `Saved model choices now use the ${CLAUDE_PLAN_PROVIDER_NAME} route: ${changes.join("; ")}`;
}

/** The once-only notice while the Claude plan route is on: the replacement first, then the other ways to Claude. */
export const ANTHROPIC_SIGN_IN_REPLACED_NOTICE = `Relay's old Claude Pro/Max sign-in has been replaced. Sign in again with your Claude plan through Claude Code: /login, then ${CLAUDE_PLAN_PROVIDER_NAME} (or \`${CLAUDE_PLAN_LOGIN_COMMAND}\`). An Anthropic API key, Bedrock or OpenRouter also work.`;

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

export interface RemovedSignInRemapOptions {
	/** A person is at this terminal. Non-interactive runs never remap. */
	interactive: boolean;
	settings: RemapSettings;
	/** For Relay's Claude plan marker (signed in to the route with /login). */
	authStorage: AuthStorage;
	ask: OfferClaudePlanRemapOptions["ask"];
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** The downloaded catalogue, for the route's remote switch. Defaults to getModelCatalogCachePath(agentDir). */
	catalogPath?: string;
	/** The `claude.executable` setting. */
	executableOverride?: string;
	/** Test seam: whether Claude Code is signed in to claude.ai. Defaults to `claude auth status` on the route's binary. */
	claudeCodeSignedIn?: () => Promise<boolean>;
}

/**
 * After the removed sign-in: offers, once and only with the person's yes, to move saved anthropic/<id> choices to the
 * Claude plan route (remap.ts). Only on a machine that used the removed sign-in, at a terminal, while the route is on,
 * and when the person is signed in to it (Relay's marker and a claude.ai login in Claude Code). Undefined when it
 * was asked before.
 */
export async function offerClaudePlanRemapAfterSignInRemoval(
	options: RemovedSignInRemapOptions,
): Promise<ClaudePlanRemapOutcome | undefined> {
	const agentDir = options.agentDir ?? getAgentDir();
	const env = options.env ?? process.env;
	const askedFile = join(agentDir, CLAUDE_PLAN_REMAP_ASKED_FILE);
	if (existsSync(askedFile)) return undefined;
	const catalogPath = options.catalogPath ?? getModelCatalogCachePath(agentDir);
	const signedInToClaudeCode =
		options.claudeCodeSignedIn ??
		(async () => {
			const found = await findClaudePlanExecutable({
				agentDir,
				env,
				...(options.executableOverride !== undefined ? { executableOverride: options.executableOverride } : {}),
			});
			if (!found) return false;
			const status = await readClaudeAuthStatus(found.executable.path, { agentDir, env });
			return status.loggedIn && !claudePlanCredentialProblem(status);
		});
	const outcome = await offerClaudePlanRemap({
		usedRemovedSignIn: anthropicSignInWasRemoved(agentDir, env),
		interactive: options.interactive,
		routeActive: isClaudePlanActive({ env, catalogPath }),
		claudeCodeSignedIn: async () => hasClaudePlanMarker(options.authStorage) && (await signedInToClaudeCode()),
		settings: options.settings,
		ask: options.ask,
	});
	if (outcome.kind === "remapped" || outcome.kind === "declined") {
		try {
			mkdirSync(agentDir, { recursive: true });
			writeRecordFile(askedFile, { askedAt: new Date().toISOString(), outcome: outcome.kind });
		} catch {
			// Without the record the question may be asked again; the answer still stands.
		}
	}
	return outcome;
}
