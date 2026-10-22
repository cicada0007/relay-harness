/**
 * The Repos page (D-56): each repository with a queue, its blueprint and whether the blueprint still holds, its
 * worktrees, the notes the harness reads at start, and a "verify now" that runs the blueprint's commands in a clean
 * checkout of the base branch, as `relay blueprint verify` does (REPO-07).
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	BLUEPRINT_PATH,
	type Blueprint,
	formatSetupStep,
	parseBlueprint,
	parseBlueprintWithWarnings,
	pendingSetupCommands,
	readSetupRecord,
	type SetupField,
	type SetupRecord,
	type SetupStep,
	type Task,
	type VerificationRecord,
} from "@relay/supervisor";
import { verifyBlueprint } from "../core/queue/blueprint-verify.js";
import { notYetVerifiedCommands } from "../core/queue/control.js";
import { effectivePolicy, readOrgPolicy, readTeamCeilings } from "../core/queue/policy.js";
import { readTurnCheckpoint } from "../core/turn-checkpoint.js";
import type {
	BlueprintStatus,
	CheckpointView,
	PanelEvent,
	PanelGateTimings,
	PanelRepoDetail,
	PanelRepoRow,
	TaskDiffView,
	VerifyJobView,
} from "./api-types.js";
import { gitLog, gitOutput, listWorktrees } from "./git-read.js";
import type { GitHubHistorySource } from "./github-reader.js";
import { parkedRate } from "./indicators.js";
import { deferredLineView, setupLineView } from "./repos.js";
import { computeSpend, type PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STEP_OUTPUT = 4000;
const MAX_PATCH_CHARS = 200_000;
const KNOWLEDGE_FILES = ["AGENTS.md", "CLAUDE.md", ".relay/AGENTS.md"];
const JOB_TTL_MS = 60 * 60 * 1000;

export interface ReposContext {
	state: PanelState;
	github: GitHubHistorySource;
	agentDir: string;
	verifyJobs: VerifyJobs;
	now?: number;
}

export async function repoRows(context: ReposContext): Promise<PanelRepoRow[]> {
	const now = context.now ?? Date.now();
	const org = await readOrgPolicy(context.agentDir);
	const team = readTeamCeilings(context.agentDir);
	const spend = computeSpend(await context.state.eventsSince(now - 31 * DAY_MS), now);
	const rows: PanelRepoRow[] = [];
	for (const queue of await context.state.queues()) {
		const file = await context.state.readQueueFile(queue.key);
		if (!file) continue;
		const events = await queueEvents(context.state, queue.key);
		const merged = queue.github ? await mergedNumbers(context.github, queue.github, now) : undefined;
		const dir = context.state.queueDir(queue.key);
		const record = dir ? await readSetupRecord(dir) : undefined;
		const verify = latestVerification(context.verifyJobs.latestFor(queue.key), record?.lastVerify);
		rows.push({
			key: queue.key,
			name: queue.name,
			path: queue.path,
			displayPath: queue.displayPath,
			...(queue.github ? { github: queue.github } : {}),
			blueprint: await blueprintStatus(queue.path, events, verify, record),
			openPullRequests: file.tasks
				.filter((task) => task.pullRequest && task.status === "verified" && !merged?.has(task.pullRequest.number))
				.map((task) => ({ taskId: task.id, url: task.pullRequest?.url ?? "", title: task.title })),
			monthUsd: spend.byRepo[queue.name] ?? 0,
			counts: queue.counts,
			...(queue.paused ? { paused: queue.paused } : {}),
			...(file.quarantined ? { quarantined: { ...file.quarantined } } : {}),
			running: queue.run !== undefined,
			autonomy: effectivePolicy(org, file.policy, team).autonomy.value,
		});
	}
	return rows;
}

export async function repoDetail(context: ReposContext, key: string): Promise<PanelRepoDetail | undefined> {
	const row = (await repoRows(context)).find((candidate) => candidate.key === key);
	const file = await context.state.readQueueFile(key);
	const dir = context.state.queueDir(key);
	if (!row || !file || !dir) return undefined;
	const repo = file.repo.path;
	const blueprintText = await readFile(join(repo, BLUEPRINT_PATH), "utf8").catch(() => undefined);
	let blueprint: Blueprint | undefined;
	let blueprintError: string | undefined;
	let blueprintWarning: string | undefined;
	if (blueprintText !== undefined) {
		try {
			const parsed = parseBlueprintWithWarnings(blueprintText);
			blueprint = parsed.blueprint;
			blueprintWarning = parsed.warnings[0];
		} catch (error) {
			blueprintError = error instanceof Error ? error.message : String(error);
		}
	}
	const taskByBranch = new Map(file.tasks.map((task) => [task.branch, task.id]));
	const worktreesDir = join(dir, "worktrees");
	const worktrees = (await listWorktrees(repo)).map((entry) => {
		const taskId =
			(entry.branch ? taskByBranch.get(entry.branch) : undefined) ??
			(entry.path.startsWith(`${worktreesDir}/`) ? entry.path.slice(worktreesDir.length + 1) : undefined);
		return { ...entry, ...(taskId ? { taskId } : {}) };
	});
	const knowledge: PanelRepoDetail["knowledge"] = [];
	for (const name of KNOWLEDGE_FILES) {
		const info = await stat(join(repo, name)).catch(() => undefined);
		if (!info?.isFile()) continue;
		const [lastChange] = await gitLog(repo, { paths: [name], limit: 1 });
		knowledge.push({
			path: name,
			bytes: info.size,
			...(lastChange ? { lastChange } : {}),
			relay: lastChange ? /^relay\b|relay queue/iu.test(lastChange.subject) : false,
		});
	}
	const record = await readSetupRecord(dir);
	const verify = latestVerification(context.verifyJobs.latestFor(key), record?.lastVerify);
	const lastGates = await latestGates(context.state, key);
	return {
		...row,
		baseBranch: file.baseBranch,
		...(lastGates ? { lastGates } : {}),
		parkedRate: parkedRate(file.tasks, context.now ?? Date.now()),
		...(blueprintText === undefined ? {} : { blueprintText }),
		...(blueprintError ? { blueprintError } : {}),
		...(blueprintWarning ? { blueprintWarning } : {}),
		...(blueprint
			? {
					commands: {
						...(blueprint.version === undefined ? {} : { version: blueprint.version }),
						...(blueprint.runtime ? { runtime: blueprint.runtime } : {}),
						...(blueprint.packageManager ? { packageManager: blueprint.packageManager } : {}),
						initialize: blueprint.initialize,
						...(blueprint.initializeFromPackageManager ? { initializeFromPackageManager: true } : {}),
						maintenance: blueprint.maintenance,
						test: blueprint.test,
						lint: blueprint.lint,
						build: blueprint.build,
						browserTests: blueprint.browserTests,
						services: [
							...blueprint.services.map((service) => service.start),
							...(blueprint.listedServices ?? []).map((entry) => `${entry} (listed, not started)`),
						],
						...(blueprint.workingDirectory ? { workingDirectory: blueprint.workingDirectory } : {}),
					},
				}
			: {}),
		secrets: blueprint?.secrets ?? [],
		scope: { allow: blueprint?.scope.allow ?? [], deny: blueprint?.scope.deny ?? [] },
		history: await gitLog(repo, { paths: [BLUEPRINT_PATH], limit: 20 }),
		worktrees,
		knowledge,
		triggers: [
			{
				name: "Import issues by label",
				available: file.repo.github !== undefined,
				how: file.repo.github
					? "relay queue add --from-label <label>, or Add in the queue with a label"
					: "Needs a GitHub origin.",
			},
			{
				name: "Run on a schedule",
				available: false,
				how: "Not built. relay schedule runs agent prompts, not the queue.",
			},
			{ name: "Run on failing CI", available: false, how: "Not built." },
			{ name: "Run on a pull request comment", available: false, how: "Not built." },
		],
		...(verify ? { verify } : {}),
		...(record ? { setup: setupView(record, blueprint) } : {}),
	};
}

/**
 * The newer of the panel's own verification and the last one kept in `setup.json` (REPO-07): the panel holds its jobs
 * for an hour, and `relay blueprint verify` runs where the panel cannot see it. They are compared by when they finished,
 * which a job of the panel's and the record it kept share to the millisecond, so a job is never shadowed by its own.
 */
