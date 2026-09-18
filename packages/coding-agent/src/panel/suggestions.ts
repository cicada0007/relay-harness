/**
 * The F4 screen's first tasks in `relay panel` (LOGIN_PLAN §2 F4, REPO-11), on Get started and on a repository's page.
 *
 * They are read here, in the panel's process, with the same call `relay queue suggest` makes, so the two show the same
 * three. Reading them costs a few GitHub requests and a scan of the tracked files, so they are kept for ten minutes per
 * repository, and read again at once when setup has run again or the queue has changed: the page and the choice it
 * posts back then name the same suggestion.
 */

import {
	describeNothingToSuggest,
	type FirstTaskSuggestions,
	readSetupRecord,
	type SuggestFirstTasksOptions,
	suggestFirstTasks,
	type TaskSuggestion,
} from "@relay/supervisor";
import type { QueueScope } from "../core/fleet/actions.js";
import type { PanelSuggestions } from "./api-types.js";

const CACHE_MS = 10 * 60 * 1000;

export type SuggestFirstTasks = (options: SuggestFirstTasksOptions) => Promise<FirstTaskSuggestions>;

interface Cached {
	at: number;
	/** What the suggestions were read from: setup's record and the queue's tasks. */
	stamp: string;
	value: Promise<FirstTaskSuggestions>;
}

export class TaskSuggestions {
	private readonly cache = new Map<string, Cached>();

	/** Tests stand in for the reading, which would otherwise ask GitHub. */
	constructor(
		private readonly suggest: SuggestFirstTasks = suggestFirstTasks,
		private readonly now: () => number = Date.now,
	) {}

	/** The suggestions for the queue's repository, as the page shows them. */
	async view(scope: QueueScope): Promise<PanelSuggestions> {
		const found = await this.read(scope);
		const name = scope.file.repo.github ?? scope.key;
		return {
			name,
			...(found.suggestions.length === 0 ? { empty: describeNothingToSuggest(name, found.excluded) } : {}),
			suggestions: found.suggestions.map((suggestion) => ({
				id: suggestion.id,
				kind: suggestion.kind,
				title: suggestion.title,
				why: suggestion.why,
				files: suggestion.files,
				brief: suggestion.task.brief,
			})),
			notes: found.notes,
		};
	}

	/** The suggestion the page showed under `id`, or undefined when it is no longer offered. */
	async find(scope: QueueScope, id: string): Promise<TaskSuggestion | undefined> {
		return (await this.read(scope)).suggestions.find((suggestion) => suggestion.id === id);
	}

	private async read(scope: QueueScope): Promise<FirstTaskSuggestions> {
		const stamp = await stampOf(scope);
		const cached = this.cache.get(scope.key);
		if (cached && cached.stamp === stamp && this.now() - cached.at < CACHE_MS) {
			return cached.value;
		}
		const { repo } = scope.file;
		const value = this.suggest({
			repo: repo.path,
			queueDir: scope.dir,
			...(repo.github ? { github: repo.github } : {}),
			existing: scope.file.tasks,
		});
		this.cache.set(scope.key, { at: this.now(), stamp, value });
		// A failed read is tried again on the next request rather than kept.
		value.catch(() => {
			if (this.cache.get(scope.key)?.value === value) this.cache.delete(scope.key);
		});
		return value;
	}
}

/** Changes whenever setup has run again or a task was added, removed or finished. */
async function stampOf(scope: QueueScope): Promise<string> {
	const setup = await readSetupRecord(scope.dir);
	const tasks = scope.file.tasks.map((task) => `${task.id}:${task.status}`).join(",");
	return `${setup?.updatedAt ?? "no setup"}|${tasks}`;
}
