/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in (anthropic-subscription.ts). Runs on every
 * start and does nothing once done:
 * - a stored `anthropic` sign-in (type oauth) is deleted from auth.json; an Anthropic API key there is untouched, and
 *   the file stays mode 0600;
 * - holds in model-health.json on anthropic/* models that came from Anthropic refusing the sign-in's old Claude Code
 *   version are lifted, so an API key runs those models at once;
 * - the notice is recorded for the next interactive start to show once.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "../../config.js";
import { ANTHROPIC_SIGN_IN_REMOVED, ANTHROPIC_SIGN_IN_REMOVED_FILE } from "../anthropic-subscription.js";
import { FileAuthStorageBackend } from "../auth-storage.js";
import { ModelHealth } from "../model-team.js";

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
export function takeAnthropicSignInRemovedNotice(agentDir: string = getAgentDir()): string | undefined {
	const file = join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE);
	const record = readRecord(file);
	if (!record || record.noticeShown) return undefined;
	try {
		writeRecord(file, { ...record, noticeShown: true });
	} catch {
		// A record that could not be written means the notice may show again; it still shows now.
	}
	return ANTHROPIC_SIGN_IN_REMOVED;
}
