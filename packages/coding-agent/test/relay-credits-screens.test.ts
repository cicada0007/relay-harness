/**
 * Pricing v5's screens in the terminal (D-118): the words the canvas draws, from the site's answers, with no network.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayRosterEntry, relayTaskEstimateUsd } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planLines } from "../src/cli/plan-command.js";
import {
	atZeroLines,
	bonusLines,
	creditsStatus,
	planMonthStart,
	plansV5Body,
	runningLowLine,
	taskRunRows,
} from "../src/cli/plan-screens/credits-sheet.js";
import { words } from "../src/cli/plan-screens/paint.js";
import { runPlansCommand } from "../src/cli/plans-command.js";
import { runTopUpCommand } from "../src/cli/topup-command.js";
import { signedInName } from "../src/core/relay-account/name.js";
import { FREE_PLAN, type PlanState, parsePlan, planToWire } from "../src/core/relay-account/plan.js";
import {
	cachedCredits,
	creditsToWire,
	parseCredits,
	type RelayCredits,
	refreshCredits,
	takeRunningLow,
	takeWelcomeBonus,
} from "../src/core/relay-credits/credits.js";
import { bonusEndsAt } from "../src/core/relay-credits/credits-wire.js";
import { estimateRange, taskLimitUsd } from "../src/core/relay-credits/limits.js";
import { saveWaitingTask, waitForCredits } from "../src/core/relay-credits/topup.js";
import { mergeRoster, type RelayModelsState } from "../src/core/relay-models/roster.js";
import type { TaskDraft } from "../src/core/tasks/draft.js";
import { newsLines } from "../src/modes/interactive/components/chat-header.js";
import { creditsGateFor } from "../src/modes/interactive/components/credits-card.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

/** GET /api/credits as relayevals.com's credits branch answers it (lib/billing/credits/answer.ts). */
const SITE_ANSWER = {
	currency: "usd",
	balance_cents: 2740,
	by_kind: { monthly_cents: 800, gift_cents: 0, topup_cents: 1940 },
	soonest_expiry: { at: "2027-02-17T00:00:00.000Z", cents: 800 },
	included_this_month_cents: 800,
	refills_on: "2027-02-17T00:00:00.000Z",
	entries: [
		{ type: "grant", kind: "topup", what: "topup", cents: 2500, at: "2027-01-20T00:00:00.000Z" },
		{
			type: "grant",
			kind: "gift",
			what: "welcome",
			cents: 1000,
			expires_at: "2026-12-17T00:00:00.000Z",
			at: "2026-11-17T00:00:00.000Z",
		},
	],
};

function credits(over: Partial<RelayCredits> = {}): RelayCredits {
	return { ...(parseCredits(SITE_ANSWER) as RelayCredits), ...over };
}

const NOW = Date.parse("2026-11-29T12:00:00.000Z");

describe("the site's credits, read", () => {
	it("reads the balance, its kinds, the refill and the welcome bonus, in cents or dollars", () => {
		const read = parseCredits(SITE_ANSWER);
		expect(read).toMatchObject({
			balance: 27.4,
			byKind: { monthly: 8, gift: 0, topup: 19.4 },
			includedThisMonth: 8,
			refillsOn: "2027-02-17T00:00:00.000Z",
			welcome: { amount: 10, expiresAt: "2026-12-17T00:00:00.000Z" },
			topups: [{ amount: 25 }],
		});
		expect(parseCredits({ balance: 3.5 })?.balance).toBe(3.5);
		// A site with credits off sends no block: nothing to show.
		expect(parseCredits(undefined)).toBeUndefined();
		expect(parseCredits({ plan: "free" })).toBeUndefined();
	});

	it("keeps the plan's credits block and display name through plan.json", () => {
		const plan = parsePlan({ plan: "pro", source: "personal", credits: SITE_ANSWER, display_name: "Maya\nRao" });
		expect(plan?.credits?.balance).toBe(27.4);
		expect(plan?.displayName).toBe("MayaRao");
		const again = parsePlan(planToWire(plan!));
		expect(again?.credits?.byKind.topup).toBe(19.4);
		expect(again?.displayName).toBe("MayaRao");
		// An older site: neither field, as before.
		expect(parsePlan({ plan: "free" })).not.toHaveProperty("credits");
	});
});

