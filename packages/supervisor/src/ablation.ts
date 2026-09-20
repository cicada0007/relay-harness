/**
 * The standing learning ablation (DASHBOARD §6 Learning (org), §12.6): the three arms a task's learning can run in, and
 * how a task is put in one.
 *
 * WHY AN ABLATION AT ALL. "Relay learns from its work" is a claim, and a claim with no measurement behind it is a
 * slogan. The only honest way to measure it is to run the same stream of tasks three ways and compare: `on` (refine
 * reads the learning store and writes back to it, which is what every task does today), `frozen` (the task reads the
 * store as it stands and writes nothing back, so it works from what was learned without adding to it) and `off` (the
 * task neither reads nor writes, so it works with an empty store). The difference between the arms, with its interval,
 * is the value of learning; anything else is an anecdote.
 *
 * WHY FROM THE TASK ID. Assignment must be a pure function of the task id so that the arm never depends on when a task
 * ran, on how many arms were full, or on any state that a retry could change. The same task therefore always lands in
 * the same arm: a second attempt, a resumed session, or a panel recomputing the arm months later all agree, and no task
 * is counted in two arms.
 */

/** Which arm of the ablation a task's learning runs in. */
export type LearningArm = "off" | "on" | "frozen";

/**
 * The arms, in the order they are reported. Assignment takes the arm at `hash % LEARNING_ARMS.length`, so this order
 * fixes which id lands where: changing it would move already-assigned tasks between arms.
 */
export const LEARNING_ARMS: readonly LearningArm[] = ["off", "on", "frozen"];

/**
 * The arm a task runs in, from its id alone.
 *
 * FNV-1a over the id's bytes, taken modulo the number of arms. FNV-1a is used because it is a handful of lines, has no
 * dependencies, and spreads the short, highly similar ids a queue mints (`t_<time>_<counter>`) evenly across the
 * remainder — a plain character sum would not, and would put whole runs of consecutive tasks in one arm.
 */
export function assignLearningArm(taskId: string): LearningArm {
	let hash = 0x811c9dc5;
	for (let index = 0; index < taskId.length; index++) {
		hash ^= taskId.charCodeAt(index) & 0xff;
		// The 32-bit FNV prime, 16777619, multiplied with shifts and adds so the product never leaves the safe range.
		hash = (hash + (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24)) >>> 0;
	}
	// `hash` is unsigned and LEARNING_ARMS is never empty, so the index is always in range.
	return LEARNING_ARMS[hash % LEARNING_ARMS.length];
}
