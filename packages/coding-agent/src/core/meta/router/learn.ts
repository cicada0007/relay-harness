/**
 * LEARNING THE ROUTER (D-101): which sets of arms win which tasks in this repository, from its arm outcome store.
 *
 * A run is one task worked once: every arm it started, recorded together. Per kind and difficulty of task, each set of
 * arms that ran (Relay alone; Relay and Claude Code; two Relay arms that go about it differently) gets:
 *
 * - **its proven results**: runs where an arm was verified and picked, each counting `router.values.proven`, or, once
 *   its pull request's outcome is final, `merged` (more), `mergedAfterEdits`, `closed` (less) or `reverted` (against);
 * - **its cost**: what all its arms spent on a run, on average;
 * - **its sample**: how many runs it stands on. A result imported from Relay's benchmark runs counts
 *   `router.sharedWeight` of one from this repository, in the sample and in the averages.
 *
 * A run a person cancelled or paused (an arm of it ended `cancelled` or `paused`, D-98's amendment of 25 Oct 2026) is
 * left out: its arms were stopped before anything was checked, so it neither wins nor loses. A paused task's run that
 * resumes it is a run of its own. An arm stopped because another attempt of its run was proven first (`superseded`,
 * round 3 of 25 Oct 2026) is not a person's stop: it stays in its run's set of arms, which counts by whether an attempt
 * was verified and picked, so the arm itself counts neither for nor against it.
 *
 * Amended 25 Oct 2026 (round 3): an arm counts as proven by the verifier's own rule where its line says it (`proven`:
 * every project check and reproducing test ran and passed), and by `verified` (every check passed) on a line written
 * before that (`armProvenIn`).
 *
 * `chooseArmSet` takes, among the sets with at least `selfModel.minSamples` runs, that fit the budget and whose
 * harnesses can be used now, the one that proved the most; a dearer set has to have done `router.minGain` better than a
 * cheaper one first. Below the minimum, nothing is chosen and the starting table stands.
 *
 * **Finer groups** (amended 25 Oct 2026, round 3; `features.ts`). Beside each kind and difficulty of task, the table
 * keeps the same measures for runs whose lines say the repository's main language and size: by both, by language and
 * by size (`RouterTable.groups`). `chooseFromGroups` asks the finest group the task belongs to first, and a coarser one
 * when that one cannot choose a set (below `selfModel.minSamples`, or nothing there fits the task), down to the kind
 * and difficulty alone; it says which group the choice came from and why the finer ones were passed over.
 *
 * `learnRepository` rebuilds the repository's router table (`<queue>/meta/router.json`) from its outcomes and the
 * shared evidence, after filling in the pull requests whose outcome became final (`pulls.ts`: from the client model's
 * watch while it is on, else from the router's own read of GitHub). The background service runs it once a week, and
 * `relay router learn` whenever the person asks.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueueFile } from "@relay/supervisor";
import { relayArch } from "../../arch/arch.js";
import type { RelayArch, RelayArchRouter } from "../../arch/schema.js";
import type { GitHubPullReaderOptions, PullReader } from "../../client/pulls.js";
import type { ArmOutcome, PullRequestOutcome, RepoSizeBucket, TaskDifficulty, TaskKind } from "../types.js";
import {
	FINER_GROUPS,
	type FinerGroup,
	groupFeatures,
	groupKey,
	languageKey,
	REPO_SIZE_BUCKETS,
	type TaskFeatures,
} from "./features.js";
import { fillPullOutcomes } from "./pulls.js";
import {
	armProvenIn,
	DIFFICULTIES,
	type FilledPull,
	readOutcomes,
	readSharedOutcomes,
	repositoryDir,
	routerDir,
	runKey,
	TASK_KINDS,
	writeJsonFile,
} from "./store.js";
import { type ArmChoice, armSetKey, cellKey, routerRules, sortArms } from "./table.js";

export const ROUTER_TABLE_FILE = "router.json";

export function routerTablePath(queueDir: string): string {
	return join(routerDir(queueDir), ROUTER_TABLE_FILE);
}

/** One task worked once, as the router learns from it. */
export interface ArmRun {
	kind: TaskKind;
	difficulty: TaskDifficulty;
	arms: ArmChoice[];
	/** An arm was verified and picked. */
	proven: boolean;
	pullRequest?: PullRequestOutcome;
	costUsd: number;
	/** The repository's main language when the run's lines say it (amended 25 Oct 2026, round 3). */
	language?: string;
	/** The repository's size when the run's lines say it (amended 25 Oct 2026, round 3). */
	size?: RepoSizeBucket;
}

