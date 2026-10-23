/**
 * Relay's self (D-77): one record per project of everything Relay knows about it right now, built for a repository path
 * from the files Relay already writes, and from GitHub when it answers in time.
 *
 * It reads through the panel's own readers, so it says what the pages say: the queue file and run logs (`PanelState`),
 * the newest report's "Needs you" (`needs-you.ts`), the last gates a run recorded (`repos-view.ts`), spend as the
 * Overview sums it, merges and reverts as the indicators count them (`indicators.ts`, `github-reader.ts`), the
 * first-task suggestions (`suggestions.ts`), and what refine saved (`learning-store.ts`). The blueprint and setup's
 * record are read with the supervisor's own readers.
 *
 * No value without a source: each names where it was read and the moment it holds for. A source that cannot be read
 * leaves its part empty and is listed in `unread` with why; nothing is guessed in its place. A read that may go over
 * the network waits at most `timeoutMs`, and a part that fails never stops the others.
 *
 * It has no command of its own. The panel serves it at `GET /api/self?path=<repository>`, and Home will render it.
 *
 * While the self model is on (D-91, `RELAY_SELF_MODEL`) it also says what Relay is (the relay.arch it was built with),
 * how well it does each kind of task on this computer, and what it cannot measure yet (`self-model.ts`).
 */

import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
	BLUEPRINT_PATH,
	type Blueprint,
	currentBranch,
	describeOutcome,
	loadBlueprintWithWarnings,
	type QueueFile,
	queueDirFor,
	type RepoIdentity,
	readSetupRecord,
	resolveRepoIdentity,
	type SetupRecord,
	type SetupStep,
	setUpTaskOf,
	setupRecordPath,
} from "@relay/supervisor";
import { VERSION } from "../../config.js";
import type {
	SelfAboutYou,
	SelfBranch,
	SelfDoing,
	SelfKnows,
	SelfLately,
	SelfLine,
	SelfNeed,
	SelfPart,
	SelfProject,
	SelfPullRequests,
	SelfRecord,
	SelfRelease,
	SelfSettings,
	SelfSuggestion,
	SelfTaskLine,
	SelfUnread,
} from "../../panel/api-types.js";
import { lastAction } from "../../panel/event-words.js";
import type { GitHubHistory, GitHubHistorySource } from "../../panel/github-reader.js";
import { revertOf } from "../../panel/indicators.js";
import { latestGates } from "../../panel/repos-view.js";
import { computeSpend, type PanelState, startOfUtcDay, tildePath } from "../../panel/state.js";
import type { SuggestionScope, TaskSuggestions } from "../../panel/suggestions.js";
import { clientModelPath } from "../client/model.js";
import { clientModelEnabled } from "../client/switch.js";
import { selfClientPart } from "../client/view.js";
import { learningGateOnIn } from "../learning/session.js";
import { lessonLines } from "../learning/view.js";
import { modelWatchEnabled } from "../model-watch.js";
import { orgPolicyPath, readOrgPolicy } from "../queue/policy.js";
import { pinTaskReleaseEnabled } from "../queue/task-release.js";
import { listLearning } from "../refinement/learning-store.js";
import { getGlobalHarnessStateDir } from "../refinement/refinement.js";
import { aboutYouPath, readAboutYou, toSelfAboutYou } from "./about-you.js";
import { readCapabilities, selfArchitecture, selfBlindSpots } from "./self-model.js";
import { selfModelEnabled } from "./self-model-switch.js";
import { readModelWatchPart } from "./self-models.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The window `lately` covers, in UTC days: the Overview's month. */
export const SELF_LATELY_DAYS = 30;

/** How long a read that may go over the network gets before the record is built without it. */
export const SELF_NETWORK_TIMEOUT_MS = 3000;

const SUGGESTIONS = "first-task suggestions (setup's findings, open issues, coverage, TODO notes)";

