/** What the plan and Home both say about a project: its header line, and what starting a run on Free says (D-83). */

import { homeAiAndLimit as aiAndLimit } from "../../../../src/core/self/home-lines.js";
import type { SelfRecord, WindowState } from "../../../../src/panel/api-types.js";

export { dollars } from "../../../../src/core/self/home-lines.js";
/** "Claude · at most $25 a task": the AI and the spending limit, as the terminal's screens say them too (D-86). */
export { aiAndLimit };

/** What every control that starts a run on Free says first (D-64), in the window's words. */
export const FREE_RUN_NOTICE =
	"On Free, Relay works on this while it's open in your terminal. You can close this window; pressing Enter in the terminal, or closing it, stops the work and puts it back in line.";

/** "Yoga booking · Claude · at most $25 a task": the header's line for a project. */
export function projectLine(name: string, self: SelfRecord | undefined, state: WindowState): string {
	return [name, aiAndLimit(self, state)].filter(Boolean).join(" · ");
}
