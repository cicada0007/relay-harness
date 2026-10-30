/**
 * A REPOSITORY'S TASK OUTCOMES (D-109): `.relay/outcomes.jsonl`, one line per agent per task, in the repository.
 *
 * The router keeps every arm's full record beside the queue, `<queue>/meta/arm-outcomes.jsonl` (D-101), for learning
 * which arms win. This file is the same facts said for a person and for the recap's "Relay learned" card (C12): which
 * agent worked which task here, what it came to (proven, not proven, stopped, then merged, merged after your edits,
 * closed or reverted), and the pull request. It is made from the router's own lines (`outcomesOf`), so the two never
 * disagree, and is written only while lessons are on.
 *
 * Append-only, as the router's file is: when the pull request's outcome is known, the task's lines are written again
 * with it, and a reader keeps the last line of each agent of each task (`readRepoOutcomes`). It stays on this machine
 * (`files.ts`). It holds no dollars: what an attempt spent is the router's to know.
 */

import { appendFileSync, readFileSync } from "node:fs";
import { harnessLabel } from "../harness-ids.js";
import { armProvenIn } from "../router/store.js";
import type { ArmOutcome, ArmStrategy, HarnessId, PullRequestOutcome, TaskDifficulty, TaskKind } from "../types.js";
import { ensureRelayDir, repoOutcomesPath } from "./files.js";

export const REPO_OUTCOME_VERSION = 1;

/** What a task came to for one agent: the verifier's word first, then the pull request's. */
export type RepoOutcomeWord =
	| "proven"
	| "not proven"
	| "stopped"
	| "failed"
	| "merged"
	| "merged after edits"
	| "closed"
	| "reverted";

/** One line of `.relay/outcomes.jsonl`. */
export interface RepoOutcome {
	v: typeof REPO_OUTCOME_VERSION;
	/** When this line was written, ISO. */
	at: string;
	task: string;
	/** The agent as rows name it (C04, C12): "claude", "codex", "relay", or a declared harness's name. */
	agent: string;
	harness: HarnessId;
	/** The arm's id within its task ("a1"), so a later line names the same attempt. */
	armId?: string;
	/** The model it ran on, `provider/id`, when known. */
	model?: string;
	strategy: ArmStrategy;
	kind: TaskKind;
	difficulty: TaskDifficulty;
	outcome: RepoOutcomeWord;
	/** The verifier's proven rule held for it (D-99). */
	proven: boolean;
	/** The verifier picked it: its change is the task's. */
	picked: boolean;
	/** The task's pull request, once there is one. */
	pr?: number;
	/** Of the verifier's requirements, how many it met and how many there were. */
	requirements?: { met: number; of: number };
	durationMs: number;
	/**
	 * Added 30 Oct 2026 (C12, match the canvas). The repository's main language when the task was worked, from the
	 * router's line, so the learned card's router heading says "features · TypeScript". Unset when it was not known.
	 */
	language?: string;
	/**
	 * Added 30 Oct 2026 (C12). How much of its plan's 5-hour window the agent used on the task, from the task's view at
	 * the merge, so the card can say "usage per proven". Unset when the task did not say.
	 */
	usage5hPct?: number;
}

/** How rows name an agent: Claude Code is "claude", Codex "codex", Relay's own "relay". */
export function agentName(harness: HarnessId): string {
	if (harness === "claude-code") return "claude";
	if (harness === "codex") return "codex";
	if (harness === "relay") return "relay";
	return harnessLabel(harness).toLowerCase();
}

const PULL_WORDS: Readonly<Record<PullRequestOutcome, RepoOutcomeWord>> = {
	merged: "merged",
	"merged-after-edits": "merged after edits",
	closed: "closed",
	reverted: "reverted",
};

/**
 * The line for one of the router's arm records. `merged` says the picked attempt's pull request was just merged
 * (`relay merge`), before the router calls the outcome final (14 days later, D-101); `pr` names it.
 */
export function repoOutcomeOf(
	line: ArmOutcome,
	options: { now: number; pr?: number; merged?: PullRequestOutcome; usage5hPct?: number } = { now: Date.now() },
): RepoOutcome {
	const proven = armProvenIn(line);
	const pull = options.merged ?? line.pullRequest;
	const outcome: RepoOutcomeWord =
		pull && line.picked
			? PULL_WORDS[pull]
			: line.ending === "cancelled" || line.ending === "paused" || line.ending === "superseded"
				? "stopped"
				: line.ending === "failed"
					? "failed"
					: proven
						? "proven"
						: "not proven";
	return {
		v: REPO_OUTCOME_VERSION,
		at: new Date(options.now).toISOString(),
		task: line.taskId,
		agent: agentName(line.arm.harness),
		harness: line.arm.harness,
		...(line.armId ? { armId: line.armId } : {}),
		...(line.arm.model && line.arm.model !== "default" ? { model: line.arm.model } : {}),
		strategy: line.arm.strategy,
		kind: line.kind,
		difficulty: line.difficulty,
		outcome,
		proven,
		picked: line.picked,
		...(options.pr !== undefined ? { pr: options.pr } : {}),
		...(line.requirements !== undefined && line.requirementsMet !== undefined
			? { requirements: { met: line.requirementsMet, of: line.requirements } }
			: {}),
		durationMs: line.durationMs,
		...(line.language ? { language: line.language } : {}),
		...(options.usage5hPct !== undefined ? { usage5hPct: options.usage5hPct } : {}),
	};
}

/** Appends lines in one write, so a task's lines stay together. */
export function appendRepoOutcomes(repoDir: string, lines: readonly RepoOutcome[]): void {
	if (lines.length === 0) return;
	ensureRelayDir(repoDir);
	appendFileSync(repoOutcomesPath(repoDir), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

/** Every agent's last line for every task here, oldest task first. A line that is not one is skipped. */
export function readRepoOutcomes(repoDir: string): RepoOutcome[] {
	let text: string;
	try {
		text = readFileSync(repoOutcomesPath(repoDir), "utf8");
	} catch {
		return [];
	}
	const latest = new Map<string, RepoOutcome>();
	for (const raw of text.split("\n")) {
		if (!raw.trim()) continue;
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!isRepoOutcome(value)) continue;
		const key = `${value.task}\u0000${value.armId ?? value.agent}`;
		latest.delete(key);
		latest.set(key, value);
	}
	return [...latest.values()];
}

function isRepoOutcome(value: unknown): value is RepoOutcome {
	if (!value || typeof value !== "object") return false;
	const line = value as Record<string, unknown>;
	return (
		line.v === REPO_OUTCOME_VERSION &&
		typeof line.task === "string" &&
		typeof line.agent === "string" &&
		typeof line.outcome === "string" &&
		typeof line.at === "string"
	);
}
