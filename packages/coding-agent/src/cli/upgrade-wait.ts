/**
 * `relay upgrade` at a terminal (RT03; 30 Oct 2026): pick a plan, open checkout, wait for the plan to change, and say
 * what changed.
 *
 *     ❯ 1. Pro · $12/month billed yearly ($144)   any number of repositories · unattended runs · ...
 *       2. Pro · $15 month to month
 *       3. Team · from $20/seat                   2 seats or more · your own runners · ...
 *       4. Not now
 *
 *     ● Opening checkout in your browser · relay never sees your card
 *       https://relayevals.com/upgrade?plan=pro&interval=year   didn't open? copy this link
 *       ⠼ Waiting for checkout… · 48s · esc cancel
 *
 *     ✓ Pro is on · $144 billed yearly · manage it in relay plans
 *         queue              1 repository at a time → any number
 *         unattended runs    — → ✓ runs keep going after the terminal closes
 *         ...
 *
 * NOTHING IS BOUGHT HERE. The page states the price, Polar takes the card, and an account that never had the trial gets
 * the trial instead of a charge. This only waits: it asks relayevals.com for the plan again every few seconds, the same
 * GET `relay plan --refresh` sends, until the answer is a different plan, the person presses Esc, or fifteen minutes
 * pass. Leaving early loses nothing, because `markPlanChanging` already makes every Relay process on the machine ask
 * again for the next two hours.
 *
 * The prices in the picker are Relay's own (`plan-catalogue.ts`), the only dollars a plan shows.
 */

import { resolveMotionMode, runningGlyph } from "@relay/tui";
import { APP_NAME } from "../config.js";
import { PLAN_LABELS, type PlanState, type RelayPlan } from "../core/relay-account/plan.js";
import {
	dollars,
	minutesAsHours,
	minutesWords,
	planOffer,
	resetsOn,
	TRIAL_DAYS,
	yearAsMonth,
} from "../core/relay-account/plan-catalogue.js";
import type { TerminalKeys } from "./relay-sign-in-terminal.js";
import type { TerminalChoice } from "./terminal-choice.js";

export interface UpgradePick {
	what: "pro" | "team";
	interval: "month" | "year";
}

/** The picker's choices, in order, and what each one asks for; the last is "Not now". */
export function upgradeChoices(): { choices: TerminalChoice[]; picks: (UpgradePick | undefined)[] } {
	const pro = planOffer("pro");
	const team = planOffer("team");
	const proMonth = yearAsMonth(pro);
	const teamMonth = yearAsMonth(team);
	const proWhat = `any number of repositories · unattended runs · a model per task · ${minutesAsHours(pro.sandboxMinutes)} of sandbox checks`;
	return {
		choices: [
			{
				label: `Pro · ${dollars(proMonth ?? 0)}/month billed yearly (${dollars(pro.yearMinor ?? 0)})`,
				detail: proWhat,
			},
			{ label: `Pro · ${dollars(pro.monthMinor ?? 0)} month to month` },
			{
				label: `Team · from ${dollars(teamMonth ?? 0)}/seat`,
				detail: `${team.minSeats ?? 2} seats or more · ${minutesAsHours(team.sandboxMinutes)}/seat of sandbox checks, pooled · your own runners`,
			},
			{ label: "Not now" },
		],
		picks: [
			{ what: "pro", interval: "year" },
			{ what: "pro", interval: "month" },
			{ what: "team", interval: "year" },
			undefined,
		],
	};
}

/** The quiet line under the picker. */
export const UPGRADE_PICKER_HINT = `enter choose · esc close · no trial yet? ${TRIAL_DAYS} days of Pro first, no card`;

/** What the wait reaches outside itself, so a test can stand in for each. */
export interface UpgradeWaitPorts {
	/** Asks relayevals.com for the plan; `refresh` always, so the hour-old answer is never the one read. */
	plan: (options: { refresh: boolean }) => Promise<PlanState>;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	now: () => number;
	write: (text: string) => void;
	keys: TerminalKeys;
	env?: NodeJS.ProcessEnv;
	/** How often to ask: every 5 s. */
	pollMs?: number;
	/** How long to wait at most: 15 min. */
	timeoutMs?: number;
}

export type UpgradeWaitOutcome =
	| { kind: "changed"; state: PlanState; waitedMs: number }
	| { kind: "cancelled"; waitedMs: number }
	| { kind: "timeout"; waitedMs: number };

const TICK_MS = 100;
const STOP_KEYS = new Set(["\u001b", "q", "Q", "\u0003"]);
const CLEAR_LINE = "\r\u001b[2K";

/** Whether the plan the server answers is a different one: another plan, or the same plan from somewhere new. */
export function planChanged(before: RelayPlan, after: RelayPlan): boolean {
	return before.plan !== after.plan || before.source !== after.source;
}

/**
 * Waits for the plan to change, drawing one live line: "⠼ Waiting for checkout… · 48s · esc cancel". The spinner turns
 * at 10 frames a second under full motion and is a still ● otherwise; the seconds tick either way.
 */
