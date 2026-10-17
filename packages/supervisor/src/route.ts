/**
 * Routing (D-46): which tier works a task, chosen once from the task's profile and the run's model policy, and the
 * checks on what the Decider answers when it plans a prompt (D-47) or profiles a task. Nothing here calls a model; the
 * runner does, so the engine depends on nothing of the agent's (D-03).
 */

import { createHash } from "node:crypto";

export type WorkerTier = "strong" | "fast";
export type ModelTier = "decider" | WorkerTier;

export const WORKER_TIERS: readonly WorkerTier[] = ["strong", "fast"];
export const MODEL_TIERS: readonly ModelTier[] = ["decider", "strong", "fast"];

export type TaskSize = "S" | "M" | "L";
export type TaskRisk = "low" | "medium" | "high";
/** code: changes behaviour. tests: writes tests. research: finds something out and writes it in a note. */
export type TaskKind = "code" | "tests" | "research";

const SIZES: readonly TaskSize[] = ["S", "M", "L"];
const RISKS: readonly TaskRisk[] = ["low", "medium", "high"];
const KINDS: readonly TaskKind[] = ["code", "tests", "research"];

/** What the Decider says about a task, for the suitability table. */
export interface TaskProfile {
	size: TaskSize;
	risk: TaskRisk;
	kind: TaskKind;
	/** The change spans several files. */
	crossFile: boolean;
	/** The change is in one language. */
	singleLanguage: boolean;
	/** Tests already cover what the task changes. */
	testsExist: boolean;
}

/** One way a suitability row matches. An absent field always holds; a list holds when the profile's value is in it. */
export interface SuitabilityCondition {
	size?: TaskSize[];
	risk?: TaskRisk[];
	kind?: TaskKind[];
	crossFile?: boolean;
	singleLanguage?: boolean;
	testsExist?: boolean;
}

export interface SuitabilityRow {
	id: string;
	/** The row matches when any of these holds. */
	when: SuitabilityCondition[];
	tier: WorkerTier;
	/** The Decider reviews the task when it claims done. */
	reviewAtDone?: boolean;
}

/** The suitability table of docs/plan.md, Feature 1, in the order it is read: the first matching row wins. */
export const DEFAULT_SUITABILITY: readonly SuitabilityRow[] = [
	{ id: "high-risk", when: [{ risk: ["high"] }], tier: "strong", reviewAtDone: true },
	{ id: "tests", when: [{ kind: ["tests"] }], tier: "strong" },
	{ id: "research", when: [{ kind: ["research"] }], tier: "fast" },
	// Before large-or-cross-file, as in docs/plan.md: a small, low-risk change with tests stays fast when it touches
	// several files, which nearly every change does (D-46).
	{
		id: "small-low-risk",
		when: [{ size: ["S", "M"], risk: ["low"], singleLanguage: true, testsExist: true }],
		tier: "fast",
	},
	{ id: "large-or-cross-file", when: [{ size: ["L"] }, { crossFile: true }, { risk: ["medium"] }], tier: "strong" },
];

/** The Decider's share of a run's spend cap (D-46). */
export const DEFAULT_DECIDER_SHARE = 0.15;

/** What a run routes by: the model of every tier, already resolved, and the table. */
export interface ModelPolicy {
	/** `provider/id` per tier. Settings leave a tier unset to use the default model (D-20). */
	tiers: Record<ModelTier, string>;
	suitability: readonly SuitabilityRow[];
	deciderShare: number;
}

/** Rows a route can name besides the table's own. */
export const ROUTE_ROWS = {
	/** No row matched, and the Decider suggested the tier. */
	decider: "decider",
	/** No row matched, and there was no suggestion. */
	default: "default",
	/** The task had no profile, because the Decider was not asked or its answer could not be used. */
	unprofiled: "unprofiled",
} as const;

export interface RouteChoice {
	tier: WorkerTier;
	/** The id of the row that chose the tier, or one of ROUTE_ROWS. */
	row: string;
	reviewAtDone: boolean;
}

