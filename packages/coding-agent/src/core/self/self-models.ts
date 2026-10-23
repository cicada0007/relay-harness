/**
 * The self record's new models (D-93): what model watch recorded on this machine, read only. Which models the
 * catalogue added since model watch started, which of a connected provider wait for the exam, and which passed it.
 */

import { join } from "node:path";
import type { SelfModelWatch } from "../../panel/api-types.js";
import { tildePath } from "../../panel/state.js";
import { AuthStorage } from "../auth-storage.js";
import { connectedByAuth, ModelWatch, newModelWords } from "../model-watch.js";

export function readModelWatchPart(
	agentDir: string,
	now: number,
	connected: (name: string) => boolean = connectedByAuth(AuthStorage.create(join(agentDir, "auth.json"))),
): SelfModelWatch {
	const added = ModelWatch.forAgentDir(agentDir).added();
	return {
		waiting: added
			.filter((entry) => entry.waiting && connected(entry.model))
			.map((entry) => ({
				model: entry.model,
				firstSeen: entry.firstSeen,
				words: newModelWords(entry.model),
				...(entry.exam
					? { exam: { verdict: entry.exam.verdict, label: entry.exam.label, decidedAt: entry.exam.decidedAt } }
					: {}),
			})),
		passed: added.flatMap((entry) =>
			!entry.waiting && entry.exam
				? [{ model: entry.model, firstSeen: entry.firstSeen, decidedAt: entry.exam.decidedAt }]
				: [],
		),
		source: `${tildePath(join(agentDir, "model-watch.json"))} and ${tildePath(join(agentDir, "model-watch", "exams"))}`,
		at: now,
	};
}
