/**
 * Sign in after $20 of work (D-71): the count on the machine, the rule, and the one-time backfill. No network.
 */

import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getModelCatalogCachePath } from "../src/core/model-catalog-cache.js";
import {
	addSpend,
	backfillSpendOnce,
	CHECK_INS_WAITING,
	checkInMayStart,
	lineSpend,
	personPresent,
	readSpendLedger,
	SPEND_GATE_EXIT_CODE,
	SPEND_GRACE_MS,
	spendGateHolds,
	spendGateNeedsYou,
	spendGateQueueRefusal,
	spendGateRefusalLines,
	spendGateState,
	spendGateWarning,
	spendLedgerPath,
	spendRunDecision,
	takeCheckInsWaitingNotice,
	updateSpendLedger,
	wholeDollars,
} from "../src/core/relay-account/spend.js";
import { clearRelayAccount, relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";

const dirs: string[] = [];
// D-71 as it is with sign in first off (RELAY_SIGN_IN_FIRST=0); on by default, it retires the $20 (sign-in-first.test.ts).
const switchBefore = process.env.RELAY_SIGN_IN_FIRST;
beforeEach(() => {
	process.env.RELAY_SIGN_IN_FIRST = "0";
});
afterEach(() => {
	if (switchBefore === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
	else process.env.RELAY_SIGN_IN_FIRST = switchBefore;
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function agentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-spend-"));
	dirs.push(dir);
	return dir;
}

function seed(dir: string, totalUsd: number, extra: Record<string, string> = {}): void {
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(dir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since, ...extra }),
	);
}

function signIn(dir: string): void {
	saveRelayAccount(
		{
			server: "https://relayevals.com",
			producerId: `producer:${"a".repeat(64)}`,
			token: "tok_test_not_real",
			githubLogin: "dana",
			linkedAt: "2026-10-01T00:00:00.000Z",
		},
		relayAccountPath(dir),
	);
}

/** The model catalogue's record of its last attempt: the reachability signal the gate reads. */
function catalogue(dir: string, checkedAgoMs: number, fetchedAgoMs?: number): void {
	const now = Date.now();
	mkdirSync(join(dir, "catalog"), { recursive: true });
	writeFileSync(
		getModelCatalogCachePath(dir),
		JSON.stringify({
			version: 1,
			url: "https://relayevals.com/harness/models/catalog.v1.json",
			checkedAt: now - checkedAgoMs,
			...(fetchedAgoMs === undefined ? {} : { fetchedAt: now - fetchedAgoMs }),
		}),
	);
}

describe("the count on the machine", () => {
	it("adds each priced message to one 0600 ledger, and creates it on the first", () => {
		const dir = agentDir();
		expect(readSpendLedger(dir)).toBeUndefined();
		addSpend(0.75, { agentDir: dir });
		addSpend(1.5, { agentDir: dir });
		addSpend(0, { agentDir: dir });
		addSpend(Number.NaN, { agentDir: dir });
		addSpend(-3, { agentDir: dir });

		const ledger = readSpendLedger(dir);
		expect(ledger?.totalUsd).toBe(2.25);
		expect(Date.parse(ledger?.countedSince ?? "")).not.toBeNaN();
		expect(statSync(spendLedgerPath(dir)).mode & 0o777).toBe(0o600);
	});

	it("starts counting just before the message that created it, so the backfill never reads that message too", () => {
		const dir = agentDir();
		const at = Date.parse("2026-10-13T10:00:00.000Z");
		addSpend(1, { agentDir: dir, at, now: at + 50 });
		expect(readSpendLedger(dir)?.countedSince).toBe(new Date(at - 1).toISOString());
	});

	it("never throws, even where the ledger cannot be written", () => {
		const dir = agentDir();
		writeFileSync(join(dir, "not-a-dir"), "");
		expect(() => addSpend(1, { agentDir: join(dir, "not-a-dir", "agent") })).not.toThrow();
	});

	it("reads a damaged ledger as none, and starts again", () => {
		const dir = agentDir();
		writeFileSync(spendLedgerPath(dir), "{not json");
		expect(readSpendLedger(dir)).toBeUndefined();
		addSpend(2, { agentDir: dir });
		expect(readSpendLedger(dir)?.totalUsd).toBe(2);
	});
});

describe("spendGateState", () => {
	it("goes free, footer from $10, heads-up at $15, gated at $20", () => {
		const dir = agentDir();
		const at = (total: number) => {
			seed(dir, total);
			return spendGateState({ agentDir: dir }).state;
		};
		expect(at(0)).toBe("free");
		expect(at(9.99)).toBe("free");
		expect(at(10)).toBe("footer");
		expect(at(14.99)).toBe("footer");
		expect(at(15)).toBe("headsUp");
		expect(at(19.99)).toBe("headsUp");
		expect(at(20)).toBe("gated");
		expect(at(250)).toBe("gated");
		expect(spendGateState({ agentDir: agentDir() })).toMatchObject({ totalUsd: 0, state: "free", signedIn: false });
	});

	it("is grace until graceUntil, and gated after", () => {
		const dir = agentDir();
		const now = Date.now();
		seed(dir, 40, { graceUntil: new Date(now + 3_600_000).toISOString() });
		expect(spendGateState({ agentDir: dir, now }).state).toBe("grace");
		expect(spendGateState({ agentDir: dir, now: now + 2 * 3_600_000 }).state).toBe("gated");
	});

	it("SIGNING IN REMOVES THE GATE, and signing out brings it back", () => {
		const dir = agentDir();
		seed(dir, 25);
		signIn(dir);
		expect(spendGateState({ agentDir: dir })).toMatchObject({ signedIn: true, state: "free" });
		clearRelayAccount(relayAccountPath(dir));
		expect(spendGateState({ agentDir: dir })).toMatchObject({ signedIn: false, state: "gated" });
		expect(spendGateHolds(spendGateState({ agentDir: dir }))).toBe(true);
	});

	it("waits while relayevals.com does not answer, from the catalogue's last attempt", () => {
		const dir = agentDir();
		seed(dir, 25);
		// Never asked (a first start, a source checkout): answering.
		expect(spendGateState({ agentDir: dir }).offline).toBe(false);
		catalogue(dir, 60_000, 30_000);
		expect(spendGateState({ agentDir: dir }).offline).toBe(false);
		catalogue(dir, 60_000, 3 * 3_600_000);
		expect(spendGateState({ agentDir: dir }).offline).toBe(true);
		expect(spendGateHolds(spendGateState({ agentDir: dir }))).toBe(false);
		// An attempt in flight claims the hour before it asks: not offline yet.
		catalogue(dir, 1_000, 3 * 3_600_000);
		expect(spendGateState({ agentDir: dir }).offline).toBe(false);
		catalogue(dir, 60_000, 30_000);
	});

	it("still holds with --offline: a choice not to ask, like telemetry off, is not the site being gone", () => {
		const dir = agentDir();
		seed(dir, 25);
		const before = process.env.RELAY_OFFLINE;
		process.env.RELAY_OFFLINE = "1";
		try {
			expect(spendGateHolds(spendGateState({ agentDir: dir }))).toBe(true);
			catalogue(dir, 60_000, 3 * 3_600_000);
			expect(spendGateHolds(spendGateState({ agentDir: dir }))).toBe(false);
		} finally {
			if (before === undefined) delete process.env.RELAY_OFFLINE;
			else process.env.RELAY_OFFLINE = before;
		}
	});

	it("rounds dollars down for the screens", () => {
		expect(wholeDollars(15.1)).toBe(15);
		expect(wholeDollars(19.999)).toBe(19);
		expect(wholeDollars(20)).toBe(20);
	});
});

describe("runs that are not a chat", () => {
	it("counts a terminal at either end as a person, and CI as nobody", () => {
		expect(personPresent({}, { isTTY: true }, { isTTY: false })).toBe(true);
		expect(personPresent({}, { isTTY: false }, { isTTY: true })).toBe(true);
		expect(personPresent({}, { isTTY: false }, { isTTY: false })).toBe(false);
		expect(personPresent({ CI: "true" }, { isTTY: true }, { isTTY: true })).toBe(false);
		expect(personPresent({ CI: "false" }, { isTTY: true }, { isTTY: true })).toBe(true);
		expect(personPresent({ GITHUB_ACTIONS: "true" }, { isTTY: true }, { isTTY: true })).toBe(false);
	});

	it("refuses with a person there, warns without one, and lets offline and grace go on", () => {
		const dir = agentDir();
		seed(dir, 25);
		expect(spendRunDecision(true, { agentDir: dir })).toBe("refuse");
		expect(spendRunDecision(false, { agentDir: dir })).toBe("warn");
		catalogue(dir, 60_000, 3 * 3_600_000);
		expect(spendRunDecision(true, { agentDir: dir })).toBe("allow");
		const grace = agentDir();
		seed(grace, 25, { graceUntil: new Date(Date.now() + 3_600_000).toISOString() });
		expect(spendRunDecision(true, { agentDir: grace })).toBe("allow");
		const under = agentDir();
		seed(under, 19.5);
		expect(spendRunDecision(true, { agentDir: under })).toBe("allow");
	});

	it("says the approved lines, and exits 5", () => {
		expect(SPEND_GATE_EXIT_CODE).toBe(5);
		expect(spendGateRefusalLines()).toEqual([
			"You've done $20 of work with Relay on this machine, so it's time to sign in.",
			"Run relay login once at a terminal, then run this again.",
		]);
		expect(spendGateWarning()).toBe(
			"Relay: you've done $20 of work on this machine without signing in. Run relay login at a terminal. Not blocking, since no one is at this terminal.",
		);
		expect(spendGateQueueRefusal()).toBe(
			"You've done $20 of work with Relay on this machine, so it's time to sign in. Run relay login, then start the run again. Your queue is waiting where you left it.",
		);
		expect(spendGateNeedsYou()).toBe(
			"Sign in before your next run: relay login. One minute with GitHub. Your queue is waiting where you left it.",
		);
	});
});

describe("scheduled check-ins", () => {
	it("wait while the gate holds, and the next chat is told once", () => {
		const dir = agentDir();
		seed(dir, 10);
		expect(checkInMayStart({ agentDir: dir })).toBe(true);
		expect(takeCheckInsWaitingNotice({ agentDir: dir })).toBeUndefined();
		seed(dir, 25);
		expect(checkInMayStart({ agentDir: dir })).toBe(false);
		expect(takeCheckInsWaitingNotice({ agentDir: dir })).toBe(CHECK_INS_WAITING);
		expect(takeCheckInsWaitingNotice({ agentDir: dir })).toBeUndefined();
		expect(CHECK_INS_WAITING).toBe("Your scheduled check-ins are waiting until you sign in.");
	});
});

describe("the one-time backfill", () => {
	const message = (at: string, cost: number, role = "assistant") =>
		JSON.stringify({
			type: "message",
			timestamp: at,
			message: { role, content: [], usage: { cost: { total: cost } } },
		});

	it("adds past sessions from before the count began, chats and queue attempts alike, once", async () => {
		const dir = agentDir();
		const before = "2026-10-01T00:00:00.000Z";
		const after = "2026-10-20T00:00:00.000Z";
		updateSpendLedger(
			(ledger) => {
				ledger.countedSince = "2026-10-10T00:00:00.000Z";
				ledger.totalUsd = 1;
			},
			{ agentDir: dir },
		);
		mkdirSync(join(dir, "sessions", "--work--"), { recursive: true });
		writeFileSync(
			join(dir, "sessions", "--work--", "a.jsonl"),
			[
				message(before, 3),
				message(before, 99, "user"),
				message(after, 50),
				JSON.stringify({
					type: "custom",
					timestamp: before,
					customType: "sdk_overhead_usage",
					data: { usage: { cost: { total: 0.5 } } },
				}),
				// A subagent's cost later added to its parent's message is in the child's own file, never counted here.
				JSON.stringify({
					type: "child_usage_attributed",
					timestamp: before,
					childUsage: { cost: { total: 7 } },
					aggregateUsage: { cost: { total: 10 } },
				}),
				"not json",
			].join("\n"),
		);
		const queue = join(dir, "supervisor", "acme", "app", "sessions");
		mkdirSync(queue, { recursive: true });
		writeFileSync(join(queue, "t1.jsonl"), message(before, 4.25));
		// The queue's event log repeats what its sessions cost, and is never read.
		mkdirSync(join(dir, "supervisor", "acme", "app", "runs", "r1"), { recursive: true });
		writeFileSync(
			join(dir, "supervisor", "acme", "app", "runs", "r1", "events.jsonl"),
			JSON.stringify({ type: "attempt.finished", ts: before, costUsd: 4.25 }),
		);

		const result = await backfillSpendOnce({ agentDir: dir });

		expect(result).toMatchObject({ addedUsd: 7.75, files: 2, partial: false });
		const ledger = readSpendLedger(dir);
		expect(ledger?.totalUsd).toBe(8.75);
		expect(ledger?.backfilledAt).toBeDefined();
		expect(ledger?.graceUntil).toBeUndefined();
		expect(await backfillSpendOnce({ agentDir: dir })).toBeUndefined();
		expect(readSpendLedger(dir)?.totalUsd).toBe(8.75);
	});

	it("gives a machine already past $20 seven days, with the gate after", async () => {
		const dir = agentDir();
		const now = Date.parse("2026-10-13T12:00:00.000Z");
		updateSpendLedger(
			(ledger) => {
				ledger.countedSince = "2026-10-13T00:00:00.000Z";
			},
			{ agentDir: dir },
		);
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(join(dir, "sessions", "old.jsonl"), message("2026-09-01T00:00:00.000Z", 31));

		await backfillSpendOnce({ agentDir: dir, now });

		const ledger = readSpendLedger(dir);
		expect(ledger?.totalUsd).toBe(31);
		expect(ledger?.graceUntil).toBe(new Date(now + SPEND_GRACE_MS).toISOString());
		expect(spendGateState({ agentDir: dir, now }).state).toBe("grace");
		expect(spendGateState({ agentDir: dir, now: now + SPEND_GRACE_MS + 1 }).state).toBe("gated");
	});

	it("settles for what it read when its budget runs out, and never runs again", async () => {
		const dir = agentDir();
		mkdirSync(join(dir, "sessions"), { recursive: true });
		writeFileSync(join(dir, "sessions", "a.jsonl"), message("2000-01-01T00:00:00.000Z", 5));
		const result = await backfillSpendOnce({ agentDir: dir, budgetMs: 0 });
		expect(result?.partial).toBe(true);
		expect(readSpendLedger(dir)?.backfilledAt).toBeDefined();
		expect(await backfillSpendOnce({ agentDir: dir })).toBeUndefined();
	});

	it("reads only priced assistant lines from before the count began", () => {
		const before = Date.parse("2026-10-10T00:00:00.000Z");
		expect(lineSpend(message("2026-10-01T00:00:00.000Z", 2), before)).toBe(2);
		expect(lineSpend(message("2026-10-11T00:00:00.000Z", 2), before)).toBe(0);
		expect(lineSpend(message("2026-10-01T00:00:00.000Z", 2, "toolResult"), before)).toBe(0);
		expect(lineSpend("{}", before)).toBe(0);
	});
});
