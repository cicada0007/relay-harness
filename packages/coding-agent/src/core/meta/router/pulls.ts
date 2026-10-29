/**
 * WHAT BECAME OF THE ROUTER'S PULL REQUESTS (D-101, amended 25 Oct 2026), without the client model.
 *
 * The router counts a proven result for more once its pull request merged and against once it was reverted, so it
 * fills in what became of each pull request a meta-harness run opened. In the first round it learned that only from the
 * client model's watch (D-96), so only with `RELAY_CLIENT_MODEL=1`. Now:
 *
 * - **While the client model is on**, its watch has just asked GitHub, at the start of `relay queue run`, and its
 *   record is used (`fillFromClientModel`): GitHub is never asked twice.
 * - **While it is off**, the router reads each pull request's final state from GitHub itself, by D-96's own rules and
 *   functions (`client/pulls.ts`): merged as Relay left it, merged after edits (its head moved on from Relay's commit,
 *   `editedAfterRelay`), closed without a merge, or reverted within 14 days of its merge (`revertOf`). A merge is final
 *   once its 14 days are over; until then nothing is filled in, and it is read again next time. GitHub is asked with
 *   the token the publisher uses (`gitHubPullReader`: `GH_TOKEN`, `GITHUB_TOKEN`, then `gh`), and is sent nothing but
 *   the reads.
 * - **Only what the router waits on.** A pull request is read only when a run of the meta-harness here opened it and its
 *   outcome is not filled in yet, at most 20 a pass; with none, nothing is read and no token is looked for. A read that
 *   fails fills nothing in, so the next pass tries again.
 *
 * Amended 30 Oct 2026 (D-108): with lessons on, what is filled in also goes to the repository's `.relay/outcomes.jsonl`,
 * and an edit or a revert is kept as what lessons may be proposed from (`lessons/record.ts`).
 */

import type { QueueFile, Task } from "@relay/supervisor";
import type { ClientPullOutcome } from "../../client/model.js";
import {
	editedAfterRelay,
	type GitHubPullReaderOptions,
	gitHubPullReader,
	PULL_REVERT_WINDOW_MS,
	type PullFile,
	type PullReader,
	revertOf,
} from "../../client/pulls.js";
import { clientModelEnabled } from "../../client/switch.js";
import { afterPullOutcomes, type FilledTask } from "../lessons/record.js";
import { metaLessonsEnabled } from "../lessons/switch.js";
import {
	awaitingPullOutcome,
	type FilledPull,
	fillFromClientModel,
	fillPullRequestOutcomes,
	readOutcomes,
} from "./store.js";

/** The most pull requests one pass reads, as the client model's watch reads them. */
export const MAX_PULLS_PER_PASS = 20;

type PullTask = Pick<Task, "id" | "commit" | "pullRequest">;

/**
 * What GitHub says became of each pull request, by number, in the client model's own record shape so the fill-in reads
 * both alike. An open one, or one that could not be read, is left out; so is a merge while the default branch's reverts
 * could not be read, since it cannot be called final then.
 */
export async function readPullOutcomes(input: {
	fullName: string;
	tasks: readonly PullTask[];
	reader: PullReader;
	now: number;
}): Promise<Record<string, ClientPullOutcome>> {
	const states = await Promise.all(
		input.tasks.map(async (task) => ({
			task,
			state:
				task.pullRequest === undefined
					? undefined
					: await input.reader.pull(input.fullName, task.pullRequest.number).catch(() => undefined),
		})),
	);
	const merged = states.flatMap((each) => (each.state?.mergedAt !== undefined ? [each.state.mergedAt] : []));
	const reverts =
		merged.length > 0 ? await input.reader.reverts(input.fullName, Math.min(...merged)).catch(() => undefined) : [];
	const pulls: Record<string, ClientPullOutcome> = {};
	for (const { task, state } of states) {
		const number = task.pullRequest?.number;
		if (!state || number === undefined) continue;
		if (state.state === "closed") {
			pulls[String(number)] = { outcome: "closed", at: state.closedAt ?? input.now };
			continue;
		}
		if (state.state !== "merged" || state.mergedAt === undefined || reverts === undefined) continue;
		const revert = revertOf(state, reverts);
		pulls[String(number)] = {
			outcome: editedAfterRelay(state, task.commit) ? "edited" : "merged",
			at: state.mergedAt,
			watchUntil: state.mergedAt + PULL_REVERT_WINDOW_MS,
			...(revert ? { reverted: revert.at } : {}),
		};
	}
	return pulls;
}

