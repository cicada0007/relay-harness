/**
 * `relay upgrade` at a terminal (RT03; 30 Oct 2026): pick a plan, open checkout, wait for the plan to change, and say
 * what changed.
 *
 *     ╭─────────────────────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Pro · $12/month billed yearly ($144)   ✓ chosen   any number of repositories · … │
 *     │   2. Pro · $15 month to month                                                 │
 *     │   3. Team · from $20/seat                              2 seats or more · …    │
 *     │   4. Not now                                                                  │
 *     ╰─────────────────────────────────────────────────────────────────────────────╯
 *
 *     ● Opening checkout in your browser · relay never sees your card
 *       https://relayevals.com/upgrade?plan=pro&interval=year   didn't open? copy this link
 *       ⠼ Waiting for checkout… · 48s · esc cancel
 *
 *     ✓ Pro is on · $144 billed yearly · manage it in relay plans
 *
 *         queue              1 repo → any number   repositories worked at once
 *         unattended runs    on                    runs keep going after the terminal closes
 *         ...
 *
 * The drawing is `plan-screens/upgrade-sheet.ts`, the canvas's layout and colours (amended 30 Oct 2026 to match RT03
 * exactly: the picker sits in its box, the picked line keeps "✓ chosen", the wait line stays once the plan arrives).
 *
 * NOTHING IS BOUGHT HERE. The page states the price, Polar takes the card, and an account that never had the trial gets
 * the trial instead of a charge. This only waits: it asks relayevals.com for the plan again every few seconds, the same
 * GET `relay plan --refresh` sends, until the answer is a different plan, the person presses Esc, or fifteen minutes
 * pass. Leaving early loses nothing, because `markPlanChanging` already makes every Relay process on the machine ask
 * again for the next two hours.
 *
 * The prices in the picker are Relay's own (`plan-catalogue.ts`), the only dollars a plan shows.
 */

import { resolveMotionMode, runningGlyph } from "@relay/tui";
import type { PlanState, RelayPlan } from "../core/relay-account/plan.js";
import { type Paint, paintLine, plainPaint, words } from "./plan-screens/paint.js";
import { diffRows, planOnHead, planOnScreen, type UpgradePick, waitingLine } from "./plan-screens/upgrade-sheet.js";
import type { TerminalKeys } from "./relay-sign-in-terminal.js";

export type { UpgradePick } from "./plan-screens/upgrade-sheet.js";
export { upgradePicker } from "./plan-screens/upgrade-sheet.js";

/** What the wait reaches outside itself, so a test can stand in for each. */
export interface UpgradeWaitPorts {
	/** Asks relayevals.com for the plan; `refresh` always, so the hour-old answer is never the one read. */
	plan: (options: { refresh: boolean }) => Promise<PlanState>;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	now: () => number;
	write: (text: string) => void;
	keys: TerminalKeys;
	env?: NodeJS.ProcessEnv;
	/** How often to ask: every 5 s. */
	pollMs?: number;
	/** How long to wait at most: 15 min. */
	timeoutMs?: number;
	/** Colour for the live line. */
	paint?: Paint;
}

export type UpgradeWaitOutcome =
	| { kind: "changed"; state: PlanState; waitedMs: number }
	| { kind: "cancelled"; waitedMs: number }
	| { kind: "timeout"; waitedMs: number };

const TICK_MS = 100;
const STOP_KEYS = new Set(["\u001b", "q", "Q", "\u0003"]);
const CLEAR_LINE = "\r\u001b[2K";

/** Whether the plan the server answers is a different one: another plan, or the same plan from somewhere new. */
export function planChanged(before: RelayPlan, after: RelayPlan): boolean {
	return before.plan !== after.plan || before.source !== after.source;
}

/**
 * Waits for the plan to change, drawing one live line: "⠼ Waiting for checkout… · 48s · esc cancel". The spinner turns
 * at 10 frames a second under full motion and is a still ● otherwise; the seconds tick either way.
 */
export async function waitForPlanChange(before: RelayPlan, ports: UpgradeWaitPorts): Promise<UpgradeWaitOutcome> {
	const pollMs = ports.pollMs ?? 5_000;
	const timeoutMs = ports.timeoutMs ?? 15 * 60_000;
	const mode = resolveMotionMode({ env: ports.env ?? process.env }).mode;
	const started = ports.now();
	const stop = new AbortController();
	let cancelled = false;
	const unlisten = ports.keys.listen((key) => {
		if (STOP_KEYS.has(key)) {
			cancelled = true;
			stop.abort();
		}
	});
	let tick = 0;
	let lastPoll = started;
	let lineOpen = false;
	const paint = ports.paint ?? plainPaint;
	const draw = () => {
		const seconds = Math.floor((ports.now() - started) / 1000);
		ports.write(`${CLEAR_LINE}${paintLine(waitingLine(runningGlyph(tick, { mode }), seconds), paint)}`);
		lineOpen = true;
	};
	const endLine = () => {
		if (lineOpen) ports.write(`${CLEAR_LINE}`);
		lineOpen = false;
	};
	/* The plan arrived: RT03 leaves the wait's last line where it was, and the answer goes under it. */
	const keepLine = () => {
		if (lineOpen) ports.write("\n");
		lineOpen = false;
	};
	try {
		for (;;) {
			const waited = ports.now() - started;
			if (cancelled) {
				endLine();
				return { kind: "cancelled", waitedMs: waited };
			}
			if (waited >= timeoutMs) {
				endLine();
				return { kind: "timeout", waitedMs: waited };
			}
			if (ports.now() - lastPoll >= pollMs) {
				lastPoll = ports.now();
				const state = await ports.plan({ refresh: true }).catch(() => undefined);
				if (state && state.freshness === "server" && planChanged(before, state.plan)) {
					keepLine();
					return { kind: "changed", state, waitedMs: ports.now() - started };
				}
			}
			draw();
			tick += 1;
			await ports.sleep(TICK_MS, stop.signal);
		}
	} finally {
		unlisten();
	}
}

/** "✓ Pro is on · $144 billed yearly · manage it in relay plans", a blank line, then each limit that changed. */
export function planOnLines(
	before: PlanState,
	after: PlanState,
	pick: UpgradePick | undefined,
	width = 137,
	paint: Paint = plainPaint,
): string[] {
	return planOnScreen(planOnHead(after, pick), diffRows(before.plan, after.plan), width).map((line) =>
		paintLine(line, paint),
	);
}

/** One row per limit that changed, without colour: "    unattended runs    on    runs keep going …". */
export function limitsDiff(before: RelayPlan, after: RelayPlan, width = 137): string[] {
	return planOnScreen({ plan: "", about: [] }, diffRows(before, after), width).slice(2).map(words);
}
