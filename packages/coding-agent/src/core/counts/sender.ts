/**
 * ANONYMOUS USAGE COUNTS (D-72).
 *
 * Every machine, signed in or not, sends a few anonymous counts to relayevals.com so the places people get stuck can be
 * found and fixed: that it was used today, how it pays for models, which errors stopped it, how far first run got. Each
 * count is a name from a closed list, the Relay version, the OS family, and at most a code of capitals or a whole number.
 * The install is named by the sha256 of the random id in `<agentDir>/telemetry.json`; the id itself never leaves the
 * machine, and nothing here is joined to a Relay account.
 *
 * ── NEVER IN THE WAY ──
 *
 * Counts go to an outbox, `<agentDir>/counts.json` (0600, written atomically under a lock, so the TUI, the daemon and
 * its workers all add to one), and are sent in batches of at most 20, at most every 10 seconds, each request given 2
 * seconds. A 2xx empties what was sent, a 4xx drops it, anything else keeps it for later. Nothing here throws or prints.
 * A one-shot run (`relay -p`) queues what it counts, and the next run sends it. The outbox keeps 200 counts at most and
 * none older than 7 days.
 *
 * ── NOTHING BEFORE THE NOTICE (decision 6, 30 Oct 2026) ──
 *
 * Nothing is sent until this install has shown its one notice about the counts (first run's, or the chat's line, and
 * `markCountsNoticeShown` records it): what is counted before that waits in the outbox. The installer sends nothing
 * either; the one count it used to send is left in `<agentDir>/install-counts.jsonl`, taken into the outbox here when
 * Relay starts (`absorbInstallCounts`), and sent with the rest after the notice. `relay telemetry show` prints all
 * of it, exactly as it will be sent.
 *
 * ── OFF ──
 *
 * `isTelemetryEnabled` decides, as it does for everything telemetry: offline mode, DO_NOT_TRACK, RELAY_TELEMETRY=0, or
 * `telemetry.enabled: false`. Off, nothing is queued or sent. RELAY_COUNTS_URL replaces the address (empty sends
 * nowhere), and a test run (VITEST) sends nowhere unless it names one, so no test reaches relayevals.com.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { lockSync } from "proper-lockfile";
import { getAgentDir, VERSION } from "../../config.js";
import { writeFileAtomicSync } from "../../utils/atomic-write.js";
import { relayServerOrigin } from "../relay-account/constants.js";
import { readSpendLedger } from "../relay-account/spend.js";
import { SettingsManager } from "../settings-manager.js";
import { getOrCreateTelemetryInstallationId, isTelemetryEnabled } from "../telemetry.js";
import {
	type BlockerCode,
	type CountName,
	type FirstRunEndCode,
	type FirstRunStepCode,
	type GateCode,
	type HowTheyPay,
	highestMilestone,
	type PayRegistry,
	howTheyPay as payCode,
	type SignInReasonCode,
	SPEND_MILESTONES,
	type StopSideCode,
	type TaskSourceCode,
} from "./codes.js";
import { NODE_TOO_OLD_MARKER } from "./node-too-old.js";

export const COUNTS_FILE = "counts.json";
/** The installer's counts, left for Relay to send (decision 6): one JSON object a line. */
export const INSTALL_COUNTS_FILE = "install-counts.jsonl";
/** Replaces where counts go; empty sends them nowhere. The installer reads the same variable. */
export const COUNTS_URL_ENV = "RELAY_COUNTS_URL";

export const COUNTS_OUTBOX_CAP = 200;
export const COUNTS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const COUNTS_BATCH_SIZE = 20;
export const COUNTS_REQUEST_TIMEOUT_MS = 2_000;
export const COUNTS_FLUSH_INTERVAL_MS = 10_000;
/** How long a batch being sent by one process is left alone by the others. */
const CLAIM_MS = 15_000;
const MAX_VALUE = 100_000;
const STATE_VERSION = 1;

/** The notice shown once per install (Sends board, approved copy). */
export const COUNTS_NOTICE =
	"Relay sends anonymous counts, like your version and which errors stopped you, so we can fix them. Never your code or prompts. DO_NOT_TRACK=1 turns it off.";

type Platform = "darwin" | "linux" | "win32" | "other";

