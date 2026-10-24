/**
 * Budgets and policies (D-56): ceilings in layers. The organization's, kept on this machine in `policies.json`, sits
 * above each repository's, which a queue keeps in its own file; each task's budgets sit under both. A lower layer may
 * never be above the one over it, so the effective ceiling is the lowest, and each ceiling says which layer set it, so
 * a refusal can say where to raise it.
 *
 * THE RELEASE IS THE TOP LAYER (D-80). Relay's highest limits ship compiled into each signed release
 * (`release-ceilings.ts`) and sit above every other layer by the same arithmetic: the lowest wins, so a team's, an
 * organization's or a repository's setting can only lower them. Two of them have no layer below yet: the wall clock
 * per attempt and the sub-agent depth.
 *
 * THE TEAM IS A THIRD LAYER, ABOVE THE ORGANIZATION, AND IT ONLY RESTRICTS (D-64, C13). A team publishes one policy on
 * relayevals.com and each member's machine pulls it (`core/relay-account/team-policy.ts`) and applies it here. It is
 * the same comparison as the other two — the lowest value wins — which is what makes "restrict-only" a property of the
 * arithmetic rather than a rule somebody has to remember: a team ceiling above this machine's own is simply not the
 * lowest, and changes nothing. The local file stays the floor, which is what the member consented to when they joined,
 * and a machine that has never pulled is held to that file alone.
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
import { cachedTeamPolicy, type TeamCeilings } from "../relay-account/team-policy.js";
import { type ReleaseCeilings, releaseCeilings } from "./release-ceilings.js";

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

/**
 * The three layers, from the top down.
 *
 * `team` IS NEW AND IT ONLY EVER RESTRICTS (D-64, C13). It is the team's
 * published policy, pulled from the server by `core/relay-account/
 * team-policy.ts` and applied above this machine's own file. It can lower a
 * ceiling and narrow autonomy; it can never raise either, because the effective
 * value is the LOWEST across the layers and a team asking for more than
 * `policies.json` allows simply loses the comparison. The local file stays the
 * floor, which is what a member consented to when they joined.
 */
export type PolicyLayer = "release" | "team" | "org" | "repo";

/** The layers autonomy can come from: the release sets no autonomy. */
export type AutonomyLayer = Exclude<PolicyLayer, "release">;

export interface Ceiling<T> {
	value: T;
	from: PolicyLayer;
}

export interface EffectivePolicy {
	maxTurnsPerTask?: Ceiling<number>;
	maxUsdPerTask?: Ceiling<number>;
	/** Wall clock per attempt, in minutes. Only the release sets it today (D-80). */
	maxMinutesPerTask?: Ceiling<number>;
	/** How deep sub-agents may nest. Only the release sets it today (D-80). */
	maxSubagentDepth?: Ceiling<number>;
	maxUsdPerDay?: Ceiling<number>;
	maxUsdPerMonth?: Ceiling<number>;
	/** The repository's own daily ceiling, which its queue's spend alone is held to. */
	repoMaxUsdPerDay?: number;
	/** The organization's daily ceiling, which every queue's spend together is held to. */
	orgMaxUsdPerDay?: number;
	autonomy: { value: AutonomyLevel; from: AutonomyLayer | "default" };
}

type OrgFields = Omit<OrgPolicy, "version" | "updatedAt">;

/** When no layer sets one: verified tasks open pull requests ready for review, and a person merges. */
const DEFAULT_AUTONOMY: AutonomyLevel = "deliver";

/**
 * Each layer's limit as a person reads it. The machine's own layer is "your limit on this computer", not an
 * organization's: a person on their own has no organization (D-81, amended 24 Oct 2026).
 */
const LAYER_LIMITS: Record<PolicyLayer, string> = {
	release: "the Relay release's limit",
	team: "the team's limit",
	org: "your limit on this computer",
	repo: "this repository's limit",
};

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

