/**
 * Budgets and policies (D-56): ceilings in layers. The organization's, kept on this machine in `policies.json` until a
 * hosted control plane holds it, sits above each repository's, which a queue keeps in its own file; each task's budgets
 * sit under both. A lower layer may never be above the one over it, so the effective ceiling is the lower of the two,
 * and each ceiling says which layer set it, so a refusal can say where to raise it.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	AUTONOMY_LEVELS,
	type AutonomyLevel,
	ENFORCED_AUTONOMY,
	formatUsd,
	type RepoPolicy,
	type TaskBudgets,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../../config.js";

const POLICY_FILE = "policies.json";

export interface OrgPolicy {
	version: 1;
	/** Assistant turns per attempt. */
	maxTurnsPerTask?: number;
	/** Model spend per attempt, in US dollars. */
	maxUsdPerTask?: number;
	/** Model spend across every queue on this machine in one UTC day. */
	maxUsdPerDay?: number;
	/** Model spend across every queue on this machine in one UTC month. */
	maxUsdPerMonth?: number;
	autonomy?: AutonomyLevel;
	/** Days a queue keeps finished runs, reports and task sessions. */
	retentionDays?: number;
	/**
	 * Runs the standing learning ablation (TEAM-15, DASHBOARD §6): every task a run claims is put in one of the three
	 * learning arms — off, on, frozen — deterministically from its id, so the value of continual learning can be
	 * measured on this machine's own task stream instead of asserted. Off unless it is set here, and then every task
	 * runs with learning on, as it always has. Turning it on splits the stream: a third of the tasks then run with no
	 * learning at all, and a third with learning held still.
	 */
	learningAblation?: boolean;
	updatedAt?: number;
}

export type PolicyLayer = "org" | "repo";

export interface Ceiling<T> {
	value: T;
	from: PolicyLayer;
}

export interface EffectivePolicy {
	maxTurnsPerTask?: Ceiling<number>;
	maxUsdPerTask?: Ceiling<number>;
	maxUsdPerDay?: Ceiling<number>;
	maxUsdPerMonth?: Ceiling<number>;
	/** The repository's own daily ceiling, which its queue's spend alone is held to. */
	repoMaxUsdPerDay?: number;
	/** The organization's daily ceiling, which every queue's spend together is held to. */
	orgMaxUsdPerDay?: number;
	autonomy: { value: AutonomyLevel; from: PolicyLayer | "default" };
}

type OrgFields = Omit<OrgPolicy, "version" | "updatedAt">;

/** When no layer sets one: verified tasks open pull requests ready for review, and a person merges. */
const DEFAULT_AUTONOMY: AutonomyLevel = "deliver";

const LAYER_NAMES: Record<PolicyLayer, string> = { org: "organization", repo: "repository" };

export function orgPolicyPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, POLICY_FILE);
}

/** The organization's policy, or one with no ceilings when there is no file. Throws on a file that cannot be used. */
export async function readOrgPolicy(agentDir?: string): Promise<OrgPolicy> {
	const path = orgPolicyPath(agentDir);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return { version: 1 };
		}
		throw error;
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new Error(`${path} is not valid JSON. Fix it, or set the policy again with \`${APP_NAME} policy\`.`);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${path} does not hold a policy. Set the policy again with \`${APP_NAME} policy\`.`);
	}
	const record = value as Record<string, unknown>;
	if (record.version !== 1) {
		throw new Error(
			`${path} has a policy version this ${APP_NAME} cannot read. Update ${APP_NAME}, or set it again.`,
		);
	}
	try {
		const fields = checkOrgFields(record);
		const updatedAt = record.updatedAt;
		return {
			version: 1,
			...fields,
			...(typeof updatedAt === "number" && Number.isFinite(updatedAt) ? { updatedAt } : {}),
		};
	} catch (error) {
		throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Replaces the organization's policy with `policy`: fields left out have no ceiling. Refuses autonomy levels the engine
 * does not enforce. Written atomically.
 */
export async function writeOrgPolicy(
	policy: Omit<OrgPolicy, "version" | "updatedAt">,
	agentDir?: string,
	now = Date.now(),
): Promise<OrgPolicy> {
	const fields = checkOrgFields(policy);
	if (fields.autonomy !== undefined) {
		checkAutonomyEnforced(fields.autonomy);
	}
	const saved: OrgPolicy = { version: 1, ...fields, updatedAt: now };
	const path = orgPolicyPath(agentDir);
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, `${JSON.stringify(saved, null, "\t")}\n`);
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
	return saved;
}

