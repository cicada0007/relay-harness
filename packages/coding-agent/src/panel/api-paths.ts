/**
 * The panel API's paths for a repository, a queue, a task and a report, under `/api/`. The panel's page, the Relay
 * window (D-82) and the terminal's screens (D-86) all ask the same routes, so they build the paths here. No imports, so
 * the pages use it too.
 */

/** `repo/<owner>/<name>`, the API path of a repository's detail. */
export function repoPath(key: string): string {
	const [owner = "", name = ""] = key.split("/");
	return `repo/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export function taskPath(queueKey: string, taskId: string): string {
	return `${queuePath(queueKey)}/tasks/${encodeURIComponent(taskId)}`;
}

export function queuePath(key: string): string {
	const [owner = "", name = ""] = key.split("/");
	return `queues/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

/** `reports/<kind>/<owner>/<name>/<id>`, the API path of one report (DASH-08). */
export function reportPath(id: string): string {
	return `reports/${id.split("/").map(encodeURIComponent).join("/")}`;
}
