/**
 * `relay topup` (pricing v5 §3, the canvas's "7 · Topping up"; plan.md phase 4, step 7, the terminal half; D-118).
 *
 *     $ relay topup
 *     Opening relayevals.com/topup in your browser.
 *     https://relayevals.com/topup
 *     Waiting for your top-up. Nothing is charged here; the page takes the payment. Ctrl+C stops waiting.
 *     ✓ $25.00 added. Starting stream-exports.
 *
 * The link is always printed whole on its own line (20 Nov 2026): over SSH, in CI or with no display no browser is tried
 * ("This is an SSH session, so no browser opens here. Open this link:"), and when opening one fails the command says
 * "Couldn't open a browser. Open this link:".
 *
 * The page is the site's own `/topup`, for the account the browser is signed in with; the link carries nothing about
 * this machine or the account. The command waits for `GET /api/credits` to show more (`waitForCredits`), at most fifteen
 * minutes, and Ctrl+C, Esc or q stop waiting without losing anything: a top-up paid later still arrives. When the chat's
 * at-zero choice left a task waiting (`saveWaitingTask`), it starts once the credits are in.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import { loadRelayAccount, relayAccountPath } from "../core/relay-account/store.js";
import { type CreditsPorts, refreshCredits } from "../core/relay-credits/credits.js";
import type { RelayCredits } from "../core/relay-credits/credits-wire.js";
import { takeWaitingTask, topUpPageUrl, type WaitingTask, waitForCredits } from "../core/relay-credits/topup.js";
import { describeNoBrowser, detectNoBrowser } from "../utils/headless.js";
import { openUrlChecked } from "../utils/open-url.js";
import { topUpLines } from "./plan-screens/credits-sheet.js";
import { cliPaint, type Line, type Paint, paintLine } from "./plan-screens/paint.js";
import { stdinKeys, type TerminalKeys } from "./relay-sign-in-terminal.js";

export interface TopUpCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	write?: (text: string) => void;
	/** Opens the page; false (or a promise of false) says it could not. Tests stand in for the browser. */
	openUrl?: (url: string) => unknown;
	/** Reads the credits now; tests stand in for the site. */
	credits?: () => Promise<RelayCredits | undefined>;
	creditsPorts?: CreditsPorts;
	keys?: TerminalKeys;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	now?: () => number;
	pollMs?: number;
	timeoutMs?: number;
	/** Starts the task that waited at zero; `relay retry` in its repository unless given. */
	startTask?: (task: WaitingTask) => Promise<void>;
	paint?: Paint;
}

const STOP_KEYS = new Set(["\u001b", "q", "Q", "\u0003"]);

/** Runs `relay topup [--no-wait]`. Returns the exit code. */
export async function runTopUpCommand(args: string[], options: TopUpCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { "no-wait": { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} topup [--no-wait]`);
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const paint = options.paint ?? (await cliPaint(env));
	const say = (line: Line) => log(paintLine(line, paint));
	const account = loadRelayAccount(relayAccountPath(agentDir));
	if (account === undefined || !account.server) {
		say(topUpLines.noAccount());
		return 1;
	}
	const read =
		options.credits ??
		(async () =>
			(await refreshCredits({ agentDir, ...(options.creditsPorts ? { ports: options.creditsPorts } : {}) }))
				?.credits);
	const before = await read();
	if (before === undefined) {
		say(topUpLines.notOn());
		return 1;
	}
	const page = topUpPageUrl(account.server);
	// 20 Nov 2026: the full link is always printed on its own line, so it can be copied where no browser opens.
	const noBrowser = options.openUrl ? undefined : detectNoBrowser(env);
	if (noBrowser !== undefined) {
		say(topUpLines.noBrowser(describeNoBrowser(noBrowser)));
	} else {
		const opened = await (options.openUrl ?? openUrlChecked)(page);
		say(opened === false ? topUpLines.couldNotOpen() : topUpLines.opening(page));
	}
	say(topUpLines.link(page));
	if (values["no-wait"] === true) return 0;
	say(topUpLines.waiting());
	const stop = new AbortController();
	const keys = options.keys ?? stdinKeys();
	const unlisten = keys.listen((key) => {
		if (STOP_KEYS.has(key)) stop.abort();
	});
	const onSigint = () => stop.abort();
	process.once("SIGINT", onSigint);
	let outcome: Awaited<ReturnType<typeof waitForCredits>>;
	try {
		outcome = await waitForCredits(before, {
			credits: read,
			sleep: options.sleep ?? abortableSleep,
			now: options.now ?? Date.now,
			signal: stop.signal,
			...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
	} finally {
		unlisten();
		process.removeListener("SIGINT", onSigint);
	}
	if (outcome.kind === "stopped") {
		say(topUpLines.stopped());
		return 0;
	}
	if (outcome.kind === "timeout") {
		say(topUpLines.timedOut(Math.round((options.timeoutMs ?? 15 * 60_000) / 60_000)));
		return 1;
	}
	const waiting = takeWaitingTask(agentDir);
	say(topUpLines.added(outcome.amount, waiting?.name));
	if (waiting) {
		try {
			await (options.startTask ?? startWaitingTask)(waiting);
		} catch (error) {
			log(
				`Couldn't start ${waiting.name}: ${error instanceof Error ? error.message : String(error)}. ${APP_NAME} retry ${waiting.taskId} starts it.`,
			);
		}
	}
	return 0;
}

/** `relay retry <task>` in the task's repository, then the queue's run, as the chat's retry does. */
async function startWaitingTask(task: WaitingTask): Promise<void> {
	const { queueTaskPorts } = await import("./task-ports.js");
	const { runTaskVerb } = await import("./task-verbs.js");
	const { queueStartPorts } = await import("../modes/interactive/components/task-card-ports.js");
	const start = queueStartPorts(task.repoPath);
	const ports = queueTaskPorts(task.repoPath, { startRun: () => start.run() });
	const board = await ports.board();
	const view = board?.views.find((each) => each.id === task.taskId);
	if (view?.state === "queued") {
		await start.run();
		return;
	}
	await runTaskVerb("retry", [task.taskId], ports);
}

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
