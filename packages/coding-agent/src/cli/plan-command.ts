/**
 * `relay plan`, `relay upgrade` and `relay downgrade` (D-63).
 *
 * WHAT THE AGENT WILL DO, AND WHY. `relay plan` is the answer to every refusal
 * the four plans can produce: it prints the plan this machine is on, where that
 * comes from, what it lets the agent do, and the month's sandbox minutes. A
 * person who has just been told that something is part of Pro can see, in one
 * command, whether their machine knows about the plan they are paying for.
 *
 * THE PLAN IS NOT SOLD IN THE TERMINAL. `upgrade` and `downgrade` open a
 * browser and print the link; they take no card and no confirmation.
 * Checkout, seats and cancelling live on relayevals.com, where the prices are
 * stated and Polar is the merchant.
 *
 * **Amendment, 30 Oct 2026 (RT03).** At a terminal a bare `relay upgrade` now
 * shows a picker with Relay's own prices (`plan-catalogue.ts`, copied from the
 * web), and after opening the page it waits for the plan to change and prints
 * what the new plan changed (`upgrade-wait.ts`). Still no card and nothing
 * bought here; a script, CI, `--no-wait` and `--json` get the old behaviour.
 * `relay plans` (plans-command.ts) is the side-by-side view this file's
 * `relay plan` is the long account of.
 *
 * THE MACHINE SIGNS IN FIRST (ACCT-03). A plan bought on the web reaches a
 * machine only through its Relay sign-in, so `upgrade` on a signed-out machine
 * runs the device sign-in here before it opens the page (LOGIN_PLAN §3 P1). A
 * run nobody is watching cannot approve a code, and is refused with the command
 * to run in a terminal.
 *
 * SYNC IS OFFERED ONCE, AT THE TRIAL (PRO-08, D-64). A plan comes with a
 * control room on the web, and `relay plan` asks whether to sync with it when
 * it finds the trial has begun. `relay upgrade` asked too until 30 Oct 2026,
 * when RT03 (the canvas) took the question out: the upgrade ends at what
 * changed, and `relay remote on` turns sync on at any time. The question
 * itself, what a no leaves behind and why nobody at a terminal is never asked
 * are all in `core/fleet/sync-offer.ts`. Sync stays off until somebody says yes.
 *
 * **Amendment, 20 Nov 2026 (pricing v5).** When relayevals.com sends credits for
 * the account, the month is said in v5's words: cloud hours used of those
 * included, the top-up minutes left, and the credits by kind (this month's,
 * the bonus with its end, top-ups). Without credits the old sandbox-minutes
 * section is printed unchanged.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { changeRemote, remoteAgent } from "../core/fleet/remote.js";
import { offerRemoteSync, type SyncOfferPorts } from "../core/fleet/sync-offer.js";
import type { PlanUsage } from "../core/plan-usage/types.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import {
	cachedPlan,
	describePlan,
	markPlanChanging,
	PLAN_LABELS,
	type PlanState,
	planPageUrl,
	refreshPlanInBackground,
	relayPlan,
	type UpgradeTarget,
	upgradePageUrl,
} from "../core/relay-account/plan.js";
import { minutesWords } from "../core/relay-account/plan-catalogue.js";
import { signInFirstEnabled } from "../core/relay-account/sign-in-first.js";
import { isRelayAccountLinked } from "../core/relay-account/store.js";
import { cachedCredits, type RelayCredits } from "../core/relay-credits/credits.js";
import { bonusEndsAt } from "../core/relay-credits/credits-wire.js";
import { usd } from "../core/relay-credits/gateway.js";
import { detectNoBrowser } from "../utils/headless.js";
import { openUrl } from "../utils/open-url.js";
import { dayWords } from "./plan-screens/credits-sheet.js";
import { cliPaint, type Paint, paintLine, statusLine, whereWords } from "./plan-screens/paint.js";
import { usageParts } from "./plan-screens/plans-sheet.js";
import { checkoutLines, pickerLines } from "./plan-screens/upgrade-sheet.js";
import { personAtTerminal, signInHere } from "./relay-sign-in-here.js";
import { stdinKeys, type TerminalKeys, type TerminalSignInOutcome } from "./relay-sign-in-terminal.js";
import { chooseInTerminal } from "./terminal-choice.js";
import { askInTerminal } from "./terminal-question.js";
import { planOnLines, type UpgradePick, upgradePicker, waitForPlanChange } from "./upgrade-wait.js";

/** Runs `relay plan [--json] [--refresh]`. Returns the process exit code. */
export async function runPlanCommand(args: string[], options: PlanCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, refresh: { type: "boolean" } },
	});
	if (positionals.length > 0) {
		throw new Error(`Usage: ${APP_NAME} plan [--json] [--refresh]`);
	}
	const log = options.log ?? ((line: string) => console.log(line));
	const state = await (options.plan ?? relayPlan)({ refresh: values.refresh === true });
	if (values.json === true) {
		// A script reading JSON is not a person at a terminal, and its output stays JSON alone.
		log(JSON.stringify(planJson(state), null, 2));
		return 0;
	}
	// Pricing v5: the credits the plan's answer carried, or the ones this machine last read for the account.
	const credits = options.credits
		? await options.credits()
		: (state.plan.credits ?? cachedCredits(options.agentDir ?? getAgentDir())?.credits);
	for (const line of planLines(state, credits ?? undefined)) {
		log(line);
	}
	/* D-64's second moment. The trial begins on the server, the first time the account's plan is
	   asked for (D-63), so this is where the machine learns of it: the answer says `trial`. The
	   offer is made once in a machine's life, so somebody who already answered at `relay upgrade`
	   is not asked again here. */
	if (state.plan.source === "trial") {
		log("");
		await offerRemoteSync("trial", syncOffer(options, log));
	}
	return 0;
}

