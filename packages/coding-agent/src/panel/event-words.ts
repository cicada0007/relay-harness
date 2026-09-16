/** The last thing a run did on a task, in a few words, for the Overview's live cards. */

import type { PanelEvent } from "./api-types.js";

export function lastActionOf(events: readonly PanelEvent[], taskId: string): string | undefined {
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (!event || event.taskId !== taskId) continue;
		const words = describeBriefly(event);
		if (words) return words;
	}
	return undefined;
}

function describeBriefly(event: PanelEvent): string | undefined {
	switch (event.type) {
		case "attempt.started":
			return `started attempt ${event.attempt ?? ""}`.trim();
		case "attempt.progress": {
			const tools = typeof event.toolCalls === "number" ? event.toolCalls : 0;
			const changed = event.changed === true ? ", changed files" : "";
			return `finished turn ${event.turn ?? "?"} with ${tools} tool ${tools === 1 ? "call" : "calls"}${changed}`;
		}
		case "route.assigned":
			return `routed to the ${event.tier ?? ""} tier`.replace("  ", " ");
		case "consult.request":
			return "asked the Decider";
		case "consult.direction":
			return `the Decider answered: ${String(event.direction ?? "a direction")}`;
		case "check.sandbox":
		case "check.tests":
		case "check.fallback":
			return "running the checks";
		case "attempt.stuck":
			return "looked stuck";
		case "attempt.handoff":
			return "started a fresh session";
		case "control.applied":
			return `applied a person's ${String(event.action ?? "command")}`;
		case "attempt.finished":
			return `attempt ended: ${String(event.outcome ?? "")}`;
		case "task.verified":
			return "verified";
		default:
			return undefined;
	}
}