export async function waitForPlanChange(before: RelayPlan, ports: UpgradeWaitPorts): Promise<UpgradeWaitOutcome> {
	const pollMs = ports.pollMs ?? 5_000;
	const timeoutMs = ports.timeoutMs ?? 15 * 60_000;
	const mode = resolveMotionMode({ env: ports.env ?? process.env }).mode;
	const started = ports.now();
	const stop = new AbortController();
	let cancelled = false;
	const unlisten = ports.keys.listen((key) => {
		if (STOP_KEYS.has(key)) {
			cancelled = true;
			stop.abort();
		}
	});
	let tick = 0;
	let lastPoll = started;
	let lineOpen = false;
	const draw = () => {
		const seconds = Math.floor((ports.now() - started) / 1000);
		ports.write(`${CLEAR_LINE}  ${runningGlyph(tick, { mode })} Waiting for checkout… · ${seconds}s · esc cancel`);
		lineOpen = true;
	};
	const endLine = () => {
		if (lineOpen) ports.write(`${CLEAR_LINE}`);
		lineOpen = false;
	};
	try {
		for (;;) {
			const waited = ports.now() - started;
			if (cancelled) {
				endLine();
				return { kind: "cancelled", waitedMs: waited };
			}
			if (waited >= timeoutMs) {
				endLine();
				return { kind: "timeout", waitedMs: waited };
			}
			if (ports.now() - lastPoll >= pollMs) {
				lastPoll = ports.now();
				const state = await ports.plan({ refresh: true }).catch(() => undefined);
				if (state && state.freshness === "server" && planChanged(before, state.plan)) {
					endLine();
					return { kind: "changed", state, waitedMs: ports.now() - started };
				}
			}
			draw();
			tick += 1;
			await ports.sleep(TICK_MS, stop.signal);
		}
	} finally {
		unlisten();
	}
}

/** "✓ Pro is on · $144 billed yearly · manage it in relay plans", then each limit that changed, before → after. */
export function planOnLines(before: PlanState, after: PlanState, pick: UpgradePick | undefined, width = 137): string[] {
	const plan = after.plan;
	const label = PLAN_LABELS[plan.plan];
	let head: string;
	if (plan.source === "trial") {
		head = `✓ ${label} is on · ${TRIAL_DAYS}-day free trial, no card${plan.trialEndsAt ? ` · until ${plan.trialEndsAt.slice(0, 10)}` : ""} · manage it in ${APP_NAME} plans`;
	} else if (plan.source === "team") {
		head = `✓ ${label} is on · through ${plan.team?.name ?? "your team"} · ${APP_NAME} team shows it`;
	} else {
		const offer = planOffer(plan.plan);
		const billed =
			pick && pick.what === plan.plan
				? pick.interval === "year"
					? offer.yearMinor === null
						? undefined
						: `${dollars(offer.yearMinor)} billed yearly`
					: offer.monthMinor === null
						? undefined
						: `${dollars(offer.monthMinor)} billed monthly`
				: undefined;
		head = `✓ ${label} is on${billed ? ` · ${billed}` : ""} · manage it in ${APP_NAME} plans`;
	}
	return [head, ...limitsDiff(before.plan, plan, width)];
}

/** One row per limit that changed: "    queue              1 repository at a time → any number". */
export function limitsDiff(before: RelayPlan, after: RelayPlan, width = 137): string[] {
	/** Label, before, after, and what the after means; the meaning moves to its own line when the row is too wide. */
	const rows: [string, string, string, string?][] = [];
	const repos = (value: number | null) =>
		value === null ? "any number" : `${value} ${value === 1 ? "repository" : "repositories"} at a time`;
	const on = (value: boolean) => (value ? "✓" : "—");
	if (before.limits.queueRepositories !== after.limits.queueRepositories) {
		rows.push(["queue", repos(before.limits.queueRepositories), repos(after.limits.queueRepositories)]);
	}
	if (before.limits.unattended !== after.limits.unattended) {
		rows.push([
			"unattended runs",
			on(before.limits.unattended),
			on(after.limits.unattended),
			after.limits.unattended ? "runs keep going after the terminal closes" : undefined,
		]);
	}
	if (before.limits.router !== after.limits.router) {
		rows.push([
			"a model per task",
			on(before.limits.router),
			on(after.limits.router),
			after.limits.router ? "one model plans and reviews, another works" : undefined,
		]);
	}
	if (
		before.limits.sandboxChecks !== after.limits.sandboxChecks ||
		before.sandbox?.allowanceMinutes !== after.sandbox?.allowanceMinutes
	) {
		const words = (plan: RelayPlan) =>
			plan.sandbox
				? minutesWords(plan.sandbox.allowanceMinutes)
				: plan.limits.sandboxChecks
					? "in Relay sandboxes"
					: "—";
		const left = after.sandbox
			? `${minutesWords(after.sandbox.availableMinutes)} left${resetsOn(after.sandbox.periodStart) ? ` · resets ${resetsOn(after.sandbox.periodStart)}` : ""}`
			: undefined;
		rows.push(["sandbox checks", words(before), words(after), left]);
	}
	if (before.limits.runners !== after.limits.runners) {
		rows.push(["your own runners", on(before.limits.runners), on(after.limits.runners)]);
	}
	const fromWidth = Math.max(0, ...rows.map(([, from]) => from.length));
	return rows.flatMap(([label, from, to, meaning]) => {
		const head = `    ${label.padEnd(19)}${from.padEnd(fromWidth)} → ${to}`;
		if (!meaning) return [head];
		const whole = `${head}  ${meaning}`;
		return whole.length <= width ? [whole] : [head, `${" ".repeat(4 + 19)}${meaning}`];
	});
}