export interface SelfSources {
	state: PanelState;
	/** The agent folder, where refine keeps what it learned. */
	agentDir: string;
	github: GitHubHistorySource;
	suggestions: TaskSuggestions;
	/** What GitHub last said, so a read that fails can give the counts it last gave and when. */
	memory?: SelfMemory;
	/**
	 * The Relay window's parts (D-82, D-83), read only while the window is on: the person's About you record, the tasks
	 * waiting and done, and the model and spending limit.
	 */
	window?: {
		/** The default model, when settings name one, and where that was read. */
		model?: { id: string; name: string; source: string };
	};
	/** Whether the tasks a run works name the release they were pinned to (D-88). Default: that switch. */
	releases?: boolean;
	timeoutMs?: number;
	now?: () => number;
	/** Whether the self model's parts are in the record (D-91): RELAY_SELF_MODEL unless a caller says. */
	selfModel?: boolean;
	/** Whether the record says which new models wait for the exam (D-93): RELAY_MODEL_WATCH unless a caller says. */
	modelWatch?: boolean;
	/** Whether the record says what Relay knows about the person (D-96): RELAY_CLIENT_MODEL unless a caller says. */
	client?: boolean;
}

interface PullCounts {
	merged: number;
	closed: number;
	reverted: number;
	at: number;
}

/** The pull request counts GitHub last gave, per repository: a stale record gives these, with when they were read. */
export class SelfMemory {
	private readonly pulls = new Map<string, PullCounts>();

	remember(fullName: string, counts: PullCounts): void {
		this.pulls.set(fullName, counts);
	}

	recall(fullName: string): PullCounts | undefined {
		return this.pulls.get(fullName);
	}
}

/** What one part of the record came to, and the sources it could not read. */
interface Part<T> {
	value: T;
	unread: SelfUnread[];
}

interface Context {
	sources: SelfSources;
	now: number;
	timeoutMs: number;
	/** The path asked about, which may be a worktree or a folder inside the checkout. */
	path: string;
	identity: RepoIdentity;
	/** The queue's folder: where Relay keeps the project's queue, setup record, runs and reports, if it has any. */
	dir: string;
	queue?: { key: string; file: QueueFile };
}

