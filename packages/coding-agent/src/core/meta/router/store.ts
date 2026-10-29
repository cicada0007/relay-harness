/**
 * THE ARM OUTCOME STORE (D-101): what every arm did on every task, for the router to learn from.
 *
 * One append-only JSONL file per repository, `<queue>/meta/arm-outcomes.jsonl`, beside the repository's queue under
 * `<agentDir>/supervisor/<owner>/<repo>/` (D-05), where its sessions, runs and reports are. The meta-harness's Record
 * part (`createRecordOutcomes`) appends one `ArmOutcome` per arm per task once the verifier has picked. A line is never
 * changed in place: when the pull request's outcome becomes final, as the client model's watch reads it (D-96,
 * `client/pulls.ts`) or, while the client model is off, as the router's own read of GitHub does by the same rules
 * (`pulls.ts`, amended 25 Oct 2026), the picked run's lines are appended again with `pullRequest` filled in, and a
 * reader keeps the last line of each arm (`armId` names it).
 *
 * Shared evidence is a JSONL of the same `ArmOutcome` lines, produced from Relay's benchmark runs. It is imported once
 * per machine into `<agentDir>/meta/shared-outcomes.jsonl`, for every repository here, and counts for less than a
 * repository's own outcomes when the router learns (`router.sharedWeight` in relay.arch). Nothing here leaves the
 * machine.
 *
 * Amended 25 Oct 2026 (round 3): every line Relay writes also says the harness's version as the arm ran it
 * (`claude-code@2.1.300`, Relay's own `relay@0.6.121`), how many of the verifier's requirements it met and how many
 * there were, and whether it was proven by the verifier's rule (`provenBy`, D-99). A line may name a harness the person
 * declared (`cli:aider`). All four fields are optional, so a line written before them, or imported without them, is
 * read as before.
 *
 * Amended 29 Oct 2026: an arm with no spend limit (the queue's default) is written without `budgetUsd`, and a line
 * without it, or with null as lines written before then have, is read as no limit. Such lines were refused before, so
 * the router learned from none of them.
 */

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "@relay/supervisor";
import { VERSION } from "../../../config.js";
import { canonicalJson } from "../../arch/arch.js";
import { type ClientPullOutcome, readClientModel } from "../../client/model.js";
import { BUILT_IN_HARNESSES, isHarnessId } from "../harness-ids.js";
import type {
	ArmEnding,
	ArmOutcome,
	ArmStrategy,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	PullRequestOutcome,
	RecordOutcomes,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
} from "../types.js";
import { reproducingTestName } from "../verify/reproduce.js";
import { provenBy } from "../verify/verify.js";
import { outcomeFeatures, parseOutcomeFeatures } from "./features.js";

/** Relay's own harnesses. A line may also name one the person declared, `cli:<name>` (round 3). */
export const HARNESS_IDS = BUILT_IN_HARNESSES;
export const TASK_KINDS = [
	"bug",
	"feature",
	"refactor",
	"test",
	"docs",
	"chore",
	"other",
] as const satisfies readonly TaskKind[];
export const DIFFICULTIES = ["easy", "medium", "hard"] as const satisfies readonly TaskDifficulty[];
export const STRATEGIES = ["direct", "reproduce-first", "plan-first"] as const satisfies readonly ArmStrategy[];
const ENDINGS = [
	"finished",
	"stopped-at-budget",
	"timed-out",
	"failed",
	"cancelled",
	"paused",
	"superseded",
] as const satisfies readonly ArmEnding[];
const PULL_OUTCOMES = [
	"merged",
	"merged-after-edits",
	"closed",
	"reverted",
] as const satisfies readonly PullRequestOutcome[];

/** The queues' home under the agent folder, as `relay queue` keeps it (`supervisorHome`, D-05). */
export const QUEUES_DIR = "supervisor";
/** The router's folder: beside a repository's queue, and for the machine under the agent folder. */
export const META_DIR = "meta";
export const OUTCOMES_FILE = "arm-outcomes.jsonl";
export const SHARED_OUTCOMES_FILE = "shared-outcomes.jsonl";

