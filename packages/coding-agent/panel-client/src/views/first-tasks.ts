/**
 * The F4 screen (LOGIN_PLAN §2 F4, REPO-11), on Get started and on a repository's page: three things Relay could do
 * first on the repository, each with where it came from and the files it touches, and a way to write one's own. The
 * terminal's `relay queue suggest` shows the same three.
 *
 * Adding one puts it in the queue with its brief, and nothing starts. When it is the queue's first task, its contract
 * follows under the suggestions (REPO-12): what it is held to and what comes back, then Run, Edit or Not now.
 */

import type { PanelSuggestion, PanelSuggestions } from "../../../src/panel/api-types.js";
import { api, queuePath } from "../api.js";
import { type Child, h, replace, toast } from "../dom.js";
import { type ContractCard, contractCard } from "./contract.js";

const COUNT_WORDS = ["Nothing", "One thing", "Two things", "Three things"] as const;

/** What adding answers with: the task, as the queue holds it. */
interface AddedTask {
	id: string;
}

export interface FirstTasks {
	element: HTMLElement;
	/** Shows the suggestions for a queue. The queue already shown keeps what it shows, and is not read again. */
	show(queueKey: string): void;
	/** Reads them again: setup has run, or the queue has changed. */
	reload(): void;
}

export function firstTasks(options: {
	/** The line under the suggestions that says where to write one's own task. */
	ownTask: Child;
	onAdded?: (task: AddedTask) => void;
	/** Show the added task's contract under the suggestions (REPO-12). On unless the page shows it elsewhere. */
	contract?: boolean;
}): FirstTasks {
	const element = h("div", { class: "stack" });
	let key: string | undefined;
	let state:
		| { phase: "loading" }
		| { phase: "loaded"; value: PanelSuggestions }
		| { phase: "failed"; message: string } = { phase: "loading" };
	// What was added from here, by suggestion, so its card says so until the suggestions are read again.
	const added = new Map<string, string>();
	// What is being added now: a second click before the first answers would add the same task twice.
	const adding = new Set<string>();
	// REPO-12: the contract of the task just added, while it is the queue's first task and the person has not decided.
	let contract: ContractCard | undefined;

	const load = (): void => {
		const wanted = key;
		if (wanted === undefined) return;
		state = { phase: "loading" };
		render();
		api.get<PanelSuggestions>(`${queuePath(wanted)}/suggestions`)
			.then((value) => {
				if (key !== wanted) return;
				added.clear();
				state = { phase: "loaded", value };
				render();
			})
			.catch((error: Error) => {
				if (key !== wanted) return;
				state = { phase: "failed", message: error.message };
				render();
			});
	};

	const add = (suggestion: PanelSuggestion): void => {
		const wanted = key;
		if (wanted === undefined || adding.has(suggestion.id)) return;
		adding.add(suggestion.id);
		render();
		api.post<AddedTask>(`${queuePath(wanted)}/suggestions`, { id: suggestion.id })
			.then((task) => {
				added.set(suggestion.id, task.id);
				toast(`Added as ${task.id}. It waits in the queue until a run starts.`);
				options.onAdded?.(task);
				if (options.contract !== false) showContract(wanted, task.id);
			})
			.catch((error: Error) => toast(error.message, "error"))
			.finally(() => {
				adding.delete(suggestion.id);
				render();
			});
	};

	/** The added task's contract, when it is the queue's first task; otherwise the queue already has work, and runs it. */
	function showContract(queueKey: string, taskId: string): void {
		const card = contractCard(queueKey, {
			taskId,
			onDone: () => {
				if (contract === card) contract = undefined;
				render();
			},
		});
		contract = card;
		void card.load().then(() => render());
	}

	function render(): void {
		replace(element, ...body());
	}

	function body(): Child[] {
		if (state.phase === "loading") {
			return [
				h("p", { class: "faint small" }, "Looking at what setup found, open issues, coverage and TODO notes…"),
			];
		}
		if (state.phase === "failed") {
			return [
				h("p", { class: "notice" }, `The suggestions could not be read: ${state.message}`),
				h("div", {}, h("button", { type: "button", onclick: load }, "Try again")),
			];
		}
		const { value } = state;
		const notes = value.notes.map((note) => h("p", { class: "faint small" }, note));
		if (value.suggestions.length === 0) {
			return [
				h("p", { class: "faint" }, value.empty ?? `Nothing to suggest for ${value.name} yet.`),
				h("p", { class: "faint small" }, options.ownTask),
				notes,
			];
		}
		return [
			h(
				"p",
				{ class: "small" },
				`${COUNT_WORDS[value.suggestions.length] ?? "Things"} Relay could do first on ${value.name}:`,
			),
			h(
				"ol",
				{ class: "stack", style: "list-style: none; margin: 0; padding: 0" },
				value.suggestions.map((suggestion) => card(suggestion)),
			),
			contract?.element ?? null,
			h("p", { class: "faint small" }, options.ownTask),
			notes,
		];
	}

	function card(suggestion: PanelSuggestion): HTMLElement {
		const taskId = added.get(suggestion.id);
		const pending = adding.has(suggestion.id);
		const unnamed = suggestion.files.filter((file) => !suggestion.title.includes(file));
		return h(
			"li",
			{ class: "card stack tight", style: "padding: 12px 14px" },
			h("span", { class: "mono", style: "font-weight: 500" }, suggestion.title),
			h("span", { class: "faint small" }, suggestion.why),
			unnamed.length > 0 ? h("span", { class: "faint mono small" }, `touches ${unnamed.join(", ")}`) : null,
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{
						type: "button",
						class: taskId ? "" : "primary",
						disabled: taskId !== undefined || pending,
						onclick: () => add(suggestion),
					},
					taskId ? `Added as ${taskId}` : pending ? "Adding…" : "Add to the queue",
				),
				h(
					"details",
					{ class: "quiet-details" },
					h("summary", {}, "What the task will say"),
					h("pre", { class: "term" }, suggestion.brief),
				),
			),
		);
	}

	return {
		element,
		show(queueKey) {
			if (queueKey === key) return;
			key = queueKey;
			contract = undefined;
			load();
		},
		reload: load,
	};
}
