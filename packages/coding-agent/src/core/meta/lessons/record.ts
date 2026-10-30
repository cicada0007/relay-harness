/**
 * WHERE LESSONS ARE SEEN (D-109): the three moments a task's outcome is known, each writing `.relay/outcomes.jsonl` and
 * keeping what lessons may be proposed from.
 *
 * - **Recorded** (`recordWithLessons`), the meta-harness's Record part wrapped: after the verifier picked, every
 *   agent's line, and, for a proven task where the verifier caught something on the way, the evidence of it. Then a
 *   model reads it, where the run gives one.
 * - **Merged** (`afterMerge`), from `relay merge` and the chat's /merge: every agent's line again with the merge, and,
 *   when the person's edit is on the pull request (its head moved on from Relay's commit) or they steered an agent, the
 *   evidence of it.
 * - **Filled in** (`afterPullOutcomes`), from the router's fill-in (D-101): lines for pull requests whose outcome became
 *   final, and the evidence of an edit or a revert.
 *
 * None of them throws: a lesson is never a reason for a task to fail.
 */

import type { PullFile } from "../../client/pulls.js";
import { openedRun, outcomesOf } from "../router/store.js";
import type { ArmOutcome, FinishedAttempt, PickResult, PullRequestOutcome, RecordOutcomes } from "../types.js";
import { agentName, appendRepoOutcomes, repoOutcomeOf } from "./outcomes.js";
import { type LessonWriter, type WrittenLessons, writePendingLessons } from "./propose.js";
import { type LessonEvidence, recordEvidence } from "./store.js";

const MAX_FACTS = 8;
const MAX_FACT_CHARS = 300;

export interface RecordLessonsOptions {
	/** The model that reads the evidence, when the run has one. Without it, the evidence waits for the next. */
	writer?: () => LessonWriter | undefined;
	now?: () => number;
	log?: (line: string) => void;
	/** Told what the writer's calls cost, so the attempt counts them (`MetaContext.onLearningCost`). */
	onCost?: (usd: number) => void;
}

