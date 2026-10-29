/**
 * The leader key for an attached agent: ctrl+] (0x1D), rebindable as `app.leader` (M06).
 *
 * While Relay hosts claude or codex in a pane, every key goes to the child
 * except the leader. After the leader, Relay waits up to 1 s for one more key:
 *   d detach · b board · n next agent · s stop (asks y/n) · l log
 *   ctrl+] again sends one ctrl+] to the child.
 * Anything else, or nothing within the second, is dropped: a stray leader
 * never leaks half a command into the agent.
 *
 * Reserved for the attach slice. Nothing calls this yet, and in the chat
 * ctrl+] keeps its editor meaning (jump forward to a character).
 */

export const LEADER_WAIT_MS = 1000;
export const LEADER_BYTE = "\x1d";

export type LeaderAction = "detach" | "board" | "next" | "stop" | "log";

export type LeaderResult =
	| { kind: "pass"; data: string }
	| { kind: "pending" }
	| { kind: "action"; action: LeaderAction }
	| { kind: "send-leader"; data: string }
	| { kind: "drop" };

const ACTIONS: Record<string, LeaderAction> = { d: "detach", b: "board", n: "next", s: "stop", l: "log" };

export interface LeaderKeyOptions {
	/** Is this input the leader? Defaults to the raw 0x1D byte; pass the keybinding matcher to rebind. */
	isLeader?: (data: string) => boolean;
	now?: () => number;
}

export class LeaderKey {
	private readonly isLeader: (data: string) => boolean;
	private readonly now: () => number;
	private pendingSince: number | undefined;

	constructor(options: LeaderKeyOptions = {}) {
		this.isLeader = options.isLeader ?? ((data) => data === LEADER_BYTE);
		this.now = options.now ?? Date.now;
	}

	get pending(): boolean {
		return this.pendingSince !== undefined && this.now() - this.pendingSince < LEADER_WAIT_MS;
	}

	/** Route one input while attached. */
	handle(data: string): LeaderResult {
		if (!this.pending) {
			this.pendingSince = undefined;
			if (this.isLeader(data)) {
				this.pendingSince = this.now();
				return { kind: "pending" };
			}
			return { kind: "pass", data };
		}
		this.pendingSince = undefined;
		if (this.isLeader(data)) return { kind: "send-leader", data: LEADER_BYTE };
		const action = ACTIONS[data];
		return action ? { kind: "action", action } : { kind: "drop" };
	}
}