/** The runs in a list of outcomes: every arm recorded together for one task. One a person stopped is left out. */
export function runsOf(outcomes: readonly ArmOutcome[]): ArmRun[] {
	const byRun = new Map<string, ArmOutcome[]>();
	for (const outcome of outcomes) byRun.set(runKey(outcome), [...(byRun.get(runKey(outcome)) ?? []), outcome]);
	return [...byRun.values()].flatMap((lines) => {
		const first = lines[0];
		if (!first || lines.some(stoppedByPerson)) return [];
		const picked = lines.find((line) => line.picked);
		const pullRequest = picked?.pullRequest ?? lines.find((line) => line.pullRequest)?.pullRequest;
		return [
			{
				kind: first.kind,
				difficulty: first.difficulty,
				arms: sortArms(lines.map((line) => ({ harness: line.arm.harness, strategy: line.arm.strategy }))),
				proven: lines.some((line) => armProvenIn(line) && line.picked),
				...(pullRequest ? { pullRequest } : {}),
				costUsd: lines.reduce((sum, line) => sum + line.costUsd, 0),
				...(first.language ? { language: first.language } : {}),
				...(first.repoSize ? { size: first.repoSize } : {}),
			},
		];
	});
}

/** An arm a person's cancel or pause stopped (D-98's amendment): its run neither wins nor loses. */
function stoppedByPerson(outcome: ArmOutcome): boolean {
	return outcome.ending === "cancelled" || outcome.ending === "paused";
}

/** What a run counts for: nothing unless it proved a result, then by what became of its pull request. */
export function runValue(run: Pick<ArmRun, "proven" | "pullRequest">, values: RelayArchRouter["values"]): number {
	if (!run.proven) return 0;
	switch (run.pullRequest) {
		case "merged":
			return values.merged;
		case "merged-after-edits":
			return values.mergedAfterEdits;
		case "closed":
			return values.closed;
		case "reverted":
			return values.reverted;
		default:
			return values.proven;
	}
}

/** One side of the evidence, unweighted: this repository's runs, or the imported ones. */
export interface SideStats {
	runs: number;
	proven: number;
	merged: number;
	reverted: number;
	/** What a run spent, on average. */
	costUsd: number;
}

/** One set of arms on one kind and difficulty of task. */
export interface ArmSetStats {
	key: string;
	arms: ArmChoice[];
	local: SideStats;
	shared: SideStats;
	/** This repository's runs, plus the imported ones at `sharedWeight` each. */
	sample: number;
	/** What a run counted for, on average, imported runs weighted. */
	score: number;
	/** What a run spent, on average, imported runs weighted. */
	costUsd: number;
}

export interface RouterCell {
	kind: TaskKind;
	difficulty: TaskDifficulty;
	/** A finer group's repository language, as its first run named it (amended 25 Oct 2026, round 3). */
	language?: string;
	/** A finer group's repository size (amended 25 Oct 2026, round 3). */
	size?: RepoSizeBucket;
	sets: ArmSetStats[];
	/** The set the router would choose with every harness usable and no budget limit; none below the minimum. */
	best?: string;
}

