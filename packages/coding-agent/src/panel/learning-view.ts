/**
 * The Learning page (D-56): what refine has written for this machine, what each refinement said it expected, the
 * snapshots to go back to, and whether learning is on. Every entry is labelled with what it expected: no run records an
 * observed outcome yet, so the page never says a refinement helped.
 */

import { readTaskLearning } from "../core/queue/learning.js";
import { learningHistory, listLearning, listLearningSnapshots } from "../core/refinement/learning-store.js";
import type { SettingsManager } from "../core/settings-manager.js";
import type { PanelLearning } from "./api-types.js";
import type { PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function readLearningView(
	state: PanelState,
	settings: SettingsManager,
	agentDir: string,
	now = Date.now(),
): Promise<PanelLearning> {
	const [{ statePath, entries }, history, snapshots] = await Promise.all([
		listLearning(agentDir),
		learningHistory(agentDir, 50),
		listLearningSnapshots(agentDir),
	]);
	const since = now - 30 * DAY_MS;
	const queueLearning: PanelLearning["queueLearning"] = [];
	for (const queue of await state.queues()) {
		const file = await state.readQueueFile(queue.key);
		let writes = 0;
		for (const task of file?.tasks ?? []) {
			if (task.updatedAt < since) continue;
			writes += readTaskLearning(task.sessionFile, since).length;
		}
		queueLearning.push({ key: queue.key, name: queue.name, writes });
	}
	return {
		enabled: settings.getAutoRefineSettings().enabled,
		statePath,
		entries,
		history,
		snapshots,
		queueLearning,
		ablation: {
			status: "not_measurable",
			note: "Every task runs with learning on. Measuring whether learning helps needs tasks assigned at random to learning on, off and frozen at a snapshot; the engine does not split them yet.",
		},
	};
}

/** Refinements written in queue sessions in the last 30 days, for the Overview's learning tile. */
export async function learningWrites(state: PanelState, now = Date.now()): Promise<number> {
	const since = now - 30 * DAY_MS;
	let writes = 0;
	for (const queue of await state.queues()) {
		for (const task of (await state.readQueueFile(queue.key))?.tasks ?? []) {
			if (task.updatedAt >= since) writes += readTaskLearning(task.sessionFile, since).length;
		}
	}
	return writes;
}
