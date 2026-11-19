/**
 * `relay plans` (RT01, R04's third moment; 30 Oct 2026): the plan this machine is on, this month so far, and the four
 * plans side by side, then one quiet choice in a box with the status line under it. The drawing is the canvas's,
 * exactly (`plan-screens/plans-sheet.ts`, held to the design by `test/golden/canvas/RT01.test.ts`).
 *
 * QUIET, AND ONLY WHEN ASKED (R04). Nothing else in Relay prints this: it is the answer to a person typing the
 * command. The choice is shown only where a person is at the terminal and there is a plan above theirs to start; a
 * script gets the same lines with the one command to run instead, and `--json` gets the numbers alone.
 *
 * WHAT IT READS. The plan and the month's cloud minutes are the server's answer (`relayPlan`, the same one `relay
 * plan` prints, at most an hour old); the comparison is `PLAN_LIMITS` and Relay's own prices (`plan-catalogue.ts`), as
 * relayevals.com defines them; the status line's usage is each person's own Claude and ChatGPT plan as the plan meter
 * last read it (D-107), as %, never dollars. `relay plan` stays as it was, the longer account of the same answer.
 *
 * IT WORKS AT 80 COLUMNS (T00 rule 7). The comparison's columns drop from the right, never the one you are on, and a
 * line says which went; a row too wide moves its quiet tail under it; nothing wraps.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { planUsageFromEnv } from "../core/plan-usage/readings.js";
import { PlanUsageStore } from "../core/plan-usage/store.js";
import { PLAN_PROVIDERS, type PlanUsage, toPlanUsage } from "../core/plan-usage/types.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import { PLAN_LABELS, type PlanState, relayPlan } from "../core/relay-account/plan.js";
import { PLAN_OFFERS } from "../core/relay-account/plan-catalogue.js";
import { cachedCredits, refreshCredits } from "../core/relay-credits/credits.js";
import { creditsToWire, type RelayCredits } from "../core/relay-credits/credits-wire.js";
import { planJson, runUpgradeCommand } from "./plan-command.js";
import { plansV5Body } from "./plan-screens/credits-sheet.js";
import { cliPaint, type Line, type Paint, paintLine, whereWords, words } from "./plan-screens/paint.js";
import { plansBody, plansChoice, plansSheet, sheetChoices, sheetFooter } from "./plan-screens/plans-sheet.js";
import { personAtTerminal } from "./relay-sign-in-here.js";
import { stdinKeys, type TerminalKeys } from "./relay-sign-in-terminal.js";
import { chooseInTerminal, type TerminalChoice } from "./terminal-choice.js";

/** The width the canvas draws at, and the one a pipe gets. */
export const WIDE = 137;

/** What `relay plans` reaches outside itself, so a test can stand in for each. */
export interface PlansCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	/** Raw output, for the choice redrawn in place. */
	write?: (text: string) => void;
	/** Reads the plan; tests pass a stand-in so nothing is asked over the network. */
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	/** Each provider's plan usage, as the meter last read it. */
	usage?: () => PlanUsage[];
	/** Whether a person is at this terminal, to be offered the choice. */
	interactive?: boolean;
	keys?: TerminalKeys;
	columns?: number;
	/** What choosing Upgrade runs: `relay upgrade`, with its own picker. */
	upgrade?: () => Promise<number>;
	/** Colour; tests pass plainPaint to read the words. */
	paint?: Paint;
	/** The repository and branch for the status line; read from git when absent. */
	where?: readonly string[];
	/**
	 * Added 17 Nov 2026 (pricing v5, D-118). The account's credits; undefined while the site has none for it, and then the
	 * plans are compared as before (RT01). Tests pass a stand-in.
	 */
	credits?: (options: { refresh: boolean }) => Promise<RelayCredits | undefined>;
}

