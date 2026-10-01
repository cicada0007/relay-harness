/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in (anthropic-subscription.ts). Runs on every
 * start and does nothing once done:
 * - a stored `anthropic` sign-in (type oauth) is deleted from auth.json; an Anthropic API key there is untouched, and
 *   the file stays mode 0600;
 * - holds in model-health.json on anthropic/* models that came from Anthropic refusing the sign-in's old Claude Code
 *   version are lifted, so an API key runs those models at once;
 * - the notice is recorded for the next interactive start to show once;
 * - once the person signs in to the Claude plan route that replaces it, an interactive start (or the sign-in itself)
 *   offers once, with their yes, to move saved anthropic/<id> choices onto it.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.js";
import {
	ANTHROPIC_SIGN_IN_REMOVED_FILE,
	ANTHROPIC_SIGN_IN_REMOVED_WITHOUT_PLAN,
	anthropicSignInWasRemoved,
} from "../anthropic-subscription.js";
import { type AuthStorage, FileAuthStorageBackend } from "../auth-storage.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import { ModelHealth } from "../model-team.js";
import {
	claudePlanCredentialProblem,
	findClaudePlanExecutable,
	hasClaudePlanMarker,
	readClaudeAuthStatus,
} from "./auth.js";
import { CLAUDE_PLAN_LOGIN_COMMAND, CLAUDE_PLAN_PROVIDER_NAME, isClaudePlanActive } from "./provider.js";
import {
	type ClaudePlanRemapOutcome,
	type OfferClaudePlanRemapOptions,
	offerClaudePlanRemap,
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
	const file = join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE);
	const record = readRecord(file);
	if (!record || record.noticeShown) return undefined;
	try {
		writeRecord(file, { ...record, noticeShown: true });
	} catch {
		// A record that could not be written means the notice may show again; it still shows now.
	}
	return anthropicSignInRemovedNotice(env, getModelCatalogCachePath(agentDir));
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