/**
 * Sets the per-task and daily spend ceilings and keeps every other field, as `relay policy --usd <n> --day-usd <n>`
 * does. First-run setup's one spend-cap question writes through here (PLAN F1), so its answer lands in the same file
 * and format every queue already reads. Refuses a file it cannot read rather than writing over it.
 */
export async function writeSpendCeilings(
	ceilings: Required<Pick<OrgPolicy, "maxUsdPerTask" | "maxUsdPerDay">>,
	agentDir?: string,
	now = Date.now(),
): Promise<OrgPolicy> {
	// Only the ceilings are carried over; the version and the old time are the writer's to set.
	const { version: _version, updatedAt: _updatedAt, ...current } = await readOrgPolicy(agentDir);
	return writeOrgPolicy({ ...current, ...ceilings }, agentDir, now);
}

/** The ceilings in force for a repository: the lower of the two layers for each, and the lower autonomy level. */
export function effectivePolicy(org: OrgPolicy, repo: RepoPolicy | undefined): EffectivePolicy {
	const maxTurnsPerTask = lower(org.maxTurnsPerTask, repo?.maxTurnsPerTask);
	const maxUsdPerTask = lower(org.maxUsdPerTask, repo?.maxUsdPerTask);
	const maxUsdPerDay = lower(org.maxUsdPerDay, repo?.maxUsdPerDay);
	const maxUsdPerMonth = lower(org.maxUsdPerMonth, undefined);
	return {
		...(maxTurnsPerTask ? { maxTurnsPerTask } : {}),
		...(maxUsdPerTask ? { maxUsdPerTask } : {}),
		...(maxUsdPerDay ? { maxUsdPerDay } : {}),
		...(maxUsdPerMonth ? { maxUsdPerMonth } : {}),
		...(repo?.maxUsdPerDay === undefined ? {} : { repoMaxUsdPerDay: repo.maxUsdPerDay }),
		...(org.maxUsdPerDay === undefined ? {} : { orgMaxUsdPerDay: org.maxUsdPerDay }),
		autonomy: lowerAutonomy(org.autonomy, repo?.autonomy),
	};
}

/** Throws when a repository's ceiling is above the organization's, naming both. */
export function checkRepoPolicy(org: OrgPolicy, repo: RepoPolicy): void {
	const raise = `Lower it, or raise the organization's with \`${APP_NAME} policy\`.`;
	const pairs = [
		["turn ceiling", org.maxTurnsPerTask, repo.maxTurnsPerTask, (value: number) => `${value} turns`],
		["per-task spend ceiling", org.maxUsdPerTask, repo.maxUsdPerTask, formatUsd],
		["daily spend ceiling", org.maxUsdPerDay, repo.maxUsdPerDay, formatUsd],
	] as const;
	for (const [name, above, below, format] of pairs) {
		if (above !== undefined && below !== undefined && below > above) {
			throw new Error(
				`The repository's ${name} of ${format(below)} is above the organization's ceiling of ${format(above)}. ${raise}`,
			);
		}
	}
	if (org.autonomy !== undefined && repo.autonomy !== undefined && rank(repo.autonomy) > rank(org.autonomy)) {
		throw new Error(
			`The repository's autonomy level ${repo.autonomy} is above the organization's ${org.autonomy}. ${raise}`,
		);
	}
}

/** Throws when a task's budget is above a ceiling in force, naming the layer and how to change it. */
export function checkTaskBudgets(policy: EffectivePolicy, budgets: Partial<TaskBudgets>): void {
	const turns = policy.maxTurnsPerTask;
	if (budgets.turns !== undefined && turns && budgets.turns > turns.value) {
		throw new Error(
			`The turn budget ${budgets.turns} is above the ${LAYER_NAMES[turns.from]} ceiling of ${turns.value}. Give ${turns.value} or fewer, or raise the ceiling with \`${raiseCommand(turns.from)} --turns <n>\` or in the panel's Budgets & Policies.`,
		);
	}
	const usd = policy.maxUsdPerTask;
	if (budgets.usd !== undefined && usd && budgets.usd > usd.value) {
		throw new Error(
			`The spend budget of ${formatUsd(budgets.usd)} is above the ${LAYER_NAMES[usd.from]} ceiling of ${formatUsd(usd.value)} per task. Give ${formatUsd(usd.value)} or less, or raise the ceiling with \`${raiseCommand(usd.from)} --usd <amount>\` or in the panel's Budgets & Policies.`,
		);
	}
}