function latestVerification(
	job: VerifyJobView | undefined,
	kept: VerificationRecord | undefined,
): VerifyJobView | undefined {
	const saved = kept ? keptVerificationView(kept) : undefined;
	if (!saved || Number.isNaN(saved.finishedAt ?? Number.NaN)) return job;
	if (!job) return saved;
	if (job.phase === "working") return job;
	return (job.finishedAt ?? job.startedAt) >= (saved.finishedAt ?? 0) ? job : saved;
}

function keptVerificationView(kept: VerificationRecord): VerifyJobView {
	return {
		id: "setup.json",
		phase: kept.passed ? "passed" : "failed",
		startedAt: Date.parse(kept.startedAt),
		finishedAt: Date.parse(kept.finishedAt),
		steps: kept.steps.map((step) => verifyStepView(step)),
		...(kept.message ? { message: kept.message } : {}),
		warnings: [],
		kept: true,
	};
}

function verifyStepView(step: SetupStep<string>): VerifyJobView["steps"][number] {
	return {
		field: step.field,
		command: step.command,
		exitCode: step.exitCode,
		durationMs: step.durationMs,
		timedOut: step.outcome === "timed out",
		line: formatSetupStep(step),
		...(step.tests ? { tests: { ...step.tests } } : {}),
		...(step.output ? { output: step.output.slice(-MAX_STEP_OUTPUT) } : {}),
	};
}

