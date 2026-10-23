/**
 * THE ADAPTER (D-92): each queue task fitted to this repository and its budget before it starts.
 *
 * Routing (D-46) picks a tier from the task's profile with a fixed table. The adapter then looks at what tasks of the
 * same kind did here, on each tier, and decides four things, once, before the first attempt:
 *
 * - **The tier and model.** A task the table sends to fast moves to strong when tasks like it passed less than
 *   `adapter.lowPassRate` of the time on fast here, unless strong did no better or costs more than the task may spend.
 *   A task the table sends to strong moves to fast only when strong's usual cost here is more than the task may spend
 *   and fast did well enough. A high-risk task, a table a person wrote and a run on one model keep the table's tier.
 * - **A single run or a checked plan.** When tasks like it failed often on its tier here, the worker writes its plan
 *   first and checks it (with the Decider, when the run has one) before it changes a file.
 * - **How deep its sub-agents may go.** Never deeper than the session would go without the adapter (the person's
 *   setting, else relay.arch's default, held to the release's ceiling). One level when tasks like it usually cost
 *   most of what the task may spend.
 * - **Which optional checks run.** The request check (D-75) always runs when the run has it. The Decider's look at
 *   done (D-48) is skipped only for a small, low-risk task of a kind that passed at least `adapter.highPassRate` of
 *   the time on its tier here.
 *
 * The evidence is the self model's measure (D-91), taken from this repository's queue alone and split by the tier each
 * task ran on. Below `selfModel.minSamples` finished tasks there is no rate, and relay.arch's defaults stand. Every
 * choice is recorded on the task with its reason in plain words. The adapter never changes a budget: a task's turns
 * and spend limits, the run's spend cap and the ceilings hold as they did, and it only chooses between the tiers the
 * run already resolved, so it never picks a model the release would not (D-88 then pins what it chose).
 *
 * THE SWITCH: `RELAY_ADAPTER=1` turns it on and `=0` off; unset takes ADAPTER_DEFAULT, which is false. Off, no task is
 * adapted and nothing a person sees changes.
 */

import type {
	AdaptationTierRecord,
	QueueFile,
	Task,
	TaskAdaptation,
	TaskAdapter,
	TaskPlanSize,
	WorkerTier,
} from "@relay/supervisor";
import { relayArch } from "../arch/arch.js";
import type { RelayArch, RelayArchAdapter } from "../arch/schema.js";
import { measureCapabilities, UNPROFILED_KIND } from "../self/self-model.js";
import type { SettingsManager } from "../settings-manager.js";
import { clampSubagentDepth } from "./release-ceilings.js";

/** What the switch is when RELAY_ADAPTER does not say. Off until the founders turn it on. */
export const ADAPTER_DEFAULT = false;

export const ADAPTER_ENV = "RELAY_ADAPTER";

/** Whether queue tasks are adapted: RELAY_ADAPTER, else ADAPTER_DEFAULT. */
export function adapterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[ADAPTER_ENV]?.trim().toLowerCase();
	if (value === "1" || value === "true" || value === "yes" || value === "on") return true;
	if (value === "0" || value === "false" || value === "no" || value === "off") return false;
	return ADAPTER_DEFAULT;
}

/** The adapter's rules, from relay.arch. Every relay.arch this Relay is built with has them. */
export function adapterRules(arch: RelayArch = relayArch()): RelayArchAdapter {
	if (!arch.adapter) throw new Error(`relay.arch version ${arch.version} has no adapter rules`);
	return arch.adapter;
}