/** Where a task runs, fixed before its first attempt and kept for good (D-46). */
export interface TaskRoute extends RouteChoice {
	/** `provider/id` of the worker model. */
	model: string;
	/** `provider/id` of the Decider. */
	decider: string;
	/** The tier the Decider suggested, when it suggested one. */
	suggested?: WorkerTier;
	policyVersion: string;
	routedAt: number;
}

/** Why routing did not ask the Decider about a task, or could not use its answer. */
export type DeciderSkip = "one_model" | "budget" | "failed";

/** A task as the Decider sees it: done-criteria, a profile and a suggested tier. */
export interface TaskAssessment {
	doneCriteria: string[];
	profile: TaskProfile;
	suggestedTier: WorkerTier;
}

/** A task in the Decider's plan (D-47). */
export interface PlannedTask extends TaskAssessment {
	/** Names the task inside the plan, so later tasks can depend on it. */
	key: string;
	title: string;
	brief: string;
	/** The key of the earlier task this one builds on. */
	dependsOn?: string;
	/** The files the Decider expects the task to change or add, relative to the repository root (D-62). */
	files: string[];
	/** The request's numbered parts the task covers, when the request has them (`requestParts`). */
	parts?: number[];
	/**
	 * Set when the plan's check made the task build on an earlier one so their branches merge cleanly (D-62): the files
	 * it shares with that line of tasks, or none when the whole plan was chained.
	 */
	chainedFor?: string[];
}

export const MAX_PLANNED_TASKS = 12;
export const MAX_DONE_CRITERIA = 8;

/**
 * A task carries at most {@link MAX_DONE_CRITERIA} criteria; more are folded into its last one rather than refused.
 * Round 1 of relay-bench: a planner answer with nine criteria for one task was refused twice, and the request ran no
 * task at all, though nothing was wrong with it but the count.
 */
export function foldDoneCriteria(criteria: readonly string[]): string[] {
	if (criteria.length <= MAX_DONE_CRITERIA) return [...criteria];
	return [...criteria.slice(0, MAX_DONE_CRITERIA - 1), criteria.slice(MAX_DONE_CRITERIA - 1).join("; ")];
}
/** Files one planned task may name (D-62). */
export const MAX_PLANNED_FILES = 50;
const MAX_TITLE_CHARS = 120;

export type Checked<T> = { ok: true; value: T } | { ok: false; problems: string[] };

export function chooseTier(
	profile: TaskProfile | undefined,
	suggested: WorkerTier | undefined,
	rows: readonly SuitabilityRow[],
): RouteChoice {
	if (!profile) {
		return { tier: "strong", row: ROUTE_ROWS.unprofiled, reviewAtDone: false };
	}
	const row = rows.find((candidate) => candidate.when.some((condition) => holds(condition, profile)));
	if (row) {
		return { tier: row.tier, row: row.id, reviewAtDone: row.reviewAtDone === true };
	}
	return suggested
		? { tier: suggested, row: ROUTE_ROWS.decider, reviewAtDone: false }
		: { tier: "strong", row: ROUTE_ROWS.default, reviewAtDone: false };
}