/** One count waiting in the outbox. `id`, `at` and `claim` are bookkeeping and never sent. */
interface OutboxEntry {
	id: string;
	producer: string;
	name: CountName;
	version: string;
	platform: Platform;
	value?: number;
	code?: string;
	at: number;
	claim?: { by: string; until: number };
}

interface CountsState {
	v: typeof STATE_VERSION;
	outbox: OutboxEntry[];
	/** relay.hello was counted (once ever), and when. */
	hello?: string;
	/** relay.first_reply was counted (once ever). */
	firstReply?: string;
	/** The local day relay.day was last counted. */
	day?: string;
	/** Each blocker code's last local day. */
	blocked?: Record<string, string>;
	/** Each gate code's last local day. */
	gate?: Record<string, string>;
	/** The highest spend milestone counted or, at the first run, already behind this machine. */
	milestone?: number;
	/** The one-time notice was shown. */
	notice?: string;
}

/** The wire form of one count: exactly the site's schema. */
export interface WireCount {
	producer: string;
	name: CountName;
	version: string;
	platform: Platform;
	value?: number;
	code?: string;
}

export interface CountsOptions {
	agentDir?: string;
	/** What `telemetry.enabled` says; a settings manager for the agent dir when not given. */
	settings?: Pick<SettingsManager, "getTelemetryEnabled">;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	fetch?: typeof globalThis.fetch;
	/**
	 * How a client whose session runs in the daemon reads how its person pays: this process's model registry, made only
	 * when a day is about to be counted.
	 */
	payRegistry?: () => PayRegistry | undefined;
}

let context: CountsOptions = {};
/** Whether a crash in this process is the CLI's or the background service's. */
let processRole: "cli" | "daemon" = "cli";
const processToken = `${process.pid}:${randomUUID()}`;
const settingsByDir = new Map<string, Pick<SettingsManager, "getTelemetryEnabled"> | undefined>();
const producerByDir = new Map<string, string>();
/** This process's own memory of what it already counted, so a busy session reads nothing twice a day. */
let dayInProcess: string | undefined;
const blockedInProcess = new Map<string, string>();
const gateInProcess = new Map<string, string>();
let firstReplyInProcess = false;
let milestoneInProcess = 0;
const countedErrors = new WeakSet<object>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let flushing: Promise<void> | undefined;
let lastFlushAt = 0;

/** Where this process counts: the agent dir, its settings, and (tests) the environment, clock and network. */
export function configureUsageCounts(options: CountsOptions): void {
	context = { ...context, ...options };
}

/** A daemon (supervisor or worker) counts its crashes as DAEMON_CRASH. */
export function setCountsProcessRole(role: "cli" | "daemon"): void {
	processRole = role;
}

/** Forgets everything this process remembers. Tests only. */
export function resetUsageCountsForTests(): void {
	context = {};
	processRole = "cli";
	settingsByDir.clear();
	producerByDir.clear();
	dayInProcess = undefined;
	blockedInProcess.clear();
	gateInProcess.clear();
	firstReplyInProcess = false;
	milestoneInProcess = 0;
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = undefined;
	flushing = undefined;
	lastFlushAt = 0;
}

interface Resolved {
	agentDir: string;
	env: NodeJS.ProcessEnv;
	now: () => number;
	fetch: typeof globalThis.fetch;
	settings: Pick<SettingsManager, "getTelemetryEnabled"> | undefined;
}

function resolve(options: CountsOptions = {}): Resolved {
	const agentDir = options.agentDir ?? context.agentDir ?? getAgentDir();
	return {
		agentDir,
		env: options.env ?? context.env ?? process.env,
		now: options.now ?? context.now ?? Date.now,
		fetch: options.fetch ?? context.fetch ?? ((input, init) => globalThis.fetch(input, init)),
		settings: options.settings ?? context.settings ?? defaultSettings(agentDir),
	};
}

function defaultSettings(agentDir: string): Pick<SettingsManager, "getTelemetryEnabled"> | undefined {
	if (!settingsByDir.has(agentDir)) {
		try {
			settingsByDir.set(agentDir, SettingsManager.create(process.cwd(), agentDir));
		} catch {
			settingsByDir.set(agentDir, undefined);
		}
	}
	return settingsByDir.get(agentDir);
}

/**
 * Where counts go: RELAY_COUNTS_URL when set (empty is nowhere), else the relayevals.com origin Relay signs in with,
 * plus /api/t. Under a test runner (VITEST) nowhere, unless RELAY_COUNTS_URL names a place.
 */