/** What the adapter knows about the run it fits tasks for. */
export interface AdapterContext {
	/** Every tier is one model, so there is no tier to choose (D-20, D-63). */
	oneModel: boolean;
	/** `provider/id` of the strong and fast tiers, as the run resolved them. */
	tiers: Record<WorkerTier, string>;
	/** A person wrote their own `models.suitability`: the table is theirs, and its tier stands. */
	ownTable: boolean;
	/** The run has a Decider a task can consult (D-48). */
	decider: boolean;
	/** Whether the run checks a claim of done against the request (D-75). */
	requestCheck: boolean;
	/** The deepest sub-agents a task's session would get without the adapter, and why. */
	depth: SessionDepth;
	/** The spend ceiling per attempt in force now (D-56, D-80), when there is one. */
	ceilingUsd?: () => number | undefined;
	/**
	 * What the person said a task should cost, from what Relay knows about them (D-96), when they said so. The adapter
	 * reads it as one more limit for its choices; it is never a budget, and nothing is held to it.
	 */
	habitUsd?: () => number | undefined;
	/** Where this repository's queue file is, as the record names it. */
	source: string;
	arch?: RelayArch;
	now?: () => number;
}

/** The sub-agent depth a queue task's session gets without the adapter, and where it comes from. */
export interface SessionDepth {
	max: number;
	/** "relay.arch's default", "your settings", "RLM_MAX_DEPTH" or "the release's ceiling". */
	from: string;
}

/**
 * The depth a queue task's session would resolve without the adapter, as `AgentSession` resolves it for a session
 * nobody set one for: the person's setting, else RLM_MAX_DEPTH, else relay.arch's default, held to the release's
 * ceiling (D-80).
 */
export function sessionSubagentDepth(
	settings: Pick<SettingsManager, "getRlmMaxDepth">,
	env: NodeJS.ProcessEnv = process.env,
	arch: RelayArch = relayArch(),
): SessionDepth {
	const setting = settings.getRlmMaxDepth();
	const fromEnv = env.RLM_MAX_DEPTH?.trim() ? Number(env.RLM_MAX_DEPTH) : undefined;
	const raw =
		setting !== undefined && Number.isInteger(setting) && setting >= 0
			? { max: setting, from: "your settings" }
			: fromEnv !== undefined && Number.isInteger(fromEnv) && fromEnv >= 0
				? { max: fromEnv, from: "RLM_MAX_DEPTH" }
				: { max: arch.subAgents.maxDepth, from: "relay.arch's default" };
	const max = clampSubagentDepth(raw.max);
	return max < raw.max ? { max, from: "the release's ceiling" } : raw;
}

/** Fits each task as it starts (D-92). The context is read again for every task, so a ceiling changed mid-run holds. */
export class QueueAdapter implements TaskAdapter {
	constructor(private readonly context: AdapterContext) {}

	async adapt(task: Task, queue: QueueFile): Promise<TaskAdaptation> {
		return adaptTask(task, queue, this.context);
	}
}

/** What tasks of `task`'s kind did on each tier in this repository: the self model's measure, split by tier. */
export function tierRecords(
	task: Task,
	queue: QueueFile,
	options: { source: string; minSamples: number; now: number },
): Partial<Record<WorkerTier, AdaptationTierRecord>> {
	const kind = task.profile?.kind ?? UNPROFILED_KIND;
	const records: Partial<Record<WorkerTier, AdaptationTierRecord>> = {};
	for (const tier of ["strong", "fast"] as const) {
		const tasks = queue.tasks.filter((other) => other.id !== task.id && other.route?.tier === tier);
		const capability = measureCapabilities([{ file: { ...queue, tasks }, source: options.source }], {
			now: options.now,
			home: options.source,
			minSamples: options.minSamples,
		}).find((each) => each.kind === kind);
		records[tier] = {
			sample: capability?.sample ?? 0,
			verified: capability?.verified ?? 0,
			known: capability?.known === true,
			...(capability?.cost ? { middleUsd: capability.cost.middleUsd } : {}),
		};
	}
	return records;
}

