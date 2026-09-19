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

/** `reports/<kind>/<owner>/<name>/<id>`, the API path of one report (DASH-08). */
export function reportPath(id: string): string {
	return `reports/${id.split("/").map(encodeURIComponent).join("/")}`;
}

/** A `relay` command the panel runs for a person — planning a request, importing issues — and what it printed. */
export interface CliJob {
	id: string;
	label: string;
	phase: "working" | "done" | "failed";
	lines: string[];
}

/**
 * Adds what a person typed to a queue. Resolves once it is there: with what to say about an imported issue, or with
 * nothing for a task added as text, whose caller has its own words.
 *
 * `#123` is an issue: the server imports it by running `relay queue add '#123'`, and answers with that job. This waits
 * for the job, so a refusal — no GitHub token, a pull request rather than an issue, the plan's limit — is said where
 * the person typed, rather than lost in the background.
 */
export async function addWork(queueKey: string, text: string): Promise<string | undefined> {
	const added = await api.post<{ id: string } | CliJob>(`${queuePath(queueKey)}/tasks`, { text });
	if (!("phase" in added)) return undefined;
	let job = added;
	while (job.phase === "working") {
		await new Promise((resolve) => window.setTimeout(resolve, 1500));
		job = await api.get<CliJob>(`jobs/${encodeURIComponent(added.id)}`);
	}
	if (job.phase === "failed") throw new Error(job.lines.at(-1) ?? "The import did not finish.");
	return `Imported ${text.trim()}.`;
}

/** A page's own stream (DASH-03): its path under `/api/`, and what to do with each kind of message it sends. */
export interface LiveStream {
	path: string;
	on: Record<string, (data: string) => void>;
}

export interface LiveHandlers {
	/** A queue or a run log changed on disk. Every stream says so, so a page holds one connection. */
	onChange(): void;
	onLive(live: boolean): void;
	/** The server refused the stream (the run or queue is gone), which a browser does not try again. */
	onRefused(): void;
}

/** Follows a page's own stream, or `/api/stream` when it has none. Returns what stops it. */
export function followLive(stream: LiveStream | undefined, handlers: LiveHandlers): () => void {
	const source = new EventSource(`/api/${stream?.path ?? "stream"}`);
	let timer: number | undefined;
	source.addEventListener("open", () => handlers.onLive(true));
	source.addEventListener("error", () => {
		handlers.onLive(false);
		if (source.readyState === EventSource.CLOSED) handlers.onRefused();
	});
	source.addEventListener("change", () => {
		window.clearTimeout(timer);
		timer = window.setTimeout(handlers.onChange, 250);
	});
	for (const [event, handle] of Object.entries(stream?.on ?? {})) {
		source.addEventListener(event, (message: MessageEvent<string>) => handle(message.data));
	}
	return () => {
		window.clearTimeout(timer);
		source.close();
	};
}