/** Relay's self record for the repository at `repoPath`. Refuses only a path git does not place in a repository. */
export async function buildSelfRecord(repoPath: string, sources: SelfSources): Promise<SelfRecord> {
	const now = (sources.now ?? Date.now)();
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(repoPath);
	} catch {
		throw new Error(`${repoPath} is not in a git repository.`);
	}
	const key = `${identity.owner}/${identity.name}`;
	const dir = sources.state.queueDir(key) ?? queueDirFor(sources.state.home, identity);
	const file = await sources.state.readQueueFile(key);
	const context: Context = {
		sources,
		now,
		timeoutMs: sources.timeoutMs ?? SELF_NETWORK_TIMEOUT_MS,
		path: repoPath,
		identity,
		dir,
		...(file ? { queue: { key, file } } : {}),
	};
	const noQueue: SelfUnread[] = file
		? []
		: [
				{
					source: tildePath(join(dir, "queue.json")),
					why: "Relay has no queue for this repository on this machine yet, so no run has worked it here.",
					parts: ["doing", "needsYou", "lately"],
				},
			];
	const [branch, lookingAt, doing, needsYou, lately, worthDoing, knows, aboutYou] = await Promise.all([
		guarded(["branch"], `git in ${tildePath(repoPath)}`, undefined, () => readBranch(context)),
		guarded(["lookingAt"], tildePath(identity.path), [], () => readLookingAt(context)),
		guarded(["doing"], tildePath(join(dir, "queue.json")), [], () => readDoing(context)),
		guarded(["needsYou"], tildePath(join(dir, "reports")), [], () => readNeedsYou(context)),
		guarded(["lately"], tildePath(join(dir, "runs")), latelyWindow(now), () => readLately(context)),
		guarded(["worthDoing"], SUGGESTIONS, [], () => readWorthDoing(context)),
		guarded(["knows"], "refine's saved lessons", { lessons: [], source: "refine's saved lessons", at: now }, () =>
			readKnows(context),
		),
		sources.window
			? guarded(["aboutYou"], tildePath(aboutYouPath(sources.agentDir)), undefined, () => readAboutYouPart(context))
			: Promise.resolve<Part<SelfAboutYou | undefined>>({ value: undefined, unread: [] }),
	]);
	const tasks = sources.window
		? readTaskLines(context, latelyWindow(now).since)
		: { waiting: undefined, done: undefined };
	const settings = sources.window
		? await guarded(["settings"], tildePath(orgPolicyPath(sources.agentDir)), undefined, () =>
				readSettingsPart(context),
			)
		: { value: undefined, unread: [] };
	// D-91: what Relay is, how well it does each kind of task here, and what it cannot see, while the switch is on.
	const selfModel = sources.selfModel ?? selfModelEnabled();
	const capabilities = selfModel
		? await guarded(["capabilities"], tildePath(sources.state.home), undefined, async () => ({
				value: await readCapabilities(sources.state.home, now),
				unread: [],
			}))
		: { value: undefined, unread: [] };
	// D-93: the new models routing waits to use until they pass the exam, while model watch is on.
	const watching = sources.modelWatch ?? modelWatchEnabled();
	const models = watching
		? await guarded(["models"], tildePath(join(sources.agentDir, "model-watch.json")), undefined, async () => ({
				value: readModelWatchPart(sources.agentDir, now),
				unread: [],
			}))
		: { value: undefined, unread: [] };
	// D-96: what Relay knows about the person and this project, while the client model is on. Read only.
	const knowing = sources.client ?? clientModelEnabled();
	const client = knowing
		? await guarded(["client"], tildePath(clientModelPath(sources.agentDir)), undefined, async () => ({
				value: selfClientPart(sources.agentDir, key, now),
				unread: [],
			}))
		: { value: undefined, unread: [] };
	return {
		project: projectOf(context),
		...(branch.value ? { branch: branch.value } : {}),
		relayVersion: VERSION,
		builtAt: now,
		lookingAt: lookingAt.value,
		doing: doing.value,
		needsYou: needsYou.value,
		lately: lately.value,
		worthDoing: worthDoing.value,
		knows: knows.value,
		...(aboutYou.value ? { aboutYou: aboutYou.value } : {}),
		...(tasks.waiting ? { waiting: tasks.waiting } : {}),
		...(tasks.done ? { done: tasks.done } : {}),
		...(settings.value ? { settings: settings.value } : {}),
		...(selfModel ? { architecture: selfArchitecture(now), blindSpots: selfBlindSpots(now) } : {}),
		...(capabilities.value ? { capabilities: capabilities.value } : {}),
		...(models.value ? { models: models.value } : {}),
		...(client.value ? { client: client.value } : {}),
		unread: [
			...noQueue,
			...[
				branch,
				lookingAt,
				doing,
				needsYou,
				lately,
				worthDoing,
				knows,
				aboutYou,
				settings,
				capabilities,
				models,
				client,
			].flatMap((part) => part.unread),
		],
	};
}

/** A part's own reading, with anything it did not expect turned into an `unread` line rather than a failed record. */
async function guarded<T>(
	parts: SelfPart[],
	source: string,
	fallback: T,
	read: () => Promise<Part<T>>,
): Promise<Part<T>> {
	try {
		return await read();
	} catch (error) {
		return { value: fallback, unread: [{ source, why: `It could not be read: ${messageOf(error)}`, parts }] };
	}
}

function projectOf(context: Context): SelfProject {
	const { identity, queue, dir, now } = context;
	return {
		name: identity.github ?? basename(identity.path),
		path: identity.path,
		...(identity.github ? { github: identity.github } : {}),
		...(queue
			? {
					queue: {
						key: queue.key,
						baseBranch: queue.file.baseBranch,
						source: tildePath(join(dir, "queue.json")),
						at: now,
					},
				}
			: {}),
		source: identity.github
			? `git origin in ${tildePath(identity.path)}`
			: `git in ${tildePath(identity.path)} (no GitHub origin)`,
		at: now,
	};
}

async function readBranch(context: Context): Promise<Part<SelfBranch | undefined>> {
	const source = `git in ${tildePath(context.path)}`;
	const name = await currentBranch(context.path).catch(() => undefined);
	if (!name) {
		return { value: undefined, unread: [{ source, why: "git did not name the branch.", parts: ["branch"] }] };
	}
	return { value: { name, source, at: context.now }, unread: [] };
}

// ── Looking at: the blueprint, what setup found, and the last check ──