/** How the adapter fits `task` (D-92). Pure: everything it reads is passed in. */
export function adaptTask(task: Task, queue: QueueFile, context: AdapterContext): TaskAdaptation {
	const route = task.route;
	if (!route) throw new Error(`${task.id} has no route to adapt`);
	const arch = context.arch ?? relayArch();
	const rules = adapterRules(arch);
	const minSample = arch.selfModel.minSamples;
	const now = (context.now ?? Date.now)();
	const kind = task.profile?.kind ?? UNPROFILED_KIND;
	const tiers = tierRecords(task, queue, { source: context.source, minSamples: minSample, now });
	const ownLimitUsd = lowest(task.budgets.usd, context.ceilingUsd?.());
	const habitUsd = context.habitUsd?.();
	const limitUsd = lowest(ownLimitUsd, habitUsd);
	// D-96: a limit from the person's own words is named as theirs, without the amount, which stays on this machine.
	const fromHabit =
		habitUsd !== undefined && limitUsd === habitUsd && (ownLimitUsd === undefined || habitUsd < ownLimitUsd);
	const limitWords = (): string =>
		fromHabit ? "the budget you usually keep a task to" : `this task's ${usd(limitUsd ?? 0)} limit`;
	const rate = (tier: WorkerTier): number | undefined => {
		const record = tiers[tier];
		return record?.known && record.sample > 0 ? record.verified / record.sample : undefined;
	};
	const cost = (tier: WorkerTier): number | undefined => (tiers[tier]?.known ? tiers[tier]?.middleUsd : undefined);
	const passed = (tier: WorkerTier): string => `${tiers[tier]?.verified ?? 0} of ${tiers[tier]?.sample ?? 0} times`;
	const tooFew = (tier: WorkerTier): string =>
		`too few tasks like this have finished on ${tier} here to judge (${tiers[tier]?.sample ?? 0} of ${minSample})`;

	// ── The tier ──
	let tier: WorkerTier = route.tier;
	let tierWhy: string;
	const table = `the table's choice, ${rowWords(route.row)}`;
	if (context.oneModel) {
		tierWhy = `${tier} tier: every tier is the same model in this run`;
	} else if (context.ownTable) {
		tierWhy = `${tier} tier: your models.suitability chose it`;
	} else if (route.reviewAtDone) {
		tierWhy = `${tier} tier: a high-risk task stays where the table puts it`;
	} else if (route.tier === "fast") {
		const fastRate = rate("fast");
		const strongRate = rate("strong");
		const strongCost = cost("strong");
		if (fastRate !== undefined && fastRate < rules.lowPassRate) {
			if (strongRate !== undefined && strongRate <= fastRate) {
				tierWhy = `fast tier: tasks like this passed ${passed("fast")} on fast here, and no more often on strong (${passed("strong")})`;
			} else if (limitUsd !== undefined && strongCost !== undefined && strongCost > limitUsd) {
				tierWhy = `fast tier: tasks like this passed ${passed("fast")} on fast here, but cost ${usd(strongCost)} on strong, more than ${limitWords()}`;
			} else {
				tier = "strong";
				tierWhy = `strong tier: tasks like this passed ${passed("fast")} on fast here${strongRate !== undefined ? `, and ${passed("strong")} on strong` : ""}`;
			}
		} else {
			tierWhy =
				fastRate !== undefined
					? `fast tier: tasks like this passed ${passed("fast")} on fast here`
					: `fast tier: ${table}; ${tooFew("fast")}`;
		}
	} else {
		const strongCost = cost("strong");
		const fastRate = rate("fast");
		const fastCost = cost("fast");
		if (
			limitUsd !== undefined &&
			strongCost !== undefined &&
			strongCost > limitUsd &&
			fastRate !== undefined &&
			fastRate >= rules.lowPassRate &&
			fastCost !== undefined &&
			fastCost <= limitUsd
		) {
			tier = "fast";
			tierWhy = `fast tier: tasks like this cost ${usd(strongCost)} on strong here, more than ${limitWords()}, and passed ${passed("fast")} on fast for ${usd(fastCost)}`;
		} else {
			tierWhy =
				rate("strong") !== undefined
					? `strong tier: tasks like this passed ${passed("strong")} on strong here`
					: `strong tier: ${table}; ${tooFew("strong")}`;
		}
	}
	const onTier = rate(tier);
	const costOnTier = cost(tier);

	// ── The plan ──
	let plan: TaskPlanSize = rules.plan;
	let planWhy: string;
	const checkedWith = context.decider ? " with the Decider" : " against its done-criteria";
	if (onTier !== undefined && onTier < rules.lowPassRate) {
		plan = "checked";
		planWhy = `checked plan: tasks like this passed ${passed(tier)} on ${tier} here, so the worker plans first and checks the plan${checkedWith} before changing files`;
	} else if (onTier !== undefined) {
		plan = "single";
		planWhy = `single run: tasks like this passed ${passed(tier)} on ${tier} here`;
	} else {
		planWhy = `${plan === "checked" ? "checked plan" : "single run"}: relay.arch's default; ${tooFew(tier)}`;
	}

	// ── Sub-agents ──
	const { max, from } = context.depth;
	let subagentDepth = max;
	let depthWhy = max === 0 ? `no sub-agents: ${from}` : `sub-agents up to ${max} deep: ${from}`;
	if (
		max > 1 &&
		limitUsd !== undefined &&
		costOnTier !== undefined &&
		costOnTier >= rules.tightBudgetShare * limitUsd
	) {
		subagentDepth = 1;
		depthWhy = `sub-agents one level deep: tasks like this cost ${usd(costOnTier)} on ${tier} here, ${costOnTier > limitUsd ? "more than" : "close to"} ${limitWords()}`;
	}

	// ── Optional checks ──
	const requestCheck = context.requestCheck && rules.checks.requestCheck;
	let deciderAtDone: boolean;
	let lookWhy: string;
	const small = task.profile !== undefined && task.profile.risk === "low" && task.profile.size !== "L";
	if (!context.decider) {
		deciderAtDone = false;
		lookWhy = "this run has no Decider to look";
	} else if (route.reviewAtDone) {
		deciderAtDone = true;
		lookWhy = "a high-risk task is always looked at";
	} else if (onTier !== undefined && onTier >= rules.highPassRate && small) {
		deciderAtDone = false;
		lookWhy = `small low-risk tasks like this passed ${passed(tier)} on ${tier} here`;
	} else if (onTier !== undefined) {
		deciderAtDone = true;
		lookWhy = `tasks like this passed ${passed(tier)} on ${tier} here`;
	} else {
		deciderAtDone = rules.checks.deciderAtDone;
		lookWhy = "relay.arch's default";
	}
	const checks = [
		requestCheck ? "the request check" : undefined,
		deciderAtDone ? "the Decider's look at done" : undefined,
	]
		.filter((check): check is string => check !== undefined)
		.join(" and ");
	const checksWhy = `${checks ? `checks: ${checks}` : "checks: no optional checks"}: ${requestCheck ? lookWhy : `${lookWhy}; the request check is off for this run`}`;

	return {
		tier,
		model: tier === route.tier ? route.model : context.tiers[tier],
		...(tier === route.tier ? {} : { table: { tier: route.tier, model: route.model } }),
		plan,
		subagentDepth,
		checks: { requestCheck, deciderAtDone },
		reasons: { tier: tierWhy, plan: planWhy, subagentDepth: depthWhy, checks: checksWhy },
		evidence: {
			kind,
			source: context.source,
			minSample,
			tiers,
			...(limitUsd === undefined ? {} : { limitUsd }),
			...(habitUsd === undefined ? {} : { habitUsd }),
		},
		arch: { version: arch.version, hash: arch.hash },
		adaptedAt: now,
	};
}

/** A routing row in words, for "the table's choice, …". */
function rowWords(row: string): string {
	switch (row) {
		case "high-risk":
			return "high-risk tasks go to strong";
		case "tests":
			return "writing tests goes to strong";
		case "research":
			return "research goes to fast";
		case "small-low-risk":
			return "small low-risk changes with tests go to fast";
		case "large-or-cross-file":
			return "large or cross-file changes go to strong";
		case "decider":
			return "the planner suggested it";
		case "default":
		case "unprofiled":
			return "strong when nothing else says";
		default:
			return `its row ${row}`;
	}
}

function lowest(...values: Array<number | undefined>): number | undefined {
	const set = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
	return set.length > 0 ? Math.min(...set) : undefined;
}

function usd(value: number): string {
	return `$${value.toFixed(2)}`;
}