/** A repository's router table, as `<queue>/meta/router.json` holds it. */
export interface RouterTable {
	version: 1;
	projectKey: string;
	builtAt: string;
	/** The relay.arch it was built with. */
	arch: { version: number; hash: string };
	minSamples: number;
	sharedWeight: number;
	/** How many runs it read: this repository's, and imported. */
	runs: { local: number; shared: number };
	/** Each kind and difficulty of task that ran. */
	cells: RouterCell[];
	/**
	 * Amended 25 Oct 2026 (round 3): the finer groups, each kind and difficulty by the repository's main language and size,
	 * by its language, and by its size, from the runs whose lines say them. A table from before has none.
	 */
	groups?: RouterCell[];
}

function side(runs: readonly ArmRun[]): SideStats {
	return {
		runs: runs.length,
		proven: runs.filter((run) => run.proven).length,
		merged: runs.filter(
			(run) => run.proven && (run.pullRequest === "merged" || run.pullRequest === "merged-after-edits"),
		).length,
		reverted: runs.filter((run) => run.pullRequest === "reverted").length,
		costUsd: runs.length === 0 ? 0 : runs.reduce((sum, run) => sum + run.costUsd, 0) / runs.length,
	};
}

/**
 * Every set of arms that ran on each kind and difficulty, with its evidence; or, given `groupOf`, on each group it
 * names (a run it gives no group is left out).
 */
export function measureArmSets(
	local: readonly ArmRun[],
	shared: readonly ArmRun[],
	rules: Pick<RelayArchRouter, "values" | "sharedWeight">,
	groupOf: (run: ArmRun) => string | undefined = (run) => cellKey(run.kind, run.difficulty),
): Map<string, ArmSetStats[]> {
	const groups = new Map<string, Map<string, { arms: ArmChoice[]; local: ArmRun[]; shared: ArmRun[] }>>();
	const add = (run: ArmRun, where: "local" | "shared") => {
		const cell = groupOf(run);
		if (cell === undefined) return;
		const sets = groups.get(cell) ?? new Map();
		groups.set(cell, sets);
		const key = armSetKey(run.arms);
		const set = sets.get(key) ?? { arms: run.arms, local: [], shared: [] };
		sets.set(key, set);
		set[where].push(run);
	};
	for (const run of local) add(run, "local");
	for (const run of shared) add(run, "shared");
	const measured = new Map<string, ArmSetStats[]>();
	for (const [cell, sets] of groups) {
		measured.set(
			cell,
			[...sets.entries()]
				.map(([key, set]) => {
					const weight = set.local.length + set.shared.length * rules.sharedWeight;
					const weighted = (each: (run: ArmRun) => number) =>
						(set.local.reduce((sum, run) => sum + each(run), 0) +
							set.shared.reduce((sum, run) => sum + each(run), 0) * rules.sharedWeight) /
						weight;
					return {
						key,
						arms: set.arms,
						local: side(set.local),
						shared: side(set.shared),
						sample: round(weight, 4),
						score: round(
							weighted((run) => runValue(run, rules.values)),
							4,
						),
						costUsd: round(
							weighted((run) => run.costUsd),
							4,
						),
					};
				})
				.sort((left, right) => left.key.localeCompare(right.key)),
		);
	}
	return measured;
}

export interface ChooseOptions {
	minSamples: number;
	minGain: number;
	/** What the arms may spend together. Left out, every set fits. */
	armsUsd?: number;
	/** The least one arm is given: a set whose share is less does not fit. */
	minArmUsd?: number;
	/** Whether an arm's harness can be used now. Left out, every one can. */
	usable?: (arm: ArmChoice) => boolean;
}

/**
 * The set of arms to start, from what tasks like it did here, or undefined when none has enough results, fits the
 * budget and can be used now (then the starting table stands). Among those that do, the cheapest first: a dearer set
 * takes its place only when it proved at least `minGain` more.
 */
