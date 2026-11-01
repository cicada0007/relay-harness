/**
 * RT03, `relay upgrade` → Pro is on, as the canvas draws it (30 Oct 2026):
 *
 *     ╭──────────────────────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Pro · $12/month billed yearly ($144)   ✓ chosen   6 tasks at once · …    │
 *     │   2. Pro · $15 month to month                                                 │
 *     │   3. Team · from $20/seat                              shared rules · …       │
 *     │   4. Not now                                                                  │
 *     ╰──────────────────────────────────────────────────────────────────────────────╯
 *
 *     ● Opening checkout in your browser · relay never sees your card
 *       https://relayevals.com/upgrade?plan=pro&interval=year   didn't open? copy this link   (K3: relayevals.com)
 *       ⠼ Waiting for checkout… · 48s · esc cancel
 *
 *     ✓ Pro is on · $144 billed yearly · manage it in relay plans
 *
 *         tasks at once      1 → 6
 *         cloud this month   10 h        10h 0m left · resets Nov 1
 *
 * The layout and colours are the canvas's; every price is Relay's own (`plan-catalogue.ts`) and every row of the diff
 * is a limit the server's answer actually changed, so a row the plans don't carry is never printed.
 */

import { APP_NAME } from "../../config.js";
import { PLAN_LABELS, type PlanState, type RelayPlan } from "../../core/relay-account/plan.js";
import {
	dollars,
	minutesAsHours,
	planOffer,
	resetsOn,
	TRIAL_DAYS,
	yearAsMonth,
} from "../../core/relay-account/plan-catalogue.js";
import { fold } from "../terminal-choice.js";
import { type BoxChoice, box, choiceLines, type Line, run, statusLine, trimEnd } from "./paint.js";
import { leftWords } from "./plans-sheet.js";

export interface UpgradePick {
	what: "pro" | "team";
	interval: "month" | "year";
}

/** The mark the picked line keeps once checkout opens. */
export const CHOSEN = "✓ chosen";

