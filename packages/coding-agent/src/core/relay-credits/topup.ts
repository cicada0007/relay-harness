/**
 * TOPPING UP (pricing v5 §3; plan.md phase 4, step 7, the terminal half; D-118).
 *
 * Relay never takes a payment. A top-up is bought on relayevals.com's `/topup` page, which knows the account from the
 * browser's own sign-in: nothing secret goes in the link, and the link is the same for everybody. This side opens the
 * page, then asks `GET /api/credits` every few seconds until the balance goes up, the person stops waiting (Ctrl+C, Esc
 * or q), or fifteen minutes pass. Then it says what arrived ("$25.00 added.") and, when a task was waiting at zero,
 * starts it.
 *
 * Shared by `relay topup` in the shell and by the chat's at-zero choice "Top up and run it".
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "../../config.js";
import type { RelayCredits } from "./credits-wire.js";

export const TOPUP_PATH = "/topup";

/** The page a top-up is bought on: the account's own site, and nothing about the account in the link. */
export function topUpPageUrl(origin: string): string {
	return `${origin.replace(/\/+$/u, "")}${TOPUP_PATH}`;
}

export interface CreditsWaitPorts {
	/** Asks the site for the credits now; undefined when it cannot. */
	credits: () => Promise<RelayCredits | undefined>;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	now: () => number;
	/** Aborted when the person stops waiting. */
	signal?: AbortSignal;
	/** How often to ask: every 3 s. */
	pollMs?: number;
	/** How long to wait at most: 15 minutes. */
	timeoutMs?: number;
	/** Told every second while it waits, for a live line. */
	onTick?: (seconds: number) => void;
}

export type CreditsWaitOutcome =
	| { kind: "added"; amount: number; credits: RelayCredits }
	| { kind: "stopped" }
	| { kind: "timeout" };

/** Dollars that arrived between two answers: the balance's rise, or the top-ups' when spending hid part of it. */
export function addedBetween(before: RelayCredits, after: RelayCredits): number {
	const rise = Math.round((after.balance - before.balance) * 100) / 100;
	const topups = Math.round((after.byKind.topup - before.byKind.topup) * 100) / 100;
	return Math.max(rise, topups);
}

/** Waits for the balance to go up. Resolves; never rejects. */
export async function waitForCredits(before: RelayCredits, ports: CreditsWaitPorts): Promise<CreditsWaitOutcome> {
	const pollMs = ports.pollMs ?? 3_000;
	const timeoutMs = ports.timeoutMs ?? 15 * 60_000;
	const started = ports.now();
	const stop = ports.signal ?? new AbortController().signal;
	let lastPoll = started;
	let lastTick = -1;
	for (;;) {
		if (stop.aborted) return { kind: "stopped" };
		const waited = ports.now() - started;
		if (waited >= timeoutMs) return { kind: "timeout" };
		const seconds = Math.floor(waited / 1000);
		if (seconds !== lastTick) {
			lastTick = seconds;
			ports.onTick?.(seconds);
		}
		if (ports.now() - lastPoll >= pollMs) {
			lastPoll = ports.now();
			const after = await ports.credits().catch(() => undefined);
			if (after) {
				const amount = addedBetween(before, after);
				if (amount >= 0.01) return { kind: "added", amount, credits: after };
			}
		}
		try {
			await ports.sleep(Math.min(250, pollMs), stop);
		} catch {
			/* stopped while sleeping: said at the top of the loop */
		}
	}
}

/* ── a task waiting at zero ───────────────────────────────────────────────── */

/**
 * The task the at-zero choice saved: a top-up made from the chat or from `relay topup` starts it. One at a time, the
 * latest: what a person last left waiting is what they topped up for.
 */
export interface WaitingTask {
	repoPath: string;
	taskId: string;
	name: string;
	at: string;
}

export function waitingTaskPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, "credits-waiting.json");
}

export function saveWaitingTask(task: WaitingTask, agentDir: string = getAgentDir()): void {
	try {
		const path = waitingTaskPath(agentDir);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`, { mode: 0o600 });
	} catch {
		/* Not kept: the task is still in the queue; `relay retry` starts it. */
	}
}

/** The waiting task, taken: read once, then forgotten, so it is started once. */
export function takeWaitingTask(agentDir: string = getAgentDir()): WaitingTask | undefined {
	const path = waitingTaskPath(agentDir);
	if (!existsSync(path)) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WaitingTask>;
		rmSync(path, { force: true });
		return typeof parsed.repoPath === "string" && typeof parsed.taskId === "string"
			? {
					repoPath: parsed.repoPath,
					taskId: parsed.taskId,
					name: typeof parsed.name === "string" ? parsed.name : parsed.taskId,
					at: typeof parsed.at === "string" ? parsed.at : "",
				}
			: undefined;
	} catch {
		return undefined;
	}
}