/**
 * The ceilings in force for a repository: the lowest layer sets each one.
 *
 * `release` is this build's own (D-80) unless a test passes others. Its ceilings are the top layer: nothing below can
 * raise them, and as shipped they change nothing (no spend ceiling, and the 12 hours an attempt always had).
 *
 * `team` IS OPTIONAL AND RESTRICT-ONLY (D-64, C13). Pass the team's pulled
 * policy and every ceiling becomes the lowest of the three; leave it out and
 * nothing about the two-layer behaviour changes. There is no path by which a
 * team raises anything: `lowest` takes the smallest value it is given, so a
 * team ceiling above this machine's own is simply not the smallest.
 */
export function effectivePolicy(
	org: OrgPolicy,
	repo: RepoPolicy | undefined,
	team?: TeamCeilings,
	release: ReleaseCeilings = releaseCeilings(),
): EffectivePolicy {
	const maxTurnsPerTask = lowest(undefined, team?.maxTurnsPerTask, org.maxTurnsPerTask, repo?.maxTurnsPerTask);
	const maxUsdPerTask = lowest(
		release.maxUsdPerTask ?? undefined,
		team?.maxUsdPerTask,
		org.maxUsdPerTask,
		repo?.maxUsdPerTask,
	);
	const maxMinutesPerTask = lowest(release.maxMinutesPerTask, undefined, undefined, undefined);
	const maxSubagentDepth = lowest(release.maxSubagentDepth ?? undefined, undefined, undefined, undefined);
	const maxUsdPerDay = lowest(undefined, team?.maxUsdPerDay, org.maxUsdPerDay, repo?.maxUsdPerDay);
	const maxUsdPerMonth = lowest(undefined, team?.maxUsdPerMonth, org.maxUsdPerMonth, undefined);
	/* THE MACHINE-WIDE DAILY CEILING IS THE LOWER OF TWO, not the org's alone.
	   `orgMaxUsdPerDay` is what `ledger.ts` holds every queue's spend together
	   to, and the team's per-day ceiling has exactly that scope — across every
	   repository — so it belongs in the same number rather than in a fourth one
	   the ledger would have to learn about. */
	const acrossQueues = lowest(undefined, team?.maxUsdPerDay, org.maxUsdPerDay, undefined)?.value;
	return {
		...(maxTurnsPerTask ? { maxTurnsPerTask } : {}),
		...(maxUsdPerTask ? { maxUsdPerTask } : {}),
		...(maxMinutesPerTask ? { maxMinutesPerTask } : {}),
		...(maxSubagentDepth ? { maxSubagentDepth } : {}),
		...(maxUsdPerDay ? { maxUsdPerDay } : {}),
		...(maxUsdPerMonth ? { maxUsdPerMonth } : {}),
		...(repo?.maxUsdPerDay === undefined ? {} : { repoMaxUsdPerDay: repo.maxUsdPerDay }),
		...(acrossQueues === undefined ? {} : { orgMaxUsdPerDay: acrossQueues }),
		autonomy: lowestAutonomy(team?.autonomy, org.autonomy, repo?.autonomy),
	};
}

/**
 * The team's ceilings as this machine last pulled them, or undefined.
 *
 * A FILE READ, NEVER A REQUEST. Every ceiling read is on somebody's path — a
 * `queue add`, a turn, a panel page — so this is the cache and nothing else.
 * `relay` refreshes it at start and hourly, and when a sync reply names a
 * version this machine does not hold.
 */
export function readTeamCeilings(agentDir?: string): TeamCeilings | undefined {
	return cachedTeamPolicy(agentDir ?? getAgentDir())?.ceilings;
}

/** Throws when a repository's ceiling is above this computer's own, naming both. */
export function checkRepoPolicy(org: OrgPolicy, repo: RepoPolicy): void {
	const raise = `Lower it, or raise this computer's with \`${APP_NAME} policy\`.`;
	const pairs = [
		["turn ceiling", org.maxTurnsPerTask, repo.maxTurnsPerTask, (value: number) => `${value} turns`],
		["per-task spend ceiling", org.maxUsdPerTask, repo.maxUsdPerTask, formatUsd],
		["daily spend ceiling", org.maxUsdPerDay, repo.maxUsdPerDay, formatUsd],
	] as const;
	for (const [name, above, below, format] of pairs) {
		if (above !== undefined && below !== undefined && below > above) {
			throw new Error(
				`The repository's ${name} of ${format(below)} is above your limit on this computer of ${format(above)}. ${raise}`,
			);
		}
	}
	if (org.autonomy !== undefined && repo.autonomy !== undefined && rank(repo.autonomy) > rank(org.autonomy)) {
		throw new Error(
			`The repository's autonomy level ${repo.autonomy} is above this computer's ${org.autonomy}. ${raise}`,
		);
	}
}

