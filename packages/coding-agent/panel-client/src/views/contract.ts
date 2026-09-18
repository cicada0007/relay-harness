/**
 * The contract before a queue's first task (REPO-12, LOGIN_PLAN §2 F5), in the panel: the lines the terminal shows
 * before `relay queue run` works it, then Run, Edit or Not now. The F4 screen shows it once its choice is added, and
 * Get started's run step shows it before a queue's first run.
 *
 * Run starts the queue's run as the run step does: on Free attached to the panel, after a second click (D-64). Edit
 * changes the task's brief and budgets, held to the ceilings like any budget. Not now leaves the task queued, and
 * nothing starts.
 */

import type { PanelContract, PanelContractView, PanelRunStart } from "../../../src/panel/api-types.js";
import { api, queuePath, taskPath } from "../api.js";
import { h, replace, toast } from "../dom.js";
import { runButton, runStarted } from "../ui.js";

export interface ContractCard {
	element: HTMLElement;
	/** Reads the contract again. Resolves with whether the queue is at its first task, so there is one to show. */
	load(): Promise<boolean>;
}

export function contractCard(
	queueKey: string,
	options: {
		/** The task the page means; without one, the queue's first task, whichever it is. */
		taskId?: string;
		/** The person ran the task or left it for now: the card has nothing more to show. */
		onDone?: (what: "run" | "not now") => void;
	} = {},
): ContractCard {
	const element = h("div", { class: "stack" });
	let contract: PanelContract | undefined;
	let editing = false;
	const query = options.taskId ? `?task=${encodeURIComponent(options.taskId)}` : "";

	async function load(): Promise<boolean> {
		try {
			contract = (await api.get<PanelContractView>(`${queuePath(queueKey)}/contract${query}`)).contract;
		} catch (error) {
			contract = undefined;
			replace(element, h("p", { class: "notice" }, `The contract could not be read: ${(error as Error).message}`));
			return false;
		}
		render();
		return contract !== undefined;
	}

	function render(): void {
		if (!contract) {
			replace(element);
			return;
		}
		replace(
			element,
			h(
				"div",
				{ class: "card stack", style: "padding: 14px" },
				h("p", { class: "eyebrow" }, "Before it runs"),
				h(
					"dl",
					{ class: "kv" },
					contract.rows.map((row) => [h("dt", {}, row.label), h("dd", {}, row.value)]),
				),
				h("p", { class: "faint small" }, contract.lifetime),
				editing ? editForm(contract) : actions(contract),
			),
		);
	}

	function actions(current: PanelContract): HTMLElement {
		// A run refuses a task nothing can check (D-09), so it is not offered one; fixing a command in the blueprint is.
		const run = current.checkable
			? runButton("Run", { attached: current.attached }, (confirmed) => {
					api.post<PanelRunStart>(`${queuePath(queueKey)}/run`, confirmed)
						.then((started) => {
							toast(runStarted(started));
							options.onDone?.("run");
							window.location.hash = `#/${queuePath(queueKey)}`;
						})
						.catch((error: Error) => toast(error.message, "error"));
				})
			: h(
					"p",
					{ class: "notice" },
					"No run can start it yet: fix a test, lint or build command in the blueprint on the repository's page, or add a task that fixes one.",
				);
		return h(
			"div",
			{ class: "row" },
			run,
			h(
				"button",
				{
					type: "button",
					onclick: () => {
						editing = true;
						render();
					},
				},
				"Edit",
			),
			h(
				"button",
				{
					class: "quiet",
					type: "button",
					onclick: () => {
						toast(`${current.taskId} stays in the queue, and nothing started.`);
						contract = undefined;
						render();
						options.onDone?.("not now");
					},
				},
				"Not now",
			),
		);
	}

	function editForm(current: PanelContract): HTMLElement {
		const brief = h("textarea", { "aria-label": "Brief", rows: 6 });
		brief.value = current.brief;
		const turns = h("input", { type: "number", min: "1", step: "1", "aria-label": "Turns per attempt" });
		turns.value = String(current.budgets.turns);
		const usd = h("input", {
			type: "number",
			min: "0.01",
			step: "0.01",
			placeholder: "none of its own",
			"aria-label": "Spend per attempt",
		});
		usd.value = current.budgets.usd === undefined ? "" : String(current.budgets.usd);
		const save = async (): Promise<void> => {
			try {
				if (brief.value.trim() !== current.brief.trim()) {
					await api.post(`${taskPath(queueKey, current.taskId)}/brief`, { brief: brief.value });
				}
				const budgets = {
					...(turns.value && Number(turns.value) !== current.budgets.turns ? { turns: Number(turns.value) } : {}),
					...(usd.value && Number(usd.value) !== current.budgets.usd ? { usd: Number(usd.value) } : {}),
				};
				if (Object.keys(budgets).length > 0) {
					await api.post(`${taskPath(queueKey, current.taskId)}/budget`, budgets);
				}
				editing = false;
				await load();
			} catch (error) {
				toast((error as Error).message, "error");
			}
		};
		return h(
			"div",
			{ class: "stack" },
			h("label", { class: "field" }, "Brief", brief),
			h(
				"div",
				{ class: "row", style: "align-items: flex-end" },
				h("label", { class: "field", style: "flex: 1" }, "Turns per attempt", turns),
				h("label", { class: "field", style: "flex: 1" }, "Spend per attempt (USD)", usd),
			),
			h(
				"div",
				{ class: "row" },
				h("button", { class: "primary", type: "button", onclick: () => void save() }, "Save"),
				h(
					"button",
					{
						class: "quiet",
						type: "button",
						onclick: () => {
							editing = false;
							render();
						},
					},
					"Cancel",
				),
			),
		);
	}

	return { element, load };
}