export function chooseArmSet(sets: readonly ArmSetStats[], options: ChooseOptions): ArmSetStats | undefined {
	const fits = sets.filter(
		(set) =>
			set.sample >= options.minSamples &&
			set.arms.every((arm) => options.usable?.(arm) ?? true) &&
			(options.armsUsd === undefined ||
				(set.costUsd <= options.armsUsd && options.armsUsd / set.arms.length >= (options.minArmUsd ?? 0))),
	);
	const byCost = [...fits].sort(
		(left, right) =>
			left.costUsd - right.costUsd || left.arms.length - right.arms.length || left.key.localeCompare(right.key),
	);
	let best: ArmSetStats | undefined;
	for (const set of byCost) {
		if (!best || set.score >= best.score + options.minGain) best = set;
	}
	return best;
}

/** The repository's router table, from its outcomes and the imported ones. */
export function buildRouterTable(input: {
	projectKey: string;
	local: readonly ArmOutcome[];
	shared: readonly ArmOutcome[];
	now: number;
	arch?: RelayArch;
}): RouterTable {
	const arch = input.arch ?? relayArch();
	const rules = routerRules(arch);
	const minSamples = arch.selfModel.minSamples;
	const local = runsOf(input.local.filter((outcome) => outcome.projectKey === input.projectKey));
	const shared = runsOf(input.shared);
	const measured = measureArmSets(local, shared, rules);
	const cells: RouterCell[] = [];
	for (const kind of TASK_KINDS) {
		for (const difficulty of DIFFICULTIES) {
			const sets = measured.get(cellKey(kind, difficulty));
			if (!sets) continue;
			const best = chooseArmSet(sets, { minSamples, minGain: rules.minGain });
			cells.push({ kind, difficulty, sets, ...(best ? { best: best.key } : {}) });
		}
	}
	const groups = finerGroups(local, shared, rules, minSamples);
	return {
		version: 1,
		projectKey: input.projectKey,
		builtAt: new Date(input.now).toISOString(),
		arch: { version: arch.version, hash: arch.hash },
		minSamples,
		sharedWeight: rules.sharedWeight,
		runs: { local: local.length, shared: shared.length },
		cells,
		...(groups.length > 0 ? { groups } : {}),
	};
}

/** The finer groups (amended 25 Oct 2026, round 3): every kind and difficulty by language and size, language, size. */
function finerGroups(
	local: readonly ArmRun[],
	shared: readonly ArmRun[],
	rules: Pick<RelayArchRouter, "values" | "sharedWeight" | "minGain">,
	minSamples: number,
): RouterCell[] {
	const groups: RouterCell[] = [];
	for (const group of FINER_GROUPS) {
		// Each group's language as its first run named it, for the words; the key does not mind its case.
		const described = new Map<string, Omit<RouterCell, "sets" | "best">>();
		const keyOf = (run: ArmRun) => {
			const features = groupFeatures(group, run);
			if (!features) return undefined;
			const key = groupKey(run.kind, run.difficulty, features);
			if (!described.has(key)) described.set(key, { kind: run.kind, difficulty: run.difficulty, ...features });
			return key;
		};
		for (const [key, sets] of measureArmSets(local, shared, rules, keyOf)) {
			const cell = described.get(key);
			if (!cell) continue;
			const best = chooseArmSet(sets, { minSamples, minGain: rules.minGain });
			groups.push({ ...cell, sets, ...(best ? { best: best.key } : {}) });
		}
	}
	const order = (cell: RouterCell) => [
		TASK_KINDS.indexOf(cell.kind),
		DIFFICULTIES.indexOf(cell.difficulty),
		cell.language === undefined ? 1 : 0,
		cell.size === undefined ? 1 : 0,
	];
	return groups.sort((left, right) => {
		const [a, b] = [order(left), order(right)];
		for (let index = 0; index < a.length; index++) {
			const difference = (a[index] ?? 0) - (b[index] ?? 0);
			if (difference !== 0) return difference;
		}
		return (
			languageKey(left.language ?? "").localeCompare(languageKey(right.language ?? "")) ||
			REPO_SIZE_BUCKETS.indexOf(left.size ?? "small") - REPO_SIZE_BUCKETS.indexOf(right.size ?? "small")
		);
	});
}

