/**
 * SIGN IN AFTER $20 OF WORK (D-71).
 *
 * Relay is free, and asks for a free account once a machine has done $20 of model work through it. This module is
 * the count and the rule; the screens that say it live with each mode.
 *
 * ── COUNTED ON THE MACHINE ──
 *
 * `<agentDir>/spend.json` holds one running total: every priced assistant message adds the list-price
 * `usage.cost.total` the footer shows, as the message ends (AgentSession), for chats, subagents, check-ins and queue
 * attempts alike. Nothing here sends anything, and the count is the same whether telemetry is on or off. The anonymous
 * usage counts (D-72) carry its total rounded down to whole dollars, never more.
 *
 * ── NEVER IN THE WAY OF WORK ──
 *
 * The rule is asked only when a person starts something new: a prompt, a print run, a queue run. A reply, an agent's
 * follow-up turns or a run already working always finish. Offline, or with relayevals.com not answering, nobody is
 * held up: the gate waits until the site answers again.
 *
 * ── SIGN IN FIRST (D-81), ON BY DEFAULT SINCE 24 OCT 2026 ──
 *
 * With RELAY_SIGN_IN_FIRST on (sign-in-first.ts, the default), a machine that is not signed in is asked before any
 * work, not after $20: a new person at once, and one that already used Relay after seven days of grace. Which of the
 * two it is gets recorded once (`noteSignInFirst`). The same gate and the same exceptions (work in progress, offline,
 * nobody there). The $20 rule is retired while it is on: once the machine's place is recorded, sign in first alone
 * decides, so no footer counts towards $20, no heads-up shows at $15, and crossing $20 does not cut the seven days
 * short. Nothing is loosened by it: the record keeps a hold D-71 already had (gated stays gated, and an earlier grace
 * end wins), and until the record is written D-71's hold, if it has one, still decides. Off (RELAY_SIGN_IN_FIRST=0),
 * D-71 is the only rule, exactly as before.
 */

import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { lockSync } from "proper-lockfile";
import { APP_NAME, getAgentDir, getSessionsDir } from "../../config.js";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";
import { isCiRun } from "../../utils/headless.js";
import { SDK_OVERHEAD_USAGE_ENTRY } from "../claude-plan/overhead.js";
import { getModelCatalogCachePath } from "../model-catalog-cache.js";
import { signInFirstEnabled } from "./sign-in-first.js";
import { loadRelayAccount, relayAccountPath } from "./store.js";

/** The one threshold: past this much model work on a machine, Relay asks for a free account. */
export const SPEND_GATE_USD = 20;
/** From here the footer counts towards it. */
export const SPEND_FOOTER_USD = 10;
/** Here the heads-up is shown, once. */
export const SPEND_HEADS_UP_USD = 15;
/** A machine already past the threshold when it first counts gets this long to sign in. */
export const SPEND_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/** The grace reminder is said at most this often. */
export const SPEND_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** `relay -p` and friends exit with this when a person at a terminal is asked to sign in first. */
export const SPEND_GATE_EXIT_CODE = 5;

export const SPEND_LEDGER_FILE = "spend.json";
const LEDGER_VERSION = 1;

/** How long the one-time backfill may read past sessions before it settles for what it has. */
export const SPEND_BACKFILL_BUDGET_MS = 3_000;
/** A session file larger than this is skipped by the backfill: it would cost more of the budget than it is worth. */
const BACKFILL_MAX_FILE_BYTES = 64 * 1024 * 1024;
/** Folders the backfill never walks into: caches, runtimes and checkouts hold no sessions. */
const BACKFILL_SKIP_DIRS = new Set([
	"node_modules",
	".venv",
	"venv",
	"catalog",
	"cache",
	"runtime",
	"worktrees",
	"bin",
]);

