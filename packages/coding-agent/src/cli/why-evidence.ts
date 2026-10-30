/**
 * WHAT THE ROUTER HAD TO GO ON, FOR `/why` (T17, match the canvas, 30 Oct 2026). T17's "Why these agents" table says,
 * for each agent on the task, how often it was proven on tasks like this one here, what a proven result used of a
 * 5-hour window, and how long it took:
 *
 *     Why these agents  router · feature · TypeScript · scriptonia · from 14 finished tasks
 *       agent    model          plan           proven    usage per proven    median time    decision
 *       codex    gpt-6.1-sol    ChatGPT Pro    5 of 6    ~11% of 5h          8m             picked  best proven rate
 *
 * Every number comes from records: this repository's `arm-outcomes.jsonl` (the router's own store, D-101) for proven
 * and time, and the board's finished tasks for the share of the 5-hour window (E2's `usage5hPct`; outcome lines carry
 * dollars, not plan %). The group is the router's: the same kind of task, in the same main language when the task's
 * lines say one. The task itself is left out: the table is what the router knew when it chose.
 */

import { sameLanguage } from "../core/meta/router/features.js";
import { armProvenIn } from "../core/meta/router/store.js";
import type { ArmOutcome } from "../core/meta/types.js";
import { armName } from "../core/tasks/from-records.js";
import type { TaskView } from "../core/tasks/view.js";

/** One agent's record on tasks like this one. */
export interface WhyArmEvidence {
	/** As rows name it: "codex", "claude". */
	name: string;
	/** Its runs that Relay proved, and all its runs. */
	proven: number;
	runs: number;
	/** What one proven result used of its plan's 5-hour window, on average. Unset when no run said. */
	usagePerProvenPct?: number;
	/** The middle of its run times. */
	medianMs?: number;
}

export interface WhyEvidence {
	/** The router's group: the kind of task, and the repository's main language when known. */
	kind?: string;
	language?: string;
	/** How many finished tasks the group had. */
	tasks: number;
	arms: WhyArmEvidence[];
	/** What Understand used, when its run recorded it: T17's "understand  claude 1%". */
	understand?: { agent: string; usage5hPct: number };
}

/** An outcome a person's cancel or pause ended: neither a win nor a loss (D-101), so not counted. */
function counted(outcome: ArmOutcome): boolean {
	return outcome.ending !== "cancelled" && outcome.ending !== "paused";
}

function median(values: readonly number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The router's evidence for one task, or undefined when no task like it finished here before. */
export function whyEvidence(input: {
	view: TaskView;
	outcomes: readonly ArmOutcome[];
	/** The board's tasks, for what each agent used of its 5-hour window. */
	views?: readonly TaskView[];
}): WhyEvidence | undefined {
	const { view } = input;
	const own = input.outcomes.filter((outcome) => outcome.taskId === view.id);
	const kind = view.profile?.kind ?? own[0]?.kind;
	const language = own.find((outcome) => outcome.language)?.language;
	const group = input.outcomes.filter(
		(outcome) =>
			outcome.taskId !== view.id &&
			counted(outcome) &&
			(kind === undefined || outcome.kind === kind) &&
			(language === undefined || (outcome.language !== undefined && sameLanguage(outcome.language, language))),
	);
	if (group.length === 0) return undefined;
	const names = [...new Set([...view.arms.map((arm) => arm.name), ...group.map((each) => armName(each.arm.harness))])];
	const others = (input.views ?? []).filter(
		(each) => each.id !== view.id && (kind === undefined || each.profile?.kind === kind),
	);
	const arms: WhyArmEvidence[] = [];
	for (const name of names) {
		const lines = group.filter((outcome) => armName(outcome.arm.harness) === name);
		if (lines.length === 0) continue;
		const proven = lines.filter(armProvenIn).length;
		// The share of a window is on the board's tasks, not on outcome lines: all its use there, over its proven ones.
		const ran = others.flatMap((each) =>
			each.arms.filter((arm) => arm.name === name && arm.ended && arm.usage5hPct !== undefined),
		);
		const provenThere = ran.filter((arm) => arm.ended?.proven === true).length;
		const used = ran.reduce((sum, arm) => sum + (arm.usage5hPct ?? 0), 0);
		const medianMs = median(lines.map((line) => line.durationMs).filter((ms) => ms > 0));
		arms.push({
			name,
			proven,
			runs: lines.length,
			...(provenThere > 0 ? { usagePerProvenPct: used / provenThere } : {}),
			...(medianMs === undefined ? {} : { medianMs }),
		});
	}
	return {
		...(kind ? { kind } : {}),
		...(language ? { language } : {}),
		tasks: new Set(group.map((outcome) => outcome.taskId)).size,
		arms,
	};
}
