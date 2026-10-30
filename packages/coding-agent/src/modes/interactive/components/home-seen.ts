/**
 * When the person last looked at a repository's tasks in the chat, and what the plans read then: P3's "While you were
 * away · yesterday 17:52 → now" on the next start, and its "Used: claude 23% · codex 6%". One small file in Relay's
 * agent folder, by repository folder; written at most once a minute while the chat shows the board. Best effort: a
 * file that cannot be read or written means no recap, never a failed chat.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../../config.js";
import type { PlanUsage } from "../../../core/tasks/view.js";

export interface Seen {
	at: number;
	usage?: PlanUsage[];
}

/** Repositories kept, the most recently seen first. */
const KEPT = 50;

function seenFile(): string {
	return join(getAgentDir(), "front-door", "seen.json");
}

function readAll(file: string): Record<string, Seen> {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as Record<string, Seen>) : {};
	} catch {
		return {};
	}
}

export function readSeen(repoDir: string, file = seenFile()): Seen | undefined {
	const seen = readAll(file)[repoDir];
	return seen && typeof seen.at === "number" ? seen : undefined;
}

export function writeSeen(repoDir: string, seen: Seen, file = seenFile()): void {
	try {
		const all = readAll(file);
		all[repoDir] = seen;
		const kept = Object.entries(all)
			.sort(([, left], [, right]) => right.at - left.at)
			.slice(0, KEPT);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, `${JSON.stringify(Object.fromEntries(kept), null, "\t")}\n`);
	} catch {
		// Not remembered this time; the next write tries again.
	}
}