export function countsEndpoint(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const override = env[COUNTS_URL_ENV];
	if (override !== undefined) {
		const url = override.trim();
		return url === "" ? undefined : url;
	}
	if (env.VITEST !== undefined) return undefined;
	return `${relayServerOrigin(env)}/api/t`;
}

function enabled(resolved: Resolved): boolean {
	if (countsEndpoint(resolved.env) === undefined) return false;
	if (!resolved.settings) return false;
	try {
		return isTelemetryEnabled(resolved.settings, resolved.env);
	} catch {
		return false;
	}
}

/** Whether this process counts and sends anything at all. */
export function usageCountsEnabled(options?: CountsOptions): boolean {
	return enabled(resolve(options));
}

/** The lowercase sha256 of the install id, exactly as the installer hashes it. */
export function producerOf(installationId: string): string {
	return createHash("sha256").update(installationId, "utf8").digest("hex");
}

function producer(agentDir: string): string | undefined {
	let hashed = producerByDir.get(agentDir);
	if (hashed === undefined) {
		try {
			hashed = producerOf(getOrCreateTelemetryInstallationId(agentDir));
		} catch {
			return undefined;
		}
		producerByDir.set(agentDir, hashed);
	}
	return hashed;
}

function platformFamily(): Platform {
	return process.platform === "darwin" || process.platform === "linux" || process.platform === "win32"
		? process.platform
		: "other";
}

function wireVersion(): string {
	return /^[0-9A-Za-z.\-+]{1,32}$/u.test(VERSION) ? VERSION : "unknown";
}

/** This machine's calendar day, `YYYY-MM-DD`. */
export function localDay(epochMs: number): string {
	const date = new Date(epochMs);
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function countsPath(agentDir: string): string {
	return join(agentDir, COUNTS_FILE);
}

const NAMES = new Set<string>([
	"relay.installed",
	"relay.hello",
	"relay.first_run.step",
	"relay.first_run.end",
	"relay.first_reply",
	"relay.day",
	"relay.spend",
	"relay.blocked",
	"relay.gate",
	"relay.signin.started",
	"relay.signin.finished",
	"relay.signin.stopped",
	"relay.task.started",
	"relay.task.proven",
	"relay.task.level",
	"relay.task.stopped",
]);

function isEntry(value: unknown): value is OutboxEntry {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as Partial<OutboxEntry>;
	return (
		typeof entry.id === "string" &&
		typeof entry.producer === "string" &&
		/^[0-9a-f]{64}$/u.test(entry.producer) &&
		typeof entry.name === "string" &&
		NAMES.has(entry.name) &&
		typeof entry.version === "string" &&
		typeof entry.platform === "string" &&
		typeof entry.at === "number" &&
		Number.isFinite(entry.at) &&
		(entry.value === undefined || (Number.isInteger(entry.value) && entry.value >= 0 && entry.value <= MAX_VALUE)) &&
		(entry.code === undefined || (typeof entry.code === "string" && /^[A-Z_]{1,40}$/u.test(entry.code)))
	);
}

function stringMap(value: unknown): Record<string, string> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const map: Record<string, string> = {};
	for (const [key, day] of Object.entries(value)) {
		if (typeof day === "string") map[key] = day;
	}
	return map;
}

function readState(agentDir: string): CountsState {
	let parsed: Partial<CountsState>;
	try {
		parsed = JSON.parse(readFileSync(countsPath(agentDir), "utf8")) as Partial<CountsState>;
	} catch {
		return { v: STATE_VERSION, outbox: [] };
	}
	if (typeof parsed !== "object" || parsed === null || parsed.v !== STATE_VERSION) {
		return { v: STATE_VERSION, outbox: [] };
	}
	const state: CountsState = {
		v: STATE_VERSION,
		outbox: Array.isArray(parsed.outbox) ? parsed.outbox.filter(isEntry) : [],
	};
	for (const key of ["hello", "firstReply", "day", "notice"] as const) {
		if (typeof parsed[key] === "string") state[key] = parsed[key];
	}
	const blocked = stringMap(parsed.blocked);
	if (blocked) state.blocked = blocked;
	const gate = stringMap(parsed.gate);
	if (gate) state.gate = gate;
	if (typeof parsed.milestone === "number" && Number.isFinite(parsed.milestone)) state.milestone = parsed.milestone;
	return state;
}