/** The group a choice came from: a finer one, or the kind and difficulty alone. */
export interface ChosenGroup {
	/** Which group: the finest is language and size; `kind-and-difficulty` is the coarsest. */
	group: FinerGroup | "kind-and-difficulty";
	/** What it sorts by: nothing for the coarsest. */
	features: TaskFeatures;
	/** Its results, when the table has any. */
	cell?: RouterCell;
}

/** A finer group passed over on the way to a coarser one, and why. */
export interface PassedGroup extends ChosenGroup {
	/** `few`: no set has `minSamples` results there; `unfit`: one has, but none fits this task (budget or harness). */
	why: "few" | "unfit";
	/** The most results one set has there. */
	most: number;
}

/** The set chosen from the finer groups or the coarsest, and the groups passed over first, finest first. */
export interface GroupChoice {
	set?: ArmSetStats;
	from?: ChosenGroup;
	passed: PassedGroup[];
}

/** The group of the table for a kind and difficulty of task, sorted by these features (none: the coarsest). */
export function groupCell(
	table: RouterTable | undefined,
	kind: TaskKind,
	difficulty: TaskDifficulty,
	features: TaskFeatures,
): RouterCell | undefined {
	if (!features.language && !features.size) {
		return table?.cells.find((cell) => cell.kind === kind && cell.difficulty === difficulty);
	}
	const key = groupKey(kind, difficulty, features);
	return table?.groups?.find(
		(cell) =>
			groupKey(cell.kind, cell.difficulty, {
				...(cell.language ? { language: cell.language } : {}),
				...(cell.size ? { size: cell.size } : {}),
			}) === key,
	);
}

/**
 * The set of arms to start for a task of this kind and difficulty in a repository with these features (amended 25 Oct
 * 2026, round 3): from the finest group the task belongs to whose results can choose one (`chooseArmSet`), else from a
 * coarser one, down to the kind and difficulty alone. No set when none of them can choose; the starting table stands.
 */
export function chooseFromGroups(
	table: RouterTable | undefined,
	task: { kind: TaskKind; difficulty: TaskDifficulty; features: TaskFeatures },
	options: ChooseOptions,
): GroupChoice {
	const passed: PassedGroup[] = [];
	for (const group of FINER_GROUPS) {
		const features = groupFeatures(group, task.features);
		if (!features) continue;
		const cell = groupCell(table, task.kind, task.difficulty, features);
		const set = cell ? chooseArmSet(cell.sets, options) : undefined;
		if (set) return { set, from: { group, features, ...(cell ? { cell } : {}) }, passed };
		const most = Math.max(0, ...(cell?.sets.map((each) => each.sample) ?? []));
		passed.push({
			group,
			features,
			...(cell ? { cell } : {}),
			why: most >= options.minSamples ? "unfit" : "few",
			most,
		});
	}
	const cell = groupCell(table, task.kind, task.difficulty, {});
	const set = cell ? chooseArmSet(cell.sets, options) : undefined;
	return set
		? { set, from: { group: "kind-and-difficulty", features: {}, ...(cell ? { cell } : {}) }, passed }
		: { passed };
}

/** The table, or undefined when there is none yet or it is not one this Relay can read. */
export function readRouterTable(queueDir: string): RouterTable | undefined {
	try {
		const table = JSON.parse(readFileSync(routerTablePath(queueDir), "utf8")) as Partial<RouterTable>;
		return table.version === 1 && Array.isArray(table.cells) ? (table as RouterTable) : undefined;
	} catch {
		return undefined;
	}
}

export function writeRouterTable(queueDir: string, table: RouterTable): string {
	const file = routerTablePath(queueDir);
	writeJsonFile(file, routerDir(queueDir), table);
	return file;
}

