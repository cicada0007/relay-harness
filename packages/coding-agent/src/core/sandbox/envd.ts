/**
 * A small client for one E2B sandbox's envd daemon (D-50). It holds only that sandbox's access token, never Relay's
 * E2B key: files go over `/files`, and commands over envd's streaming `process.Process/Start` in Connect's JSON form.
 */

const USER = "user";
const ENVD_PORT = 49983;
const MAX_OUTPUT_CHARS = 8000;
const DEFAULT_DOMAIN = "e2b.app";

/** What the broker hands the harness for one sandbox. */
export interface SandboxConnection {
	sandboxId: string;
	/** E2B's sandbox domain, when the service names one. */
	domain?: string;
	envdVersion?: string;
	accessToken: string;
}

export interface SandboxCommandRun {
	/** null when the command did not exit on its own. */
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	/** The tail of stdout and stderr, in the order they came. */
	output: string;
}

export interface SandboxCommandOptions {
	cwd: string;
	envs?: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
	/** How much of the output to keep, from its end. */
	outputLimit?: number;
}

/** A process `EnvdClient.start` began, still running until `done` settles. */
export interface EnvdProcess {
	pid: number;
	/** Settles when the process stream ends: the exit code, or why the stream ended without one. */
	done: Promise<{ exitCode: number | null; error?: string }>;
	write(data: Uint8Array): Promise<void>;
	kill(signal: "SIGNAL_SIGKILL" | "SIGNAL_SIGTERM"): Promise<void>;
}

/** The sandbox could not be reached, or refused a request. */
export class SandboxError extends Error {}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class EnvdClient {
	constructor(
		private readonly connection: SandboxConnection,
		private readonly fetchImpl: FetchLike = fetch,
	) {}

	/** `https://49983-<sandbox>.<domain>`. */
	get base(): string {
		return `https://${ENVD_PORT}-${this.connection.sandboxId}.${this.connection.domain || DEFAULT_DOMAIN}`;
	}

	async upload(path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
		const form = new FormData();
		form.append("file", new Blob([new Uint8Array(content)]), path.split("/").pop() || "file");
		const response = await this.send(
			this.fileUrl(path),
			{ method: "POST", headers: this.headers(), body: form },
			signal,
		);
		if (!response.ok) {
			throw new SandboxError(`uploading ${path} failed with HTTP ${response.status}`);
		}
	}

	async download(path: string, signal?: AbortSignal): Promise<Uint8Array> {
		const response = await this.send(this.fileUrl(path), { headers: this.headers() }, signal);
		if (!response.ok) {
			throw new SandboxError(`downloading ${path} failed with HTTP ${response.status}`);
		}
		return new Uint8Array(await response.arrayBuffer());
	}