export interface SpendLedger {
	v: typeof LEDGER_VERSION;
	/** Dollars of model work on this machine, at list price. */
	totalUsd: number;
	/** When this machine started counting; the backfill adds what came before. */
	countedSince: string;
	/** When the one-time backfill of past sessions settled. */
	backfilledAt?: string;
	/** A machine already past the threshold when it first counted may keep working until then. */
	graceUntil?: string;
	/** The heads-up at $15 was shown; it is shown once ever. */
	headsUpShownAt?: string;
	/** The last grace reminder. */
	lastReminderAt?: string;
	/** A scheduled check-in was held back because the machine is waiting for a sign-in. */
	checkInsPausedAt?: string;
	/** The next chat said so. */
	checkInsNoticeAt?: string;
	/** Sign in first (D-81): when the rule first applied to this machine, not signed in. */
	signInFirstSince?: string;
	/** A machine that had already used Relay by then may keep working until this. */
	signInFirstGraceUntil?: string;
}

export type SpendGateStateName = "free" | "footer" | "headsUp" | "grace" | "gated";

/** Which rule asks for the sign-in: D-71's $20 of work, or sign in first (D-81). */
export type SignInRule = "spend" | "first";

export interface SpendGateState {
	totalUsd: number;
	signedIn: boolean;
	state: SpendGateStateName;
	/** Epoch ms, while a grace period is set. */
	graceUntil?: number;
	/** relayevals.com is not answering: the gate waits. */
	offline: boolean;
	headsUpShownAt?: number;
	lastReminderAt?: number;
	/** The rule behind `state`: "spend" unless sign in first (D-81) is on and asks more of this machine. */
	rule: SignInRule;
}

export interface SpendOptions {
	agentDir?: string;
	now?: number;
	/** Sign in first (D-81); the switch (RELAY_SIGN_IN_FIRST) when not given. */
	signInFirst?: boolean;
}

export function spendLedgerPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, SPEND_LEDGER_FILE);
}

/** The ledger on disk, or undefined when this machine has never counted (or the file is unreadable). */
export function readSpendLedger(agentDir: string = getAgentDir()): SpendLedger | undefined {
	let parsed: Partial<SpendLedger>;
	try {
		parsed = JSON.parse(readFileSync(spendLedgerPath(agentDir), "utf8")) as Partial<SpendLedger>;
	} catch {
		return undefined;
	}
	if (parsed.v !== LEDGER_VERSION || !isCount(parsed.totalUsd) || typeof parsed.countedSince !== "string") {
		return undefined;
	}
	const ledger: SpendLedger = { v: LEDGER_VERSION, totalUsd: parsed.totalUsd, countedSince: parsed.countedSince };
	for (const key of [
		"backfilledAt",
		"graceUntil",
		"headsUpShownAt",
		"lastReminderAt",
		"checkInsPausedAt",
		"checkInsNoticeAt",
		"signInFirstSince",
		"signInFirstGraceUntil",
	] as const) {
		const value = parsed[key];
		if (typeof value === "string" && Number.isFinite(Date.parse(value))) ledger[key] = value;
	}
	return ledger;
}

/**
 * Reads, changes and writes the ledger under a lock, so every Relay process on the machine adds to one total. The write
 * is atomic and 0600. Never throws: a count that could not be written is a count lost, never a run stopped.
 */
export function updateSpendLedger(
	change: (ledger: SpendLedger) => void,
	options: SpendOptions = {},
): SpendLedger | undefined {
	const agentDir = options.agentDir ?? getAgentDir();
	const path = spendLedgerPath(agentDir);
	let release: (() => void) | undefined;
	try {
		mkdirSync(agentDir, { recursive: true });
		for (let attempt = 0; ; attempt++) {
			try {
				release = lockSync(path, { realpath: false, lockfilePath: `${path}.lock`, stale: 10_000 });
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= 200) throw error;
				sleepSync(10);
			}
		}
		const ledger = readSpendLedger(agentDir) ?? newLedger(options.now);
		change(ledger);
		writeFileAtomicSync(path, `${JSON.stringify(ledger, null, "\t")}\n`, 0o600);
		return ledger;
	} catch {
		return undefined;
	} finally {
		try {
			release?.();
		} catch {
			// A lock that went stale under us is already gone.
		}
	}
}

/**
 * Adds one priced message's list-price cost, and returns the ledger it wrote. Zero and nonsense add nothing; nothing
 * here throws. `at` is when the message was made: a ledger this message creates starts counting just before it, so the
 * backfill never reads it too.
 */
