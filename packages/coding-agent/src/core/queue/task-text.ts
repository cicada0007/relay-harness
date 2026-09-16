/** How a queue task reads to the models that work on it and review it. */

import type { Task } from "@relay/supervisor";

/** What a task asks for: its brief, then its done-criteria when the Decider wrote them (D-46). */
export function taskText(task: Task): string {
	return `${task.brief}${doneCriteriaText(task)}`;
}

export function doneCriteriaText(task: Task): string {
	const criteria = task.doneCriteria ?? [];
	return criteria.length > 0 ? `\n\nDone when:\n${criteria.map((criterion) => `- ${criterion}`).join("\n")}` : "";
}
