/**
 * Sign in after $20 of work in a chat (D-71): the footer line, the heads-up, the grace reminder, the gate, the saved
 * message and the sign-in, rendered without a terminal. The copy is the approved copy, word for word.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Container } from "@relay/tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getModelCatalogCachePath } from "../src/core/model-catalog-cache.js";
import { FREE_PLAN, PLAN_LIMITS, type PlanState, type RelayPlan } from "../src/core/relay-account/plan.js";
import { readSpendLedger, spendLedgerPath, updateSpendLedger } from "../src/core/relay-account/spend.js";
import { type RelayAccount, relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import type { RelaySignInState } from "../src/modes/interactive/components/relay-sign-in.js";
import { machineWord } from "../src/modes/interactive/components/spend-gate-panel.js";
import type { RelaySignInDriver } from "../src/modes/interactive/relay-sign-in-flow.js";
import {
	formatDay,
	OFFLINE_LINE,
	PLAN_AFTER_SIGN_IN_MS,
	SAVED_MESSAGE_PLACEHOLDER,
	SpendGateController,
	type SpendGateHost,
	TRIAL_LINE,
} from "../src/modes/interactive/spend-gate.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const ESC = String.fromCharCode(27);
const STYLE_CODES = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const machine = machineWord();

function plain(lines: string[]): string {
	return lines
		.join("\n")
		.replace(STYLE_CODES, "")
		.replace(/[│╭╮╰╯─▌]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function agentDir(totalUsd: number, extra: Record<string, string> = {}): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-spend-ui-"));
	dirs.push(dir);
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(dir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since, ...extra }),
	);
	return dir;
}

function account(): RelayAccount {
	return {
		server: "https://relayevals.com",
		producerId: `producer:${"a".repeat(64)}`,
		token: "tok_test_not_real",
		githubLogin: "dana",
		linkedAt: "2026-10-13T00:00:00.000Z",
	};
}

/** The plan relayevals.com would answer: Pro from the trial, or from a subscription. */
function proPlan(source: RelayPlan["source"]): PlanState {
	return {
		plan: {
			...FREE_PLAN,
			plan: "pro",
			source,
			limits: PLAN_LIMITS.pro,
			trialEndsAt: source === "trial" ? "2026-10-27T00:00:00.000Z" : null,
		},
		freshness: "server",
	};
}

/** Never answers: the plan service is slow or gone. */
const NO_ANSWER = (): Promise<PlanState> => new Promise<PlanState>(() => {});

let quitCalls = 0;

function harness(
	dir: string,
	now?: () => number,
	readPlan: () => Promise<PlanState> = async () => proPlan("personal"),
) {
	const container = new Container();
	const said: Array<[string, string]> = [];
	const sent: string[] = [];
	const placeholders: Array<string | undefined> = [];
	const typed: string[] = [];
	const reasons: string[] = [];
	let setState: ((state: RelaySignInState) => void) | undefined;
	let onLinked: ((account: RelayAccount) => void) | undefined;
	const driver = {
		start: vi.fn(async () => {
			setState?.({ phase: "starting" });
		}),
		cancel: vi.fn(() => setState?.({ phase: "idle" })),
		dispose: vi.fn(),
		openVerificationPage: vi.fn(),
	};
	const host: SpendGateHost = {
		container,
		requestRender: () => {},
		focus: () => {},
		focusEditor: () => {},
		typeIntoEditor: (key) => typed.push(key),
		quit: () => {
			quitCalls++;
		},
		setPlaceholder: (text) => placeholders.push(text),
		createDriver: (state, linked, reason) => {
			setState = state;
			onLinked = linked;
			reasons.push(reason);
			return driver as unknown as RelaySignInDriver;
		},
		browserAvailable: true,
		send: async (text) => {
			sent.push(text);
		},
		say: (line, tone) => said.push([tone, line]),
		// Never the network: each test says what the plan service answers.
		readPlan,
		agentDir: dir,
		...(now ? { now } : {}),
	};
	const gate = new SpendGateController(host);
	const screen = () => plain(container.children.flatMap((child) => child.render(120)));
	const press = (key: string) => {
		const panel = container.children[0] as { handleInput(data: string): void } | undefined;
		panel?.handleInput(key);
	};
	return {
		gate,
		screen,
		press,
		said,
		sent,
		placeholders,
		typed,
		reasons,
		driver,
		state: (next: RelaySignInState) => setState?.(next),
		linked: (who: RelayAccount) => {
			saveRelayAccount(who, relayAccountPath(dir));
			onLinked?.(who);
		},
	};
}

