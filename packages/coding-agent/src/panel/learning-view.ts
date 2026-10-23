/**
 * The Learning page (D-56): what refine has written for this machine, what each refinement said it expected, the
 * snapshots to go back to, and whether learning is on. Every entry is labelled with what it expected: no run records an
 * observed outcome yet, so the page never says a refinement helped.
 *
 * Whether learning helps is a separate question, and the standing ablation (TEAM-15) is the only thing on this page
 * that answers it: with the arms turned on, the same task stream runs three ways and learning-ablation.ts compares
 * them. Until each arm has enough finished tasks the page says so plainly rather than showing a rate.
 */

import type { QueueFile } from "@relay/supervisor";
import { clientModelEnabled } from "../core/client/switch.js";
import { panelClientView } from "../core/client/view.js";
import { DEFAULT_LEARNING_DAY_USD, DEFAULT_LEARNING_SESSION_USD } from "../core/learning/budget.js";
import { prepareStore } from "../core/learning/proposals.js";
import { learningGateOn } from "../core/learning/session.js";
import { lessonLines } from "../core/learning/view.js";
import { readTaskLearning } from "../core/queue/learning.js";
import { readOrgPolicy } from "../core/queue/policy.js";
import { learningHistory, listLearning, listLearningSnapshots } from "../core/refinement/learning-store.js";
import { getGlobalHarnessStateDir } from "../core/refinement/refinement.js";
import type { SettingsManager } from "../core/settings-manager.js";
import { previewShare, SHARE_WORDS } from "../core/teaching/share.js";
import { teachingEnabled } from "../core/teaching/switch.js";
import { workflowsEnabled } from "../core/workflows/switch.js";
import type { PanelLearning } from "./api-types.js";
import { type AblationInput, measureAblation } from "./learning-ablation.js";
import type { PanelState } from "./state.js";
import { readWorkflowChanges } from "./workflows-view.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export async function readLearningView(
	state: PanelState,
	settings: SettingsManager,
	agentDir: string,
	now = Date.now(),
): Promise<PanelLearning> {
	const learningSettings = settings.getLearningSettings();
	const gateOn = learningGateOn(learningSettings);
	const harnessDir = getGlobalHarnessStateDir(agentDir);
	if (gateOn) {
		// D-90: the same housekeeping a session does first, so the list says what a session started now would use.
		try {
			prepareStore(harnessDir, { now });
		} catch {
			// The page still shows what it can read.
		}
	}
	const [{ statePath, entries }, history, snapshots] = await Promise.all([
		listLearning(agentDir),
		learningHistory(agentDir, 50),
		listLearningSnapshots(agentDir),
	]);
	const since = now - 30 * DAY_MS;
	const queueLearning: PanelLearning["queueLearning"] = [];
	const repos: QueueFile["repo"][] = [];
	for (const queue of await state.queues()) {
		const file = await state.readQueueFile(queue.key);
		if (file?.repo) repos.push(file.repo);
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
		...(gateOn ? gateView(harnessDir, learningSettings) : {}),
		// D-94: reads only. What a send would carry, with every repository this machine works on kept out of it.
		...(teachingEnabled() ? { share: { ...previewShare(agentDir, { repos }), words: [...SHARE_WORDS] } } : {}),
		// D-96: what Relay knows about the person. Read only, and never part of what teaching shares.
		...(clientModelEnabled() ? { client: panelClientView(agentDir, now) } : {}),
		// D-97: the changes Relay proposes to saved workflows, one line each with Keep and Forget.
		...(workflowsEnabled() ? { workflowChanges: await readWorkflowChanges(state, agentDir) } : {}),
	};
}

/** "What Relay learned" (D-90): the lessons as one line each, the ones waiting on the person first. */
function gateView(
	harnessDir: string,
	settings: ReturnType<SettingsManager["getLearningSettings"]>,
): Pick<PanelLearning, "gate" | "proposals"> {
	const proposals = lessonLines(harnessDir);
	const amount = (value: number | undefined, fallback: number) =>
		typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
	return {
		gate: {
			on: true,
			waiting: proposals.filter((proposal) => proposal.status === "held").length,
			sessionUsd: amount(settings.sessionUsd, DEFAULT_LEARNING_SESSION_USD),
			dayUsd: amount(settings.dayUsd, DEFAULT_LEARNING_DAY_USD),
			replayCapUsd: amount(settings.replay?.capUsd, 0),
		},
		proposals,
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

/** The repositories of this machine's queues, so what teaching shares keeps their names out (D-94). */
export async function queueRepos(state: PanelState): Promise<QueueFile["repo"][]> {
	const repos: QueueFile["repo"][] = [];
	for (const queue of await state.queues()) {
		const repo = (await state.readQueueFile(queue.key))?.repo;
		if (repo) repos.push(repo);
	}
	return repos;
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