export function addSpend(usd: number, options: SpendOptions & { at?: number } = {}): SpendLedger | undefined {
	if (!Number.isFinite(usd) || usd <= 0) return undefined;
	const now = options.now ?? Date.now();
	const startsAt = options.at !== undefined && Number.isFinite(options.at) ? Math.min(now, options.at) - 1 : now;
	return updateSpendLedger(
		(ledger) => {
			ledger.totalUsd = roundCents(ledger.totalUsd + usd);
		},
		{ ...options, now: startsAt },
	);
}

/** Whether this machine is signed in to a Relay account. An expired sign-in is not one. */
export function relaySignedIn(agentDir: string = getAgentDir()): boolean {
	const account = loadRelayAccount(relayAccountPath(agentDir));
	return account !== undefined && Boolean(account.server);
}

/**
 * Whether relayevals.com is answering, from a signal Relay already has and never from a request of its own: the model
 * catalogue Relay asks the site for at most hourly. Its last attempt failing, with no answer since, is offline. A machine
 * that has never asked (a source checkout, a first start) counts as answering. `--offline` (RELAY_OFFLINE) is a choice
 * not to ask, never a sign the site is gone: like telemetry off, it changes neither the count nor the gate, and the
 * catalogue's last real attempt still decides.
 */
export function relayevalsAnswering(options: SpendOptions = {}): boolean {
	try {
		const stored = JSON.parse(readFileSync(getModelCatalogCachePath(options.agentDir), "utf8")) as {
			checkedAt?: unknown;
			fetchedAt?: unknown;
		};
		const checkedAt = typeof stored.checkedAt === "number" ? stored.checkedAt : undefined;
		const fetchedAt = typeof stored.fetchedAt === "number" ? stored.fetchedAt : undefined;
		if (checkedAt === undefined) return true;
		// An attempt in flight claims the hour before it asks; give it the request's own time to answer.
		const now = options.now ?? Date.now();
		if (fetchedAt !== undefined && fetchedAt >= checkedAt) return true;
		return now - checkedAt < 10_000;
	} catch {
		return true;
	}
}

/**
 * D-71's own answer from the ledger alone: free under $10 or signed in, the footer from $10, the heads-up from $15,
 * grace past $20 while it lasts, gated after.
 */
function spendRuleState(
	ledger: SpendLedger | undefined,
	signedIn: boolean,
	now: number,
): { state: SpendGateStateName; graceUntil?: number } {
	const totalUsd = ledger?.totalUsd ?? 0;
	const graceUntil = ledger?.graceUntil ? Date.parse(ledger.graceUntil) : undefined;
	const withGrace = graceUntil !== undefined ? { graceUntil } : {};
	if (signedIn || totalUsd < SPEND_FOOTER_USD) return { state: "free", ...withGrace };
	if (totalUsd < SPEND_HEADS_UP_USD) return { state: "footer", ...withGrace };
	if (totalUsd < SPEND_GATE_USD) return { state: "headsUp", ...withGrace };
	return { state: graceUntil !== undefined && now < graceUntil ? "grace" : "gated", ...withGrace };
}

/**
 * Where this machine is on the way to signing in, and what that asks of the screens. Off, D-71's $20 decides. With
 * sign in first on (D-81, the default) the $20 is retired: once the machine's place is recorded, sign in first alone
 * decides (its record keeps any hold D-71 had, `noteSignInFirst`), and before that only a hold D-71 already has
 * (grace or gated) counts, never its footer or heads-up.
 */
export function spendGateState(options: SpendOptions = {}): SpendGateState {
	const agentDir = options.agentDir ?? getAgentDir();
	const now = options.now ?? Date.now();
	const ledger = readSpendLedger(agentDir);
	const totalUsd = ledger?.totalUsd ?? 0;
	const signedIn = relaySignedIn(agentDir);
	const spend = spendRuleState(ledger, signedIn, now);
	let state = spend.state;
	let graceUntil = spend.graceUntil;
	let rule: SignInRule = "spend";
	if (!signedIn && (options.signInFirst ?? signInFirstEnabled())) {
		const first = signInFirstState(ledger, now);
		if (first) {
			state = first.state;
			graceUntil = first.graceUntil;
			rule = "first";
		} else if (state === "footer" || state === "headsUp") {
			// Not recorded yet: nothing counts towards $20 any more, and only a hold D-71 already has stands.
			state = "free";
		}
	}
	return {
		totalUsd,
		signedIn,
		state,
		...(graceUntil !== undefined ? { graceUntil } : {}),
		offline: state === "gated" ? !relayevalsAnswering({ ...options, agentDir, now }) : false,
		...(ledger?.headsUpShownAt ? { headsUpShownAt: Date.parse(ledger.headsUpShownAt) } : {}),
		...(ledger?.lastReminderAt ? { lastReminderAt: Date.parse(ledger.lastReminderAt) } : {}),
		rule,
	};
}