/** What `relay plan` reaches outside itself, so a test can stand in for each. */
export interface PlanCommandOptions extends SyncOfferOptions {
	log?: (line: string) => void;
	/** Reads the plan; tests pass a stand-in so nothing is asked over the network. */
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	/** The account's credits (pricing v5); undefined while the site sends none. Tests pass a stand-in. */
	credits?: () => Promise<RelayCredits | undefined>;
}

/**
 * The JSON form: the server's own answer, plus how old this machine's copy is.
 *
 * Shaped for a script that gates on a limit, which is why `limits` is at the
 * top level with the server's names rather than nested under a "plan" object
 * somebody would have to learn.
 */
export function planJson(state: PlanState): Record<string, unknown> {
	const { plan } = state;
	return {
		plan: plan.plan,
		source: plan.source,
		team: plan.team,
		seats: plan.seats,
		trial_ends_at: plan.trialEndsAt,
		renews_at: plan.renewsAt,
		limits: {
			queue_repositories: plan.limits.queueRepositories,
			unattended: plan.limits.unattended,
			router: plan.limits.router,
			sandbox_checks: plan.limits.sandboxChecks,
			runners: plan.limits.runners,
		},
		sandbox: plan.sandbox,
		answer: state.freshness,
		...(state.checkedAt ? { checked_at: state.checkedAt } : {}),
		...(state.note ? { note: state.note } : {}),
	};
}

/**
 * Every line `relay plan` prints. With `credits` (the site sends them: pricing v5) the month is said in cloud hours,
 * top-up minutes and credits; without, in the sandbox minutes and packs it always was.
 */