async function readLookingAt(context: Context): Promise<Part<SelfLine[]>> {
	const { identity, dir, now } = context;
	const lines: SelfLine[] = [];
	const unread: SelfUnread[] = [];
	const blueprintFile = tildePath(join(identity.path, BLUEPRINT_PATH));
	let blueprint: Blueprint | undefined;
	try {
		blueprint = (await loadBlueprintWithWarnings(identity.path))?.blueprint;
		if (!blueprint) {
			unread.push({
				source: blueprintFile,
				why: "There is no blueprint yet: Relay writes one when it sets the repository up.",
				parts: ["lookingAt"],
			});
		}
	} catch (error) {
		unread.push({
			source: blueprintFile,
			why: `The blueprint could not be read: ${messageOf(error)}`,
			parts: ["lookingAt"],
		});
	}
	if (blueprint) lines.push(...blueprintLines(blueprint, { source: blueprintFile, at: now }));

	const setupFile = setupRecordPath(dir);
	const record = await readSetupRecord(dir);
	// When setup last wrote its record: the time of an entry that names none.
	const writtenAt = await stat(setupFile).then(
		(info) => info.mtimeMs,
		() => undefined,
	);
	if (record) {
		lines.push(...setupLines(record, tildePath(setupFile), writtenAt ?? now));
	} else {
		unread.push({
			source: tildePath(setupFile),
			why:
				writtenAt === undefined
					? "Setup has not run for this repository on this machine."
					: "Setup's record could not be read.",
			parts: ["lookingAt"],
		});
	}
	const check = await lastCheck(context, record, tildePath(setupFile), writtenAt ?? now);
	if (check) lines.push(check);
	return { value: lines, unread };
}

function blueprintLines(blueprint: Blueprint, from: { source: string; at: number }): SelfLine[] {
	const lines: SelfLine[] = [];
	const made = [
		blueprint.runtime ? `runs on ${blueprint.runtime}` : undefined,
		blueprint.packageManager ? `uses ${blueprint.packageManager}` : undefined,
	].filter((part) => part !== undefined);
	if (made.length > 0) lines.push({ text: `The project ${made.join(" and ")}`, ...from });
	lines.push({
		text:
			blueprint.test.length > 0
				? `Tests run with ${commands(blueprint.test)}`
				: "The blueprint names no test command",
		...from,
	});
	lines.push({
		text:
			blueprint.build.length > 0
				? `It builds with ${commands(blueprint.build)}`
				: "The blueprint names no build step",
		...from,
	});
	return lines;
}

/** What setup found that is not a pass: the commands that failed when it tried them, and those it put off. */
function setupLines(record: SetupRecord, source: string, writtenAt: number): SelfLine[] {
	const recordAt = recordTime(record, writtenAt);
	return [
		...record.unverified.map((entry) => ({
			text: `\`${entry.command}\` (${entry.field}) did not pass when setup tried it: ${entry.reason}`,
			source,
			at: timeOf(entry.at) ?? recordAt,
		})),
		...record.notYetVerified.map((entry) => ({
			text: `\`${entry.command}\` (${entry.field}) is not verified on this machine yet: ${entry.reason}`,
			source,
			at: recordAt,
		})),
	];
}

/**
 * The newest check of the repository's commands: the gates a run last recorded, the last Verify now (or `relay
 * blueprint verify`), or the commands setup last ran.
 */
async function lastCheck(
	context: Context,
	record: SetupRecord | undefined,
	setupFile: string,
	writtenAt: number,
): Promise<SelfLine | undefined> {
	const found: SelfLine[] = [];
	if (context.queue) {
		const gates = await latestGates(context.sources.state, context.queue.key);
		if (gates) {
			found.push({
				text: `Last check: ${gates.gates.map(gateWords).join(", ")}, for ${gates.taskId} in attempt ${gates.attempt}`,
				source: tildePath(join(context.dir, "runs", gates.runId, "events.jsonl")),
				at: gates.at,
			});
		}
	}
	const verify = record?.lastVerify;
	const verifyAt = verify ? timeOf(verify.finishedAt) : undefined;
	if (verify && verifyAt !== undefined) {
		found.push({
			text: `Last check: Verify now on ${verify.base} ${verify.passed ? "passed" : `did not pass${verify.message ? ` (${verify.message})` : ""}`}: ${stepWords(verify.steps)}`,
			source: setupFile,
			at: verifyAt,
		});
	}
	if (record && record.steps.length > 0) {
		found.push({
			text: `Last check: setup${record.base ? ` on ${record.base}` : ""}: ${stepWords(record.steps)}`,
			source: setupFile,
			at: stepsAt(record, writtenAt),
		});
	}
	return found.sort((left, right) => right.at - left.at)[0];
}