/** At most 200 counts, none older than 7 days (nor from a clock far ahead). */
function prune(state: CountsState, now: number): void {
	state.outbox = state.outbox.filter((entry) => entry.at > now - COUNTS_MAX_AGE_MS && entry.at < now + 86_400_000);
	if (state.outbox.length > COUNTS_OUTBOX_CAP) state.outbox = state.outbox.slice(-COUNTS_OUTBOX_CAP);
}

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Reads, changes and writes the state under the lock every Relay process shares; written only when it changed, then
 * atomically and 0600. Undefined when it could not be done, which loses a count and never stops anything.
 */
function updateState<T>(resolved: Resolved, change: (state: CountsState) => T): T | undefined {
	const path = countsPath(resolved.agentDir);
	let release: (() => void) | undefined;
	try {
		mkdirSync(resolved.agentDir, { recursive: true });
		for (let attempt = 0; ; attempt++) {
			try {
				release = lockSync(path, { realpath: false, lockfilePath: `${path}.lock`, stale: 10_000 });
				break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= 200) throw error;
				sleepSync(10);
			}
		}
		const state = readState(resolved.agentDir);
		const before = JSON.stringify(state);
		const result = change(state);
		prune(state, resolved.now());
		const after = JSON.stringify(state);
		if (after !== before) writeFileAtomicSync(path, `${after}\n`, 0o600);
		return result;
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

function newEntry(
	resolved: Resolved,
	name: CountName,
	fields: { value?: number; code?: string },
	at: number = resolved.now(),
	/** The installer's own version and OS family, for a count it left (absorbInstallCounts). */
	from?: { version: string; platform: Platform },
): OutboxEntry | undefined {
	const hashed = producer(resolved.agentDir);
	if (!hashed) return undefined;
	if (fields.code !== undefined && !/^[A-Z_]{1,40}$/u.test(fields.code)) return undefined;
	return {
		id: randomUUID(),
		producer: hashed,
		name,
		version: from?.version ?? wireVersion(),
		platform: from?.platform ?? platformFamily(),
		...(fields.value !== undefined
			? { value: Math.min(MAX_VALUE, Math.max(0, Math.floor(Number.isFinite(fields.value) ? fields.value : 0))) }
			: {}),
		...(fields.code !== undefined ? { code: fields.code } : {}),
		at,
	};
}

/** Adds one count to the outbox and asks for a send soon. Off, nothing. */
function record(name: CountName, fields: { value?: number; code?: string }, options?: CountsOptions): void {
	try {
		const resolved = resolve(options);
		if (!enabled(resolved)) return;
		const entry = newEntry(resolved, name, fields);
		if (!entry) return;
		updateState(resolved, (state) => {
			state.outbox.push(entry);
		});
		scheduleFlush(resolved);
	} catch {
		// A count is worth less than anything it could disturb.
	}
}

/**
 * THE PROOF EVENTS (30 Oct 2026), for "proven tasks a week": moments of a task's life, never its words. Each is one
 * count, sent after the notice like every other.
 */

/** A task's first agent started; `code` is where it came from. */
export function countTaskStarted(source: TaskSourceCode, options?: CountsOptions): void {
	record("relay.task.started", { code: source }, options);
}

/** Relay's own checks proved a task; `level` is 1 to 3 and `source` where it came from. */
export function countTaskProven(level: 1 | 2 | 3, source: TaskSourceCode, options?: CountsOptions): void {
	record("relay.task.proven", { value: level, code: source }, options);
}

/** A proven task's level rose later: 2 when the person's CI passed, 3 when they approved or merged it. */
export function countTaskLevel(level: 2 | 3, options?: CountsOptions): void {
	record("relay.task.level", { value: level }, options);
}

/** An honest stop: whose side it is on, and whether an agent had said it was done first ("said done, not proven"). */
export function countTaskStopped(side: StopSideCode, saidDone: boolean, options?: CountsOptions): void {
	record("relay.task.stopped", { value: saidDone ? 1 : 0, code: side }, options);
}

/** A first-run step was reached. */
export function countFirstRunStep(code: FirstRunStepCode, options?: CountsOptions): void {
	record("relay.first_run.step", { code }, options);
}

/** First run ended, and how. Leaving it or putting it off is a blocker too (ONBOARDING_LEFT / ONBOARDING_NOT_NOW). */
export function countFirstRunEnd(code: FirstRunEndCode, options?: CountsOptions): void {
	record("relay.first_run.end", { code }, options);
	if (code === "LEFT") countBlocked("ONBOARDING_LEFT", options);
	if (code === "NOT_NOW") countBlocked("ONBOARDING_NOT_NOW", options);
}

export function countSignIn(
	what: "started" | "finished" | "stopped",
	reason: SignInReasonCode,
	options?: CountsOptions,
): void {
	record(`relay.signin.${what}`, { code: reason }, options);
}

/**
 * A blocker the person was just told about. At most once per local day per code: the same wall hit ten times today is
 * one count.
 */
export function countBlocked(code: BlockerCode, options?: CountsOptions & { at?: number }): void {
	try {
		const resolved = resolve(options);
		const at = options?.at ?? resolved.now();
		const day = localDay(at);
		if (options?.at === undefined && blockedInProcess.get(code) === day) return;
		blockedInProcess.set(code, day);
		if (!enabled(resolved)) return;
		const entry = newEntry(resolved, "relay.blocked", { code }, at);
		if (!entry) return;
		updateState(resolved, (state) => {
			if (state.blocked?.[code] === day) return;
			state.blocked = { ...state.blocked, [code]: day };
			state.outbox.push(entry);
		});
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/** A $20 sign-in moment. Like a blocker, at most once per local day per code. */
export function countGate(code: GateCode, options?: CountsOptions): void {
	try {
		const resolved = resolve(options);
		const day = localDay(resolved.now());
		if (gateInProcess.get(code) === day) return;
		gateInProcess.set(code, day);
		if (!enabled(resolved)) return;
		const entry = newEntry(resolved, "relay.gate", { code });
		if (!entry) return;
		updateState(resolved, (state) => {
			if (state.gate?.[code] === day) return;
			state.gate = { ...state.gate, [code]: day };
			state.outbox.push(entry);
		});
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/** Errors already counted where they were caught, so the crash catcher does not count them again. */
export function markCounted(error: unknown): void {
	if (typeof error === "object" && error !== null) countedErrors.add(error);
}

/** The crash catcher's count: CLI_CRASH, or DAEMON_CRASH in a daemon. Synchronous, for a process about to end. */
export function countCrash(error: unknown, options?: CountsOptions): void {
	if (typeof error === "object" && error !== null && countedErrors.has(error)) return;
	countBlocked(processRole === "daemon" ? "DAEMON_CRASH" : "CLI_CRASH", options);
}

let crashCountInstalled = false;

/**
 * The crash catcher: counts CLI_CRASH (DAEMON_CRASH in a daemon) as an uncaught exception or unhandled rejection is
 * about to end the process, and changes nothing else. It is a monitor, so Node still prints the error and exits
 * non-zero exactly as it does with no handler; a process with its own handler (the daemon's) counts there instead.
 */
export function installCrashCount(): void {
	if (crashCountInstalled) return;
	crashCountInstalled = true;
	process.on("uncaughtExceptionMonitor", (error) => {
		if (process.listenerCount("uncaughtException") > 0) return;
		countCrash(error);
	});
}

/**
 * A person used Relay today (a prompt they sent, a queue run they started): once per local day, with the whole dollars
 * counted so far and how the model in use is paid for. Nothing else is a day: not a session starting or coming back,
 * not a check-in, a goal continuation or a queue's own turns.
 */
export function countDayOfUse(
	model: { provider: string; id: string } | undefined,
	registry: PayRegistry | (() => PayRegistry | undefined) | undefined,
	options?: CountsOptions,
): void {
	try {
		const resolved = resolve(options);
		const day = localDay(resolved.now());
		if (dayInProcess === day) return;
		dayInProcess = day;
		if (!enabled(resolved) || readState(resolved.agentDir).day === day) return;
		const payRegistry = typeof registry === "function" ? registry() : registry;
		const pay: HowTheyPay = payRegistry ? payCode(model, payRegistry) : "NONE";
		const total = readSpendLedger(resolved.agentDir)?.totalUsd ?? 0;
		const entry = newEntry(resolved, "relay.day", { value: total, code: pay });
		if (!entry) return;
		updateState(resolved, (state) => {
			if (state.day === day) return;
			state.day = day;
			state.outbox.push(entry);
		});
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/** A queue run a person started (here, from the panel or from relayevals.com): a day of use, paid as its default model. */
export function countQueueRunStart(
	defaultModel: string | undefined,
	registry: PayRegistry | undefined,
	options?: CountsOptions,
): void {
	const slash = defaultModel?.indexOf("/") ?? -1;
	const model =
		defaultModel !== undefined && slash > 0
			? { provider: defaultModel.slice(0, slash), id: defaultModel.slice(slash + 1) }
			: undefined;
	countDayOfUse(model, registry, options);
}

/**
 * The same, from a client whose session runs in the daemon: the session's model is asked for (`model`) only when today
 * is not counted yet, in the background, and how the person pays is read with this process's registry.
 */
export function countPersonUseFromClient(
	model: () => Promise<{ provider: string; id: string } | undefined>,
	options?: CountsOptions,
): void {
	try {
		const resolved = resolve(options);
		const day = localDay(resolved.now());
		if (dayInProcess === day || !enabled(resolved) || readState(resolved.agentDir).day === day) return;
		const payRegistry = options?.payRegistry ?? context.payRegistry;
		void model()
			.then((current) => countDayOfUse(current, payRegistry, options))
			// No answer about the model: the next prompt asks again rather than count a wrong way of paying.
			.catch(() => undefined);
	} catch {
		// Never in the way.
	}
}

/** A model answered on this install for the first time. Once ever. */
export function countFirstReply(options?: CountsOptions): void {
	try {
		if (firstReplyInProcess) return;
		firstReplyInProcess = true;
		const resolved = resolve(options);
		if (!enabled(resolved)) return;
		const entry = newEntry(resolved, "relay.first_reply", {});
		if (!entry) return;
		updateState(resolved, (state) => {
			if (state.firstReply) return;
			state.firstReply = new Date(resolved.now()).toISOString();
			state.outbox.push(entry);
		});
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/**
 * The ledger's total after a priced message: each milestone it has just crossed. Nothing until the first run set the
 * baseline, so spend from before 0.6.114 (and the backfill's) is never counted as if it happened today.
 */
export function countSpendMilestones(totalUsd: number, options?: CountsOptions): void {
	try {
		const reached = highestMilestone(totalUsd);
		if (reached === 0 || reached <= milestoneInProcess) return;
		const resolved = resolve(options);
		if (!enabled(resolved)) return;
		const at = resolved.now();
		const counted = updateState(resolved, (state) => {
			if (state.milestone === undefined) return 0;
			for (const milestone of SPEND_MILESTONES) {
				if (milestone > state.milestone && milestone <= reached) {
					const entry = newEntry(resolved, "relay.spend", { value: milestone }, at);
					if (entry) state.outbox.push(entry);
				}
			}
			state.milestone = Math.max(state.milestone, reached);
			return state.milestone;
		});
		if (counted) {
			milestoneInProcess = Math.max(milestoneInProcess, counted);
			scheduleFlush(resolved);
		}
	} catch {
		// Never in the way.
	}
}

/**
 * The sender's first run on this install, once ever: relay.hello (NEW with no spend and first run never settled,
 * UPGRADED otherwise) and the spend milestone already behind the machine, recorded as sent without sending it. Called
 * after the one-time backfill settled, so its history counts as the past.
 */
export function establishCountsBaseline(firstRunSettled: boolean, options?: CountsOptions): void {
	try {
		const resolved = resolve(options);
		if (!enabled(resolved)) return;
		const total = readSpendLedger(resolved.agentDir)?.totalUsd ?? 0;
		const helloEntry = newEntry(resolved, "relay.hello", {
			code: total <= 0 && !firstRunSettled ? "NEW" : "UPGRADED",
		});
		if (!helloEntry) return;
		const baseline = highestMilestone(total);
		const counted = updateState(resolved, (state) => {
			if (!state.hello) {
				state.hello = new Date(resolved.now()).toISOString();
				state.outbox.push(helloEntry);
			}
			// Only the first run sets it: afterwards each crossing is counted as it happens.
			state.milestone ??= baseline;
			return state.milestone;
		});
		if (counted !== undefined) milestoneInProcess = Math.max(milestoneInProcess, counted);
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/**
 * The notice, when counts are on and this install has not shown it yet. Nothing is marked: the caller marks it with
 * `markCountsNoticeShown` once a person can actually read it, and only then does anything get sent (decision 6).
 */
export function pendingCountsNotice(options?: CountsOptions): string | undefined {
	try {
		const resolved = resolve(options);
		if (!enabled(resolved)) return undefined;
		return readState(resolved.agentDir).notice ? undefined : COUNTS_NOTICE;
	} catch {
		return undefined;
	}
}

/** Records that the notice was shown, once, and lets what waited in the outbox go. */
export function markCountsNoticeShown(options?: CountsOptions): void {
	try {
		const resolved = resolve(options);
		if (!enabled(resolved)) return;
		const fresh = updateState(resolved, (state) => {
			if (state.notice) return false;
			state.notice = new Date(resolved.now()).toISOString();
			return true;
		});
		if (fresh) scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

/** When this install showed the notice (ISO time), or undefined while it has not. */
export function countsNoticeShownAt(options?: CountsOptions): string | undefined {
	try {
		return readState(resolve(options).agentDir).notice;
	} catch {
		return undefined;
	}
}

/**
 * The notice, the first time it is asked for on this install, when counts are on. Marked shown as it is handed out:
 * for a caller that shows it at once.
 */
export function takeCountsNotice(options?: CountsOptions): string | undefined {
	const notice = pendingCountsNotice(options);
	if (notice) markCountsNoticeShown(options);
	return notice;
}

/**
 * Takes the counts the installer left (`install-counts.jsonl`) into the outbox, each at the time it was written, and
 * removes the file. With counts off the file is removed and nothing is kept. A line that is not the installer's shape
 * is dropped.
 */
export function absorbInstallCounts(options?: CountsOptions): void {
	try {
		const resolved = resolve(options);
		const file = join(resolved.agentDir, INSTALL_COUNTS_FILE);
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			return;
		}
		rmSync(file, { force: true });
		if (!enabled(resolved)) return;
		const entries: OutboxEntry[] = [];
		for (const line of text.split("\n")) {
			const left = parseInstallCount(line);
			if (!left) continue;
			const entry = newEntry(resolved, left.name, { code: left.code }, left.at, {
				version: left.version,
				platform: left.platform,
			});
			if (entry) entries.push(entry);
		}
		if (entries.length === 0) return;
		updateState(resolved, (state) => {
			state.outbox.push(...entries);
		});
		scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

const PLATFORMS = new Set<string>(["darwin", "linux", "win32", "other"]);

/** One line the installer wrote, or undefined when it is not one. */
export function parseInstallCount(
	line: string,
):
	| { name: "relay.installed" | "relay.blocked"; code: string; version: string; platform: Platform; at: number }
	| undefined {
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(line) as Record<string, unknown>;
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const { name, code, version, platform, at } = value;
	if (name !== "relay.installed" && name !== "relay.blocked") return undefined;
	if (typeof code !== "string" || !/^[A-Z_]{1,40}$/u.test(code)) return undefined;
	if (typeof version !== "string" || !/^[0-9A-Za-z.\-+]{1,32}$/u.test(version)) return undefined;
	if (typeof platform !== "string" || !PLATFORMS.has(platform)) return undefined;
	if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
	return { name, code, version, platform: platform as Platform, at };
}

/**
 * Starts this process's counting: where, and as what. Counts what the Node version guard left behind and sends what an
 * earlier run queued, in the background.
 */
export function startUsageCounts(options: CountsOptions & { role?: "cli" | "daemon" } = {}): void {
	try {
		const { role, ...rest } = options;
		configureUsageCounts(rest);
		if (role) setCountsProcessRole(role);
		const resolved = resolve();
		const marker = join(resolved.agentDir, NODE_TOO_OLD_MARKER);
		let at: number | undefined;
		try {
			const parsed = JSON.parse(readFileSync(marker, "utf8")) as { at?: unknown };
			at = typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : resolved.now();
			rmSync(marker, { force: true });
		} catch {
			// No marker: the usual case.
		}
		absorbInstallCounts();
		if (!enabled(resolved)) return;
		if (at !== undefined) countBlocked("NODE_TOO_OLD", { at });
		if (readState(resolved.agentDir).outbox.length > 0) scheduleFlush(resolved);
	} catch {
		// Never in the way.
	}
}

function scheduleFlush(resolved: Resolved): void {
	if (flushTimer) return;
	const delay = Math.max(1_000, lastFlushAt + COUNTS_FLUSH_INTERVAL_MS - resolved.now());
	flushTimer = setTimeout(() => {
		flushTimer = undefined;
		void flushUsageCounts();
	}, delay);
	flushTimer.unref?.();
}

export function toWire(entry: OutboxEntry): WireCount {
	return {
		producer: entry.producer,
		name: entry.name,
		version: entry.version,
		platform: entry.platform,
		...(entry.value !== undefined ? { value: entry.value } : {}),
		...(entry.code !== undefined ? { code: entry.code } : {}),
	};
}

type SendOutcome = "sent" | "refused" | "later";

async function post(resolved: Resolved, endpoint: string, batch: OutboxEntry[]): Promise<SendOutcome> {
	try {
		const response = await resolved.fetch(endpoint, {
			method: "POST",
			headers: { "content-type": "application/json", "user-agent": `relay/${VERSION}` },
			body: JSON.stringify({ events: batch.map(toWire) }),
			signal: AbortSignal.timeout(COUNTS_REQUEST_TIMEOUT_MS),
		});
		// The body is not needed; let the connection go.
		void response.body?.cancel().catch(() => undefined);
		if (response.status >= 200 && response.status < 300) return "sent";
		if (response.status >= 400 && response.status < 500) return "refused";
		return "later";
	} catch {
		return "later";
	}
}

/**
 * Sends what is waiting, a batch of at most 20 at a time: claimed under the lock so two processes never send the same
 * count, the claim given back when the site could not take it. Resolves; never rejects.
 */
export function flushUsageCounts(options?: CountsOptions & { maxBatches?: number }): Promise<void> {
	if (flushing) return flushing;
	flushing = (async () => {
		try {
			const resolved = resolve(options);
			lastFlushAt = resolved.now();
			const endpoint = countsEndpoint(resolved.env);
			if (!endpoint || !enabled(resolved)) return;
			// Decision 6: nothing leaves before this install has shown its notice.
			if (!readState(resolved.agentDir).notice) return;
			const maxBatches = options?.maxBatches ?? Math.ceil(COUNTS_OUTBOX_CAP / COUNTS_BATCH_SIZE);
			let more = false;
			for (let round = 0; round < maxBatches; round++) {
				const now = resolved.now();
				const batch =
					updateState(resolved, (state) => {
						const free = state.outbox.filter((entry) => !entry.claim || entry.claim.until <= now);
						const picked = free.slice(0, COUNTS_BATCH_SIZE);
						for (const entry of picked) entry.claim = { by: processToken, until: now + CLAIM_MS };
						more = free.length > picked.length;
						return picked.map((entry) => ({ ...entry }));
					}) ?? [];
				if (batch.length === 0) return;
				const outcome = await post(resolved, endpoint, batch);
				const ids = new Set(batch.map((entry) => entry.id));
				updateState(resolved, (state) => {
					if (outcome === "later") {
						for (const entry of state.outbox) {
							if (ids.has(entry.id) && entry.claim?.by === processToken) delete entry.claim;
						}
					} else {
						state.outbox = state.outbox.filter((entry) => !ids.has(entry.id));
					}
				});
				if (outcome === "later") {
					scheduleFlush(resolved);
					return;
				}
				if (!more) return;
			}
			if (more) scheduleFlush(resolved);
		} catch {
			// Sent later, or not at all.
		}
	})().finally(() => {
		flushing = undefined;
	});
	return flushing;
}

/** Best effort as the process ends: one batch, given its 2 seconds, and only when something is waiting. */
export async function flushUsageCountsBeforeExit(options?: CountsOptions): Promise<void> {
	try {
		const resolved = resolve(options);
		const state = readState(resolved.agentDir);
		if (!enabled(resolved) || state.outbox.length === 0 || !state.notice) return;
		if (flushTimer) {
			clearTimeout(flushTimer);
			flushTimer = undefined;
		}
		await flushUsageCounts({ ...options, maxBatches: 1 });
	} catch {
		// Exiting anyway.
	}
}

/** What is waiting in the outbox, as it would be sent. Tests and diagnostics. */
export function pendingCounts(options?: CountsOptions): WireCount[] {
	return readState(resolve(options).agentDir).outbox.map(toWire);
}