describe("sign in after $20 of work, in a chat", () => {
	beforeAll(() => initTheme("dark"));
	// D-71 as it is with sign in first off; on by default, it retires the $20.
	const switchBefore = process.env.RELAY_SIGN_IN_FIRST;
	beforeEach(() => {
		process.env.RELAY_SIGN_IN_FIRST = "0";
	});
	afterEach(() => {
		if (switchBefore === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
		else process.env.RELAY_SIGN_IN_FIRST = switchBefore;
	});

	it("counts towards $20 in the footer from $10, in whole dollars, until signed in", () => {
		expect(new SpendGateController({ ...harnessHost(agentDir(9.99)) }).footerLabel()).toBeUndefined();
		expect(harness(agentDir(10.99)).gate.footerLabel()).toBe("$10 of $20 before sign-in");
		expect(harness(agentDir(16.4)).gate.footerLabel()).toBe("$16 of $20 before sign-in");
		expect(harness(agentDir(23)).gate.footerLabel()).toBe("$20 of work done · sign in to keep going");
		const signedIn = agentDir(23);
		saveRelayAccount(account(), relayAccountPath(signedIn));
		expect(harness(signedIn).gate.footerLabel()).toBeUndefined();
	});

	it("lets a prompt through below $20, and in grace", () => {
		expect(harness(agentDir(19.99)).gate.submitPrompt("go", undefined)).toBe(false);
		const grace = agentDir(30, { graceUntil: new Date(Date.now() + 86_400_000).toISOString() });
		expect(harness(grace).gate.submitPrompt("go", undefined)).toBe(false);
	});

	it("SAVES A NEW PROMPT PAST $20 and shows the gate, word for word; Esc leaves it saved", () => {
		const ui = harness(agentDir(21));
		expect(ui.gate.submitPrompt("now run it against a real bounty", undefined)).toBe(true);
		expect(ui.placeholders.at(-1)).toBe(SAVED_MESSAGE_PLACEHOLDER);
		expect(SAVED_MESSAGE_PLACEHOLDER).toBe("Your message is saved. Sign in to send it.");
		expect(ui.screen()).toBe(
			plain([
				"Sign in to keep going",
				`You've done $20 of work with Relay on this ${machine}. Relay is still free, and signing in gets you more of it:`,
				"· Pro free for 14 days. Relay keeps working overnight on every repo, even after you close the terminal.",
				"· Apps in one click. Add Linear, Figma, Sentry and 20 more on relayevals.com, and they're ready here.",
				`· Every ${machine} in one place. Send keys, apps and secrets to any of your machines from the browser.`,
				`One minute with GitHub. Your message is saved and goes out the moment you're back. We see this ${machine}'s name and what each session cost. On your own plan or API key, Relay never sees your code or prompts. On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.`,
				"[Enter] Sign in with GitHub [Esc] Not now, I'm just reading",
				"The two of us who build Relay",
			]),
		);
		ui.press(ESC);
		expect(ui.screen()).toBe("");
		expect(ui.placeholders.at(-1)).toBe(SAVED_MESSAGE_PLACEHOLDER);
		expect(ui.sent).toEqual([]);
		// Any new prompt brings the panel back.
		expect(ui.gate.submitPrompt("try again", undefined)).toBe(true);
		expect(ui.screen()).toContain("Sign in to keep going");
	});

	it("signs in from the gate, then sends the saved message by itself", async () => {
		const ui = harness(agentDir(21));
		ui.gate.submitPrompt("now run it against a real bounty", undefined);
		ui.press("\r");
		expect(ui.reasons).toEqual(["spend-gate"]);
		expect(ui.driver.start).toHaveBeenCalledTimes(1);
		ui.state({
			phase: "waiting",
			userCode: "QXKD-7HTP",
			verificationUri: "https://relayevals.com/device",
			secondsRemaining: 892,
		});
		expect(ui.screen()).toBe(
			plain([
				"Almost there",
				"Your browser just opened with the code filled in. Approve it there and come back here.",
				"Open relayevals.com/device (works from your phone too)",
				"Code QXKD-7HTP",
				"Waiting. The code is good for 14:52. Press q to stop.",
			]),
		);
		// q stops, and the gate is back with the message still saved.
		ui.press("q");
		expect(ui.driver.cancel).toHaveBeenCalled();
		expect(ui.screen()).toContain("Sign in to keep going");
		ui.press("\r");
		ui.linked(account());
		expect(ui.placeholders.at(-1)).toBeUndefined();
		await vi.waitFor(() => expect(ui.sent).toEqual(["now run it against a real bounty"]));

		// A plan from a subscription, or a trial already used: nothing is said about it.
		expect(ui.said).toEqual([["success", "You're in, @dana. Sending your message now."]]);
		expect(ui.screen()).toBe("");
		expect(ui.gate.footerLabel()).toBeUndefined();
	});

	it("says what went wrong in one line and offers Enter to try again, keeping the message", () => {
		const ui = harness(agentDir(21));
		ui.gate.submitPrompt("saved", undefined);
		ui.press("\r");
		ui.state({ phase: "failed", message: "The code expired before it was approved." });
		expect(ui.screen()).toBe(
			plain([
				"Sign in to keep going",
				"The code expired before it was approved.",
				"[Enter] Try again [Esc] Not now",
			]),
		);
		ui.press("\r");
		expect(ui.driver.start).toHaveBeenCalledTimes(2);
		expect(ui.sent).toEqual([]);
	});

	it("keeps a side question back too, and asks it again in its own pane after the sign-in", async () => {
		const ui = harness(agentDir(21));
		const asked: string[] = [];
		expect(
			ui.gate.submitPrompt("/btw what does this regex match?", undefined, async () => {
				asked.push("what does this regex match?");
			}),
		).toBe(true);
		expect(ui.screen()).toContain("Sign in to keep going");
		ui.press("\r");
		ui.linked(account());
		await vi.waitFor(() => expect(asked).toEqual(["what does this regex match?"]));
		expect(ui.sent).toEqual([]);
	});

	it("steps aside for typing: the key reaches the editor", () => {
		const ui = harness(agentDir(21));
		ui.gate.submitPrompt("saved", undefined);
		ui.press("/");
		expect(ui.screen()).toBe("");
		expect(ui.typed).toEqual(["/"]);
	});

	it("does not gate offline, and says so once", () => {
		const dir = agentDir(21);
		mkdirSync(join(dir, "catalog"), { recursive: true });
		writeFileSync(
			getModelCatalogCachePath(dir),
			JSON.stringify({ version: 1, url: "https://x.test", checkedAt: Date.now() - 60_000, fetchedAt: 0 }),
		);
		const ui = harness(dir);
		expect(ui.gate.submitPrompt("go", undefined)).toBe(false);
		expect(ui.gate.submitPrompt("go again", undefined)).toBe(false);
		expect(ui.said).toEqual([["warning", OFFLINE_LINE]]);
		expect(OFFLINE_LINE).toBe(
			"You're offline, so keep going. We'll ask you to sign in when relayevals.com answers again.",
		);
	});

	it("shows the heads-up once ever, after a reply, and L puts it off", () => {
		const dir = agentDir(15.1);
		const ui = harness(dir);
		ui.gate.afterReply();
		expect(ui.screen()).toBe(
			plain([
				`Heads-up: you're at $15 of work with Relay on this ${machine}. At $20 we'll ask you to sign in with GitHub. It's free and takes a minute. Want to get it out of the way now?`,
				"[Enter] Sure, sign in [L] Later",
			]),
		);
		expect(readSpendLedger(dir)?.headsUpShownAt).toBeDefined();
		ui.press("L");
		expect(ui.screen()).toBe("");
		ui.gate.afterReply();
		expect(ui.screen()).toBe("");
		expect(harness(dir).screen()).toBe("");
	});

	it("signs in from the heads-up with its own reason, and has nothing to send", () => {
		const ui = harness(agentDir(16));
		ui.gate.afterReply();
		ui.press("\r");
		expect(ui.reasons).toEqual(["heads-up"]);
		ui.linked(account());
		expect(ui.said[0]).toEqual(["success", "You're in, @dana."]);
		expect(ui.sent).toEqual([]);
	});

	it("reminds a machine in grace at most once a day, naming the day the gate starts", () => {
		let now = Date.parse("2026-10-13T12:00:00.000Z");
		const until = Date.parse("2026-10-18T12:00:00.000Z");
		const dir = agentDir(30.7, { graceUntil: new Date(until).toISOString() });
		const ui = harness(dir, () => now);
		ui.gate.afterReply();
		expect(ui.screen()).toBe(
			plain([
				`You've done $30 of work with Relay on this ${machine}. From ${formatDay(until)} we'll ask you to sign in with GitHub. It's free and takes a minute. Want to do it now?`,
				"[Enter] Sure, sign in [L] Later",
			]),
		);
		ui.press(ESC);
		now += 3_600_000;
		ui.gate.afterReply();
		expect(ui.screen()).toBe("");
		now += 24 * 3_600_000;
		ui.gate.afterReply();
		expect(ui.screen()).toContain("we'll ask you to sign in");
		ui.press("\r");
		expect(ui.reasons).toEqual(["grace"]);
	});

	it("says the trial is on after a sign-in that started it, before the message goes out", async () => {
		const ui = harness(agentDir(21), undefined, async () => proPlan("trial"));
		ui.gate.submitPrompt("go on", undefined);
		ui.press("\r");
		ui.linked(account());
		await vi.waitFor(() => expect(ui.sent).toEqual(["go on"]));
		expect(ui.said).toEqual([
			["success", "You're in, @dana. Sending your message now."],
			["dim", "Your 14-day Pro trial is on: Relay keeps working overnight on every repo."],
		]);
		expect(TRIAL_LINE).toBe("Your 14-day Pro trial is on: Relay keeps working overnight on every repo.");
	});

	it("says nothing about the plan on Free, when it cannot be read, or when it is not read in time", async () => {
		for (const readPlan of [
			async () => ({ plan: FREE_PLAN, freshness: "server" }) satisfies PlanState,
			async () => ({ plan: FREE_PLAN, freshness: "offline", note: "unreachable" }) satisfies PlanState,
			async (): Promise<PlanState> => {
				throw new Error("no");
			},
		]) {
			const ui = harness(agentDir(21), undefined, readPlan);
			ui.gate.submitPrompt("go on", undefined);
			ui.press("\r");
			ui.linked(account());
			await vi.waitFor(() => expect(ui.sent).toEqual(["go on"]));
			expect(ui.said).toEqual([["success", "You're in, @dana. Sending your message now."]]);
		}

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const ui = harness(agentDir(21), undefined, NO_ANSWER);
			ui.gate.submitPrompt("go on", undefined);
			ui.press("\r");
			ui.linked(account());
			await vi.advanceTimersByTimeAsync(PLAN_AFTER_SIGN_IN_MS - 1);
			expect(ui.sent).toEqual([]);
			await vi.advanceTimersByTimeAsync(1);
			expect(ui.sent).toEqual(["go on"]);
			expect(ui.said).toEqual([["success", "You're in, @dana. Sending your message now."]]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("names the day in grace, and says when it will ask while offline, in the footer", () => {
		const until = Date.parse("2026-10-18T12:00:00.000Z");
		const grace = agentDir(32.9, { graceUntil: new Date(until).toISOString() });
		expect(harness(grace, () => Date.parse("2026-10-13T12:00:00.000Z")).gate.footerLabel()).toBe(
			`$32 of work · sign in by ${formatDay(until)}`,
		);
		const offline = agentDir(21.5);
		mkdirSync(join(offline, "catalog"), { recursive: true });
		writeFileSync(
			getModelCatalogCachePath(offline),
			JSON.stringify({ version: 1, url: "https://x.test", checkedAt: Date.now() - 60_000, fetchedAt: 0 }),
		);
		expect(harness(offline).gate.footerLabel()).toBe("$21 of work · we'll ask when you're back online");
	});

	it("names the day as a person reads it", () => {
		expect(formatDay(new Date(2026, 9, 18, 12).getTime())).toBe("Sunday, 18 Oct");
	});

	it("sends a saved message once the machine signed in another way", async () => {
		const dir = agentDir(21);
		const ui = harness(dir);
		ui.gate.submitPrompt("saved for later", undefined);
		saveRelayAccount(account(), relayAccountPath(dir));
		ui.gate.resumeIfSignedIn();
		await Promise.resolve();
		expect(ui.sent).toEqual(["saved for later"]);
		expect(ui.screen()).toBe("");
	});

	it("says once at start that scheduled check-ins are waiting", () => {
		const dir = agentDir(21);
		updateSpendLedger(
			(ledger) => {
				ledger.checkInsPausedAt = new Date().toISOString();
			},
			{ agentDir: dir },
		);
		const ui = harness(dir);
		ui.gate.atStart();
		ui.gate.atStart();
		expect(ui.said).toEqual([["warning", "Your scheduled check-ins are waiting until you sign in."]]);
	});
});

/* SIGN IN FIRST (D-81), switched on: the same screens ask before any work, in their own words. Off, everything above
   holds as it is. */
describe("sign in first, in a chat", () => {
	const switchBefore = process.env.RELAY_SIGN_IN_FIRST;
	beforeAll(() => initTheme("dark"));
	beforeEach(() => {
		process.env.RELAY_SIGN_IN_FIRST = "1";
	});
	afterEach(() => {
		if (switchBefore === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
		else process.env.RELAY_SIGN_IN_FIRST = switchBefore;
	});

	/** A machine whose place under sign in first is recorded: new (no grace), or one that already used Relay. */
	function placed(totalUsd: number, graceUntil?: number): string {
		const since = new Date(Date.now() - 3_600_000).toISOString();
		return agentDir(totalUsd, {
			signInFirstSince: since,
			...(graceUntil !== undefined ? { signInFirstGraceUntil: new Date(graceUntil).toISOString() } : {}),
		});
	}

	it("keeps a new person's first prompt for the sign-in, and says why in plain words", async () => {
		const ui = harness(placed(0));
		expect(ui.gate.footerLabel()).toBe("sign in to Relay to keep going");
		expect(ui.gate.submitPrompt("fix the failing test", undefined)).toBe(true);
		expect(ui.placeholders.at(-1)).toBe(SAVED_MESSAGE_PLACEHOLDER);
		expect(ui.screen()).toBe(
			plain([
				"Sign in to Relay free · takes a minute",
				"❯ 1. Continue with GitHub",
				"2. Continue with Google",
				"3. Continue with Agent ID",
				"· Pro free for 14 days. Relay keeps working overnight, on every repo.",
				"· Apps in one click. Linear, Figma, Sentry and 20 more, ready here.",
				`· Every ${machine} in one place. Keys, apps and secrets, from the browser.`,
				`We see this ${machine}'s name and what each session cost.`,
				"On your own plan or API key, Relay never sees your code or prompts.",
				"On Relay's models they go via Relay to Amazon Bedrock. Relay keeps no text.",
				"↑↓ choose · enter continue · ctrl+c quit",
			]),
		);
		ui.press("\r");
		// The same device flow and reason as D-71's gate: nothing new is sent.
		expect(ui.reasons).toEqual(["spend-gate"]);
		ui.press("q");
		expect(ui.screen()).toContain("Sign in to Relay");
		ui.press("\r");
		ui.linked(account());
		await vi.waitFor(() => expect(ui.sent).toEqual(["fix the failing test"]));
		expect(ui.gate.footerLabel()).toBeUndefined();
	});

	it("lists GitHub, Google and Agent ID, and opens the sign-in on the one picked", () => {
		const ui = harness(agentDir(0));
		void ui.gate.requireSignIn();
		// Enter takes the row the cursor is on: GitHub first.
		ui.press("\r");
		expect(ui.driver.start).toHaveBeenLastCalledWith("github");
		ui.press("q");
		// ↓ moves the cursor and the screen shows it; Enter takes that row.
		ui.press("\x1b[B");
		expect(ui.screen()).toContain("❯ 2. Continue with Google");
		ui.press("\r");
		expect(ui.driver.start).toHaveBeenLastCalledWith("google");
		ui.press("q");
		// A row's number picks it at once.
		ui.press("3");
		expect(ui.driver.start).toHaveBeenLastCalledWith("agentid");
		// A sign-in that failed tries the same way again.
		ui.state({ phase: "failed", message: "Could not reach relayevals.com." });
		ui.press("\r");
		expect(ui.driver.start).toHaveBeenLastCalledWith("agentid");
		expect(ui.driver.start).toHaveBeenCalledTimes(4);
	});

	it("opens on the sign-in and lets nothing past it until signed in", async () => {
		const ui = harness(agentDir(4));
		let released = false;
		void ui.gate.requireSignIn().then(() => {
			released = true;
		});
		expect(ui.screen()).toContain("1. Continue with GitHub");
		expect(ui.screen()).not.toContain("Not now");
		// Esc and typing do nothing.
		ui.press(ESC);
		ui.press("h");
		expect(ui.screen()).toContain("1. Continue with GitHub");
		// Stopping a sign-in comes back here, and a failed one offers no way round.
		ui.press("\r");
		ui.press("q");
		expect(ui.screen()).toContain("1. Continue with GitHub");
		ui.press("\r");
		ui.linked(account());
		await vi.waitFor(() => expect(released).toBe(true));
		expect(ui.screen()).toBe("");
	});

	it("quits on Ctrl+C from the required sign-in", () => {
		const before = quitCalls;
		const ui = harness(agentDir(0));
		void ui.gate.requireSignIn();
		ui.press("\x03");
		expect(quitCalls).toBe(before + 1);
	});

	it("does not hold a machine that is signed in, or offline", async () => {
		const signedIn = agentDir(0);
		saveRelayAccount(account(), relayAccountPath(signedIn));
		const ui = harness(signedIn);
		await ui.gate.requireSignIn();
		expect(ui.screen()).toBe("");
	});

	it("asks once the seven days are over, never stopping a reply", () => {
		const now = Date.parse("2026-10-23T12:00:00.000Z");
		const ui = harness(placed(4, now - 1), () => now);
		ui.gate.afterReply();
		expect(ui.screen()).toBe("");
		expect(ui.gate.submitPrompt("next thing", undefined)).toBe(true);
		expect(ui.screen()).toContain("Sign in to Relay");
	});

	it("does not keep anything back offline, and says so once", () => {
		const dir = placed(0);
		mkdirSync(join(dir, "catalog"), { recursive: true });
		writeFileSync(
			getModelCatalogCachePath(dir),
			JSON.stringify({ version: 1, url: "https://x.test", checkedAt: Date.now() - 60_000, fetchedAt: 0 }),
		);
		const ui = harness(dir);
		expect(ui.gate.footerLabel()).toBe("not signed in · we'll ask when you're back online");
		expect(ui.gate.submitPrompt("go", undefined)).toBe(false);
		expect(ui.gate.submitPrompt("go again", undefined)).toBe(false);
		expect(ui.said).toEqual([["warning", OFFLINE_LINE]]);
	});

	it("is not asked of a machine that is signed in", () => {
		const signedIn = placed(0);
		saveRelayAccount(account(), relayAccountPath(signedIn));
		const ui = harness(signedIn);
		expect(ui.gate.submitPrompt("go", undefined)).toBe(false);
		expect(ui.gate.footerLabel()).toBeUndefined();
	});

	it("off, the same machine is not asked at all", () => {
		process.env.RELAY_SIGN_IN_FIRST = "0";
		const ui = harness(placed(0));
		expect(ui.gate.footerLabel()).toBeUndefined();
		expect(ui.gate.submitPrompt("go", undefined)).toBe(false);
	});
});

function harnessHost(dir: string): SpendGateHost {
	return {
		container: new Container(),
		requestRender: () => {},
		focus: () => {},
		focusEditor: () => {},
		typeIntoEditor: () => {},
		setPlaceholder: () => {},
		createDriver: () => ({}) as RelaySignInDriver,
		browserAvailable: true,
		send: async () => {},
		say: () => {},
		agentDir: dir,
	};
}