/** Sign in first's own answer, once the machine's place under it is recorded: grace while it lasts, gated after. */
function signInFirstState(
	ledger: SpendLedger | undefined,
	now: number,
): { state: "grace" | "gated"; graceUntil?: number } | undefined {
	if (!ledger?.signInFirstSince) return undefined;
	const until = ledger.signInFirstGraceUntil ? Date.parse(ledger.signInFirstGraceUntil) : undefined;
	if (until !== undefined && now < until) return { state: "grace", graceUntil: until };
	return { state: "gated", ...(until !== undefined ? { graceUntil: until } : {}) };
}

export interface NoteSignInFirstOptions extends SpendOptions {
	/**
	 * This machine used Relay before this start: first run was settled, the ledger had spend, or the one-time backfill
	 * found past sessions. Read as the process starts, so this start's own first run cannot change it.
	 */
	usedBefore: boolean;
}

/**
 * Sign in first (D-81): the first time it applies to a machine that is not signed in, the machine's place is recorded,
 * once: when, and for a machine that already used Relay, the seven days it may keep working (D-71's grace). The record
 * keeps a hold D-71 already has, so retiring the $20 loosens nothing: a machine D-71 holds stays held, with no seven
 * days, and of two graces the earlier end is kept. Later calls change nothing. Off, or signed in, nothing is written.
 * Never throws.
 */
export function noteSignInFirst(options: NoteSignInFirstOptions): void {
	if (!(options.signInFirst ?? signInFirstEnabled())) return;
	const agentDir = options.agentDir ?? getAgentDir();
	if (relaySignedIn(agentDir) || readSpendLedger(agentDir)?.signInFirstSince) return;
	const now = options.now ?? Date.now();
	updateSpendLedger(
		(ledger) => {
			if (ledger.signInFirstSince) return;
			ledger.signInFirstSince = new Date(now).toISOString();
			const held = spendRuleState(ledger, false, now);
			if (held.state === "gated") return;
			const ends = [
				...(options.usedBefore ? [now + SPEND_GRACE_MS] : []),
				...(held.state === "grace" && held.graceUntil !== undefined ? [held.graceUntil] : []),
			];
			if (ends.length > 0) ledger.signInFirstGraceUntil = new Date(Math.min(...ends)).toISOString();
		},
		{ agentDir, now },
	);
}

/** The gate holds: past $20, past any grace, not signed in, and relayevals.com answering. */
export function spendGateHolds(state: SpendGateState): boolean {
	return state.state === "gated" && !state.offline;
}

/**
 * Whether a person is there to sign in: a terminal at either end of this process, and not CI. A script run from a
 * terminal counts, since its person can run `relay login`; cron, CI and pipes with no terminal do not.
 */
export function personPresent(
	env: NodeJS.ProcessEnv = process.env,
	stdin: { isTTY?: boolean } = process.stdin,
	stdout: { isTTY?: boolean } = process.stdout,
): boolean {
	if (isCiRun(env)) return false;
	return stdin.isTTY === true || stdout.isTTY === true;
}

/** What a run that is not a chat does about the gate: go on, go on with one warning, or stop with exit code 5. */
export type SpendRunDecision = "allow" | "warn" | "refuse";

export function spendRunDecision(present: boolean, options: SpendOptions = {}): SpendRunDecision {
	return spendRunVerdict(present, options).decision;
}

/** The decision, and the rule behind it, so the lines said name the right reason. */
export function spendRunVerdict(
	present: boolean,
	options: SpendOptions = {},
): { decision: SpendRunDecision; rule: SignInRule } {
	const state = spendGateState(options);
	if (!spendGateHolds(state)) return { decision: "allow", rule: state.rule };
	return { decision: present ? "refuse" : "warn", rule: state.rule };
}