/**
 * Fills in the arm outcomes of this repository's pull requests whose outcome became final: from the client model's
 * watch while it is on, else from the router's own read of GitHub. What was filled in.
 */
export async function fillPullOutcomes(input: {
	agentDir: string;
	projectKey: string;
	queueDir: string;
	queue: { tasks: readonly Task[]; repo?: Partial<Pick<QueueFile["repo"], "github" | "path">> };
	now: number;
	/** The switches' environment, and the token's. Default: this process's. */
	env?: NodeJS.ProcessEnv;
	/** Reads GitHub in place of the publisher's token and api.github.com; tests stand in for GitHub with it. */
	reader?: PullReader;
	github?: GitHubPullReaderOptions;
}): Promise<FilledPull[]> {
	if (clientModelEnabled(input.env)) {
		const filled = fillFromClientModel({
			agentDir: input.agentDir,
			projectKey: input.projectKey,
			queueDir: input.queueDir,
			tasks: input.queue.tasks,
			now: input.now,
		});
		await lessonsFromFilled(input, filled, {});
		return filled;
	}
	const fullName = input.queue.repo?.github;
	if (!fullName) return [];
	const due = awaitingPullOutcome(input.queueDir, input.queue.tasks).slice(0, MAX_PULLS_PER_PASS);
	if (due.length === 0) return [];
	const reader =
		input.reader ??
		(await gitHubPullReader({ ...(input.env ? { env: input.env } : {}), ...input.github }).catch(() => undefined));
	if (!reader) return [];
	const pulls = await readPullOutcomes({ fullName, tasks: due, reader, now: input.now });
	const filled = fillPullRequestOutcomes({ queueDir: input.queueDir, tasks: due, pulls, now: input.now });
	await lessonsFromFilled(input, filled, { reader, fullName, pulls });
	return filled;
}

/**
 * D-108: with lessons on, the repository's `.relay/outcomes.jsonl` gains the lines of each pull request just filled
 * in, and an edit or a revert is kept as what lessons may be proposed from. The person's edit is read from GitHub when
 * a reader is at hand (Relay's commit against the pull request's head). Never throws.
 */
async function lessonsFromFilled(
	input: Parameters<typeof fillPullOutcomes>[0],
	filled: readonly FilledPull[],
	from: { reader?: PullReader; fullName?: string; pulls?: Readonly<Record<string, ClientPullOutcome>> },
): Promise<void> {
	const repoDir = input.queue.repo?.path;
	if (filled.length === 0 || !repoDir || !metaLessonsEnabled(input.env)) return;
	try {
		const tasks: FilledTask[] = [];
		for (const each of filled) {
			const task = input.queue.tasks.find((candidate) => candidate.id === each.taskId);
			let edit: PullFile[] | undefined;
			if (each.outcome === "merged-after-edits" && from.reader && from.fullName && task?.commit) {
				const state = await from.reader.pull(from.fullName, each.number).catch(() => undefined);
				if (state?.headSha && state.headSha !== task.commit) {
					edit = (await from.reader.compare(from.fullName, task.commit, state.headSha).catch(() => undefined))
						?.files;
				}
			}
			const seen = from.pulls?.[String(each.number)];
			const revertedAfter =
				each.outcome === "reverted" && seen?.reverted !== undefined
					? durationWords(seen.reverted - seen.at)
					: undefined;
			tasks.push({
				taskId: each.taskId,
				...(task?.title ? { title: task.title } : {}),
				...(task?.brief ? { request: task.brief } : {}),
				pr: each.number,
				outcome: each.outcome,
				...(edit && edit.length > 0 ? { edit } : {}),
				...(revertedAfter ? { revertedAfter } : {}),
			});
		}
		afterPullOutcomes({ repoDir, outcomes: readOutcomes(input.queueDir), filled: tasks, now: input.now });
	} catch {
		// A lesson is never a reason for the fill-in to fail; the outcomes themselves are written.
	}
}

/** "40 minutes", "3 hours", "2 days". */
function durationWords(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	if (minutes < 120) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} hours`;
	return `${Math.round(hours / 24)} days`;
}