function gateWords(gate: { command: string; passed: boolean; timedOut: boolean }): string {
	return `\`${gate.command}\` ${gate.passed ? "passed" : gate.timedOut ? "timed out" : "failed"}`;
}

function stepWords(steps: readonly SetupStep<string>[]): string {
	return steps.map((step) => `${step.field} \`${step.command}\` ${describeOutcome(step)}`).join("; ");
}

/** When setup last ran its commands: the latest time its record gives one of them, or when the record changed. */
function stepsAt(record: SetupRecord, writtenAt: number): number {
	const ran = record.steps.flatMap((step) =>
		[...record.verified, ...record.unverified]
			.filter((entry) => entry.field === step.field && entry.command === step.command)
			.flatMap((entry) => {
				const at = timeOf(entry.at);
				return at === undefined ? [] : [at];
			}),
	);
	return ran.length > 0 ? Math.max(...ran) : recordTime(record, writtenAt);
}

/** When the record says it last changed; a record that names no time (it reads as 1970) was last written at `writtenAt`. */
function recordTime(record: SetupRecord, writtenAt: number): number {
	const at = timeOf(record.updatedAt);
	return at !== undefined && at > 0 ? at : writtenAt;
}

// ── Doing: the tasks a run is working ──

async function readDoing(context: Context): Promise<Part<SelfDoing[]>> {
	const { queue, dir } = context;
	if (!queue) return { value: [], unread: [] };
	const { state } = context.sources;
	const detail = await state.queueDetail(queue.key);
	if (!detail) {
		return {
			value: [],
			unread: [
				{ source: tildePath(join(dir, "queue.json")), why: "The queue file could not be read.", parts: ["doing"] },
			],
		};
	}
	const run = detail.queue.lastRun;
	const events = run ? await state.runEvents(queue.key, run.id) : [];
	const runLog = run ? tildePath(join(dir, "runs", run.id, "events.jsonl")) : undefined;
	const doing: SelfDoing[] = [];
	const releases = context.sources.releases ?? pinTaskReleaseEnabled();
	for (const task of detail.tasks) {
		if (task.status !== "running") continue;
		const action = lastAction(events, task.id);
		const actionAt = action ? timeOf(action.event.ts) : undefined;
		const release = releases ? releaseOf(queue.file, task.id, tildePath(join(dir, "queue.json"))) : undefined;
		doing.push({
			task: { id: task.id, title: task.title },
			...(action ? { step: action.words } : {}),
			...(task.progress ? { turn: task.progress.turn } : {}),
			working: task.stopped !== true,
			...(action && runLog && actionAt !== undefined
				? { source: runLog, at: actionAt }
				: { source: tildePath(join(dir, "queue.json")), at: task.startedAt ?? task.updatedAt }),
			...(release ? { release } : {}),
		});
	}
	return { value: doing, unread: [] };
}

/** The release a task was pinned to (D-88), as the queue file records it, from the moment it was pinned. */
function releaseOf(file: QueueFile, taskId: string, source: string): SelfRelease | undefined {
	const pinned = file.tasks.find((task) => task.id === taskId)?.release;
	if (!pinned) return undefined;
	return {
		version: pinned.version,
		build: pinned.build,
		lessons: { count: pinned.lessons.count, sha256: pinned.lessons.sha256, hash: pinned.lessons.hash },
		mismatches: pinned.mismatches?.length ?? 0,
		source,
		at: pinned.pinnedAt,
	};
}

// ── Needs you: the newest report's open items ──