/** `relay -p`, RPC, ACP and the SDK when a person is there: two lines, then exit code 5. */
export function spendGateRefusalLines(rule: SignInRule = "spend"): [string, string] {
	return [
		rule === "first"
			? "Sign in to Relay first. It's free and takes a minute."
			: "You've done $20 of work with Relay on this machine, so it's time to sign in.",
		`Run ${APP_NAME} login once at a terminal, then run this again.`,
	];
}

/** The same with nobody there: one line on stderr, and the run goes on. */
export function spendGateWarning(rule: SignInRule = "spend"): string {
	if (rule === "first") {
		return `Relay: this machine is not signed in. Run ${APP_NAME} login at a terminal. Not blocking, since no one is at this terminal.`;
	}
	return `Relay: you've done $20 of work on this machine without signing in. Run ${APP_NAME} login at a terminal. Not blocking, since no one is at this terminal.`;
}

/** A queue run refused while the gate holds. */
export function spendGateQueueRefusal(rule: SignInRule = "spend"): string {
	if (rule === "first") {
		return `Sign in to Relay first. Run ${APP_NAME} login, then start the run again. Your queue is waiting where you left it.`;
	}
	return `You've done $20 of work with Relay on this machine, so it's time to sign in. Run ${APP_NAME} login, then start the run again. Your queue is waiting where you left it.`;
}

/** The run report's first Needs you item once a run ended with the gate holding. */
export function spendGateNeedsYou(rule: SignInRule = "spend"): string {
	if (rule === "first") {
		return `Sign in before your next run: ${APP_NAME} login. It takes a minute. Your queue is waiting where you left it.`;
	}
	return `Sign in before your next run: ${APP_NAME} login. One minute with GitHub. Your queue is waiting where you left it.`;
}

export const CHECK_INS_WAITING = "Your scheduled check-ins are waiting until you sign in.";

/**
 * A scheduled check-in may start: not while the gate holds. A held-back check-in is recorded, so the next chat can say
 * once that they are waiting.
 */
export function checkInMayStart(options: SpendOptions = {}): boolean {
	if (!spendGateHolds(spendGateState(options))) return true;
	const now = new Date(options.now ?? Date.now()).toISOString();
	updateSpendLedger((ledger) => {
		ledger.checkInsPausedAt = now;
	}, options);
	return false;
}

/** The notice that check-ins are waiting, when one was held back since it was last said. Marks it said. */
export function takeCheckInsWaitingNotice(options: SpendOptions = {}): string | undefined {
	const ledger = readSpendLedger(options.agentDir ?? getAgentDir());
	if (!ledger?.checkInsPausedAt) return undefined;
	if (ledger.checkInsNoticeAt && Date.parse(ledger.checkInsNoticeAt) >= Date.parse(ledger.checkInsPausedAt)) {
		return undefined;
	}
	const now = new Date(options.now ?? Date.now()).toISOString();
	updateSpendLedger((next) => {
		next.checkInsNoticeAt = now;
	}, options);
	return CHECK_INS_WAITING;
}

/** Whole dollars, rounded down: $15.10 is $15. */
export function wholeDollars(usd: number): number {
	return Math.max(0, Math.floor(usd + 1e-9));
}

/* ── the one-time backfill ─────────────────────────────────────────────── */

export interface BackfillResult {
	/** What the past sessions add, before this machine started counting. */
	addedUsd: number;
	files: number;
	/** The budget ran out before every file was read. */
	partial: boolean;
}

/**
 * Once, on the first start that counts: what this machine's past sessions cost, added to the ledger. Only messages from
 * before `countedSince` are read, since everything after it was counted as it happened, so nothing counts twice. Queue
 * attempts are read from their session files, never from the queue's event logs, which repeat the same cost.
 * Best-effort and bounded: it gives up on the rest after a few seconds rather than hold anything up, and it never runs
 * twice. A machine it finds already past $20 gets seven days to sign in.
 */