/** A repository's queue folder, from its project key (`owner/name`, as the queue and the client model key it). */
export function repositoryDir(agentDir: string, projectKey: string): string {
	const parts = projectKey.split("/");
	if (parts.length !== 2 || parts.some((part) => part === "" || part === "." || part === "..")) {
		throw new Error(`"${projectKey}" is not a repository's key (owner/name).`);
	}
	return join(agentDir, QUEUES_DIR, ...parts);
}

/** Every repository's queue folder on this machine, by key: each `<owner>/<name>` under the queues' home with a queue. */
export function queueFolders(agentDir: string): Array<{ projectKey: string; queueDir: string }> {
	const home = join(agentDir, QUEUES_DIR);
	const found: Array<{ projectKey: string; queueDir: string }> = [];
	for (const owner of folders(home)) {
		for (const name of folders(join(home, owner))) {
			const queueDir = join(home, owner, name);
			if (existsSync(join(queueDir, "queue.json"))) found.push({ projectKey: `${owner}/${name}`, queueDir });
		}
	}
	return found.sort((left, right) => left.projectKey.localeCompare(right.projectKey));
}

function folders(path: string): string[] {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

/** The router's folder beside a repository's queue. */
export function routerDir(queueDir: string): string {
	return join(queueDir, META_DIR);
}

export function outcomesPath(queueDir: string): string {
	return join(routerDir(queueDir), OUTCOMES_FILE);
}

/** The router's folder for the whole machine: shared evidence, harnesses the person allowed, the weekly job. */
export function machineRouterDir(agentDir: string): string {
	return join(agentDir, META_DIR);
}

export function sharedOutcomesPath(agentDir: string): string {
	return join(machineRouterDir(agentDir), SHARED_OUTCOMES_FILE);
}

// ── Recording ──

/** Whether the verifier ran checks on an arm and every one of them passed. */
export function armVerified(pick: PickResult, armId: string): boolean {
	const checks = pick.checks[armId] ?? [];
	return checks.length > 0 && checks.every((check) => check.passed === true);
}

/**
 * Whether the verifier's proven rule holds for an arm (D-99): every project check and reproducing test that counts ran
 * on it and passed, and there was at least one. A reproducing test the verifier took to be wrong does not count.
 */
export function armProven(pick: PickResult, armId: string): boolean {
	const suspect = new Set(
		(pick.reproducingTests ?? []).filter((test) => test.suspect).map((test) => reproducingTestName(test)),
	);
	return provenBy(
		(pick.checks[armId] ?? []).filter((check) => check.kind !== "reproduce" || !suspect.has(check.name)),
	);
}

/** How many of the verifier's requirements an arm met, and how many there were (round 3). */
export function armRequirements(pick: PickResult, armId: string): { met: number; of: number } {
	const requirements = (pick.checks[armId] ?? []).filter((check) => check.kind === "requirement");
	return { met: requirements.filter((check) => check.passed === true).length, of: requirements.length };
}

/**
 * Whether a line's arm was proven: the verifier's proven rule where the line says it (round 3), else every check on it
 * passed, as lines written before then say. What the router learns from.
 */
export function armProvenIn(outcome: Pick<ArmOutcome, "proven" | "verified">): boolean {
	return outcome.proven ?? outcome.verified;
}

/** Relay's own version, as an arm's record says it: `relay@0.6.121`. */
export function relayVersion(): string {
	return `relay@${VERSION}`;
}

/** One line per arm that left an attempt: what it was, how it ended, whether it was verified and picked. */
export function outcomesOf(
	task: MetaTask,
	profile: TaskProfile,
	attempts: readonly FinishedAttempt[],
	pick: PickResult,
	now: number,
): ArmOutcome[] {
	const at = new Date(now).toISOString();
	return attempts.map(({ arm, ending, costUsd, durationMs, harnessVersion, model }) => {
		const requirements = armRequirements(pick, arm.id);
		// Round 3: the version it ran at, Relay's own for a Relay arm that did not say.
		const version = harnessVersion ?? (arm.harness === "relay" ? relayVersion() : undefined);
		// Amended 29 Oct 2026: an arm that failed (a stuck session among them) is never proven, verified or picked.
		const failed = ending === "failed";
		// Amended 29 Oct 2026: the model that ran, as its session or stream said, in place of "default".
		return outcomeLine(at, task, profile, model ? { ...arm, model } : arm, {
			ending,
			costUsd,
			durationMs,
			...(version ? { version } : {}),
			requirementsMet: requirements.met,
			requirements: requirements.of,
			proven: !failed && armProven(pick, arm.id),
			verified: !failed && armVerified(pick, arm.id),
			picked: !failed && pick.picked === arm.id,
		});
	});
}

function outcomeLine(
	at: string,
	task: MetaTask,
	profile: TaskProfile,
	arm: FinishedAttempt["arm"],
	what: Pick<
		ArmOutcome,
		| "ending"
		| "costUsd"
		| "durationMs"
		| "version"
		| "requirementsMet"
		| "requirements"
		| "proven"
		| "verified"
		| "picked"
	>,
): ArmOutcome {
	return {
		at,
		projectKey: task.projectKey,
		taskId: task.id,
		kind: profile.kind,
		difficulty: profile.difficulty,
		arm: {
			harness: arm.harness,
			model: arm.model,
			strategy: arm.strategy,
			budgetUsd: arm.budgetUsd,
			where: arm.where,
		},
		ending: what.ending,
		verified: what.verified,
		picked: what.picked,
		costUsd: what.costUsd,
		durationMs: what.durationMs,
		armId: arm.id,
		...(what.version ? { version: what.version } : {}),
		...(what.requirements === undefined
			? {}
			: { requirementsMet: what.requirementsMet ?? 0, requirements: what.requirements }),
		...(what.proven === undefined ? {} : { proven: what.proven }),
		// Amended 25 Oct 2026 (round 3): the repository's main language and size, for the router's finer groups.
		...outcomeFeatures(profile),
	};
}

/** Appends lines to a JSONL file, readable by the person alone. One write, so a run's lines stay together. */
function appendLines(file: string, dir: string, lines: readonly object[]): void {
	if (lines.length === 0) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	appendFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`, { mode: 0o600 });
}

/** Written whole through a temporary file, readable by the person alone. */
export function writeJsonFile(file: string, dir: string, value: unknown): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temp, file);
}

export function appendOutcomes(queueDir: string, outcomes: readonly ArmOutcome[]): void {
	appendLines(outcomesPath(queueDir), routerDir(queueDir), outcomes.map(outcomeJson));
}

/**
 * An outcome as its line holds it (amended 29 Oct 2026). An arm with no spend limit (`budgetUsd` infinite, what a task
 * with none gives its arms) has no `budgetUsd` in its line: JSON has no infinity, and wrote it as null.
 */
export function outcomeJson(outcome: ArmOutcome): object {
	if (Number.isFinite(outcome.arm.budgetUsd)) return outcome;
	const { budgetUsd: _unlimited, ...arm } = outcome.arm;
	return { ...outcome, arm };
}

/** The meta-harness's Record part (D-101): every arm's outcome, appended to its repository's store. */
export function createRecordOutcomes(options: { agentDir: string; now?: () => number }): RecordOutcomes {
	return async (task, profile, attempts, pick) => {
		const lines = outcomesOf(task, profile, attempts, pick, options.now?.() ?? Date.now());
		appendOutcomes(repositoryDir(options.agentDir, task.projectKey), lines);
	};
}

// ── Reading ──

/** Why a value is not an `ArmOutcome`, in plain words, or the outcome. */
export function parseArmOutcome(value: unknown): ArmOutcome | string {
	if (!value || typeof value !== "object" || Array.isArray(value)) return "it is not an object";
	const line = value as Record<string, unknown>;
	const text = (name: string) => typeof line[name] === "string" && (line[name] as string).length > 0;
	const amount = (from: Record<string, unknown>, name: string) =>
		typeof from[name] === "number" && Number.isFinite(from[name]) && (from[name] as number) >= 0;
	const oneOf = (from: Record<string, unknown>, name: string, allowed: readonly string[]) =>
		typeof from[name] === "string" && allowed.includes(from[name] as string);
	if (!text("at") || !Number.isFinite(Date.parse(line.at as string))) return "at is not a time";
	if (!text("projectKey")) return "projectKey is missing";
	if (!text("taskId")) return "taskId is missing";
	if (!oneOf(line, "kind", TASK_KINDS)) return `kind is not one of ${TASK_KINDS.join(", ")}`;
	if (!oneOf(line, "difficulty", DIFFICULTIES)) return `difficulty is not one of ${DIFFICULTIES.join(", ")}`;
	const arm = line.arm;
	if (!arm || typeof arm !== "object" || Array.isArray(arm)) return "arm is missing";
	const armLine = arm as Record<string, unknown>;
	if (!isHarnessId(armLine.harness)) {
		return `arm.harness is not one of ${HARNESS_IDS.join(", ")}, or cli: and the name of a harness you declared`;
	}
	if (typeof armLine.model !== "string" || armLine.model === "") return "arm.model is missing";
	if (!oneOf(armLine, "strategy", STRATEGIES)) return `arm.strategy is not one of ${STRATEGIES.join(", ")}`;
	// Amended 29 Oct 2026: no limit is a line without `budgetUsd`; a line written before then says null, read the same.
	const limit = armLine.budgetUsd;
	const unlimited = limit === undefined || limit === null || limit === "unlimited";
	if (!unlimited && !amount(armLine, "budgetUsd")) return "arm.budgetUsd is not an amount";
	if (!oneOf(armLine, "where", ["local", "e2b"])) return "arm.where is not local or e2b";
	if (!oneOf(line, "ending", ENDINGS)) return `ending is not one of ${ENDINGS.join(", ")}`;
	if (typeof line.verified !== "boolean") return "verified is not true or false";
	if (typeof line.picked !== "boolean") return "picked is not true or false";
	if (line.pullRequest !== undefined && !oneOf(line, "pullRequest", PULL_OUTCOMES)) {
		return `pullRequest is not one of ${PULL_OUTCOMES.join(", ")}`;
	}
	if (!amount(line, "costUsd")) return "costUsd is not an amount";
	if (!amount(line, "durationMs")) return "durationMs is not a number of milliseconds";
	if (line.armId !== undefined && !text("armId")) return "armId is empty";
	// Round 3: the harness's version, the requirements met and the proven rule, each optional.
	if (line.version !== undefined && (typeof line.version !== "string" || !/^[^@\s]+@\S+$/u.test(line.version))) {
		return "version is not a harness and its version, such as claude-code@2.1.300";
	}
	const count = (name: string) =>
		typeof line[name] === "number" && Number.isInteger(line[name]) && (line[name] as number) >= 0;
	if (line.requirements !== undefined && !count("requirements")) return "requirements is not a whole number";
	if (line.requirementsMet !== undefined && !count("requirementsMet")) return "requirementsMet is not a whole number";
	if ((line.requirements === undefined) !== (line.requirementsMet === undefined)) {
		return "requirementsMet and requirements go together";
	}
	if (
		typeof line.requirements === "number" &&
		typeof line.requirementsMet === "number" &&
		line.requirementsMet > line.requirements
	) {
		return "requirementsMet is more than requirements";
	}
	if (line.proven !== undefined && typeof line.proven !== "boolean") return "proven is not true or false";
	const features = parseOutcomeFeatures(line);
	if (typeof features === "string") return features;
	return {
		at: line.at as string,
		projectKey: line.projectKey as string,
		taskId: line.taskId as string,
		kind: line.kind as TaskKind,
		difficulty: line.difficulty as TaskDifficulty,
		arm: {
			harness: armLine.harness as HarnessId,
			model: armLine.model as string,
			strategy: armLine.strategy as ArmStrategy,
			budgetUsd: unlimited ? Number.POSITIVE_INFINITY : (limit as number),
			where: armLine.where as "local" | "e2b",
		},
		ending: line.ending as ArmEnding,
		verified: line.verified,
		picked: line.picked,
		...(line.pullRequest !== undefined ? { pullRequest: line.pullRequest as PullRequestOutcome } : {}),
		costUsd: line.costUsd as number,
		durationMs: line.durationMs as number,
		...(line.armId !== undefined ? { armId: line.armId as string } : {}),
		...(line.version !== undefined ? { version: line.version as string } : {}),
		...(line.requirements !== undefined
			? { requirementsMet: line.requirementsMet as number, requirements: line.requirements as number }
			: {}),
		...(line.proven !== undefined ? { proven: line.proven as boolean } : {}),
		...features,
	};
}

export interface ParsedLines {
	outcomes: ArmOutcome[];
	/** "line 3: kind is not one of ...", for each line that is not an outcome. */
	problems: string[];
}

/** Every outcome in JSONL text, and why each other line is not one. Blank lines are passed over. */
export function parseOutcomeLines(text: string): ParsedLines {
	const outcomes: ArmOutcome[] = [];
	const problems: string[] = [];
	text.split("\n").forEach((raw, index) => {
		if (raw.trim() === "") return;
		let value: unknown;
		try {
			value = JSON.parse(raw);
		} catch {
			problems.push(`line ${index + 1}: it is not JSON`);
			return;
		}
		const parsed = parseArmOutcome(value);
		if (typeof parsed === "string") problems.push(`line ${index + 1}: ${parsed}`);
		else outcomes.push(parsed);
	});
	return { outcomes, problems };
}

function readText(file: string): string {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw error;
	}
}

/** The run an outcome belongs to: one task, recorded at one time. */
export function runKey(outcome: Pick<ArmOutcome, "projectKey" | "taskId" | "at">): string {
	return `${outcome.projectKey}\u0000${outcome.taskId}\u0000${outcome.at}`;
}

/**
 * The repository's outcomes, each arm once: a later line for the same arm (a pull request's outcome filled in)
 * takes the earlier one's place. A line that cannot be read is left out.
 */
export function readOutcomes(queueDir: string): ArmOutcome[] {
	return latestPerArm(parseOutcomeLines(readText(outcomesPath(queueDir))).outcomes);
}

function latestPerArm(outcomes: readonly ArmOutcome[]): ArmOutcome[] {
	const byArm = new Map<string, ArmOutcome>();
	outcomes.forEach((outcome, index) => {
		byArm.set(`${runKey(outcome)}\u0000${outcome.armId ?? `#${index}`}`, outcome);
	});
	return [...byArm.values()];
}

// ── Filling in the pull request ──

/**
 * What became of a pull request, once that is final, from the client model's record of it (D-96): closed, reverted,
 * or merged (as Relay left it, or after edits) once its 14 days of watching for a revert are over. Undefined while it is
 * open or still watched.
 */
export function finalPullOutcome(seen: ClientPullOutcome | undefined, now: number): PullRequestOutcome | undefined {
	if (!seen) return undefined;
	if (seen.reverted !== undefined) return "reverted";
	if (seen.outcome === "closed") return "closed";
	if (seen.watchUntil !== undefined && seen.watchUntil > now) return undefined;
	return seen.outcome === "edited" ? "merged-after-edits" : "merged";
}

export interface FilledPull {
	taskId: string;
	number: number;
	outcome: PullRequestOutcome;
}

/**
 * Fills in `pullRequest` on the run that opened each task's pull request (its latest run with a picked arm), once the
 * outcome is final, by appending that run's lines again with it set. A run already filled in is left as it is.
 */
export function fillPullRequestOutcomes(input: {
	queueDir: string;
	tasks: ReadonlyArray<Pick<Task, "id" | "pullRequest">>;
	/** What became of Relay's pull requests here, by number, as the client model records it. */
	pulls: Readonly<Record<string, ClientPullOutcome>>;
	now: number;
}): FilledPull[] {
	const outcomes = readOutcomes(input.queueDir);
	const filled: FilledPull[] = [];
	const lines: ArmOutcome[] = [];
	for (const task of input.tasks) {
		const number = task.pullRequest?.number;
		if (number === undefined) continue;
		const outcome = finalPullOutcome(input.pulls[String(number)], input.now);
		if (!outcome) continue;
		const opened = openedRun(outcomes, task.id);
		if (!opened || opened.every((line) => line.pullRequest === outcome)) continue;
		for (const line of opened) lines.push({ ...line, pullRequest: outcome });
		filled.push({ taskId: task.id, number, outcome });
	}
	appendOutcomes(input.queueDir, lines);
	return filled;
}

/** The run that opened a task's pull request: its latest run with a picked arm, every arm's line. */
export function openedRun(outcomes: readonly ArmOutcome[], taskId: string): ArmOutcome[] | undefined {
	const runs = new Map<string, ArmOutcome[]>();
	for (const line of outcomes) {
		if (line.taskId !== taskId) continue;
		runs.set(runKey(line), [...(runs.get(runKey(line)) ?? []), line]);
	}
	return [...runs.values()]
		.filter((run) => run.some((line) => line.picked))
		.sort((left, right) => (left[0]?.at ?? "").localeCompare(right[0]?.at ?? ""))
		.at(-1);
}

/**
 * The tasks whose pull request the router still waits on (amended 25 Oct 2026): a run of the meta-harness here opened
 * it, and what became of it is not filled in yet.
 */
export function awaitingPullOutcome<T extends Pick<Task, "id" | "pullRequest">>(
	queueDir: string,
	tasks: readonly T[],
): T[] {
	const outcomes = readOutcomes(queueDir);
	return tasks.filter((task) => {
		if (task.pullRequest?.number === undefined) return false;
		const opened = openedRun(outcomes, task.id);
		return opened !== undefined && !opened.some((line) => line.pullRequest !== undefined);
	});
}

/** `fillPullRequestOutcomes` from the client model's own file. Only for a process where the client model is on. */
export function fillFromClientModel(input: {
	agentDir: string;
	projectKey: string;
	queueDir: string;
	tasks: ReadonlyArray<Pick<Task, "id" | "pullRequest">>;
	now: number;
}): FilledPull[] {
	const pulls = readClientModel(input.agentDir, input.now).projects[input.projectKey]?.pulls ?? {};
	return fillPullRequestOutcomes({ queueDir: input.queueDir, tasks: input.tasks, pulls, now: input.now });
}

// ── Shared evidence ──

export function readSharedOutcomes(agentDir: string): ArmOutcome[] {
	return parseOutcomeLines(readText(sharedOutcomesPath(agentDir))).outcomes;
}

function lineHash(outcome: ArmOutcome): string {
	return createHash("sha256")
		.update(canonicalJson(outcomeJson(outcome)))
		.digest("hex");
}

export interface SharedImport {
	added: number;
	/** Lines the machine had already. */
	already: number;
	problems: string[];
}

/** Imports benchmark results: every line that is an `ArmOutcome` and not imported before. Nothing else is kept. */
export function importSharedOutcomes(agentDir: string, text: string): SharedImport {
	const { outcomes, problems } = parseOutcomeLines(text);
	const seen = new Set(readSharedOutcomes(agentDir).map(lineHash));
	const fresh: ArmOutcome[] = [];
	for (const outcome of outcomes) {
		const hash = lineHash(outcome);
		if (seen.has(hash)) continue;
		seen.add(hash);
		fresh.push(outcome);
	}
	appendLines(sharedOutcomesPath(agentDir), machineRouterDir(agentDir), fresh.map(outcomeJson));
	return { added: fresh.length, already: outcomes.length - fresh.length, problems };
}