/** The picker's choices, in order, and what each one asks for; the last is "Not now". */
export function upgradePicker(): { choices: BoxChoice[]; picks: (UpgradePick | undefined)[] } {
	const pro = planOffer("pro");
	const team = planOffer("team");
	const proMonth = yearAsMonth(pro);
	const teamMonth = yearAsMonth(team);
	const proWhat = [
		pro.limits.queueRepositories === null ? "any number of repositories" : undefined,
		pro.limits.unattended ? "unattended runs" : undefined,
		pro.limits.router ? "a model per task" : undefined,
		pro.limits.sandboxChecks ? `${minutesAsHours(pro.sandboxMinutes)} cloud` : undefined,
	].filter((part): part is string => part !== undefined);
	const teamWhat = [
		`${team.minSeats ?? 2} seats or more`,
		team.limits.sandboxChecks ? `${minutesAsHours(team.sandboxMinutes)}/seat cloud, pooled` : undefined,
		team.limits.runners ? "your own runners" : undefined,
	].filter((part): part is string => part !== undefined);
	return {
		choices: [
			{
				label: `Pro · ${dollars(proMonth ?? 0)}/month billed yearly (${dollars(pro.yearMinor ?? 0)})`,
				detail: proWhat.join(" · "),
			},
			{ label: `Pro · ${dollars(pro.monthMinor ?? 0)} month to month` },
			{ label: `Team · from ${dollars(teamMonth ?? 0)}/seat`, detail: teamWhat.join(" · ") },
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

/**
 * The picker in its box. `chosen` marks the line picked ("✓ chosen") once checkout is opening; while choosing, the
 * status line under it carries the keys.
 */
export function pickerLines(
	choices: readonly BoxChoice[],
	selected: number,
	columns: number,
	options: { chosen?: number; where?: readonly string[] } = {},
): Line[] {
	const shown = choices.map((choice, index) => (index === options.chosen ? { ...choice, note: CHOSEN } : choice));
	// Room for the mark is kept from the start, so the details don't move when it appears.
	const longest = Math.max(0, ...choices.map((choice, index) => `❯ ${index + 1}. ${choice.label}`.length));
	const detailAt = longest + 3 + CHOSEN.length + 3;
	const lines = box(choiceLines(shown, selected, columns - 4, { detailAt }), columns, "green").map(trimEnd);
	if (options.chosen === undefined)
		lines.push(statusLine(["enter choose", "esc close"], [], columns, options.where ?? []));
	return lines;
}

/** "● Opening checkout in your browser · relay never sees your card", then the link and its note. */
export function checkoutLines(url: string, columns: number): Line[] {
	return [
		[
			run("green", "●"),
			run("text", " Opening checkout in your browser · "),
			run("white", "relay never sees your card"),
		],
		// The link is never cut: a person copies it whole. Its note moves under it when both don't fit.
		...fold("  ", [url, "didn't open? copy this link"], columns, "   ").map(
			(line): Line => [run("text", "  "), run("dim", line.slice(2))],
		),
	];
}

/** "  ⠼ Waiting for checkout… · 48s · esc cancel". */
export function waitingLine(glyph: string, seconds: number): Line {
	return [
		run("text", "  "),
		run("green", glyph),
		run("text", " Waiting for checkout…"),
		run("dim", ` · ${seconds}s · esc cancel`),
	];
}

/** A row of the diff: a limit, what it is now, and what that means. */
export interface DiffRow {
	label: string;
	value: string;
	note?: string;
}

/** "✓ Pro is on · $144 billed yearly · manage it in relay plans", a blank line, then each limit that changed. */
export function planOnScreen(
	head: { plan: string; about: string[] },
	rows: readonly DiffRow[],
	columns: number,
): Line[] {
	const lines: Line[] = [
		[
			run("green", "✓"),
			run("text", " "),
			run("white", `${head.plan} is on`),
			run("dim", ` · ${head.about.join(" · ")}`),
		],
	];
	if (rows.length > 0) lines.push([]);
	const valueWidth = Math.max(12, ...rows.map((row) => row.value.length + 3));
	for (const row of rows) {
		const lead: Line = [
			run("text", "    "),
			run("white", row.label.padEnd(19)),
			run("text", row.note ? row.value.padEnd(valueWidth) : row.value),
		];
		if (!row.note) {
			lines.push(trimEnd(lead));
			continue;
		}
		const whole: Line = [...lead, run("dim", row.note)];
		if (4 + 19 + valueWidth + row.note.length <= columns) lines.push(whole);
		else lines.push(trimEnd(lead), [run("text", " ".repeat(23)), run("dim", row.note)]);
	}
	return lines;
}

/** The head of "is on": how it is paid, from the server's answer and what was picked. */
export function planOnHead(after: PlanState, pick: UpgradePick | undefined): { plan: string; about: string[] } {
	const plan = after.plan;
	const label = PLAN_LABELS[plan.plan];
	const manage = `manage it in ${APP_NAME} plans`;
	if (plan.source === "trial") {
		return {
			plan: label,
			about: [
				`${TRIAL_DAYS}-day free trial, no card`,
				...(plan.trialEndsAt ? [`until ${plan.trialEndsAt.slice(0, 10)}`] : []),
				manage,
			],
		};
	}
	if (plan.source === "team")
		return { plan: label, about: [`through ${plan.team?.name ?? "your team"}`, `${APP_NAME} team shows it`] };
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
	return { plan: label, about: [...(billed ? [billed] : []), manage] };
}

/** One row per limit the server's answer changed, in RT03's words where the plans have the same thing. */
export function diffRows(before: RelayPlan, after: RelayPlan): DiffRow[] {
	const rows: DiffRow[] = [];
	const repos = (value: number | null) => (value === null ? "any number" : `${value} repo`);
	if (before.limits.queueRepositories !== after.limits.queueRepositories) {
		rows.push({
			label: "queue",
			value: `${repos(before.limits.queueRepositories)} → ${repos(after.limits.queueRepositories)}`,
			note: "repositories worked at once",
		});
	}
	if (before.limits.unattended !== after.limits.unattended) {
		rows.push({
			label: "unattended runs",
			value: after.limits.unattended ? "on" : "off",
			note: after.limits.unattended ? "runs keep going after the terminal closes" : undefined,
		});
	}
	if (before.limits.router !== after.limits.router) {
		rows.push({
			label: "a model per task",
			value: after.limits.router ? "on" : "off",
			note: after.limits.router ? "one model plans and reviews, another works" : undefined,
		});
	}
	if (
		before.limits.sandboxChecks !== after.limits.sandboxChecks ||
		before.sandbox?.allowanceMinutes !== after.sandbox?.allowanceMinutes
	) {
		const sandbox = after.sandbox;
		const reset = sandbox ? resetsOn(sandbox.periodStart) : undefined;
		rows.push({
			label: "cloud this month",
			value: sandbox ? minutesAsHours(sandbox.allowanceMinutes) : after.limits.sandboxChecks ? "on" : "—",
			note: sandbox ? `${leftWords(sandbox.availableMinutes)}${reset ? ` · resets ${reset}` : ""}` : undefined,
		});
	}
	if (before.limits.runners !== after.limits.runners) {
		rows.push({
			label: "your own runners",
			value: after.limits.runners ? "on" : "off",
			note: after.limits.runners ? "checks on the runners your blueprint names" : undefined,
		});
	}
	return rows;
}
