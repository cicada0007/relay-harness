/**
 * How much of the learning store a session may use (TEAM-15, DASHBOARD §6 Learning (org)).
 *
 * The three-arm ablation needs the same engine to run a task three ways, so the mode is threaded to the one place that
 * reads and writes the store — this gate — rather than branched at each /refine call site:
 *
 *  - `on`: today's behaviour. Refine reads the global store and writes back to it.
 *  - `frozen`: the session reads the store as it stands and writes nothing back. Refine still runs and still tells the
 *    session what it concluded, so the arm costs what the `on` arm costs; only the writing is held. What a frozen task
 *    leaves behind is nothing at all: `harness_state.json` and `refinements.jsonl` are byte-identical afterwards.
 *  - `off`: the session neither reads nor writes. It plans against an empty store, so nothing learned before the task
 *    can reach it.
 *
 * ONLY THE GLOBAL STORE IS ABLATED. A session's local harness state lives and ends with that session (see
 * learning-store.ts), so it is working memory for one task rather than learning carried between tasks. Freezing it
 * would change how a session works without measuring anything about learning, so every mode leaves it alone.
 *
 * Nothing here reads or writes a person's entries anywhere but this machine: an arm is a word and a count (D-57).
 */

import {
	appendGlobalRefinement,
	emptyHarnessState,
	type HarnessScope,
	type HarnessState,
	loadGlobalRefinementHistory,
	loadHarnessState,
	type RefinementResult,
	saveHarnessState,
} from "./refinement.js";

/** Which arm of the learning ablation a session runs in. The same three words the supervisor assigns. */
export type LearningMode = "off" | "on" | "frozen";

export const LEARNING_MODES: readonly LearningMode[] = ["off", "on", "frozen"];

/** The mode a session runs in when nothing says otherwise: everything reads and writes, as it always has. */
export const DEFAULT_LEARNING_MODE: LearningMode = "on";

/** The named mode, or the default for anything else — an unknown word never silently stops learning. */
export function learningMode(value: string | undefined): LearningMode {
	return LEARNING_MODES.find((mode) => mode === value) ?? DEFAULT_LEARNING_MODE;
}

/**
 * The one door between a session and the harness state on disk. Local-scope reads and writes always go through; the
 * mode only decides what the global store gives and takes.
 */
export class LearningStoreGate {
	constructor(readonly mode: LearningMode = DEFAULT_LEARNING_MODE) {}

	/** True while refine may add to what this machine has learned. */
	get writes(): boolean {
		return this.mode === "on";
	}

	/** True while a session may see what this machine has learned. */
	get reads(): boolean {
		return this.mode !== "off";
	}

	/** The state to plan and apply against. An `off` session gets an empty global store rather than the file's. */
	load(harnessStateDir: string, scope: HarnessScope): HarnessState {
		if (scope === "global" && !this.reads) {
			return emptyHarnessState();
		}
		return loadHarnessState(harnessStateDir, scope);
	}

	/**
	 * Writes the state back and answers where it went. An arm that may not write leaves the file untouched and answers
	 * "", the same empty path a refinement carries before it is saved.
	 */
	save(harnessStateDir: string, state: HarnessState, scope: HarnessScope): string {
		if (scope === "global" && !this.writes) {
			return "";
		}
		return saveHarnessState(harnessStateDir, state);
	}

	/** Appends the refinement to the global history, unless this arm may not write. */
	appendGlobal(harnessStateDir: string, result: RefinementResult): void {
		if (!this.writes) {
			return;
		}
		appendGlobalRefinement(harnessStateDir, result);
	}

	/** What this machine has refined before, which an `off` session is not told about either. */
	loadGlobalHistory(harnessStateDir: string): RefinementResult[] {
		return this.reads ? loadGlobalRefinementHistory(harnessStateDir) : [];
	}
}