/** The first 12 hex digits of the SHA-256 of the policy, so a route says which policy chose it. */
export function policyVersion(policy: ModelPolicy): string {
	const canonical = JSON.stringify({
		tiers: MODEL_TIERS.map((tier) => policy.tiers[tier]),
		suitability: policy.suitability.map((row) => ({
			id: row.id,
			when: row.when.map((condition) => ({
				size: condition.size ?? null,
				risk: condition.risk ?? null,
				kind: condition.kind ?? null,
				crossFile: condition.crossFile ?? null,
				singleLanguage: condition.singleLanguage ?? null,
				testsExist: condition.testsExist ?? null,
			})),
			tier: row.tier,
			reviewAtDone: row.reviewAtDone === true,
		})),
		deciderShare: policy.deciderShare,
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

/** `size M, low risk, code, across files, one language, with tests`. */
export function describeProfile(profile: TaskProfile): string {
	return [
		`size ${profile.size}`,
		`${profile.risk} risk`,
		profile.kind,
		profile.crossFile ? "across files" : "one file",
		profile.singleLanguage ? "one language" : "several languages",
		profile.testsExist ? "with tests" : "no tests yet",
	].join(", ");
}

/** Reads `models.suitability` from settings. Throws with every problem, naming the row. */
export function parseSuitability(value: unknown, where = "models.suitability"): SuitabilityRow[] {
	const problems: string[] = [];
	if (!Array.isArray(value) || value.length === 0) {
		throw new Error(`${where} must be a non-empty list of rows.`);
	}
	const rows: SuitabilityRow[] = [];
	const ids = new Set<string>();
	value.forEach((raw, index) => {
		const at = `${where}[${index}]`;
		if (!isRecord(raw)) {
			problems.push(`${at} must be an object.`);
			return;
		}
		unknownKeys(raw, ["id", "when", "tier", "reviewAtDone"], at, problems);
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (!id) {
			problems.push(`${at}.id must be a non-empty string.`);
		} else if (ids.has(id)) {
			problems.push(`${at}.id "${id}" is used by an earlier row.`);
		}
		ids.add(id);
		if (!WORKER_TIERS.includes(raw.tier as WorkerTier)) {
			problems.push(`${at}.tier must be strong or fast.`);
		}
		if (raw.reviewAtDone !== undefined && typeof raw.reviewAtDone !== "boolean") {
			problems.push(`${at}.reviewAtDone must be true or false.`);
		}
		const conditions = Array.isArray(raw.when) ? raw.when : [raw.when];
		const when: SuitabilityCondition[] = [];
		conditions.forEach((condition, position) => {
			const parsed = parseCondition(condition, Array.isArray(raw.when) ? `${at}.when[${position}]` : `${at}.when`);
			if (parsed.ok) {
				when.push(parsed.value);
			} else {
				problems.push(...parsed.problems);
			}
		});
		if (conditions.length === 0) {
			problems.push(`${at}.when must hold at least one condition.`);
		}
		rows.push({
			id,
			when,
			tier: raw.tier as WorkerTier,
			...(raw.reviewAtDone === true ? { reviewAtDone: true } : {}),
		});
	});
	if (problems.length > 0) {
		throw new Error(problems.join("\n"));
	}
	return rows;
}

/** A line that opens a numbered part: `1. `, `2) `, `## 3. ` or `**4.** `, at the start of the line. */
const PART_LINE = /^(#{1,6}[ \t]+)?(?:\*\*|__)?(\d{1,3})[.)](?=[ \t*_]|$)/u;
const FENCE_LINE = /^[ \t]*(```|~~~)/u;

/**
 * How many top-level numbered parts a request has: lines that start `1. `, `2) ` and so on, numbered on from 1. An
 * indented line, a line in a fenced code block, and a number out of turn (a list nested under a part) are not parts.
 * When some of the numbered lines are Markdown headings, only those are. Fewer than two such lines make no parts: 0.
 */
export function requestParts(request: string): number {
	const lines: { heading: boolean; number: number }[] = [];
	let fence: string | undefined;
	for (const line of request.split(/\r?\n/u)) {
		const opens = FENCE_LINE.exec(line)?.[1];
		if (opens) {
			fence = fence === undefined ? opens : fence === opens ? undefined : fence;
			continue;
		}
		const match = fence === undefined ? PART_LINE.exec(line) : null;
		if (match) {
			lines.push({ heading: match[1] !== undefined, number: Number(match[2]) });
		}
	}
	const headings = lines.some((line) => line.heading);
	let parts = 0;
	for (const line of lines) {
		if ((!headings || line.heading) && line.number === parts + 1) {
			parts++;
		}
	}
	return parts >= 2 ? parts : 0;
}

/**
 * Checks the Decider's plan (D-47): `{"tasks": [...]}` with 1 to 12 tasks, each depending on at most one earlier task.
 * When the request has numbered parts (`requestParts`), each task names the parts it covers, and every part must be
 * covered by some task. Returns every problem, so they can be sent back to the Decider in one go.
 */
export function checkPlan(value: unknown, request: { parts?: number } = {}): Checked<PlannedTask[]> {
	if (!isRecord(value) || !Array.isArray(value.tasks)) {
		return { ok: false, problems: ['The answer must be one JSON object of the form {"tasks": [...]}.'] };
	}
	const problems: string[] = [];
	if (value.tasks.length === 0 || value.tasks.length > MAX_PLANNED_TASKS) {
		problems.push(`"tasks" must hold 1 to ${MAX_PLANNED_TASKS} tasks; it holds ${value.tasks.length}.`);
	}
	const partCount = request.parts ?? 0;
	const covered = new Set<number>();
	const tasks: PlannedTask[] = [];
	const keys = new Set<string>();
	value.tasks.forEach((raw, index) => {
		const at = `tasks[${index}]`;
		if (!isRecord(raw)) {
			problems.push(`${at} must be an object.`);
			return;
		}
		const key = typeof raw.key === "string" ? raw.key.trim() : "";
		if (!key) {
			problems.push(`${at}.key must be a non-empty string.`);
		} else if (keys.has(key)) {
			problems.push(`${at}.key "${key}" is used by an earlier task.`);
		}
		const title = typeof raw.title === "string" ? raw.title.trim() : "";
		if (!title || title.includes("\n") || title.length > MAX_TITLE_CHARS) {
			problems.push(`${at}.title must be one line of 1 to ${MAX_TITLE_CHARS} characters.`);
		}
		const brief = typeof raw.brief === "string" ? raw.brief.trim() : "";
		if (!brief) {
			problems.push(`${at}.brief must be a non-empty string.`);
		}
		let dependsOn: string | undefined;
		if (raw.depends_on !== undefined && raw.depends_on !== null) {
			if (Array.isArray(raw.depends_on)) {
				problems.push(`${at}.depends_on must name one task, not a list: a task starts from one upstream branch.`);
			} else if (typeof raw.depends_on !== "string" || !keys.has(raw.depends_on.trim())) {
				problems.push(`${at}.depends_on must be null or the key of an earlier task.`);
			} else {
				dependsOn = raw.depends_on.trim();
			}
		}
		const files = readFiles(raw.files);
		if (!files) {
			problems.push(
				`${at}.files must list the files the task will change or add, relative to the repository root: 1 to ${MAX_PLANNED_FILES} paths.`,
			);
		}
		const assessment = readAssessment(raw, at, problems);
		if (assessment?.profile.kind === "research" && !/\.md\b/iu.test(brief)) {
			problems.push(
				`${at}.brief is for a research task, so it must name the Markdown file the note goes in: a task that changes no file is not accepted.`,
			);
		}
		const parts = partCount > 0 ? readParts(raw.parts) : [];
		if (!parts) {
			problems.push(
				`${at}.parts must list the numbers of the request's parts the task covers, such as [1, 2]: the request has ${partCount} numbered parts.`,
			);
		}
		for (const part of parts ?? []) {
			covered.add(part);
		}
		keys.add(key);
		if (assessment && files && parts) {
			tasks.push({
				key,
				title,
				brief,
				...(dependsOn ? { dependsOn } : {}),
				files,
				...(parts.length > 0 ? { parts } : {}),
				...assessment,
			});
		}
	});
	const missing = Array.from({ length: partCount }, (_, index) => index + 1).filter((part) => !covered.has(part));
	if (missing.length > 0) {
		problems.push(
			`No task covers ${missing.length === 1 ? "part" : "parts"} ${listNumbers(missing)} of the request. Every numbered part must be in some task's "parts": add ${missing.length === 1 ? "it" : "them"} to the task that does ${missing.length === 1 ? "it" : "them"}, or add a task.`,
		);
	}
	if (problems.length > 0) {
		return { ok: false, problems };
	}
	chainSharedFiles(tasks);
	return { ok: true, value: tasks };
}