/** What setup verified on this machine, for the repository's page (REPO-03). */
function setupView(record: SetupRecord, blueprint: Blueprint | undefined): NonNullable<PanelRepoDetail["setup"]> {
	const waiting = blueprint ? notYetVerifiedCommands(blueprint, record) : record.notYetVerified;
	return {
		updatedAt: Date.parse(record.updatedAt),
		...(record.base ? { base: record.base } : {}),
		...(record.commit ? { commit: record.commit } : {}),
		...(record.workingTree ? { workingTree: { ...record.workingTree } } : {}),
		lines: record.steps.map(setupLineView),
		notYetVerified: waiting.map(deferredLineView),
	};
}

/**
 * Replaces the blueprint in the repository's working tree, after checking that it parses. The file is not committed.
 * The text is written as given, so fields this version does not know stay in the file (D-64).
 */
export async function writeBlueprintText(repoPath: string, text: string): Promise<void> {
	parseBlueprint(text);
	const path = join(repoPath, BLUEPRINT_PATH);
	await mkdir(join(repoPath, ".relay"), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	await writeFile(temporary, text.endsWith("\n") ? text : `${text}\n`);
	await rename(temporary, path);
}

/** `git worktree prune`: forgets worktrees whose folders are gone. It removes no folder. */
export async function pruneWorktrees(repoPath: string): Promise<void> {
	await gitOutput(repoPath, ["worktree", "prune"]);
}

/**
 * The latest gate results a run recorded for this repository, with how long each command took: the last
 * `attempt.finished` with gates, in the newest run that has one. Setup's and Verify now's timings are on the page too;
 * these are what the queue's own verification took most recently. Relay's self record reads its last check here too
 * (D-77).
 */
export async function latestGates(state: PanelState, key: string): Promise<PanelGateTimings | undefined> {
	for (const run of await state.runs(key)) {
		const events = await state.runEvents(key, run.id);
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index];
			if (!event || event.type !== "attempt.finished" || !event.taskId || !Array.isArray(event.gates)) continue;
			const gates = event.gates.flatMap((gate: unknown) => gateTiming(gate));
			if (gates.length === 0) continue;
			const at = Date.parse(event.ts);
			return {
				at: Number.isFinite(at) ? at : run.startedAt,
				runId: run.id,
				taskId: event.taskId,
				attempt: typeof event.attempt === "number" ? event.attempt : 1,
				gates,
			};
		}
	}
	return undefined;
}

function gateTiming(value: unknown): PanelGateTimings["gates"] {
	if (typeof value !== "object" || value === null) return [];
	const gate = value as Record<string, unknown>;
	if (typeof gate.command !== "string" || typeof gate.durationMs !== "number") return [];
	const timedOut = gate.timedOut === true;
	return [
		{
			command: gate.command,
			passed: gate.exitCode === 0 && !timedOut,
			timedOut,
			durationMs: gate.durationMs,
			...(typeof gate.where === "string" ? { where: gate.where } : {}),
		},
	];
}

async function queueEvents(state: PanelState, key: string): Promise<PanelEvent[]> {
	const events: PanelEvent[] = [];
	for (const summary of await state.runs(key)) {
		events.push(...(await state.runEvents(key, summary.id)));
	}
	return events;
}

async function mergedNumbers(
	github: GitHubHistorySource,
	fullName: string,
	now: number,
): Promise<Set<number> | undefined> {
	const history = await github.history(fullName, now - 60 * DAY_MS);
	return history.ok ? new Set(history.merged.map((pull) => pull.number)) : undefined;
}