export function planLines(state: PlanState, credits?: RelayCredits): string[] {
	const { plan } = state;
	const lines = [
		`Plan: ${describePlan(state)}`,
		...seatLines(state),
		...freshnessLines(state),
		"",
		"What the agent does on this plan:",
	];
	lines.push(
		`  queue        ${plan.limits.queueRepositories === null ? "any number of repositories" : `${plural(plan.limits.queueRepositories, "repository", "repositories")} at a time`}`,
		`  unattended   ${plan.limits.unattended ? "runs keep going after the terminal closes" : `an open terminal (${PLAN_LABELS.pro} runs unattended)`}`,
		`  models       ${plan.limits.router ? "a model for each task, with one model planning and reviewing" : `one model for every task (${PLAN_LABELS.pro} chooses per task)`}`,
		`  checks       ${plan.limits.sandboxChecks ? "in Relay sandboxes, falling back to this machine" : `on this machine (${PLAN_LABELS.pro} runs them in Relay sandboxes)`}`,
	);
	if (credits) {
		lines.push(...v5MonthLines(state, credits));
		lines.push(
			"",
			plan.plan === "free" ? `Start Pro:    ${APP_NAME} upgrade` : `Billing:      ${APP_NAME} downgrade`,
			`Top up:       ${APP_NAME} topup`,
		);
		return lines;
	}
	if (plan.sandbox) {
		const { usedMinutes, allowanceMinutes, packMinutes, availableMinutes, overageCapMinutes } = plan.sandbox;
		lines.push(
			"",
			"Sandbox minutes this month:",
			`  used         ${usedMinutes} of ${allowanceMinutes} included`,
			`  available    ${availableMinutes}, counting ${plural(packMinutes, "pack minute")} bought and not yet used`,
			`  pack cap     ${overageCapMinutes} a month`,
			"When a month's minutes and packs are gone, checks run on this machine and the run report says so.",
		);
	}
	lines.push("", plan.plan === "free" ? `Start Pro:    ${APP_NAME} upgrade` : `Billing:      ${APP_NAME} downgrade`);
	return lines;
}

/**
 * Pricing v5's month (20 Nov 2026): the cloud hours used of those included, the top-up minutes left, and the credits by
 * kind in the order they are spent. A credit is a dollar.
 *
 *     Cloud hours this month:
 *       used         1h 10m of 5h included · resets Dec 20
 *       top-ups      2h 55m of cloud time left from top-ups · never expires
 *
 *     Credits: $37.40 (1 credit = $1), for Relay's models; cloud time comes with the plan and top-ups
 *       this month   $12.00 · refills Dec 20 · doesn't roll over
 *       bonus        $10.00 · ends Dec 4 · used second
 *       top-ups      $19.40 · never expire · used last
 */
function v5MonthLines(state: PlanState, credits: RelayCredits): string[] {
	const lines: string[] = [];
	const sandbox = state.plan.sandbox;
	const refills = credits.refillsOn ? dayWords(credits.refillsOn) : undefined;
	if (sandbox) {
		lines.push(
			"",
			"Cloud hours this month:",
			`  used         ${minutesWords(sandbox.usedMinutes)} of ${minutesWords(sandbox.allowanceMinutes)} included${refills ? ` · resets ${refills}` : ""}`,
			`  top-ups      ${minutesWords(sandbox.packMinutes)} of cloud time left from top-ups · never expires`,
			"When the month's hours and top-up time are gone, checks run on this machine and the run report says so.",
		);
	}
	lines.push(
		"",
		`Credits: ${usd(credits.balance)} (1 credit = $1), for Relay's models; cloud time comes with the plan and top-ups`,
		`  this month   ${usd(credits.byKind.monthly)}${refills ? ` · refills ${refills}` : ""} · doesn't roll over`,
	);
	if (credits.byKind.gift > 0 || credits.welcome) {
		// The bonus's own end, never the next credits to end, which may only be the month's refill.
		const end = bonusEndsAt(credits);
		lines.push(`  bonus        ${usd(credits.byKind.gift)} · ${end ? `ends ${dayWords(end)} · ` : ""}used second`);
	}
	lines.push(`  top-ups      ${usd(credits.byKind.topup)} · never expire · used last`);
	return lines;
}

/**
 * A team's plan says how many seats the team pays for. Nothing else has seats,
 * and a server older than the field says nothing, so neither prints a line.
 */
function seatLines(state: PlanState): string[] {
	const { plan } = state;
	return plan.source === "team" && plan.seats !== null
		? [`Seats: ${plan.seats}, paid for by ${plan.team?.name ?? "your team"}`]
		: [];
}

/** Where the answer came from, said only when it is not simply the server's. */
export function freshnessLines(state: PlanState): string[] {
	switch (state.freshness) {
		case "signed-out":
			return [
				signInFirstEnabled()
					? `This machine is not signed in to Relay, so it runs as ${PLAN_LABELS.free}. Relay asks you to sign in before your first task; ${APP_NAME} login signs in now.`
					: `This machine is not signed in to Relay, so it runs as ${PLAN_LABELS.free}. Relay asks you to sign in once this machine has done $20 of work; ${APP_NAME} login signs in now.`,
				...(state.note ? [state.note] : []),
			];
		case "grace":
			return [
				`Relay could not be reached, so this is the last answer${state.checkedAt ? ` (from ${state.checkedAt})` : ""}. It holds for three days.`,
			];
		case "offline":
			return [
				`Relay could not be reached and there is no recent answer, so this machine runs as ${PLAN_LABELS.free} until it can ask again.`,
				...(state.note ? [state.note] : []),
			];
		case "cache":
			return state.checkedAt ? [`Asked ${state.checkedAt}. ${APP_NAME} plan --refresh asks again.`] : [];
		default:
			return [];
	}
}