/** `parts` as sorted part numbers, or undefined when it is not a list of whole numbers from 1. */
function readParts(value: unknown): number[] | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	const numbers = value.map((item) => (typeof item === "string" && /^\d+$/u.test(item.trim()) ? Number(item) : item));
	if (!numbers.every((item): item is number => Number.isInteger(item) && (item as number) >= 1)) {
		return undefined;
	}
	return [...new Set(numbers)].sort((left, right) => left - right);
}

/** `3`, `2 and 5`, `1, 4 and 6`. */
function listNumbers(numbers: readonly number[]): string {
	return numbers.length <= 1
		? numbers.join("")
		: `${numbers.slice(0, -1).join(", ")} and ${numbers[numbers.length - 1]}`;
}

/** `files` as normalized paths, or undefined when it is not a list of 1 to MAX_PLANNED_FILES paths. */
function readFiles(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PLANNED_FILES) {
		return undefined;
	}
	const files = value.map((item) =>
		typeof item === "string"
			? item
					.trim()
					.replace(/\\/gu, "/")
					.replace(/^(\.\/)+/u, "")
			: "",
	);
	return files.every((file) => file && !file.startsWith("/") && !file.split("/").includes(".."))
		? [...new Set(files)]
		: undefined;
}

/**
 * Tasks that do not build on one another start from the same branch and are merged one by one, so two of them that
 * change the same file conflict when the second is merged (D-62). A task that builds on nothing and shares a file with
 * earlier tasks it does not build on is made to build on the latest of them. When a shared file remains, the whole plan
 * becomes one line, each task building on the one before it, which keeps every dependency the plan named.
 */
