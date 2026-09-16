/** The panel's own API. Same origin; the session is a cookie the server set. */

export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(`/api/${path}`, {
		method,
		headers: body === undefined ? {} : { "content-type": "application/json" },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		credentials: "same-origin",
	});
	const text = await response.text();
	const value: unknown = text ? JSON.parse(text) : undefined;
	if (!response.ok) {
		const message =
			value && typeof value === "object" && "error" in value && typeof value.error === "string"
				? value.error
				: `The panel answered ${response.status}.`;
		if (response.status === 401) {
			window.location.reload();
		}
		throw new ApiError(response.status, message);
	}
	return value as T;
}

export const api = {
	get: <T>(path: string) => call<T>("GET", path),
	post: <T>(path: string, body: unknown = {}) => call<T>("POST", path, body),
	put: <T>(path: string, body: unknown = {}) => call<T>("PUT", path, body),
	delete: <T>(path: string) => call<T>("DELETE", path),
};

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

/** Calls `onChange` whenever a queue or a run log changes, and says whether the stream is live. */
export function followChanges(onChange: () => void, onLive: (live: boolean) => void): () => void {
	const source = new EventSource("/api/stream");
	let timer: number | undefined;
	source.addEventListener("open", () => onLive(true));
	source.addEventListener("error", () => onLive(false));
	source.addEventListener("change", () => {
		window.clearTimeout(timer);
		timer = window.setTimeout(onChange, 250);
	});
	return () => {
		window.clearTimeout(timer);
		source.close();
	};
}
