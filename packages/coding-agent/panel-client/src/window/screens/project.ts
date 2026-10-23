/** What the plan and Home both say about a project: its header line, and what starting a run on Free says (D-83). */

import type { SelfRecord, WindowState } from "../../../../src/panel/api-types.js";

/** What every control that starts a run on Free says first (D-64), in the window's words. */
export const FREE_RUN_NOTICE =
	"On Free, Relay works on this while it's open in your terminal. You can close this window; pressing Enter in the terminal, or closing it, stops the work and puts it back in line.";

/** "Yoga booking · Claude · at most $25 a task": the header's line for a project. */
export function projectLine(name: string, self: SelfRecord | undefined, state: WindowState): string {
	return [name, aiAndLimit(self, state)].filter(Boolean).join(" · ");
}

/** "Claude · at most $25 a task": the AI the work runs on and the spending limit, from the self record. */
export function aiAndLimit(self: SelfRecord | undefined, state: WindowState): string {
	const ai = self?.settings?.model?.name ?? state.ai.names[0];
	const cap = self?.settings?.spendLimit?.perTaskUsd;
	return [ai, cap !== undefined ? `at most ${dollars(cap)} a task` : undefined].filter(Boolean).join(" · ");
}

export function dollars(value: number): string {
	return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}