function plural(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`;
}

/**
 * The one offer of remote sync, wired to this process (PRO-08).
 *
 * `askInTerminal` is what decides whether anybody can answer: it returns
 * undefined behind a pipe, in CI and wherever stdin or stdout is not a
 * terminal, and `offerRemoteSync` then says nothing and remembers nothing.
 */
function syncOffer(options: SyncOfferOptions, log: (line: string) => void): SyncOfferPorts {
	const agentDir = options.agentDir ?? getAgentDir();
	return {
		agentDir,
		ask: options.askSync ?? ((question) => askInTerminal(question)),
		log,
		turnOn:
			options.turnOnSync ??
			(async () => {
				await changeRemote({ agentDir, agent: remoteAgent, change: { enabled: true, control: false } });
			}),
	};
}

/** What the sync offer reaches outside itself, so a test can stand in for each. */
export interface SyncOfferOptions {
	agentDir?: string;
	/** The yes-or-no question; undefined means nobody could answer. */
	askSync?: (question: string) => Promise<boolean | undefined>;
	/** Turns sync on, as `relay remote on` does. */
	turnOnSync?: () => Promise<void>;
}

/** What `relay upgrade` reaches outside itself, so a test can stand in for each. */
export interface UpgradeCommandOptions extends SyncOfferOptions {
	/** Whether this machine is signed in to Relay: the account file unless a test says otherwise. */
	signedIn?: () => boolean;
	/** Whether a person is at this terminal: stdin and stdout terminals, and not CI. */
	interactive?: boolean;
	/** The device sign-in at this terminal. */
	signIn?: () => Promise<TerminalSignInOutcome>;
	/** Opens a page; nothing is opened where no browser can be used. */
	openUrl?: (url: string) => void;
	log?: (line: string) => void;
	error?: (line: string) => void;
	/** Asks relayevals.com for the plan again, without waiting; a test passes a stand-in so nothing is asked. */
	refreshPlan?: () => void;
	env?: NodeJS.ProcessEnv;
	/**
	 * Added 30 Oct 2026 (RT03). Whether to pick a plan and wait for checkout here: where a person is at the terminal,
	 * unless `--no-wait` or `--json`. Without it, the page is opened and the command ends, as before.
	 */
	wait?: boolean;
	/** The plan answer the wait asks for, every few seconds; tests pass a stand-in so nothing reaches relayevals.com. */
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	/** The picker and the wait's keys and live line; this terminal's unless a test says otherwise. */
	keys?: TerminalKeys;
	write?: (text: string) => void;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	now?: () => number;
	pollMs?: number;
	timeoutMs?: number;
	/** The terminal's width, for the picker. */
	columns?: number;
	/** Colour; the theme's at a terminal, none for a pipe or NO_COLOR. */
	paint?: Paint;
	/** The repository and branch for the picker's status line; read from git when absent. */
	where?: readonly string[];
	/** The plan meter's last readings, for the status line under what changed; the machine's meter when absent. */
	usage?: () => PlanUsage[];
}

/**
 * Runs `relay upgrade [pro|team] [--yearly|--monthly] [--pack] [--no-wait] [--json]`.
 *
 * The page decides what a person actually gets — the free trial if they have never used it, a checkout if they have —
 * so this only carries what they asked for. Nothing here reads a card.
 *
 * At a terminal (amended 30 Oct 2026, RT03) a bare `relay upgrade` first shows the picker with Relay's own prices,
 * and after opening the page it waits for the plan to change and prints what changed (`upgrade-wait.ts`). A script, CI,
 * `--no-wait` and `--json` get what they always got: the link, the page opened, and an exit.
 */
export async function runUpgradeCommand(args: string[], options: UpgradeCommandOptions = {}): Promise<number> {
	const env = options.env ?? process.env;
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const open = options.openUrl ?? (detectNoBrowser(env) === undefined ? openUrl : () => {});
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			yearly: { type: "boolean" },
			monthly: { type: "boolean" },
			pack: { type: "boolean" },
			"no-wait": { type: "boolean" },
			json: { type: "boolean" },
		},
	});
	let what = positionals[0] ?? (values.pack === true ? "pack" : "pro");
	if (positionals.length > 1 || (what !== "pro" && what !== "team" && what !== "pack")) {
		throw new Error(`Usage: ${APP_NAME} upgrade [pro|team] [--yearly] [--no-wait] [--json]`);
	}
	if (values.yearly === true && values.monthly === true) {
		throw new Error("Choose --yearly or --monthly, not both.");
	}
	// Monthly unless somebody asks for the year: a mangled command should land
	// on the smaller commitment, which is the same rule the web checkout keeps.
	let interval: "month" | "year" = values.yearly === true ? "year" : "month";
	const json = values.json === true;
	const wait = !json && values["no-wait"] !== true && (options.wait ?? personAtTerminal(env));
	const keys = options.keys ?? stdinKeys();
	const write = options.write ?? ((text: string) => process.stdout.write(text));

	/* RT03's picker: only for a bare `relay upgrade` with a person there. Every flag or word picks for them. */
	const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? 137;
	const paint = options.paint ?? (wait ? await cliPaint(env) : undefined);
	const painted = (lines: Parameters<typeof paintLine>[0][]) =>
		lines.map((line) => paintLine(line, paint ?? ((_, t) => t)));
	let pick: UpgradePick | undefined;
	const explicit = positionals.length > 0 || values.yearly === true || values.monthly === true || values.pack === true;
	if (wait && !explicit) {
		const { choices, picks } = upgradePicker();
		const where = options.where ?? whereWords();
		const picked = await chooseInTerminal(choices, {
			keys,
			write,
			width: columns,
			// The box, and the keys on the status line under it while choosing.
			render: (selected) => painted(pickerLines(choices, selected, columns, { where })),
			// Once picked the box stays with "✓ chosen" on that line, and the status line's row is left blank.
			done: (chosen, selected) => painted(pickerLines(choices, selected, columns, { chosen: chosen ?? -1 })),
		});
		pick = picked === undefined ? undefined : picks[picked];
		if (pick === undefined) {
			log("");
			log(`Nothing opened. ${APP_NAME} plans shows the plans again.`);
			return 0;
		}
		what = pick.what;
		interval = pick.interval;
	} else if (what !== "pack") {
		pick = { what: what as "pro" | "team", interval };
	}
	const url = upgradePageUrl(relayServerOrigin(env), what as UpgradeTarget, interval);

	if (!(options.signedIn ?? (() => isRelayAccountLinked()))()) {
		const interactive = options.interactive ?? personAtTerminal(env);
		if (!interactive) {
			// Only a person can approve a sign-in code, so a script is told what to run, and nothing is opened.
			error(
				`This machine is not signed in to Relay. ${APP_NAME} upgrade signs it in first, and that needs a person at a terminal.`,
			);
			error(
				`Run \`${[APP_NAME, "upgrade", ...args].join(" ")}\` in a terminal, or sign in first with \`${APP_NAME} login\`.`,
			);
			return 1;
		}
		log("Sign in to Relay first, so the plan reaches this machine.");
		const outcome = await (options.signIn ?? (() => signInHere(env)))();
		if (outcome.kind !== "linked") {
			// What went wrong is already on screen, from the sign-in itself.
			error(`Not signed in, so nothing was opened. \`${[APP_NAME, "upgrade", ...args].join(" ")}\` starts again.`);
			return 1;
		}
	}

	const agentDir = options.agentDir ?? getAgentDir();
	const askPlan = options.plan ?? ((o: { refresh: boolean }) => relayPlan({ ...o, agentDir }));
	/* The plan before checkout, asked fresh when the command is going to wait for it to change: a cached Free could be
	   an hour behind a trial that already started, and the wait would then report a change nobody just made. */
	const state = wait ? await askPlan({ refresh: true }).catch(() => cachedPlan(agentDir)) : cachedPlan(agentDir);
	if (json) {
		open(url);
		markPlanChanging(agentDir);
		(options.refreshPlan ?? (() => refreshPlanInBackground({ agentDir, refresh: true })))();
		log(
			JSON.stringify(
				{ target: what, interval: what === "pack" ? null : interval, url, plan: state.plan.plan },
				null,
				2,
			),
		);
		return 0;
	}
	if (what !== "pack" && state.plan.plan !== "free") {
		log(`This machine is already on ${describePlan(state)}.`);
	}
	if (wait) {
		for (const line of painted(checkoutLines(url, columns))) log(line);
	} else {
		log(what === "pack" ? packWords(state, agentDir) : `Starting ${PLAN_LABELS[what as "pro" | "team"]}:`);
		log(`  ${url}`);
		log("Sign in there with the GitHub account this machine is signed in with, so the agent sees the plan.");
	}
	open(url);
	/* The page is open and nobody has paid yet, so the answer this asks for is
	   still the old plan. markPlanChanging is what makes paying show: for the
	   next two hours any answer older than a minute is asked again, by the next
	   session turn, queue command or `relay plan`, until the plan has changed. */
	markPlanChanging(agentDir);
	if (wait) {
		const outcome = await waitForPlanChange(state.plan, {
			plan: askPlan,
			keys,
			write,
			env,
			sleep: options.sleep ?? abortableSleep,
			now: options.now ?? Date.now,
			...(paint ? { paint } : {}),
			...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
		log("");
		if (outcome.kind === "changed") {
			for (const line of planOnLines(state, outcome.state, pick, columns, paint)) log(line);
			// Decision 13: the status line under it, in the T-pages form, with the new plan's cloud time.
			const usage = options.usage ?? (await import("./plans-command.js")).meterUsageFor(agentDir, env);
			const status = statusLine([], usageParts(usage(), outcome.state), columns, options.where ?? whereWords());
			log("");
			log(paintLine(status, paint ?? ((_, text) => text)));
		} else if (outcome.kind === "cancelled") {
			log(
				`Stopped waiting. Nothing has changed on this machine yet; once checkout is done, ${APP_NAME} plans shows the new plan within a minute.`,
			);
		} else {
			log(
				`Still on ${PLAN_LABELS[state.plan.plan]} after ${Math.round(outcome.waitedMs / 60_000)} minutes. The page stays open; once checkout is done, ${APP_NAME} plans --refresh asks again.`,
			);
		}
	} else {
		(options.refreshPlan ?? (() => refreshPlanInBackground({ agentDir, refresh: true })))();
	}

	/* RT03 ends at what changed (amended 30 Oct 2026, D-64): the upgrade no longer asks about remote sync, because the
	   design has no such question. `relay plan` still asks once when the trial begins, and `relay remote on` turns sync
	   on at any time. */
	return 0;
}

/**
 * What `--pack` buys, as the line before its link says it. With credits on (pricing v5) relayevals.com sells the $10
 * top-up for `?plan=pack`: $10 of credits and 70 cloud minutes. Without credits it is the 500-minute pack it always was.
 */
function packWords(state: PlanState, agentDir: string): string {
	const credits = state.plan.credits ?? cachedCredits(agentDir)?.credits;
	return credits ? "Buying the $10 top-up ($10 of credits and 70 cloud minutes):" : "Buying 500 sandbox minutes:";
}

/** A sleep a cancel cuts short. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

/** Runs `relay downgrade`: relayevals.com's Billing page, where the billing portal cancels. */
export async function runDowngradeCommand(args: string[]): Promise<number> {
	if (args.length > 0) {
		throw new Error(`Usage: ${APP_NAME} downgrade`);
	}
	const url = planPageUrl(relayServerOrigin());
	const state = cachedPlan();
	console.log(`This machine is on ${describePlan(state)}.`);
	if (state.plan.source === "team") {
		console.log(`${state.plan.team?.name ?? "The team"} pays for it, and its owner manages the subscription.`);
	}
	console.log("Your plan, invoices and cancelling:");
	console.log(`  ${url}`);
	console.log(
		`Cancelling keeps the plan until the period already paid for ends, and ${APP_NAME} keeps working after that.`,
	);
	openUrl(url);
	return 0;
}