async function blueprintStatus(
	repoPath: string,
	events: readonly PanelEvent[],
	verify: VerifyJobView | undefined,
	record: SetupRecord | undefined,
): Promise<BlueprintStatus> {
	const info = await stat(join(repoPath, BLUEPRINT_PATH)).catch(() => undefined);
	if (!info) {
		return { state: "missing", note: `No ${BLUEPRINT_PATH}. The first queue run writes one.` };
	}
	const blueprint = record ? await readBlueprintQuietly(repoPath) : undefined;
	const status = statusFromChecks(info.mtimeMs, events, verify, setupVerifiedAt(record, blueprint));
	const waiting = record ? (blueprint ? notYetVerifiedCommands(blueprint, record) : record.notYetVerified) : [];
	if (waiting.length === 0) return status;
	const named = waiting.map((entry) => `${entry.field} \`${entry.command}\``).join(", ");
	const note = `Not yet verified here: ${named}. The next queue run tries ${waiting.length === 1 ? "it" : "them"} first.`;
	if (waiting.some((entry) => inFile(blueprint, entry))) {
		// A command in the file that has not passed here is no gate until it does, so the file is not verified as written.
		return {
			...status,
			state: "stale",
			note: `The blueprint has commands that have not passed on this machine. ${note}`,
		};
	}
	return { ...status, note: `${status.note} ${note}` };
}

function inFile(blueprint: Blueprint | undefined, entry: { field: SetupField; command: string }): boolean {
	return blueprint ? blueprint[entry.field].includes(entry.command) : false;
}

/**
 * When setup last left every command in the file verified by running it (REPO-03). The record is written after the
 * blueprint, so a blueprint changed since is newer, and reads as stale. A command the guard put off is not in the file,
 * so it leaves the file's own commands no less verified.
 */
function setupVerifiedAt(record: SetupRecord | undefined, blueprint: Blueprint | undefined): number | undefined {
	if (!record || !blueprint || !record.verified.some((entry) => entry.how === "passed")) return undefined;
	if (pendingSetupCommands(blueprint, record).some((entry) => inFile(blueprint, entry))) return undefined;
	const at = Date.parse(record.updatedAt);
	return Number.isFinite(at) ? at : undefined;
}

/** The blueprint, or undefined when it is missing or refused; the page says why elsewhere. */
async function readBlueprintQuietly(repoPath: string): Promise<Blueprint | undefined> {
	try {
		return parseBlueprint(await readFile(join(repoPath, BLUEPRINT_PATH), "utf8"));
	} catch {
		return undefined;
	}
}

function statusFromChecks(
	mtimeMs: number,
	events: readonly PanelEvent[],
	verify: VerifyJobView | undefined,
	setupAt: number | undefined,
): BlueprintStatus {
	let lastVerifiedAt: number | undefined;
	for (const event of events) {
		if (event.type !== "attempt.finished" || !Array.isArray(event.gates) || event.gates.length === 0) continue;
		const passed = event.gates.every(
			(gate) => typeof gate === "object" && gate !== null && (gate as { exitCode?: unknown }).exitCode === 0,
		);
		const at = Date.parse(event.ts);
		if (passed && Number.isFinite(at)) lastVerifiedAt = Math.max(lastVerifiedAt ?? 0, at);
	}
	if (verify?.phase === "passed" && verify.finishedAt !== undefined) {
		lastVerifiedAt = Math.max(lastVerifiedAt ?? 0, verify.finishedAt);
	}
	if (setupAt !== undefined) {
		lastVerifiedAt = Math.max(lastVerifiedAt ?? 0, setupAt);
	}
	if (lastVerifiedAt === undefined) {
		return { state: "unchecked", note: "No run has passed its gates with this repository yet." };
	}
	// Whole milliseconds, as the times it is compared with are: setup writes its record in the same millisecond it saves
	// the blueprint often enough, and the file's sub-millisecond time would read that as a change made afterwards.
	if (Math.floor(mtimeMs) > lastVerifiedAt) {
		return {
			state: "stale",
			note: "The blueprint changed after its commands last passed. Verify it again.",
			lastVerifiedAt,
		};
	}
	return { state: "verified", note: "Its commands passed on the last check.", lastVerifiedAt };
}