async function readNeedsYou(context: Context): Promise<Part<SelfNeed[]>> {
	const { queue, dir } = context;
	if (!queue) return { value: [], unread: [] };
	const { state } = context.sources;
	const view = await state.queue(queue.key);
	const needs = view ? await state.latestNeedsYou([view]) : undefined;
	const reports = tildePath(join(dir, "reports"));
	if (!needs) {
		const written = (await state.reportedRuns(queue.key)).length > 0;
		return {
			value: [],
			unread: [
				{
					source: reports,
					why: written
						? "The newest run report's items could not be gathered."
						: "No run has written a report for this repository yet.",
					parts: ["needsYou"],
				},
			],
		};
	}
	const reported = await state.reportedRun(queue.key, needs.runId);
	const writtenAt = reported
		? await stat(reported.file).then(
				(info) => info.mtimeMs,
				() => undefined,
			)
		: undefined;
	const at = needs.finishedAt ?? writtenAt ?? context.now;
	const source = reported ? tildePath(reported.file) : reports;
	const titles = new Map(queue.file.tasks.map((task) => [task.id, task.title]));
	// D-84: a new project's set-up task that was set aside, as the queue has it now: one plain line, and Try again.
	const setUp = setUpTaskOf(queue.file);
	const parkedSetUp = setUp?.status === "parked" ? setUp.id : undefined;
	const items = needs.items
		.filter((item) => !item.done)
		.map((item): SelfNeed => {
			const title = item.taskId ? titles.get(item.taskId) : undefined;
			return {
				...(item.taskId ? { task: { id: item.taskId, ...(title === undefined ? {} : { title }) } } : {}),
				needs: item.kind,
				action: item.text,
				key: item.key,
				reportId: needs.reportId,
				...(parkedSetUp !== undefined && item.taskId === parkedSetUp ? { setUp: true } : {}),
				source,
				at,
			};
		});
	return { value: items, unread: [] };
}

// ── Lately: spend, and Relay's pull requests ──

function latelyWindow(now: number): SelfLately {
	return { days: SELF_LATELY_DAYS, since: startOfUtcDay(now) - (SELF_LATELY_DAYS - 1) * DAY_MS };
}

async function readLately(context: Context): Promise<Part<SelfLately>> {
	const { queue, dir, now } = context;
	const window = latelyWindow(now);
	if (!queue) return { value: window, unread: [] };
	const { state } = context.sources;
	const entry = (await state.eventsSince(window.since)).find((each) => each.queue.key === queue.key);
	const spend = {
		// The Overview's month for this repository: the same events its run reports sum (D-54).
		usd: entry ? computeSpend([entry], now).monthUsd : 0,
		source: `${tildePath(join(dir, "runs"))} and ${tildePath(join(dir, "plans"))}`,
		at: now,
	};
	const pulls = await readPullRequests(context, queue.file, window.since);
	return { value: { ...window, spend, pullRequests: pulls.value }, unread: pulls.unread };
}

async function readPullRequests(context: Context, file: QueueFile, since: number): Promise<Part<SelfPullRequests>> {
	const relay = new Set(file.tasks.flatMap((task) => (task.pullRequest ? [task.pullRequest.number] : [])));
	if (relay.size === 0) {
		// Relay's pull requests are the ones its tasks opened; with none, there is nothing to ask GitHub about.
		return {
			value: {
				merged: 0,
				closed: 0,
				reverted: 0,
				source: tildePath(join(context.dir, "queue.json")),
				at: context.now,
			},
			unread: [],
		};
	}
	const fullName = file.repo.github ?? context.identity.github;
	if (!fullName) {
		const why = "The repository has no GitHub origin, so its pull requests cannot be read.";
		return {
			value: { source: "GitHub", why },
			unread: [{ source: "GitHub", why, parts: ["lately"] }],
		};
	}
	const source = `GitHub: ${fullName}`;
	const answer = await within(context.sources.github.history(fullName, since), context.timeoutMs);
	const history: GitHubHistory | undefined = answer.kind === "value" ? answer.value : undefined;
	if (history?.ok) {
		const merged = history.merged.filter((pull) => relay.has(pull.number) && pull.mergedAt >= since);
		const counts: PullCounts = {
			merged: merged.length,
			closed: history.closed.filter((pull) => relay.has(pull.number) && pull.closedAt >= since).length,
			reverted: merged.filter((pull) => revertOf(pull, history.reverts) !== undefined).length,
			at: history.readAt,
		};
		context.sources.memory?.remember(fullName, counts);
		return { value: { ...counts, source }, unread: [] };
	}
	const why =
		answer.kind === "late"
			? `GitHub did not answer within ${seconds(context.timeoutMs)}.`
			: answer.kind === "error"
				? `GitHub could not be read: ${messageOf(answer.error)}`
				: history && !history.ok
					? history.reason
					: "GitHub could not be read.";
	const last = context.sources.memory?.recall(fullName);
	return {
		value: { ...(last ?? {}), source, stale: true, why },
		unread: [{ source, why, parts: ["lately"] }],
	};
}