/** Runs `relay plans [--json] [--refresh]`. Returns the process exit code. */
export async function runPlansCommand(args: string[], options: PlansCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, refresh: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} plans [--json] [--refresh]`);
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const state = await (options.plan ?? ((o) => relayPlan({ ...o, agentDir })))({ refresh: values.refresh === true });
	const usage = (options.usage ?? (() => meterUsage(agentDir, env)))();
	const credits = await (options.credits ?? ((o) => readCredits(agentDir, o.refresh)))({
		refresh: values.refresh === true,
	}).catch(() => undefined);
	if (values.json === true) {
		log(
			JSON.stringify(
				{ ...plansJson(state, usage), ...(credits ? { credits: creditsToWire(credits) } : {}) },
				null,
				2,
			),
		);
		return 0;
	}
	const interactive = options.interactive ?? personAtTerminal(env);
	const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? WIDE;
	const paint = options.paint ?? (await cliPaint(env));
	const sheet = plansSheet(state, { usage, where: options.where ?? whereWords(), interactive });
	const origin = relayServerOrigin(env);
	// Pricing v5 (the canvas's ProMonth): with credits, the plans as v5 has them, then this month's refill and top-ups.
	const body = credits ? [[], ...plansV5Body(state, credits, columns)] : plansBody(sheet, columns, origin);
	for (const line of body) log(paintLine(line, paint));
	if (sheet.choices.length === 0) {
		for (const line of sheet.footer) log(line);
		return 0;
	}
	const write = options.write ?? ((text: string) => process.stdout.write(text));
	const drawn = (lines: Line[]) => lines.map((line) => paintLine(line, paint));
	const picked = await chooseInTerminal(sheet.choices, {
		keys: options.keys ?? stdinKeys(),
		write,
		width: columns,
		// RT01: the choice in its box, the status line under it with "enter upgrade · esc close".
		render: (selected) => drawn(plansChoice(sheet, columns, selected)),
		// Once chosen the box stays, as it was left; the status line goes, since its keys no longer do anything.
		done: (_picked, selected) => drawn(plansChoice(sheet, columns, selected).slice(0, -1)),
	});
	if (picked !== 0) return 0;
	return (options.upgrade ?? (() => runUpgradeCommand([])))();
}

/** The choice under the comparison: Upgrade and stay, on Free and on the trial; nothing on a paid plan. */
export function plansChoices(state: PlanState): TerminalChoice[] {
	return sheetChoices(state);
}

/** What a script or a paid plan gets in place of the choice: the one command to run next. */
export function plansFooter(state: PlanState, upgradable: boolean): string[] {
	return sheetFooter(state, upgradable);
}

/** Every line `relay plans` prints above its choice, without colour (`--json`'s neighbour, and the tests'). */
export function plansLines(
	state: PlanState,
	options: { usage: readonly PlanUsage[]; width?: number; origin?: string; where?: readonly string[] },
): string[] {
	const sheet = plansSheet(state, { usage: options.usage, where: options.where ?? [], interactive: false });
	return plansBody(sheet, options.width ?? WIDE, options.origin).map(words);
}

/* ── shared ───────────────────────────────────────────────────────────────── */

/** The credits as `relay plans` shows them: asked now with --refresh, else this machine's copy, else asked. */
async function readCredits(agentDir: string, refresh: boolean): Promise<RelayCredits | undefined> {
	if (!refresh) {
		const kept = cachedCredits(agentDir);
		if (kept) return kept.credits;
	}
	return (await refreshCredits({ agentDir }))?.credits;
}

/** `meterUsage` for later: what `relay upgrade` reads once the plan has changed. */
export function meterUsageFor(agentDir: string, env: NodeJS.ProcessEnv): () => PlanUsage[] {
	return () => meterUsage(agentDir, env);
}

/** What the plan meter last read of each plan, or the stand-in a capture sets (RELAY_PLAN_USAGE_FAKE). */
export function meterUsage(agentDir: string, env: NodeJS.ProcessEnv): PlanUsage[] {
	let store: PlanUsageStore | undefined;
	try {
		store = new PlanUsageStore(agentDir);
	} catch {
		store = undefined;
	}
	return PLAN_PROVIDERS.flatMap((provider): PlanUsage[] => {
		const fake = planUsageFromEnv(provider, env);
		if (fake) return [fake];
		let reading: ReturnType<PlanUsageStore["latest"]>;
		try {
			reading = store?.latest(provider);
		} catch {
			reading = undefined;
		}
		return reading ? [toPlanUsage(reading)] : [];
	});
}

/** The JSON form: `relay plan --json`'s answer, every plan's limits, minutes and price, and the AI usage %. */
export function plansJson(state: PlanState, usage: readonly PlanUsage[]): Record<string, unknown> {
	return {
		current: planJson(state),
		plans: PLAN_OFFERS.map((offer) => ({
			plan: offer.plan,
			label: PLAN_LABELS[offer.plan],
			limits: {
				queue_repositories: offer.limits.queueRepositories,
				unattended: offer.limits.unattended,
				router: offer.limits.router,
				sandbox_checks: offer.limits.sandboxChecks,
				runners: offer.limits.runners,
			},
			sandbox_minutes: offer.sandboxMinutes,
			per_seat: offer.perSeat,
			...(offer.minSeats ? { min_seats: offer.minSeats } : {}),
			price: {
				currency: "USD",
				month_minor: offer.monthMinor,
				year_minor: offer.yearMinor,
				...(offer.fromYearMinor ? { from_year_minor: offer.fromYearMinor } : {}),
			},
		})),
		ai_usage: usage.map((each) => ({
			provider: each.provider,
			five_hour_pct: each.fiveHourPct ?? null,
			week_pct: each.weekPct ?? null,
		})),
	};
}
