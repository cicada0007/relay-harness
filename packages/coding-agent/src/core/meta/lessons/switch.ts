/**
 * LESSONS FOR ARMS (D-108): the switch.
 *
 * After a task is proven or merged, Relay proposes one-sentence lessons about the repository; the ones the person
 * accepts are written to its AGENTS.md, with CLAUDE.md kept in sync, and given to every arm of every later task here:
 * Claude Code, Codex and Relay's own. It is built switched off, so nothing a person sees changes until the founders
 * turn it on.
 *
 * `RELAY_META_LESSONS=1` turns it on and `=0` off; unset, it is on while the meta-harness is (`RELAY_META=1`, the one
 * switch, D-103), else `META_LESSONS_DEFAULT`, which is false. Off, nothing of it reads or writes a file: no
 * `.relay/outcomes.jsonl`, no `.relay/lessons.json`, no section in AGENTS.md or CLAUDE.md, no lessons in an arm's
 * prompt, and `relay lessons` lists only what it listed before (D-90's lessons).
 */

import { metaPartEnabled } from "../switch.js";

/** What the switch is when RELAY_META_LESSONS does not say. Off until the founders turn it on. */
export const META_LESSONS_DEFAULT = false;

export const META_LESSONS_ENV = "RELAY_META_LESSONS";

/** Whether lessons for arms are on: RELAY_META_LESSONS, else RELAY_META, else META_LESSONS_DEFAULT (D-103). */
export function metaLessonsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return metaPartEnabled(META_LESSONS_ENV, META_LESSONS_DEFAULT, env);
}
