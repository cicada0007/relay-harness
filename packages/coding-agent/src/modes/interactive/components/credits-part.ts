/**
 * CREDITS IN THE CHAT (pricing v5's screens, the canvas "Relay pricing: the customer journey", 17 Nov 2026; D-118).
 * Everything happens on the chat, never a screen of its own (the founder's rule since 23 Oct 2026):
 *
 * - **The status line** is not this part's since 25 Nov 2026 (tui-craft-spec §6): the chat's one money segment says
 *   "$27.40 credits", or "$1.80 of $5 this task · $27.40 credits", from the same cached credits (`creditsStatus`,
 *   interactive-mode's "money" segment), and never while the chat runs on a plan or a key.
 * - **The bonus lands**: after sign-in, once, when the site says this account got the welcome bonus: "✓ $10.00 of
 *   credits added · good for 30 days" and the month's cloud hours under it.
 * - **Running low**: one line, said once, after the task that took the balance under $1 or 10% (or when the chat opens
 *   there).
 * - **How a task runs, and at zero**: the task card asks `creditsGate` (below) before a task on Relay's models starts.
 *
 * Nothing shows while the site sends no credits for the account (before launch, signed out): the part reads files only
 * (`cachedCredits`), and asks the site in the background when the chat opens, after sign-in and after a task ends.
 */

import type { Component } from "@relay/tui";
import { truncateToWidth } from "@relay/tui";
import { bonusLines, runningLowLine } from "../../../cli/plan-screens/credits-sheet.js";
import { type Line, paintLine, themePaint } from "../../../cli/plan-screens/paint.js";
import type { TaskBoard } from "../../../cli/task-verbs.js";
import { getAgentDir } from "../../../config.js";
import { cachedPlan } from "../../../core/relay-account/plan.js";
import {
	type CreditsState,
	noteOutOfCredits,
	refreshCreditsIfStale,
	takeRunningLow,
	takeWelcomeBonus,
} from "../../../core/relay-credits/credits.js";
import { gatewayRefusalOf } from "../../../core/relay-credits/gateway.js";
import { refreshRelayRosterIfStale } from "../../../core/relay-models/roster.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfacePart } from "./chat-surface.js";

/** Lines of a credits screen, painted in the theme, in the chat's transcript. */
export class CreditsLines implements Component {
	constructor(private readonly lines: readonly Line[]) {}

	render(width: number): string[] {
		const paint = themePaint(theme);
		return ["", ...this.lines.map((line) => truncateToWidth(paintLine(line, paint), width, "…"))];
	}

	invalidate(): void {}
}

/** Everyone listening for a sign-in, so the bonus is said as soon as the account is linked. */
const signInListeners = new Set<() => void>();

/** The chat calls this when this machine has just signed in to Relay: the credits are asked for at once. */
export function noteRelaySignIn(): void {
	for (const listener of signInListeners) listener();
}

export interface CreditsPartOptions {
	agentDir?: string;
	/** A test's own credits: when given, the roster of Relay's models is not asked for after the first answer. */
	credits?: () => CreditsState | undefined;
	/** Asks the site in the background; `refreshCreditsIfStale` unless given. */
	refresh?: (force: boolean, onAnswer: (state: CreditsState | undefined) => void) => void;
	/** The month's cloud minutes left, and allowed, from the plan's answer. */
	cloud?: () => { left: number; allowance: number } | undefined;
	/** How often the part looks again for a sign-in it was not told of (ms). */
	pollMs?: number;
	/** The gateway said there are no credits left (`balance`, when it said): `noteOutOfCredits` unless given. */
	outOfCredits?: (balance: number) => void;
}

/** The part: the credits read in the background, the bonus once, and running low once. */
export function creditsPart(options: CreditsPartOptions = {}): ChatSurfacePart {
	return {
		id: "credits",
		install(surface, host) {
			const agentDir = options.agentDir ?? getAgentDir();
			const cloud =
				options.cloud ??
				(() => {
					const sandbox = cachedPlan(agentDir).plan.sandbox;
					return sandbox ? { left: sandbox.availableMinutes, allowance: sandbox.allowanceMinutes } : undefined;
				});
			const refresh =
				options.refresh ??
				((force: boolean, onAnswer: (state: CreditsState | undefined) => void) => {
					refreshCreditsIfStale({ agentDir, force, onAnswer });
				});
			const sayWhatIsNew = (state: CreditsState | undefined) => {
				if (!state) return;
				const bonus = takeWelcomeBonus(state.credits, agentDir);
				if (bonus) {
					const plan = cachedPlan(agentDir).plan.plan;
					const minutes = cloud()?.allowance;
					host.appendToChat(
						new CreditsLines(
							bonusLines({ bonus, plan, ...(minutes ? { cloudMinutes: minutes } : {}), now: host.now() }),
						),
					);
				}
				// Running low is said once, whether the chat opens on it or a task took the balance there.
				if (takeRunningLow(state.credits, agentDir, host.now())) {
					host.appendToChat(new CreditsLines([runningLowLine(state.credits, host.now())]));
				}
				host.requestRender();
			};
			const afterTask = (state: CreditsState | undefined) => {
				if (!state) return;
				if (takeRunningLow(state.credits, agentDir, host.now())) {
					host.appendToChat(new CreditsLines([runningLowLine(state.credits, host.now())]));
				}
				host.requestRender();
			};
			// When the chat opens: ask, then say the bonus if the site gave one since this machine last looked; and read
			// Relay's models and their prices for the card's estimate.
			refresh(true, (state) => {
				sayWhatIsNew(state);
				// D-117's roster (GET /api/models): the live prices the card's estimate reads.
				if (state && !options.credits) refreshRelayRosterIfStale({ agentDir });
			});
			const onSignIn = () => refresh(true, sayWhatIsNew);
			signInListeners.add(onSignIn);
			// A task that stops running has spent what it spent: ask, then say running low once.
			let running = new Set<string>();
			const stopBoard = surface.onBoard((board: TaskBoard | undefined) => {
				if (!board) return;
				const now = new Set(board.views.filter((view) => view.state === "running").map((view) => view.id));
				const ended = [...running].some((id) => !now.has(id));
				running = now;
				if (ended) refresh(true, afterTask);
			});
			// 20 Nov 2026: a reply refused for want of credits makes the line say so now, not "credits $10.00" until the
			// next read; the site is asked too.
			const outOfCredits =
				options.outOfCredits ?? ((balance: number) => void noteOutOfCredits(agentDir, host.now(), balance));
			const stopAgent = surface.onAgentEvent((event) => {
				if (event.type !== "agent_end") return;
				const last = [...(event.messages ?? [])].reverse().find((message) => message.role === "assistant");
				const refusal = last ? gatewayRefusalOf(last as Parameters<typeof gatewayRefusalOf>[0]) : undefined;
				if (refusal?.code !== "out_of_credits") return;
				outOfCredits(refusal.details.balance ?? 0);
				host.requestRender();
				refresh(true, afterTask);
			});
			const timer = setInterval(() => refresh(false, sayWhatIsNew), options.pollMs ?? 60_000);
			timer.unref?.();
			return () => {
				stopBoard();
				stopAgent();
				signInListeners.delete(onSignIn);
				clearInterval(timer);
			};
		},
	};
}