function chainSharedFiles(tasks: PlannedTask[]): void {
	const byKey = new Map(tasks.map((task) => [task.key, task]));
	const lineOf = (task: PlannedTask): Set<string> => {
		const line = new Set<string>();
		for (let up = task.dependsOn; up !== undefined && !line.has(up); up = byKey.get(up)?.dependsOn) {
			line.add(up);
		}
		return line;
	};
	const shared = (left: PlannedTask, right: PlannedTask): string[] =>
		left.files.filter((file) => right.files.includes(file));
	const clashes = (task: PlannedTask, index: number): PlannedTask[] => {
		const line = lineOf(task);
		return tasks.slice(0, index).filter((other) => !line.has(other.key) && shared(task, other).length > 0);
	};
	tasks.forEach((task, index) => {
		const clashing = clashes(task, index);
		const latest = clashing.at(-1);
		if (latest && task.dependsOn === undefined) {
			task.dependsOn = latest.key;
			task.chainedFor = [...new Set(clashing.flatMap((other) => shared(task, other)))];
		}
	});
	if (tasks.every((task, index) => clashes(task, index).length === 0)) {
		return;
	}
	tasks.forEach((task, index) => {
		const previous = tasks[index - 1];
		if (previous && task.dependsOn !== previous.key) {
			task.dependsOn = previous.key;
			task.chainedFor = [];
		}
	});
}

/** Checks the Decider's view of one task: `{"done_criteria": [...], "size": ..., ..., "suggested_tier": ...}`. */
export function checkAssessment(value: unknown): Checked<TaskAssessment> {
	if (!isRecord(value)) {
		return { ok: false, problems: ["The answer must be one JSON object."] };
	}
	const problems: string[] = [];
	const assessment = readAssessment(value, "answer", problems);
	return assessment && problems.length === 0 ? { ok: true, value: assessment } : { ok: false, problems };
}

