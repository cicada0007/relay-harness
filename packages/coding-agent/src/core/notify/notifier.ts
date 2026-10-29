/**
 * Notifications on task transitions (M02, M03).
 *
 * Only four transitions notify, once each: needs your answer, proven, stopped
 * or proof failed, and limit reached. Nothing else does: not queued, running,
 * waiting, said done, verifying or stalled.
 *
 * The chain, in order:
 * 1. BEL, every time;
 * 2. a desktop notification (OSC 9 or OSC 777, picked per terminal), only while
 *    the terminal is unfocused, or, with no focus reports, after 3 idle minutes;
 * 3. inside tmux, that sequence in DCS passthrough;
 * 4. the phone push hook, after 3 minutes or more away. Nothing sends a push
 *    yet; the hook is where the phone lane plugs in.
 *
 * Each notification names the task and the agent:
 *   relay · #230 needs your answer (claude): "UTC or the viewer's timezone?"
 *   relay · PR #231 proven L2 (codex) · 14 passed
 */

import type { TerminalFocus } from "@relay/tui";
import { AwayTracker } from "./away.js";
import { BEL, osc9, osc777, tmuxPassthrough } from "./sequences.js";
import { type NotifyTransport, pickNotifyTransport } from "./transport.js";

export type NotifyKind = "needs-answer" | "proven" | "stopped" | "proof-failed" | "limit-reached";

export interface TaskTransition {
	kind: NotifyKind;
	/** How the task is named in rows: "#230", "PR #231", "upload-limits". */
	task: string;
	/** The agent that got there: "claude", "codex", "relay". */
	agent?: string;
	/** The question, for needs-answer. */
	question?: string;
	/** The proof level, for proven: "L2". */
	level?: string;
	/** One more fact: "14 passed", "needs a package", "Claude resets 21:00". */
	detail?: string;
}

export interface NotifyResult {
	sent: boolean;
	bell: boolean;
	desktop: boolean;
	phone: boolean;
}

export interface NotifierOptions {
	/** Writes raw bytes to the terminal. */
	write: (data: string) => void;
	transport?: NotifyTransport;
	focus?: () => TerminalFocus;
	away?: AwayTracker;
	/** The phone push hook (M03 step 4). Called after 3+ minutes away. */
	onPhonePush?: (message: string, transition: TaskTransition) => void;
}

const VERB: Record<NotifyKind, string> = {
	"needs-answer": "needs your answer",
	proven: "proven",
	stopped: "stopped",
	"proof-failed": "proof failed",
	"limit-reached": "limit reached",
};

/** The one line a notification says, bell, desktop and phone alike. */
export function formatNotification(transition: TaskTransition): string {
	const verb = transition.kind === "proven" && transition.level ? `proven ${transition.level}` : VERB[transition.kind];
	let line = `relay · ${transition.task} ${verb}`;
	if (transition.agent) line += ` (${transition.agent})`;
	if (transition.kind === "needs-answer" && transition.question) {
		line += `: "${transition.question}"`;
	} else if (transition.detail) {
		line += ` · ${transition.detail}`;
	}
	return line;
}

export class Notifier {
	private readonly write: (data: string) => void;
	private readonly transport: NotifyTransport;
	private readonly focus: () => TerminalFocus;
	readonly away: AwayTracker;
	private readonly onPhonePush?: (message: string, transition: TaskTransition) => void;
	/** The last notifying state per task, so each transition notifies once. */
	private readonly lastKind = new Map<string, NotifyKind>();

	constructor(options: NotifierOptions) {
		this.write = options.write;
		this.transport = options.transport ?? pickNotifyTransport();
		this.focus = options.focus ?? (() => "unknown");
		this.away = options.away ?? new AwayTracker();
		this.onPhonePush = options.onPhonePush;
	}

	/**
	 * A task entered a state. Notifying states notify once per transition;
	 * any other state (running, waiting, …) re-arms the task so its next
	 * question or result notifies again.
	 */
	observe(task: string, state: string): void {
		if (!(state in VERB)) this.lastKind.delete(task);
	}

	notify(transition: TaskTransition): NotifyResult {
		if (this.lastKind.get(transition.task) === transition.kind) {
			return { sent: false, bell: false, desktop: false, phone: false };
		}
		this.lastKind.set(transition.task, transition.kind);
		this.away.record(transition.kind);

		const message = formatNotification(transition);
		const focus = this.focus();
		const awayLongEnough = this.away.isAway();
		const wantDesktop =
			this.transport.desktop !== "none" && (focus === "unfocused" || (focus === "unknown" && awayLongEnough));

		let out = this.transport.bell ? BEL : "";
		if (wantDesktop) {
			const body = message.replace(/^relay · /, "");
			let sequence = this.transport.desktop === "osc777" ? osc777("relay", body) : osc9(message);
			if (this.transport.tmux) sequence = tmuxPassthrough(sequence);
			out += sequence;
		}
		if (out) this.write(out);

		const phone = awayLongEnough && this.onPhonePush !== undefined;
		if (phone) this.onPhonePush?.(message, transition);
		return { sent: true, bell: this.transport.bell, desktop: wantDesktop, phone };
	}
}