// ── Worth doing: the first-task suggestions ──

async function readWorthDoing(context: Context): Promise<Part<SelfSuggestion[]>> {
	const { identity, queue, dir } = context;
	const scope: SuggestionScope = queue
		? { key: queue.key, dir, file: queue.file }
		: { key: `${identity.owner}/${identity.name}`, dir, file: { repo: identity, tasks: [] } };
	const answer = await within(context.sources.suggestions.latest(scope), context.timeoutMs);
	if (answer.kind === "late") {
		return {
			value: [],
			unread: [
				{
					source: SUGGESTIONS,
					why: `They were still being read after ${seconds(context.timeoutMs)}. The read goes on, and the next record has them.`,
					parts: ["worthDoing"],
				},
			],
		};
	}
	if (answer.kind === "error") {
		return {
			value: [],
			unread: [
				{ source: SUGGESTIONS, why: `They could not be read: ${messageOf(answer.error)}`, parts: ["worthDoing"] },
			],
		};
	}
	const { found, at } = answer.value;
	return {
		value: found.suggestions.map((suggestion) => ({
			id: suggestion.id,
			kind: suggestion.kind,
			title: suggestion.title,
			source: suggestion.why,
			files: suggestion.files,
			at,
		})),
		// Each input that could not contribute says so: no GitHub token, setup not run yet.
		unread: found.notes.map((note) => ({ source: SUGGESTIONS, why: sentence(note), parts: ["worthDoing"] })),
	};
}

// ── Knows: what refine saved ──

async function readKnows(context: Context): Promise<Part<SelfKnows>> {
	const { statePath, entries } = await listLearning(context.sources.agentDir);
	const source = tildePath(statePath);
	const saved = await stat(statePath).then(
		() => true,
		() => false,
	);
	// D-90: with the learning gate on, Relay knows the lessons in use; the ones waiting on the person are listed apart.
	const gateOn = learningGateOnIn(context.sources.agentDir);
	const waiting = gateOn
		? lessonLines(getGlobalHarnessStateDir(context.sources.agentDir))
				.filter((line) => line.status === "held")
				.map((line) => ({ id: line.id, title: line.title, why: line.why, gate: line.gate, source: line.source }))
		: undefined;
	return {
		value: {
			lessons: entries
				.filter((entry) => entry.inUse !== false)
				.map((entry) => {
					const savedAt = entry.createdAt ? timeOf(entry.createdAt) : undefined;
					return {
						title: entry.title,
						kind: entry.kind,
						...(entry.scope ? { scope: entry.scope } : {}),
						...(entry.source ? { source: entry.source } : {}),
						...(savedAt === undefined ? {} : { savedAt }),
					};
				}),
			...(waiting ? { waiting } : {}),
			source,
			at: context.now,
		},
		unread: saved ? [] : [{ source, why: "Refine has saved no lessons on this machine yet.", parts: ["knows"] }],
	};
}

// ── About you: what the person told Relay (D-82) ──

async function readAboutYouPart(context: Context): Promise<Part<SelfAboutYou | undefined>> {
	const file = aboutYouPath(context.sources.agentDir);
	const source = tildePath(file);
	const record = await readAboutYou(context.sources.agentDir);
	const written = await stat(file).then(
		() => true,
		() => false,
	);
	return {
		value: toSelfAboutYou(record, source, context.now),
		unread: written
			? []
			: [
					{
						source,
						why: "You haven't told Relay about yourself yet: the Relay window's first run asks.",
						parts: ["aboutYou"],
					},
				],
	};
}