/** The changes on a task's branch against the branch it started from. */
export async function taskDiff(repoPath: string, base: string, task: Task): Promise<TaskDiffView> {
	const range = `${base}...${task.branch}`;
	const [stat, patch, commits] = await Promise.all([
		gitOutput(repoPath, ["diff", "--stat=120", range]).catch(() => ""),
		gitOutput(repoPath, ["diff", "--no-color", range]).catch(() => ""),
		gitLog(repoPath, { range: `${base}..${task.branch}`, limit: 50 }),
	]);
	return {
		taskId: task.id,
		base,
		branch: task.branch,
		stat: stat.split("\n").filter((line) => line.trim()),
		patch: patch.slice(0, MAX_PATCH_CHARS),
		truncated: patch.length > MAX_PATCH_CHARS,
		commits: commits.map((commit) => ({ sha: commit.sha, subject: commit.subject, at: commit.at })),
	};
}

/** The latest turn checkpoint of a task's session. The engine keeps only the latest. */
export function taskCheckpoint(task: Task): CheckpointView | undefined {
	if (!task.sessionFile) return undefined;
	const checkpoint = readTurnCheckpoint(task.sessionFile);
	if (!checkpoint) return undefined;
	return {
		attempt: checkpoint.attempt ?? task.attempts + 1,
		turns: checkpoint.turns,
		costUsd: checkpoint.costUsd,
		elapsedMs: checkpoint.elapsedMs,
		writtenAt: checkpoint.writtenAt,
		...(checkpoint.handoffs ? { handoffs: checkpoint.handoffs } : {}),
		...(checkpoint.worktree ? { worktree: checkpoint.worktree.head } : {}),
	};
}

interface VerifyInput {
	key: string;
	repoPath: string;
	baseBranch: string;
	/** The queue's folder; the throwaway checkout goes under its worktrees. */
	queueDir: string;
}

/**
 * "Verify now": the blueprint's commands, in order, in a clean checkout of the base branch, run by the same code as
 * `relay blueprint verify` (REPO-07). One job per repository. Each result is the line setup prints (REPO-03), a command
 * that passes is recorded as verified beside the queue, and the whole result is kept there as the last verification.
 */
export class VerifyJobs {
	private readonly jobs = new Map<string, { key: string; view: VerifyJobView; controller: AbortController }>();

	start(input: VerifyInput): VerifyJobView {
		const running = [...this.jobs.values()].find((job) => job.key === input.key && job.view.phase === "working");
		if (running) return structuredClone(running.view);
		if (!existsSync(join(input.repoPath, BLUEPRINT_PATH))) {
			throw new Error(`${BLUEPRINT_PATH} is missing, so there is nothing to verify.`);
		}
		const id = randomBytes(6).toString("hex");
		const view: VerifyJobView = { id, phase: "working", startedAt: Date.now(), steps: [], warnings: [] };
		const controller = new AbortController();
		this.jobs.set(id, { key: input.key, view, controller });
		void this.work(input, view, controller.signal);
		this.sweep();
		return structuredClone(view);
	}

	current(id: string): VerifyJobView | undefined {
		const job = this.jobs.get(id);
		return job ? structuredClone(job.view) : undefined;
	}

	latestFor(key: string): VerifyJobView | undefined {
		const views = [...this.jobs.values()].filter((job) => job.key === key).map((job) => job.view);
		const latest = views.sort((left, right) => right.startedAt - left.startedAt)[0];
		return latest ? structuredClone(latest) : undefined;
	}

	dispose(): void {
		for (const job of this.jobs.values()) job.controller.abort();
	}

	private sweep(): void {
		const cutoff = Date.now() - JOB_TTL_MS;
		for (const [id, job] of this.jobs) {
			if (job.view.phase !== "working" && (job.view.finishedAt ?? 0) < cutoff) this.jobs.delete(id);
		}
	}

	private async work(input: VerifyInput, view: VerifyJobView, signal: AbortSignal): Promise<void> {
		const result = await verifyBlueprint({
			repoPath: input.repoPath,
			baseBranch: input.baseBranch,
			queueDir: input.queueDir,
			id: view.id,
			signal,
			// D-64: a field this version passes over is named here too, as it is in the queue log and on the page.
			onWarnings: (warnings) => {
				view.warnings = warnings;
			},
			onStep: (step) => view.steps.push(verifyStepView(step)),
		});
		view.phase = result.passed ? "passed" : "failed";
		if (result.message) view.message = result.message;
		view.finishedAt = result.finishedAt;
	}
}