/** The Record part, then the repository's outcome lines and evidence. `record` is the router's, or its stand-in. */
export function recordWithLessons(record: RecordOutcomes, options: RecordLessonsOptions = {}): RecordOutcomes {
	return async (task, profile, attempts, pick) => {
		await record(task, profile, attempts, pick);
		const now = options.now ?? Date.now;
		try {
			const lines = outcomesOf(task, profile, attempts, pick, now());
			appendRepoOutcomes(
				task.repoDir,
				lines.map((line) => repoOutcomeOf(line, { now: now() })),
			);
			const evidence = provenEvidence(attempts, pick, lines);
			if (!evidence) return;
			recordEvidence(task.repoDir, {
				...evidence,
				at: new Date(now()).toISOString(),
				taskId: task.id,
				request: task.request,
			});
			const writer = options.writer?.();
			if (!writer) return;
			const written = await writePendingLessons(task.repoDir, writer, { taskId: task.id, now });
			if (written.costUsd > 0) options.onCost?.(written.costUsd);
			logWritten(task.id, written, options.log);
		} catch (error) {
			options.log?.(
				`${task.id} could not keep its lessons: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};
}

function logWritten(taskId: string, written: WrittenLessons, log?: (line: string) => void): void {
	if (written.proposed.length > 0) {
		log?.(
			`${taskId} proposed ${written.proposed.length === 1 ? "a lesson" : `${written.proposed.length} lessons`} (relay lessons): ${written.proposed.map((lesson) => `"${lesson.text}"`).join("; ")}`,
		);
	}
	for (const note of written.notes) log?.(`${taskId} ${note}`);
}

/**
 * What a proven task's checks caught on the way, when they caught something: a check that failed on an attempt that
 * was not picked, the picked attempt passing only after its one repair try, or a reviewer's concern. Undefined for a
 * task proven with nothing caught (it teaches nothing), and for one not proven (the stop says why; nothing was shown to
 * work).
 */
export function provenEvidence(
	attempts: readonly FinishedAttempt[],
	pick: PickResult,
	lines: readonly ArmOutcome[],
): Pick<LessonEvidence, "kind" | "facts" | "diff"> | undefined {
	if (pick.picked === null) return undefined;
	const picked = lines.find((line) => line.armId === pick.picked);
	if (!picked?.proven) return undefined;
	const facts: string[] = [];
	if (pick.repaired || pick.repairTry?.armId === pick.picked) {
		facts.push(`${agentOf(attempts, pick.picked)}'s first try did not pass every check, so it was sent back once`);
	}
	for (const [armId, checks] of Object.entries(pick.checks)) {
		for (const check of checks) {
			if (check.passed !== false) continue;
			if (armId === pick.picked && check.kind !== "review") continue;
			facts.push(
				cut(
					`${agentOf(attempts, armId)}: ${check.name} ${check.kind === "review" ? "noted" : "failed"}: ${check.detail}`,
				),
			);
		}
	}
	if (facts.length === 0) return undefined;
	const attempt = pick.repairedAttempt ?? attempts.find((each) => each.arm.id === pick.picked);
	return { kind: "proven", facts: facts.slice(0, MAX_FACTS), ...(attempt?.diff ? { diff: attempt.diff } : {}) };
}

function agentOf(attempts: readonly FinishedAttempt[], armId: string): string {
	const attempt = attempts.find((each) => each.arm.id === armId);
	return attempt ? `${agentName(attempt.arm.harness)} (${armId})` : armId;
}

/** What `afterMerge` is told about the merge. */
export interface MergedTask {
	repoDir: string;
	taskId: string;
	title?: string;
	request?: string;
	/** The pull request merged; unset for a local merge of the task's branch (C12, 30 Oct 2026). */
	pr?: number;
	/** Each agent's share of its 5-hour window on the task, by the name rows use ("codex": 11), when known. */
	usage?: Readonly<Record<string, number>>;
	/** The router's lines for the task, as `<queue>/meta/arm-outcomes.jsonl` has them. */
	outcomes: readonly ArmOutcome[];
	/** The person's files on top of Relay's commit, when the pull request's head moved on from it. */
	edit?: readonly PullFile[];
	/** What the person told the agents while they worked (a steer, a follow-up). */
	messages?: readonly string[];
	now?: number;
}

/** After the person merged a task's pull request: its agents' lines, and the evidence of an edit or a steer. */
export function afterMerge(input: MergedTask): { evidence: LessonEvidence[]; recorded: number } {
	const now = input.now ?? Date.now();
	const at = new Date(now).toISOString();
	const run = openedRun(input.outcomes, input.taskId);
	const merged: PullRequestOutcome = input.edit && input.edit.length > 0 ? "merged-after-edits" : "merged";
	if (run) {
		appendRepoOutcomes(
			input.repoDir,
			run.map((line) => {
				const usage5hPct = input.usage?.[agentName(line.arm.harness)];
				return repoOutcomeOf(line, {
					now,
					...(input.pr !== undefined ? { pr: input.pr } : {}),
					merged,
					...(usage5hPct !== undefined ? { usage5hPct } : {}),
				});
			}),
		);
	}
	const base = {
		at,
		taskId: input.taskId,
		...(input.title ? { title: input.title } : {}),
		...(input.request ? { request: input.request } : {}),
		...(input.pr !== undefined ? { pr: input.pr } : {}),
	};
	const evidence: LessonEvidence[] = [];
	if (input.pr !== undefined && input.edit && input.edit.length > 0) {
		const kept = recordEvidence(input.repoDir, {
			...base,
			kind: "edit",
			facts: [editSummary(input.pr, input.edit)],
			diff: patchOf(input.edit),
		});
		if (kept) evidence.push(kept);
	}
	const messages = (input.messages ?? []).map((text) => text.trim()).filter(Boolean);
	if (messages.length > 0) {
		const kept = recordEvidence(input.repoDir, {
			...base,
			kind: "steer",
			facts: messages.slice(0, MAX_FACTS).map((text) => cut(`you told the agent: "${text}"`)),
		});
		if (kept) evidence.push(kept);
	}
	return { evidence, recorded: run?.length ?? 0 };
}

/** "your edit to PR #231 · src/middleware/rateLimit.ts" */
export function editSummary(pr: number, files: readonly PullFile[]): string {
	const names = files.map((file) => file.filename);
	return `your edit to PR #${pr} · ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`;
}

function patchOf(files: readonly PullFile[]): string {
	return files.map((file) => `--- ${file.filename} (${file.status})\n${file.patch ?? "(no patch shown)"}`).join("\n");
}

/** A pull request whose outcome the router just filled in (D-101). */
export interface FilledTask {
	taskId: string;
	title?: string;
	request?: string;
	pr: number;
	outcome: PullRequestOutcome;
	/** The person's files on top of Relay's commit, for a merge after edits, when GitHub was read. */
	edit?: readonly PullFile[];
	/** For a revert: how long after the merge, in plain words ("40 minutes"). */
	revertedAfter?: string;
}

/** After the router filled in pull requests' outcomes: their lines, and the evidence of an edit or a revert. */
export function afterPullOutcomes(input: {
	repoDir: string;
	outcomes: readonly ArmOutcome[];
	filled: readonly FilledTask[];
	now?: number;
}): { evidence: LessonEvidence[] } {
	const now = input.now ?? Date.now();
	const at = new Date(now).toISOString();
	const evidence: LessonEvidence[] = [];
	for (const task of input.filled) {
		const run = openedRun(input.outcomes, task.taskId);
		if (run) {
			appendRepoOutcomes(
				input.repoDir,
				run.map((line) => repoOutcomeOf(line, { now, pr: task.pr, merged: task.outcome })),
			);
		}
		const base = {
			at,
			taskId: task.taskId,
			...(task.title ? { title: task.title } : {}),
			...(task.request ? { request: task.request } : {}),
			pr: task.pr,
		};
		if (task.outcome === "reverted") {
			const kept = recordEvidence(input.repoDir, {
				...base,
				kind: "revert",
				facts: [
					`your revert of PR #${task.pr}${task.revertedAfter ? ` · reverted ${task.revertedAfter} after merge` : ""}`,
				],
			});
			if (kept) evidence.push(kept);
		} else if (task.outcome === "merged-after-edits") {
			const kept = recordEvidence(input.repoDir, {
				...base,
				kind: "edit",
				facts: [
					task.edit && task.edit.length > 0 ? editSummary(task.pr, task.edit) : `your edit to PR #${task.pr}`,
				],
				...(task.edit && task.edit.length > 0 ? { diff: patchOf(task.edit) } : {}),
			});
			if (kept) evidence.push(kept);
		}
	}
	return { evidence };
}

function cut(text: string, max = MAX_FACT_CHARS): string {
	const line = text.replace(/\s+/gu, " ").trim();
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
