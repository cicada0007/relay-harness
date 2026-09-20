/**
 * The Learning page (D-56): what refine has written for this machine, what each refinement said it expected, the
 * snapshots to go back to, and whether learning is on. Every entry is labelled with what it expected: no run records an
 * observed outcome yet, so the page never says a refinement helped.
 *
 * Whether learning helps is a separate question, and the standing ablation (TEAM-15) is the only thing on this page
 * that answers it: with the arms turned on, the same task stream runs three ways and learning-ablation.ts compares
 * them. Until each arm has enough finished tasks the page says so plainly rather than showing a rate.
 */

import { readTaskLearning } from "../core/queue/learning.js";
import { readOrgPolicy } from "../core/queue/policy.js";
import { learningHistory, listLearning, listLearningSnapshots } from "../core/refinement/learning-store.js";
import type { SettingsManager } from "../core/settings-manager.js";
import type { PanelLearning } from "./api-types.js";
import { type AblationInput, measureAblation } from "./learning-ablation.js";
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
		ablation: measureAblation(await ablationInputs(state, since), {
			enabled: await ablationEnabled(agentDir),
			from: since,
			to: now + 1,
		}),
	};
}

/**
 * The arms are measured over the same trailing window as the Overview's indicators, from each queue's tasks and the
 * events of the same window. A queue whose file cannot be read contributes nothing rather than failing the page.
 */
async function ablationInputs(state: PanelState, since: number): Promise<AblationInput[]> {
	const inputs: AblationInput[] = [];
	for (const { queue, events } of await state.eventsSince(since)) {
		const file = await state.readQueueFile(queue.key);
		inputs.push({ tasks: file?.tasks ?? [], events });
	}
	return inputs;
}

/** Whether the organization's policy is splitting the task stream. A policy file that cannot be read means off. */
async function ablationEnabled(agentDir: string): Promise<boolean> {
	try {
		return (await readOrgPolicy(agentDir)).learningAblation === true;
	} catch {
		return false;
	}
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
