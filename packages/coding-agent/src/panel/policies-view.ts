/**
 * Budgets and policies (D-56): the machine's ceilings (the org layer until a hosted control plane exists), each
 * repository's ceilings under them, and each task's budgets under those. A lower layer never exceeds the one above:
 * `relay queue add`, `plan`, `retry` and `budget` refuse a budget over the ceiling, and a run stops starting tasks once a
 * daily or monthly ceiling is reached.
 */

import {
	AUTONOMY_LEVELS,
	type AutonomyLevel,
	ENFORCED_AUTONOMY,
	loadBlueprintWithWarnings,
	type RepoPolicy,
	type Task,
} from "@relay/supervisor";
import { spendBetween } from "../core/queue/ledger.js";
import {
	type Ceiling,
	checkAutonomyEnforced,
	checkRepoPolicy,
	effectivePolicy,
	type OrgPolicy,
	orgPolicyPath,
	readOrgPolicy,
	readTeamCeilings,
	writeOrgPolicy,
} from "../core/queue/policy.js";
import type { CeilingView, PanelPolicies } from "./api-types.js";
import { parkedRate } from "./indicators.js";
import type { PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const AUTONOMY_WORDS: Record<AutonomyLevel, string> = {
	observe: "Reads, runs tests and proposes a plan, with no edits.",
	propose: "Edits in a worktree and opens a draft pull request.",
	deliver: "Edits and opens a ready pull request. A person merges.",
	merge: "Merges its own pull request when checks pass and the scope policy holds.",
};

export async function readPolicies(state: PanelState, agentDir: string, now = Date.now()): Promise<PanelPolicies> {
	const org = await readOrgPolicy(agentDir);
	// D-64, C13: above both, and restrict-only.
	const team = readTeamCeilings(agentDir);
	const today = Math.floor(now / DAY_MS) * DAY_MS;
	const month = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1);
	const repos: PanelPolicies["repos"] = [];
	const scope: PanelPolicies["scope"] = [];
	const everyTask: Task[] = [];
	for (const queue of await state.queues()) {
		const file = await state.readQueueFile(queue.key);
		if (!file) continue;
		everyTask.push(...file.tasks);
		const effective = effectivePolicy(org, file.policy, team);
		repos.push({
			key: queue.key,
			name: queue.name,
			policy: { ...file.policy },
			effective: {
				turns: ceilingView(
					org.maxTurnsPerTask,
					file.policy?.maxTurnsPerTask,
					effective.maxTurnsPerTask,
					team?.maxTurnsPerTask,
				),
				usdPerTask: ceilingView(
					org.maxUsdPerTask,
					file.policy?.maxUsdPerTask,
					effective.maxUsdPerTask,
					team?.maxUsdPerTask,
				),
				usdPerDay: ceilingView(
					org.maxUsdPerDay,
					file.policy?.maxUsdPerDay,
					effective.maxUsdPerDay,
					team?.maxUsdPerDay,
				),
				autonomy: effective.autonomy,
			},
			...(file.quarantined ? { quarantined: { ...file.quarantined } } : {}),
			// Principle 5: the counter-indicator beside the repository's autonomy.
			parkedRate: parkedRate(file.tasks, now),
		});
		scope.push(...(await scopeOf(queue.key, queue.name, file.repo.path)));
	}
	return {
		org: {
			...(org.maxTurnsPerTask === undefined ? {} : { maxTurnsPerTask: org.maxTurnsPerTask }),
			...(org.maxUsdPerTask === undefined ? {} : { maxUsdPerTask: org.maxUsdPerTask }),
			...(org.maxUsdPerDay === undefined ? {} : { maxUsdPerDay: org.maxUsdPerDay }),
			...(org.maxUsdPerMonth === undefined ? {} : { maxUsdPerMonth: org.maxUsdPerMonth }),
			...(org.autonomy === undefined ? {} : { autonomy: org.autonomy }),
			...(org.retentionDays === undefined ? {} : { retentionDays: org.retentionDays }),
			...(org.updatedAt === undefined ? {} : { updatedAt: org.updatedAt }),
		},
		path: orgPolicyPath(agentDir),
		repos,
		spend: {
			todayUsd: await spendBetween({ home: state.home, fromMs: today, toMs: now + 1 }),
			monthUsd: await spendBetween({ home: state.home, fromMs: month, toMs: now + 1 }),
		},
		autonomyLevels: AUTONOMY_LEVELS.map((level) => ({
			level,
			does: AUTONOMY_WORDS[level],
			enforced: ENFORCED_AUTONOMY.includes(level),
		})),
		scope,
		parkedRate: parkedRate(everyTask, now),
	};
}

