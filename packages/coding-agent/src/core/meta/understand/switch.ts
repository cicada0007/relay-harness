/**
 * UNDERSTAND (D-100): the switch.
 *
 * Understand is the meta-harness's first part: what kind of task it is, how hard, and whether the repository's own
 * checks run in a clean machine. It is on with the meta-harness, which is on unless `RELAY_META=0` since 30 Oct 2026
 * (decision 10). With it off, no task is sized, no clean machine is started,
 * nothing is written beside the queue, and there is no `relay queue runnable`.
 *
 * `RELAY_META_UNDERSTAND=1` turns it on and `=0` off; unset, it is on while the meta-harness is (on unless `RELAY_META=0`, the
 * one switch, D-103), else `UNDERSTAND_DEFAULT`, which is false.
 */

import { metaPartEnabled } from "../switch.js";

/** What the switch is when RELAY_META_UNDERSTAND does not say. On with the meta-harness; this is only for `RELAY_META=0`. */
export const UNDERSTAND_DEFAULT = false;

export const UNDERSTAND_ENV = "RELAY_META_UNDERSTAND";

/** Whether Understand runs: RELAY_META_UNDERSTAND, else RELAY_META, else UNDERSTAND_DEFAULT (D-103). */
export function understandEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return metaPartEnabled(UNDERSTAND_ENV, UNDERSTAND_DEFAULT, env);
}