/** The set each kind and difficulty of task would start with, by cell: what the weekly note compares. */
export function bestOf(table: RouterTable | undefined): Record<string, string> {
	const best: Record<string, string> = {};
	for (const cell of table?.cells ?? []) if (cell.best) best[cellKey(cell.kind, cell.difficulty)] = cell.best;
	return best;
}

/** A kind and difficulty of task whose learned set changed: to a set, or back to the starting table. */
export interface TableChange {
	kind: TaskKind;
	difficulty: TaskDifficulty;
	from?: string;
	/** The set it now starts, with its evidence; undefined when it is back to the starting table. */
	to?: ArmSetStats;
}

export function tableChanges(before: Readonly<Record<string, string>>, after: RouterTable): TableChange[] {
	const changes: TableChange[] = [];
	const now = bestOf(after);
	for (const kind of TASK_KINDS) {
		for (const difficulty of DIFFICULTIES) {
			const key = cellKey(kind, difficulty);
			if (before[key] === now[key]) continue;
			const cell = after.cells.find((each) => each.kind === kind && each.difficulty === difficulty);
			const to = cell?.sets.find((set) => set.key === now[key]);
			changes.push({ kind, difficulty, ...(before[key] ? { from: before[key] } : {}), ...(to ? { to } : {}) });
		}
	}
	return changes;
}

export interface LearnedRepository {
	table: RouterTable;
	file: string;
	/** What changed since the table this one replaced. */
	changes: TableChange[];
	/** Pull requests whose outcome was filled in first. */
	filled: FilledPull[];
}

/**
 * Rebuilds a repository's router table from its outcomes and the shared evidence, and writes it. The pull requests
 * whose outcome became final are filled in first: from the client model's watch while it is on in this process, else
 * from the router's own read of GitHub (amended 25 Oct 2026).
 */
export async function learnRepository(input: {
	agentDir: string;
	projectKey: string;
	now: number;
	queueDir?: string;
	env?: NodeJS.ProcessEnv;
	arch?: RelayArch;
	/** Tests stand in for GitHub with these. */
	reader?: PullReader;
	github?: GitHubPullReaderOptions;
}): Promise<LearnedRepository> {
	const queueDir = input.queueDir ?? repositoryDir(input.agentDir, input.projectKey);
	let filled: FilledPull[] = [];
	const queue = readQueue(queueDir);
	if (queue) {
		filled = await fillPullOutcomes({
			agentDir: input.agentDir,
			projectKey: input.projectKey,
			queueDir,
			queue,
			now: input.now,
			...(input.env ? { env: input.env } : {}),
			...(input.reader ? { reader: input.reader } : {}),
			...(input.github ? { github: input.github } : {}),
		});
	}
	const before = readRouterTable(queueDir);
	const table = buildRouterTable({
		projectKey: input.projectKey,
		local: readOutcomes(queueDir),
		shared: readSharedOutcomes(input.agentDir),
		now: input.now,
		...(input.arch ? { arch: input.arch } : {}),
	});
	const file = writeRouterTable(queueDir, table);
	return { table, file, changes: tableChanges(bestOf(before), table), filled };
}

function readQueue(
	queueDir: string,
): { tasks: QueueFile["tasks"]; repo?: Partial<Pick<QueueFile["repo"], "github" | "path">> } | undefined {
	try {
		const queue = JSON.parse(readFileSync(join(queueDir, "queue.json"), "utf8")) as Partial<QueueFile>;
		if (!Array.isArray(queue.tasks)) return undefined;
		const github = typeof queue.repo?.github === "string" ? queue.repo.github : undefined;
		// D-108: where the repository is, for its `.relay/outcomes.jsonl` and lessons.
		const path = typeof queue.repo?.path === "string" ? queue.repo.path : undefined;
		return {
			tasks: queue.tasks,
			...(github || path ? { repo: { ...(github ? { github } : {}), ...(path ? { path } : {}) } } : {}),
		};
	} catch {
		return undefined;
	}
}

function round(value: number, places: number): number {
	const factor = 10 ** places;
	return Math.round(value * factor) / factor;
}