/**
 * A repository's scope from its blueprint, with the warning about fields the reader passed over, or the reason it
 * refused the file (D-64). A refused blueprint stops the queue, so the page says so rather than leaving the row out.
 */
async function scopeOf(key: string, name: string, repoPath: string): Promise<PanelPolicies["scope"]> {
	try {
		const parsed = await loadBlueprintWithWarnings(repoPath);
		if (!parsed) return [];
		const { allow, deny } = parsed.blueprint.scope;
		return [{ key, name, allow, deny, ...(parsed.warnings[0] ? { warning: parsed.warnings[0] } : {}) }];
	} catch (error) {
		return [{ key, name, allow: [], deny: [], error: error instanceof Error ? error.message : String(error) }];
	}
}

/** Replaces the org layer. Values left out are cleared. */
export async function saveOrgPolicy(agentDir: string, body: Record<string, unknown>): Promise<OrgPolicy> {
	const autonomy = autonomyOf(body.autonomy);
	if (autonomy) checkAutonomyEnforced(autonomy);
	return writeOrgPolicy(
		{
			...numberField(body, "maxTurnsPerTask"),
			...numberField(body, "maxUsdPerTask"),
			...numberField(body, "maxUsdPerDay"),
			...numberField(body, "maxUsdPerMonth"),
			...numberField(body, "retentionDays"),
			...(autonomy ? { autonomy } : {}),
		},
		agentDir,
	);
}

/** A repository's layer, checked against the org layer. Values left out are cleared. */
export async function repoPolicyFrom(agentDir: string, body: Record<string, unknown>): Promise<RepoPolicy> {
	const autonomy = autonomyOf(body.autonomy);
	if (autonomy) checkAutonomyEnforced(autonomy);
	const policy: RepoPolicy = {
		...numberField(body, "maxTurnsPerTask"),
		...numberField(body, "maxUsdPerTask"),
		...numberField(body, "maxUsdPerDay"),
		...(autonomy ? { autonomy } : {}),
	};
	checkRepoPolicy(await readOrgPolicy(agentDir), policy);
	return policy;
}

function ceilingView(
	org: number | undefined,
	repo: number | undefined,
	effective: Ceiling<number> | undefined,
	team?: number,
): CeilingView<number> {
	return {
		...(org === undefined ? {} : { org }),
		...(repo === undefined ? {} : { repo }),
		...(team === undefined ? {} : { team }),
		...(effective ? { effective: effective.value, from: effective.from } : {}),
	};
}

function autonomyOf(value: unknown): AutonomyLevel | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string" || !AUTONOMY_LEVELS.includes(value as AutonomyLevel)) {
		throw new Error(`Autonomy is one of ${AUTONOMY_LEVELS.join(", ")}.`);
	}
	return value as AutonomyLevel;
}

function numberField<K extends string>(body: Record<string, unknown>, key: K): Partial<Record<K, number>> {
	const value = body[key];
	if (value === undefined || value === null || value === "") return {};
	const number = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(number) || number <= 0) {
		throw new Error(`${key} must be a positive number, or empty for no ceiling.`);
	}
	return { [key]: number } as Partial<Record<K, number>>;
}