describe("the screens' words", () => {
	it("3 · the bonus lands", () => {
		const lines = bonusLines({
			bonus: { amount: 10, at: null, expiresAt: "2026-12-29T12:00:00.000Z" },
			plan: "free",
			cloudMinutes: 120,
			now: NOW,
		}).map(words);
		expect(lines).toEqual([
			"✓ $10.00 of credits added · good for 30 days",
			"✓ 2h of cloud time this month · every month on Free",
		]);
	});

	it("the status line: the credits in the shared words, the amount amber when low; the cloud time is not here", () => {
		expect(words(creditsStatus(credits(), false))).toBe("$27.40 credits");
		expect(words(creditsStatus(credits({ balance: 9.52 }), false))).toBe("$9.52 credits");
		expect(creditsStatus(credits({ balance: 0.4 }), true)[0]?.role).toBe("amber");
		expect(words(creditsStatus(credits({ balance: 0 }), false))).toBe("$0.00 credits");
		expect(creditsStatus(credits({ balance: 0 }), false)[0]?.role).toBe("amber");
	});

	it("5 · running low, one line, said once per fall", () => {
		const home = mkdtempSync(join(tmpdir(), "credits-low-"));
		try {
			const low = credits({ balance: 0.8, byKind: { monthly: 0, gift: 0.8, topup: 0 } });
			expect(takeRunningLow(credits({ balance: 10 }), home, NOW)).toBe(false);
			expect(takeRunningLow(low, home, NOW)).toBe(true);
			expect(takeRunningLow(low, home, NOW)).toBe(false);
			// Topped up, then down again: said again.
			expect(takeRunningLow(credits({ balance: 25 }), home, NOW)).toBe(false);
			expect(takeRunningLow(credits({ balance: 2 }), home, NOW)).toBe(true);
			expect(words(runningLowLine(low, NOW))).toBe(
				"● $0.80 of credits left. Your bonus ends in 18 days. relay topup adds from $10; /model switches to your own plan or key.",
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("the welcome bonus is said once", () => {
		const home = mkdtempSync(join(tmpdir(), "credits-bonus-"));
		try {
			expect(takeWelcomeBonus(credits(), home)?.amount).toBe(10);
			expect(takeWelcomeBonus(credits(), home)).toBeUndefined();
			expect(takeWelcomeBonus(credits({ welcome: null }), home)).toBeUndefined();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it("6 · at zero, as AtZero draws it", () => {
		const lines = atZeroLines(
			{ ownPlan: { agent: "claude", name: "Claude" }, refillsOn: "2026-12-17", cloud: true, plan: "free" },
			0,
		).map(words);
		expect(lines).toEqual([
			"● You're out of credits. Nothing was charged.",
			"",
			"    ✓ Your own plan or key keeps working",
			"    ✓ Checks run on this laptop once your cloud hours are used",
			"    ○ Relay's models are paused · $1 refill on Dec 17",
			"",
			"    Your task is saved. Pick how to run it:",
			"  ▸ 1. Run it on my Claude plan        free",
			"    2. Top up and run it               from $10",
			"    3. Leave it for later",
		]);
		// No plan of their own: two choices.
		expect(atZeroLines({ cloud: false, plan: "pro" }, 0).map(words).slice(-2)).toEqual([
			"  ▸ 1. Top up and run it               from $10",
			"    2. Leave it for later",
		]);
	});

	it("4 · how the task runs: the model, the estimate and the limit", () => {
		const estimate = estimateRange(0.26);
		expect(
			taskRunRows({ model: "GLM-4.7", estimate, limit: 0.5, plan: "free", asks: false, askOver: 1 }).map(words),
		).toEqual([
			"    Model   GLM-4.7                     about $0.26",
			"    Limit   stops at $0.50 a task on Free · your work is kept",
			"    Started on its own. Tasks expected over $1 ask first.",
		]);
		// D-117's estimate of a hard task on GLM-4.7, whose caching is unknown so counted as none: about $6.25.
		const qwen = relayRosterEntry("glm-4.7");
		const big = estimateRange(relayTaskEstimateUsd(qwen!, "hard"));
		expect(big).toEqual({ usd: 6.25, lowUsd: 3.13, highUsd: 9.38 });
		const rows = taskRunRows({
			model: "GLM-4.7",
			estimate: big,
			limit: 5,
			plan: "pro",
			asks: true,
			askOver: 1,
		});
		expect(words(rows[0]!)).toBe("    Model   GLM-4.7                     about $3.13–$9.38");
		// Past the limit: said before it starts, with the way out.
		expect(words(rows[3]!)).toBe(
			"    Likely more than its $5.00 limit: it stops there with its work kept. Your own Claude or ChatGPT plan runs it for nothing.",
		);
		// 23 Nov 2026: with the limit off on a paid plan, the card says there is none, and no "likely more" line.
		const none = taskRunRows({ model: "GLM-4.7", estimate: big, limit: 10_000, plan: "pro", asks: true, askOver: 1 });
		expect(none.map(words)).toEqual([
			"    Model   GLM-4.7                     about $3.13–$9.38",
			"    Limit   none on Pro · your credits stop it at zero, your work kept",
			"    An estimate, from the task's size and the model's price. Over $1.00, so Relay asks first.",
		]);
	});

	it("the limits: Free $0.50, Pro $5, Team $10, a paid plan's own setting", () => {
		expect(taskLimitUsd("free")).toBe(0.5);
		expect(taskLimitUsd("pro")).toBe(5);
		expect(taskLimitUsd("team")).toBe(10);
		expect(taskLimitUsd("pro", 7.5)).toBe(7.5);
		expect(taskLimitUsd("pro", 5000)).toBe(100);
		expect(taskLimitUsd("free", 7.5)).toBe(0.5);
		expect(taskLimitUsd("pro", "off")).toBe(10_000);
		expect(taskLimitUsd("free", "off")).toBe(0.5);
	});

	it("8 · relay plans: the table and this month's refill and top-ups", () => {
		initTheme("relay");
		const state: PlanState = {
			freshness: "server",
			plan: {
				...FREE_PLAN,
				plan: "pro",
				source: "personal",
				sandbox: {
					periodStart: "2027-01-17T00:00:00.000Z",
					usedMinutes: 0,
					allowanceMinutes: 300,
					packMinutes: 0,
					overageCapMinutes: 0,
					availableMinutes: 300,
				},
			},
		};
		// 23 Nov 2026: Pro includes $12 a month and Team $15 a seat, and every plan has every Relay model.
		const month = credits({ welcome: null, includedThisMonth: 12, byKind: { monthly: 12, gift: 0, topup: 19.4 } });
		expect(plansV5Body(state, month, 137, Date.parse("2027-01-20T12:00:00.000Z")).map(words)).toEqual([
			"                      Free            Pro ← you       Team",
			"  price               $0              $15 · $12       $25 · $20 a seat",
			"  credits a month     $1              $12             $15 a seat, pooled",
			"  cloud a month       2 h             5 h             10 h a seat, pooled",
			"  Relay's models      all             all             all",
			"  repos in the queue  1               any number      any number",
			"  unattended runs     no              ✓               ✓",
			"  own plan or key     free            free            free",
			"",
			`── Jan 17 · your Pro month started ${"─".repeat(74)}`,
			"",
			"✓ Refilled.",
			"    This month   $12.00 of credits · 5h cloud       resets Feb 17 · doesn't roll over",
			"    Top-ups      $19.40                             never expires · used last",
		]);
		// The person's own Pro column says what the site said this month included; another plan's, the pricing's.
		const said = plansV5Body(state, credits({ welcome: null, includedThisMonth: 13 }), 137, NOW).map(words);
		expect(said[2]).toBe("  credits a month     $1              $13             $15 a seat, pooled");
		const free = plansV5Body(
			{ ...state, plan: { ...state.plan, plan: "free" } },
			credits({ welcome: null }),
			137,
			NOW,
		);
		expect(free.map(words)[2]).toBe("  credits a month     $1              $12             $15 a seat, pooled");
	});

	// 20 Nov 2026: "bonus $9.97 · ends Nov 20" for a bonus that ends Dec 19. Nov 20 was `soonest_expiry`, the month's.
	it("the bonus says its own end (gift_expires_at), never the next credits to end, and no date when unknown", () => {
		initTheme("relay");
		const state: PlanState = { freshness: "server", plan: { ...FREE_PLAN, plan: "pro", source: "personal" } };
		const answer = {
			...SITE_ANSWER,
			by_kind: { monthly_cents: 800, gift_cents: 997, topup_cents: 0 },
			soonest_expiry: { at: "2026-11-20T00:00:00.000Z", cents: 800 },
			gift_expires_at: "2026-12-19T12:00:00.000Z",
			entries: [],
		};
		const read = parseCredits(answer) as RelayCredits;
		expect(read.giftExpiresAt).toBe("2026-12-19T12:00:00.000Z");
		expect(bonusEndsAt(read)).toBe("2026-12-19T12:00:00.000Z");
		// The cache keeps it: a cached copy reads back the same.
		expect(parseCredits(creditsToWire(read))?.giftExpiresAt).toBe("2026-12-19T12:00:00.000Z");
		const bonusRow = (credits: RelayCredits) =>
			plansV5Body(state, credits, 137)
				.map(words)
				.find((line) => line.trimStart().startsWith("Bonus"));
		expect(bonusRow(read)).toMatch(/\$9\.97\s+ends Dec 19 · used second$/u);
		expect(bonusRow(read)).not.toContain("Nov 20");
		// An older site sends no gift_expires_at and the welcome grant is not among the entries: no date at all.
		const older = parseCredits({ ...answer, gift_expires_at: undefined }) as RelayCredits;
		expect(older.giftExpiresAt).toBeNull();
		expect(bonusEndsAt(older)).toBeUndefined();
		expect(bonusRow(older)).toMatch(/\$9\.97\s+used second$/u);
		// The running-low line goes by the same end.
		const low = { ...read, balance: 0.8, byKind: { monthly: 0, gift: 0.8, topup: 0 } };
		expect(words(runningLowLine(low, NOW))).toContain("Your bonus ends in 20 days.");
	});

	/* Fixed 20 Nov 2026: the month's start was the site's sandbox period, the calendar month for a trial and, on the
	   billing day itself, a month early for a paid plan. */
	const SANDBOX = {
		periodStart: "2026-11-01T00:00:00.000Z",
		usedMinutes: 0,
		allowanceMinutes: 300,
		packMinutes: 175,
		overageCapMinutes: 500,
		availableMinutes: 475,
	};
	const TODAY = Date.parse("2026-11-20T10:00:00.000Z");
	const title = (state: PlanState, now: number) =>
		plansV5Body(state, credits({ welcome: null, refillsOn: null }), 137, now)
			.map(words)
			.find((line) => line.startsWith("── "));

	it("8 · relay plans: a trial's month starts the day the trial started, not the 1st", () => {
		const trial: PlanState = {
			freshness: "server",
			plan: {
				...FREE_PLAN,
				plan: "pro",
				source: "trial",
				trialEndsAt: "2026-12-04T09:30:00.000Z",
				sandbox: { ...SANDBOX, periodStart: "2026-11-01T00:00:00.000Z" },
			},
		};
		expect(planMonthStart(trial.plan, undefined, TODAY)).toBe("2026-11-20T09:30:00.000Z");
		expect(title(trial, TODAY)).toMatch(/^── Nov 20 · your Pro month started /u);
	});

	it("8 · relay plans: a paid month starts on its billing day, also on the billing day before the hour", () => {
		const paid: PlanState = {
			freshness: "server",
			plan: {
				...FREE_PLAN,
				plan: "pro",
				source: "personal",
				renewsAt: "2026-12-20T15:00:00.000Z",
				// What the site sent on the billing day before 15:00: a month early.
				sandbox: { ...SANDBOX, periodStart: "2026-10-20T15:00:00.000Z" },
			},
		};
		expect(title(paid, TODAY)).toMatch(/^── Nov 20 · your Pro month started /u);
		expect(title(paid, Date.parse("2026-12-05T00:00:00.000Z"))).toMatch(/^── Nov 20 · /u);
		// The day before the billing day, the month is still last month's.
		expect(title(paid, Date.parse("2026-11-19T23:00:00.000Z"))).toMatch(/^── Oct 20 · /u);
		// A month end held to a shorter month: renewing Mar 31, the month started Feb 28.
		expect(
			planMonthStart(
				{ ...paid.plan, renewsAt: "2027-03-31T00:00:00.000Z" },
				undefined,
				Date.parse("2027-03-10T00:00:00.000Z"),
			),
		).toBe("2027-02-28T00:00:00.000Z");
		// With no renewal date, the refill the site named; with neither, the site's period.
		expect(
			planMonthStart({ ...paid.plan, renewsAt: null }, credits({ refillsOn: "2026-12-20T00:00:00.000Z" }), TODAY),
		).toBe("2026-11-20T00:00:00.000Z");
		expect(planMonthStart({ ...paid.plan, renewsAt: null }, credits({ refillsOn: null }), TODAY)).toBe(
			"2026-10-20T15:00:00.000Z",
		);
	});

	it("relay plan: with credits, the month in cloud hours, top-up minutes and credits; without, as before", () => {
		const trial: PlanState = {
			freshness: "server",
			plan: {
				...FREE_PLAN,
				plan: "pro",
				source: "trial",
				trialEndsAt: "2026-12-04T09:30:00.000Z",
				limits: {
					...FREE_PLAN.limits,
					queueRepositories: null,
					unattended: true,
					router: true,
					sandboxChecks: true,
				},
				sandbox: { ...SANDBOX, usedMinutes: 70 },
			},
		};
		const lines = planLines(
			trial,
			credits({
				balance: 37.4,
				byKind: { monthly: 8, gift: 10, topup: 19.4 },
				refillsOn: "2026-12-20T00:00:00.000Z",
				soonestExpiry: { at: "2026-12-20T00:00:00.000Z", amount: 8 },
			}),
		);
		const month = lines.slice(lines.indexOf("Cloud hours this month:"));
		expect(month).toEqual([
			"Cloud hours this month:",
			"  used         1h 10m of 5h included · resets Dec 20",
			"  top-ups      2h 55m of cloud time left from top-ups · never expires",
			"When the month's hours and top-up time are gone, checks run on this machine and the run report says so.",
			"",
			"Credits: $37.40 (1 credit = $1), for Relay's models; cloud time comes with the plan and top-ups",
			"  this month   $8.00 · refills Dec 20 · doesn't roll over",
			"  bonus        $10.00 · ends Dec 17 · used second",
			"  top-ups      $19.40 · never expire · used last",
			"",
			"Billing:      relay downgrade",
			"Top up:       relay topup",
		]);
		const text = lines.join("\n");
		expect(text).not.toContain("Sandbox minutes");
		expect(text).not.toContain("pack cap");
		// The server sends no credits: the sandbox minutes, exactly as before.
		const before = planLines(trial);
		expect(before.slice(before.indexOf("Sandbox minutes this month:"))).toEqual([
			"Sandbox minutes this month:",
			"  used         70 of 300 included",
			"  available    475, counting 175 pack minutes bought and not yet used",
			"  pack cap     500 a month",
			"When a month's minutes and packs are gone, checks run on this machine and the run report says so.",
			"",
			"Billing:      relay downgrade",
		]);
	});

	it("item 22: What's new as three short lines under the banner", () => {
		initTheme("relay");
		const rows = newsLines({ version: "0.6.133", lines: ["One", "Two", "Three", "Four"] }, 80).map((row) =>
			row.replace(/\x1b\[[0-9;]*m/gu, ""),
		);
		expect(rows).toEqual(["", "What's new in 0.6.133", "  · One", "  · Two", "  · Three"]);
		expect(newsLines({ version: "0.6.133", lines: [] }, 80)).toEqual([]);
	});
});

describe("the task card's gate", () => {
	const roster = (plan: "free" | "pro", live?: Parameters<typeof mergeRoster>[0]): RelayModelsState => ({
		on: true,
		models: mergeRoster(live),
		plan,
		source: live ? "live" : "built-in",
	});

	const draft = (difficulty: "easy" | "hard", agents = ["relay"]): TaskDraft =>
		({
			request: "add rate limiting to uploads",
			title: "Add rate limiting to uploads",
			name: "upload-limits",
			profile: { kind: "feature", difficulty },
			requirements: [{ id: "R1", text: "uploads are limited" }],
			route: agents.map((agent) => ({ agent })),
		}) as unknown as TaskDraft;

	it("says nothing for a task on the person's own plan or key", () => {
		expect(
			creditsGateFor(draft("easy", ["claude"]), { model: "relay/auto", balance: 5, plan: "free", cloud: true }),
		).toBe(undefined);
		expect(creditsGateFor(draft("easy"), { model: "anthropic/claude", balance: 5, plan: "free", cloud: true })).toBe(
			undefined,
		);
	});

	it("starts an easy task on its own with its rows, and asks before a costly one", () => {
		const easy = creditsGateFor(draft("easy"), {
			model: "relay/auto",
			balance: 9.52,
			plan: "free",
			cloud: true,
			state: roster("free"),
		});
		expect(easy).toMatchObject({ kind: "run", limitUsd: 0.5, asks: false });
		const hard = creditsGateFor(draft("hard"), {
			model: "relay/auto",
			balance: 9.52,
			plan: "pro",
			cloud: true,
			state: roster("pro"),
		});
		expect(hard).toMatchObject({ kind: "run", limitUsd: 5, asks: true });
	});

	it("estimates with D-117's estimate, at the live roster's price when the site answered", () => {
		const live = {
			models: [{ slug: "glm-4.7", tier: "standard" as const, price: { input: 2, output: 2 } }],
		};
		const gate = creditsGateFor(draft("easy"), {
			model: "relay/glm-4.7",
			balance: 9.52,
			plan: "free",
			cloud: true,
			state: roster("free", live),
		});
		// 10 calls × (40,000 × $2 + 800 × $2) a million = $0.82.
		expect(gate?.kind === "run" && words(gate.rows[0]!)).toBe("    Model   GLM-4.7                     about $0.82");
		// The built-in roster's price until it has: $0.32.
		const builtIn = creditsGateFor(draft("easy"), {
			model: "relay/glm-4.7",
			balance: 9.52,
			plan: "free",
			cloud: true,
			state: roster("free"),
		});
		expect(builtIn?.kind === "run" && words(builtIn.rows[0]!)).toBe(
			"    Model   GLM-4.7                     about $0.32",
		);
		// Off, nothing is said: the queue could not run it on Relay's models.
		expect(
			creditsGateFor(draft("easy"), {
				model: "relay/auto",
				balance: 9.52,
				plan: "free",
				cloud: true,
				state: { on: false, why: "off" },
			}),
		).toBeUndefined();
	});

	it("at zero, saves the task and offers the person's own plan first", () => {
		const zero = creditsGateFor(draft("easy"), {
			model: "relay/auto",
			balance: 0,
			plan: "free",
			cloud: true,
			ownPlans: [{ agent: "claude", name: "Claude" }],
		});
		expect(zero).toMatchObject({ kind: "zero", choices: ["own", "topup", "later"], ownAgent: "claude" });
	});
});

describe("relay topup and relay plans, with a stand-in site", () => {
	let home: string;
	let logged: string[];

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "credits-topup-"));
		mkdirSync(join(home, "relay-account"), { recursive: true });
		writeFileSync(
			join(home, "relay-account", "account.json"),
			JSON.stringify({
				server: "https://site.test",
				producerId: "producer:1",
				token: "t",
				githubLogin: null,
				displayName: "maya",
			}),
		);
		logged = [];
	});

	afterEach(() => rmSync(home, { recursive: true, force: true }));

	it("opens /topup with nothing in the link, waits for the balance, says what was added and starts the saved task", async () => {
		const opened: string[] = [];
		const started: string[] = [];
		const answers = [credits({ balance: 0 }), credits({ balance: 0 }), credits({ balance: 25 })];
		saveWaitingTask({ repoPath: "/repo", taskId: "t0007", name: "stream-exports", at: "" }, home);
		let clock = 0;
		const code = await runTopUpCommand([], {
			agentDir: home,
			log: (line) => logged.push(line),
			openUrl: (url) => opened.push(url),
			credits: async () => answers.shift() ?? credits({ balance: 25 }),
			keys: { listen: () => () => {} },
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			pollMs: 1_000,
			startTask: async (task) => {
				started.push(task.taskId);
			},
			paint: (_role, text) => text,
		});
		expect(code).toBe(0);
		expect(opened).toEqual(["https://site.test/topup"]);
		expect(logged).toEqual([
			"Opening site.test/topup in your browser.",
			"https://site.test/topup",
			"Waiting for your top-up. Nothing is charged here; the page takes the payment. Ctrl+C stops waiting.",
			"✓ $25.00 added. Starting stream-exports.",
		]);
		expect(started).toEqual(["t0007"]);
	});

	it("prints the whole link on its own line, and says so when no browser opens (20 Nov 2026)", async () => {
		const run = (options: Parameters<typeof runTopUpCommand>[1]) =>
			runTopUpCommand(["--no-wait"], {
				agentDir: home,
				log: (line) => logged.push(line),
				credits: async () => credits({ balance: 0 }),
				paint: (_role, text) => text,
				...options,
			});
		// The opener failed (`open` or xdg-open missing, or it exited with an error).
		expect(await run({ openUrl: async () => false })).toBe(0);
		expect(logged).toEqual(["Couldn't open a browser. Open this link:", "https://site.test/topup"]);
		// Over SSH no browser is tried at all.
		logged = [];
		expect(await run({ env: { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" } })).toBe(0);
		expect(logged).toEqual([
			"This is an SSH session, so no browser opens here. Open this link:",
			"https://site.test/topup",
		]);
		// Opened: the same link under the line that says so.
		logged = [];
		expect(await run({ openUrl: async () => true })).toBe(0);
		expect(logged).toEqual(["Opening site.test/topup in your browser.", "https://site.test/topup"]);
	});

	it("stops waiting on Esc, and says a later top-up still arrives", async () => {
		let press: ((key: string) => void) | undefined;
		let clock = 0;
		const code = await runTopUpCommand([], {
			agentDir: home,
			log: (line) => logged.push(line),
			openUrl: () => {},
			credits: async () => credits({ balance: 0 }),
			keys: {
				listen: (onKey) => {
					press = onKey;
					return () => {};
				},
			},
			sleep: async (ms) => {
				clock += ms;
				if (clock > 5_000) press?.("\u001b");
			},
			now: () => clock,
			paint: (_role, text) => text,
		});
		expect(code).toBe(0);
		expect(logged.at(-1)).toBe("Stopped waiting. A top-up made later still arrives: relay plans shows it.");
	});

	it("waitForCredits gives up after its time", async () => {
		let clock = 0;
		const outcome = await waitForCredits(credits(), {
			credits: async () => credits(),
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			timeoutMs: 10_000,
		});
		expect(outcome).toEqual({ kind: "timeout" });
	});

	it("reads /api/credits, keeps it, and says nothing when the site has credits off", async () => {
		const fetch = (async (url: string) =>
			new Response(JSON.stringify(SITE_ANSWER), {
				status: url.endsWith("/api/credits") ? 200 : 404,
			})) as typeof globalThis.fetch;
		expect((await refreshCredits({ agentDir: home, ports: { fetch } }))?.credits.balance).toBe(27.4);
		expect(cachedCredits(home)?.credits.balance).toBe(27.4);
		const off = (async () => new Response("{}", { status: 404 })) as unknown as typeof globalThis.fetch;
		expect(await refreshCredits({ agentDir: home, ports: { fetch: off } })).toBeUndefined();
		expect(cachedCredits(home)).toBeUndefined();
	});

	it("a slower plan answer with an older balance does not put the balance back up (24 Nov 2026)", () => {
		// A customer saw $10.00, $9.80, then $9.90: the plan's copy came back last with the balance from before a spend.
		const write = (name: string, value: unknown) => writeFileSync(join(home, name), JSON.stringify(value));
		const at = (minute: number) => new Date(Date.parse("2026-11-24T19:00:00.000Z") + minute * 60_000).toISOString();
		const planWith = (balance: number) =>
			planToWire(parsePlan({ plan: "free", source: "personal", credits: { balance } })!);
		write("credits.json", {
			server: "https://site.test",
			producerId: "producer:1",
			fetchedAt: at(0),
			credits: { balance: 9.8 },
		});
		write("plan.json", {
			server: "https://site.test",
			producerId: "producer:1",
			fetchedAt: at(1),
			plan: planWith(9.9),
		});
		const now = Date.parse(at(2));
		expect(cachedCredits(home, now)?.credits.balance).toBe(9.8);
		// Read close together the other way round, the lower still shows.
		write("plan.json", {
			server: "https://site.test",
			producerId: "producer:1",
			fetchedAt: at(1),
			plan: planWith(9.7),
		});
		expect(cachedCredits(home, now)?.credits.balance).toBe(9.7);
		// A plan read long after the credits is the newer one, a top-up included.
		write("plan.json", {
			server: "https://site.test",
			producerId: "producer:1",
			fetchedAt: at(30),
			plan: planWith(34.8),
		});
		expect(cachedCredits(home, Date.parse(at(31)))?.credits.balance).toBe(34.8);
	});

	it("item 14: a Google or Agent ID account is shown by the name the site gave it", () => {
		expect(signedInName(home)).toBe("maya");
	});

	it("relay plans shows v5's table when the account has credits, and RT01's when it does not", async () => {
		const state: PlanState = { freshness: "cache", plan: { ...FREE_PLAN, source: "none" } };
		await runPlansCommand([], {
			agentDir: home,
			log: (line) => logged.push(line),
			plan: async () => state,
			usage: () => [],
			interactive: false,
			columns: 137,
			paint: (_role, text) => text,
			where: [],
			credits: async () => credits({ balance: 1 }),
		});
		expect(logged.join("\n")).toContain("credits a month     $1");
		logged = [];
		await runPlansCommand([], {
			agentDir: home,
			log: (line) => logged.push(line),
			plan: async () => state,
			usage: () => [],
			interactive: false,
			columns: 137,
			paint: (_role, text) => text,
			where: [],
			credits: async () => undefined,
		});
		expect(logged.join("\n")).not.toContain("credits a month");
		expect(logged.join("\n")).toContain("price (yearly · monthly)");
	});
});