/** Throws when a task's budget is above a ceiling in force, naming the layer and how to change it. */
export function checkTaskBudgets(policy: EffectivePolicy, budgets: Partial<TaskBudgets>): void {
	const turns = policy.maxTurnsPerTask;
	if (budgets.turns !== undefined && turns && budgets.turns > turns.value) {
		throw new Error(
			`The turn budget ${budgets.turns} is above ${LAYER_LIMITS[turns.from]} of ${turns.value}. Give ${turns.value} or fewer${orRaise(turns.from, "--turns <n>")}`,
		);
	}
	const usd = policy.maxUsdPerTask;
	if (budgets.usd !== undefined && usd && budgets.usd > usd.value) {
		throw new Error(
			`The spend budget of ${formatUsd(budgets.usd)} is above ${LAYER_LIMITS[usd.from]} of ${formatUsd(usd.value)} per task. Give ${formatUsd(usd.value)} or less${orRaise(usd.from, "--usd <amount>")}`,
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

/**
 * The lowest of the layers, and which one set it.
 *
 * TIES GO TO THE LAYER ABOVE, which is why the comparison is strictly `<` and
 * the arguments are in order: raising a ceiling two layers agree on takes the
 * higher layer, so that is the one a refusal should name. The old two-layer
 * `lower` said the same thing about the organization and a repository; a team
 * is simply one layer further up, and the release one above that (D-80).
 */
function lowest(
	release: number | undefined,
	team: number | undefined,
	org: number | undefined,
	repo: number | undefined,
): Ceiling<number> | undefined {
	let best: Ceiling<number> | undefined;
	for (const [from, value] of [
		["release", release],
		["team", team],
		["org", org],
		["repo", repo],
	] as const) {
		if (value === undefined) continue;
		if (best === undefined || value < best.value) best = { value, from };
	}
	return best;
}

function lowestAutonomy(
	team: AutonomyLevel | undefined,
	org: AutonomyLevel | undefined,
	repo: AutonomyLevel | undefined,
): EffectivePolicy["autonomy"] {
	let best: { value: AutonomyLevel; from: AutonomyLayer } | undefined;
	for (const [from, value] of [
		["team", team],
		["org", org],
		["repo", repo],
	] as const) {
		if (value === undefined) continue;
		if (best === undefined || rank(value) < rank(best.value)) best = { value, from };
	}
	return best ?? { value: DEFAULT_AUTONOMY, from: "default" };
}

function isAutonomyLevel(value: unknown): value is AutonomyLevel {
	return AUTONOMY_LEVELS.some((level) => level === value);
}

function rank(level: AutonomyLevel): number {
	return AUTONOMY_LEVELS.indexOf(level);
}

/**
 * How to raise the ceiling that refused this, by the layer that set it.
 *
 * A TEAM CEILING IS NOT RAISED ON THIS MACHINE, and saying `relay policy` would
 * send a member to a file that would change nothing — the team layer is applied
 * above it and would still be the lowest. So that case names the person who can
 * change it instead of a command that cannot.
 */
function orRaise(layer: PolicyLayer, flag: string): string {
	return layer === "release"
		? ": it is the highest this version of Relay allows, and no setting on this machine or the team's raises it."
		: `, or ${howToRaise(layer, flag)}`;
}

function howToRaise(layer: AutonomyLayer, flag: string): string {
	return layer === "team"
		? "ask an admin of your team to change it on relayevals.com. A team ceiling is applied above this machine's own and cannot be raised here."
		: `raise the limit with \`${layer === "org" ? `${APP_NAME} policy` : `${APP_NAME} queue policy`} ${flag}\`${layer === "org" ? ", or the spending limit in /settings" : ""}.`;
}
