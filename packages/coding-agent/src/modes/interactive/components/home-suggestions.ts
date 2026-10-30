/**
 * T03's "From this repo": what Relay found in this repository that it could do, read with the same call `relay queue
 * suggest` makes (`suggestFirstTasks`: setup's failing checks, open issues, coverage, TODO notes), and said the way the
 * canvas lays it out: the source ("TODO", "#219"), where ("api/export.ts:88", "from GitHub"), and the task in a few
 * words. Picking one puts its task in the prompt for the person to send; nothing is queued from here.
 *
 * Read once per chat, only when Home has nothing else to show, so an empty repository costs the few GitHub requests
 * and the scan of tracked files once.
 */

import { join } from "node:path";
import {
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	suggestFirstTasks,
	type TaskSuggestion,
} from "@relay/supervisor";
import { getAgentDir } from "../../../config.js";
import type { HomeSuggestion } from "./home-render.js";

/** "- line 88, TODO: stream large exports instead of buffering" in a TODO suggestion's brief. */
const NOTE_LINE = /^- line (\d+), (?:TODO|FIXME)(?:: (.*))?$/mu;

/** One suggestion as T03's row says it. */
export function homeSuggestionOf(suggestion: TaskSuggestion): HomeSuggestion {
	const prompt = suggestion.task.title;
	switch (suggestion.kind) {
		case "issue": {
			const number = suggestion.task.source?.kind === "issue" ? suggestion.task.source.number : undefined;
			return {
				source: number === undefined ? "issue" : `#${number}`,
				where: "from GitHub",
				title: suggestion.task.title,
				prompt,
			};
		}
		case "todo": {
			const note = NOTE_LINE.exec(suggestion.task.brief);
			const file = suggestion.files[0] ?? "";
			return {
				source: "TODO",
				where: note?.[1] ? `${file}:${note[1]}` : file,
				title: note?.[2]?.trim() || suggestion.title,
				prompt,
			};
		}
		case "failing-tests":
			return { source: "tests", where: suggestion.files[0] ?? "failing", title: suggestion.title, prompt };
		case "lint":
			return { source: "lint", where: suggestion.files[0] ?? "", title: suggestion.title, prompt };
		case "coverage":
			return { source: "coverage", where: suggestion.files[0] ?? "", title: suggestion.title, prompt };
	}
	return { source: suggestion.kind, where: suggestion.files[0] ?? "", title: suggestion.title, prompt };
}

/** Reads the suggestions for the repository at `cwd`; none outside a repository or when reading fails. */
export async function readHomeSuggestions(cwd: string): Promise<HomeSuggestion[]> {
	try {
		const identity = await resolveRepoIdentity(cwd);
		// The same folder `relay queue` uses.
		const dir = queueDirFor(join(getAgentDir(), "supervisor"), identity);
		const queue = await new QueueStore(dir).read().catch(() => undefined);
		const found = await suggestFirstTasks({
			repo: identity.path,
			queueDir: dir,
			...(identity.github ? { github: identity.github } : {}),
			...(queue ? { existing: queue.tasks } : {}),
		});
		return found.suggestions.slice(0, 3).map(homeSuggestionOf);
	} catch {
		return [];
	}
}