// ── Waiting and done: the queue's tasks (D-83) ──

/** The queued tasks in the queue's order, and the tasks verified since `since`, newest first, from the queue file. */
function readTaskLines(context: Context, since: number): { waiting?: SelfTaskLine[]; done?: SelfTaskLine[] } {
	const { queue, dir } = context;
	if (!queue) return { waiting: [], done: [] };
	const source = tildePath(join(dir, "queue.json"));
	const waiting = queue.file.tasks
		.filter((task) => task.status === "queued")
		.sort((left, right) => PRIORITY_ORDER[left.priority] - PRIORITY_ORDER[right.priority] || left.seq - right.seq)
		.map((task): SelfTaskLine => ({ task: { id: task.id, title: task.title }, source, at: task.createdAt }));
	const done = queue.file.tasks
		.filter((task) => task.status === "verified")
		.map((task) => ({ task, at: task.finishedAt ?? task.history.at(-1)?.finishedAt ?? task.updatedAt }))
		.filter((each) => each.at >= since)
		.sort((left, right) => right.at - left.at)
		.map(
			({ task, at }): SelfTaskLine => ({
				task: { id: task.id, title: task.title },
				...(task.pullRequest
					? { pullRequest: { number: task.pullRequest.number, url: task.pullRequest.url } }
					: {}),
				source,
				at,
			}),
		);
	return { waiting, done };
}

const PRIORITY_ORDER: Record<string, number> = { high: 0, normal: 1, low: 2 };

// ── Settings: the model and the spending limit (D-83) ──

async function readSettingsPart(context: Context): Promise<Part<SelfSettings | undefined>> {
	const { sources, now } = context;
	const path = orgPolicyPath(sources.agentDir);
	const policy = await readOrgPolicy(sources.agentDir);
	const model = sources.window?.model;
	const limit = policy.maxUsdPerTask !== undefined || policy.maxUsdPerDay !== undefined;
	return {
		value: {
			...(model ? { model: { id: model.id, name: model.name, source: model.source, at: now } } : {}),
			...(limit
				? {
						spendLimit: {
							...(policy.maxUsdPerTask !== undefined ? { perTaskUsd: policy.maxUsdPerTask } : {}),
							...(policy.maxUsdPerDay !== undefined ? { perDayUsd: policy.maxUsdPerDay } : {}),
							source: tildePath(path),
							at: now,
						},
					}
				: {}),
		},
		unread: [
			...(model
				? []
				: [{ source: "Relay's settings", why: "No default model is set yet.", parts: ["settings" as const] }]),
			...(limit
				? []
				: [
						{
							source: tildePath(path),
							why: "No spending limit is set on this computer.",
							parts: ["settings" as const],
						},
					]),
		],
	};
}

// ── Shared ──

type Answer<T> = { kind: "value"; value: T } | { kind: "error"; error: unknown } | { kind: "late" };

/** The work's answer, or `late` once `ms` have passed; the work goes on, and whatever it keeps serves the next record. */
async function within<T>(work: Promise<T>, ms: number): Promise<Answer<T>> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<Answer<T>>((resolve) => {
		timer = setTimeout(() => resolve({ kind: "late" }), ms);
		timer.unref?.();
	});
	try {
		return await Promise.race([
			work.then(
				(value): Answer<T> => ({ kind: "value", value }),
				(error: unknown): Answer<T> => ({ kind: "error", error }),
			),
			late,
		]);
	} finally {
		clearTimeout(timer);
	}
}

function commands(list: readonly string[]): string {
	return list.map((command) => `\`${command}\``).join(", then ");
}

function timeOf(text: string): number | undefined {
	const at = Date.parse(text);
	return Number.isFinite(at) ? at : undefined;
}

function seconds(ms: number): string {
	const value = Math.round(ms / 100) / 10;
	return `${value} ${value === 1 ? "second" : "seconds"}`;
}

function sentence(text: string): string {
	const trimmed = text.trim();
	const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
	return /[.!?]$/u.test(capital) ? capital : `${capital}.`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