export async function backfillSpendOnce(
	options: SpendOptions & { budgetMs?: number } = {},
): Promise<BackfillResult | undefined> {
	const agentDir = options.agentDir ?? getAgentDir();
	const existing = readSpendLedger(agentDir);
	if (existing?.backfilledAt) return undefined;
	const ledger = existing ?? updateSpendLedger(() => undefined, { ...options, agentDir });
	if (!ledger || ledger.backfilledAt) return undefined;
	const before = Date.parse(ledger.countedSince);
	const deadline = Date.now() + (options.budgetMs ?? SPEND_BACKFILL_BUDGET_MS);
	const result: BackfillResult = { addedUsd: 0, files: 0, partial: false };
	for (const file of sessionFiles(agentDir, deadline, result)) {
		if (Date.now() > deadline) {
			result.partial = true;
			break;
		}
		result.addedUsd += await sessionFileSpend(file, before, deadline, result);
		result.files++;
	}
	result.addedUsd = roundCents(result.addedUsd);
	const nowMs = options.now ?? Date.now();
	updateSpendLedger(
		(next) => {
			if (next.backfilledAt) return;
			next.totalUsd = roundCents(next.totalUsd + result.addedUsd);
			next.backfilledAt = new Date(nowMs).toISOString();
			if (result.addedUsd >= SPEND_GATE_USD && !next.graceUntil) {
				next.graceUntil = new Date(nowMs + SPEND_GRACE_MS).toISOString();
			}
		},
		{ ...options, agentDir },
	);
	return result;
}

/** Session files under the agent directory (chats, subagents, queue attempts) and a moved sessions folder. */
function sessionFiles(agentDir: string, deadline: number, result: BackfillResult): string[] {
	const roots = [...new Set([agentDir, getSessionsDir(agentDir)])];
	const found: string[] = [];
	const seen = new Set<string>();
	const walk = (dir: string, depth: number, inSessions: boolean) => {
		if (depth > 8 || Date.now() > deadline || seen.has(dir)) {
			if (Date.now() > deadline) result.partial = true;
			return;
		}
		seen.add(dir);
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (BACKFILL_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
				walk(path, depth + 1, inSessions || entry.name === "sessions");
			} else if (inSessions && entry.isFile() && entry.name.endsWith(".jsonl")) {
				found.push(path);
			}
		}
	};
	for (const root of roots) {
		if (existsSync(root)) walk(root, 0, root !== agentDir);
	}
	return found;
}

/** One session file's spend before `before`: its assistant messages, and the Claude plan's own use beside them. */
async function sessionFileSpend(
	path: string,
	before: number,
	deadline: number,
	result: BackfillResult,
): Promise<number> {
	try {
		if (statSync(path).size > BACKFILL_MAX_FILE_BYTES) return 0;
	} catch {
		return 0;
	}
	let total = 0;
	const handle = await open(path, "r").catch(() => undefined);
	if (!handle) return 0;
	try {
		for await (const line of handle.readLines()) {
			if (Date.now() > deadline) {
				result.partial = true;
				break;
			}
			if (!line.includes('"cost"')) continue;
			total += lineSpend(line, before);
		}
	} catch {
		// A file that stops parsing part-way still counts what came before.
	} finally {
		await handle.close().catch(() => undefined);
	}
	return total;
}

/** A session line's list-price cost, when it is a priced assistant message (or Claude plan overhead) from before `before`. */
export function lineSpend(line: string, before: number): number {
	let entry: {
		type?: unknown;
		timestamp?: unknown;
		message?: { role?: unknown; usage?: { cost?: { total?: unknown } } };
		customType?: unknown;
		data?: { usage?: { cost?: { total?: unknown } } };
	};
	try {
		entry = JSON.parse(line);
	} catch {
		return 0;
	}
	const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
	if (!Number.isFinite(at) || at >= before) return 0;
	let cost: unknown;
	if (entry.type === "message" && entry.message?.role === "assistant") {
		cost = entry.message.usage?.cost?.total;
	} else if (entry.type === "custom" && entry.customType === SDK_OVERHEAD_USAGE_ENTRY) {
		cost = entry.data?.usage?.cost?.total;
	}
	return typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
}

function newLedger(now: number = Date.now()): SpendLedger {
	return { v: LEDGER_VERSION, totalUsd: 0, countedSince: new Date(now).toISOString() };
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function roundCents(usd: number): number {
	return Math.round(usd * 1e6) / 1e6;
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