function readAssessment(raw: Record<string, unknown>, at: string, problems: string[]): TaskAssessment | undefined {
	const before = problems.length;
	const criteria = Array.isArray(raw.done_criteria)
		? raw.done_criteria.filter((item): item is string => typeof item === "string").map((item) => item.trim())
		: [];
	if (
		!Array.isArray(raw.done_criteria) ||
		criteria.length !== raw.done_criteria.length ||
		criteria.some((item) => !item) ||
		criteria.length === 0
	) {
		problems.push(`${at}.done_criteria must be a list of one or more non-empty strings.`);
	}
	oneOf(raw.size, SIZES, `${at}.size`, problems);
	oneOf(raw.risk, RISKS, `${at}.risk`, problems);
	oneOf(raw.kind, KINDS, `${at}.kind`, problems);
	oneOf(raw.suggested_tier, WORKER_TIERS, `${at}.suggested_tier`, problems);
	for (const flag of ["cross_file", "single_language", "tests_exist"]) {
		if (typeof raw[flag] !== "boolean") {
			problems.push(`${at}.${flag} must be true or false.`);
		}
	}
	if (problems.length > before) {
		return undefined;
	}
	return {
		doneCriteria: foldDoneCriteria(criteria),
		profile: {
			size: raw.size as TaskSize,
			risk: raw.risk as TaskRisk,
			kind: raw.kind as TaskKind,
			crossFile: raw.cross_file === true,
			singleLanguage: raw.single_language === true,
			testsExist: raw.tests_exist === true,
		},
		suggestedTier: raw.suggested_tier as WorkerTier,
	};
}

function parseCondition(value: unknown, at: string): Checked<SuitabilityCondition> {
	if (!isRecord(value)) {
		return { ok: false, problems: [`${at} must be an object.`] };
	}
	const problems: string[] = [];
	unknownKeys(value, ["size", "risk", "kind", "crossFile", "singleLanguage", "testsExist"], at, problems);
	const condition: SuitabilityCondition = {};
	const size = listOf(value.size, SIZES, `${at}.size`, problems);
	const risk = listOf(value.risk, RISKS, `${at}.risk`, problems);
	const kind = listOf(value.kind, KINDS, `${at}.kind`, problems);
	if (size) condition.size = size;
	if (risk) condition.risk = risk;
	if (kind) condition.kind = kind;
	for (const flag of ["crossFile", "singleLanguage", "testsExist"] as const) {
		const flagValue = value[flag];
		if (flagValue === undefined) continue;
		if (typeof flagValue !== "boolean") {
			problems.push(`${at}.${flag} must be true or false.`);
		} else {
			condition[flag] = flagValue;
		}
	}
	return problems.length > 0 ? { ok: false, problems } : { ok: true, value: condition };
}

function holds(condition: SuitabilityCondition, profile: TaskProfile): boolean {
	return (
		(condition.size === undefined || condition.size.includes(profile.size)) &&
		(condition.risk === undefined || condition.risk.includes(profile.risk)) &&
		(condition.kind === undefined || condition.kind.includes(profile.kind)) &&
		(condition.crossFile === undefined || condition.crossFile === profile.crossFile) &&
		(condition.singleLanguage === undefined || condition.singleLanguage === profile.singleLanguage) &&
		(condition.testsExist === undefined || condition.testsExist === profile.testsExist)
	);
}

function listOf<T extends string>(
	value: unknown,
	allowed: readonly T[],
	at: string,
	problems: string[],
): T[] | undefined {
	if (value === undefined) {
		return undefined;
	}
	const items = Array.isArray(value) ? value : [value];
	if (items.length === 0 || items.some((item) => !allowed.includes(item as T))) {
		problems.push(`${at} must be one or more of ${allowed.join(", ")}.`);
		return undefined;
	}
	return items as T[];
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], at: string, problems: string[]): void {
	if (!allowed.includes(value as T)) {
		problems.push(`${at} must be one of ${allowed.join(", ")}.`);
	}
}

function unknownKeys(value: Record<string, unknown>, known: readonly string[], at: string, problems: string[]): void {
	for (const key of Object.keys(value)) {
		if (!known.includes(key)) {
			problems.push(`${at} has an unknown field "${key}"; known fields are ${known.join(", ")}.`);
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