	/** Runs `command` with bash, and waits for it to end or time out. */
	async run(command: string, options: SandboxCommandOptions): Promise<SandboxCommandRun> {
		const startedAt = Date.now();
		const response = await this.send(
			`${this.base}/process.Process/Start`,
			{
				method: "POST",
				headers: this.headers({
					"content-type": "application/connect+json",
					"connect-protocol-version": "1",
					"connect-timeout-ms": String(Math.max(1, Math.round(options.timeoutMs))),
					"keepalive-ping-interval": "50",
				}),
				body: frame({
					process: { cmd: "/bin/bash", args: ["-l", "-c", command], envs: options.envs ?? {}, cwd: options.cwd },
				}),
			},
			options.signal,
		);
		if (!response.ok || !response.body) {
			throw new SandboxError(`starting a command failed with HTTP ${response.status}`);
		}
		let output = "";
		let exitCode: number | null = null;
		let ended = false;
		let timedOut = false;
		try {
			for await (const message of readFrames(response.body)) {
				if (message.endStream) {
					const code = readErrorCode(message.value);
					if (code === "deadline_exceeded") {
						timedOut = true;
					} else if (code && !ended) {
						throw new SandboxError(`the command stream ended with ${code}`);
					}
					continue;
				}
				const event = readRecord(readRecord(message.value).event);
				const data = readRecord(event.data);
				for (const stream of ["stdout", "stderr", "pty"]) {
					const chunk = data[stream];
					if (typeof chunk === "string") {
						output = tail(output + Buffer.from(chunk, "base64").toString("utf8"), options.outputLimit);
					}
				}
				if (event.end !== undefined) {
					const end = readRecord(event.end);
					ended = true;
					exitCode = end.exited === true ? (typeof end.exitCode === "number" ? end.exitCode : 0) : null;
				}
			}
		} catch (error) {
			if (options.signal?.aborted) {
				throw error;
			}
			if (!ended && Date.now() - startedAt >= options.timeoutMs) {
				timedOut = true;
			} else if (error instanceof SandboxError) {
				throw error;
			} else {
				throw new SandboxError(
					`the command stream broke: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		if (!ended && !timedOut) {
			throw new SandboxError("the command stream ended before the command did");
		}
		return {
			exitCode: ended ? exitCode : null,
			timedOut: timedOut && !ended,
			durationMs: Date.now() - startedAt,
			output,
		};
	}

	/**
	 * Starts a long-lived process with its stdin open (D-89), and streams its output as it comes. Unlike `run`, it has no
	 * deadline: the process lives until it exits, is signalled, or the sandbox goes.
	 */
	async start(
		command: string,
		args: string[],
		options: { cwd: string; envs?: Record<string, string>; signal?: AbortSignal },
		handlers: { onStdout: (chunk: Buffer) => void; onStderr: (chunk: Buffer) => void },
	): Promise<EnvdProcess> {
		const response = await this.send(
			`${this.base}/process.Process/Start`,
			{
				method: "POST",
				headers: this.headers({
					"content-type": "application/connect+json",
					"connect-protocol-version": "1",
					"keepalive-ping-interval": "30",
				}),
				body: frame({
					process: { cmd: command, args, envs: options.envs ?? {}, cwd: options.cwd },
					stdin: true,
				}),
			},
			options.signal,
		);
		if (!response.ok || !response.body) {
			throw new SandboxError(`starting a process failed with HTTP ${response.status}`);
		}
		const frames = readFrames(response.body)[Symbol.asyncIterator]();
		// The first event names the process; nothing can be sent to it before that.
		let pid: number | undefined;
		const early: Array<{ endStream: boolean; value: unknown }> = [];
		while (pid === undefined) {
			const next = await frames.next();
			if (next.done) {
				throw new SandboxError("the process stream ended before the process started");
			}
			const started = readRecord(readRecord(readRecord(next.value.value).event).start);
			if (typeof started.pid === "number") {
				pid = started.pid;
			} else {
				early.push(next.value);
			}
		}
		const done = (async (): Promise<{ exitCode: number | null; error?: string }> => {
			let exitCode: number | null = null;
			let ended = false;
			const handle = (message: { endStream: boolean; value: unknown }): string | undefined => {
				if (message.endStream) {
					const code = readErrorCode(message.value);
					return code && !ended ? `the process stream ended with ${code}` : undefined;
				}
				const event = readRecord(readRecord(message.value).event);
				const data = readRecord(event.data);
				if (typeof data.stdout === "string") handlers.onStdout(Buffer.from(data.stdout, "base64"));
				if (typeof data.stderr === "string") handlers.onStderr(Buffer.from(data.stderr, "base64"));
				if (event.end !== undefined) {
					const end = readRecord(event.end);
					ended = true;
					exitCode = end.exited === true ? (typeof end.exitCode === "number" ? end.exitCode : 0) : null;
				}
				return undefined;
			};
			try {
				for (const message of early) {
					const failure = handle(message);
					if (failure) return { exitCode, error: failure };
				}
				while (true) {
					const next = await frames.next();
					if (next.done) break;
					const failure = handle(next.value);
					if (failure) return { exitCode, error: failure };
				}
			} catch (error) {
				return {
					exitCode,
					error: `the process stream broke: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
			return ended ? { exitCode } : { exitCode, error: "the process stream ended before the process did" };
		})();
		const selector = { pid };
		return {
			pid,
			done,
			write: (data) =>
				this.unary("SendInput", { process: selector, input: { stdin: Buffer.from(data).toString("base64") } }),
			kill: (signal) => this.unary("SendSignal", { process: selector, signal }),
		};
	}

	/** One unary Connect call on envd's process service, in its JSON form. */
	private async unary(method: string, body: unknown, signal?: AbortSignal): Promise<void> {
		const response = await this.send(
			`${this.base}/process.Process/${method}`,
			{
				method: "POST",
				headers: this.headers({ "content-type": "application/json", "connect-protocol-version": "1" }),
				body: JSON.stringify(body),
			},
			signal,
		);
		if (!response.ok) {
			throw new SandboxError(`${method} failed with HTTP ${response.status}`);
		}
	}

	private fileUrl(path: string): string {
		return `${this.base}/files?path=${encodeURIComponent(path)}&username=${USER}`;
	}

	private headers(extra: Record<string, string> = {}): Record<string, string> {
		return {
			"X-Access-Token": this.connection.accessToken,
			Authorization: `Basic ${Buffer.from(`${USER}:`).toString("base64")}`,
			...extra,
		};
	}

	private async send(url: string, init: RequestInit, signal: AbortSignal | undefined): Promise<Response> {
		try {
			return await this.fetchImpl(url, { ...init, ...(signal ? { signal } : {}) });
		} catch (error) {
			if (signal?.aborted) {
				throw error;
			}
			throw new SandboxError(
				`the sandbox could not be reached: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

/** One Connect envelope: a flags byte, a big-endian length, and the JSON message. */
export function frame(message: unknown, flags = 0): Uint8Array {
	const payload = new TextEncoder().encode(JSON.stringify(message));
	const out = new Uint8Array(5 + payload.length);
	out[0] = flags;
	new DataView(out.buffer).setUint32(1, payload.length);
	out.set(payload, 5);
	return out;
}

/** The envelopes of a Connect stream, with the end-of-stream one marked. */
export async function* readFrames(
	body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ endStream: boolean; value: unknown }> {
	const reader = body.getReader();
	let buffer = new Uint8Array(0);
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (value) {
				const joined = new Uint8Array(buffer.length + value.length);
				joined.set(buffer);
				joined.set(value, buffer.length);
				buffer = joined;
			}
			while (buffer.length >= 5) {
				const flags = buffer[0] ?? 0;
				const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(1);
				if (buffer.length < 5 + length) {
					break;
				}
				const text = new TextDecoder().decode(buffer.subarray(5, 5 + length));
				buffer = buffer.slice(5 + length);
				yield { endStream: (flags & 0x02) !== 0, value: text ? (JSON.parse(text) as unknown) : {} };
			}
			if (done) {
				return;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

function readRecord(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function readErrorCode(value: unknown): string | undefined {
	const code = readRecord(readRecord(value).error).code;
	return typeof code === "string" ? code : undefined;
}

function tail(text: string, limit = MAX_OUTPUT_CHARS): string {
	return text.length > limit ? text.slice(-limit) : text;
}