/** The budgets held to the ceilings in force. A task without a spend budget takes the per-task spend ceiling. */
export function clampBudgets(policy: EffectivePolicy, budgets: TaskBudgets): TaskBudgets {
	const turns = policy.maxTurnsPerTask ? Math.min(budgets.turns, policy.maxTurnsPerTask.value) : budgets.turns;
	const ceiling = policy.maxUsdPerTask?.value;
	const usd = ceiling === undefined ? budgets.usd : Math.min(budgets.usd ?? ceiling, ceiling);
	return { turns, ...(usd === undefined ? {} : { usd }) };
}

/** Throws for an autonomy level the engine does not enforce yet, so no policy promises what a run will not do. */
export function checkAutonomyEnforced(level: AutonomyLevel): void {
	if (!ENFORCED_AUTONOMY.includes(level)) {
		throw new Error(
			`The ${level} autonomy level is not enforced yet. Choose ${ENFORCED_AUTONOMY.join(" or ")}: propose opens draft pull requests, deliver opens ones ready for review.`,
		);
	}
}

function checkOrgFields(record: Readonly<Record<string, unknown>>): OrgFields {
	const wholeNumber = (key: string, name: string): number | undefined => {
		const field = record[key];
		if (field === undefined) {
			return undefined;
		}
		if (typeof field !== "number" || !Number.isInteger(field) || field < 1) {
			throw new Error(`The ${name} must be a positive whole number.`);
		}
		return field;
	};
	const dollars = (key: string, name: string): number | undefined => {
		const field = record[key];
		if (field === undefined) {
			return undefined;
		}
		if (typeof field !== "number" || !Number.isFinite(field) || field <= 0) {
			throw new Error(`The ${name} must be a positive number of US dollars.`);
		}
		return field;
	};
	const maxTurnsPerTask = wholeNumber("maxTurnsPerTask", "turn ceiling");
	const maxUsdPerTask = dollars("maxUsdPerTask", "per-task spend ceiling");
	const maxUsdPerDay = dollars("maxUsdPerDay", "daily spend ceiling");
	const maxUsdPerMonth = dollars("maxUsdPerMonth", "monthly spend ceiling");
	const retentionDays = wholeNumber("retentionDays", "retention in days");
	const autonomy = record.autonomy;
	if (autonomy !== undefined && !isAutonomyLevel(autonomy)) {
		throw new Error(`Autonomy must be one of ${AUTONOMY_LEVELS.join(", ")}.`);
	}
	const learningAblation = record.learningAblation;
	if (learningAblation !== undefined && typeof learningAblation !== "boolean") {
		throw new Error("The learning ablation is on or off: give true or false.");
	}
	return {
		...(maxTurnsPerTask === undefined ? {} : { maxTurnsPerTask }),
		...(maxUsdPerTask === undefined ? {} : { maxUsdPerTask }),
		...(maxUsdPerDay === undefined ? {} : { maxUsdPerDay }),
		...(maxUsdPerMonth === undefined ? {} : { maxUsdPerMonth }),
		...(autonomy === undefined ? {} : { autonomy }),
		...(retentionDays === undefined ? {} : { retentionDays }),
		...(learningAblation === undefined ? {} : { learningAblation }),
	};
}

/** The lower of the two; the organization's when they are equal, since raising it takes that layer too. */
function lower(org: number | undefined, repo: number | undefined): Ceiling<number> | undefined {
	if (repo !== undefined && (org === undefined || repo < org)) {
		return { value: repo, from: "repo" };
	}
	return org === undefined ? undefined : { value: org, from: "org" };
}

function lowerAutonomy(org: AutonomyLevel | undefined, repo: AutonomyLevel | undefined): EffectivePolicy["autonomy"] {
	if (repo !== undefined && (org === undefined || rank(repo) < rank(org))) {
		return { value: repo, from: "repo" };
	}
	return org === undefined ? { value: DEFAULT_AUTONOMY, from: "default" } : { value: org, from: "org" };
}

function isAutonomyLevel(value: unknown): value is AutonomyLevel {
	return AUTONOMY_LEVELS.some((level) => level === value);
}

function rank(level: AutonomyLevel): number {
	return AUTONOMY_LEVELS.indexOf(level);
}

function raiseCommand(layer: PolicyLayer): string {
	return layer === "org" ? `${APP_NAME} policy` : `${APP_NAME} queue policy`;
}
