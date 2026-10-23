/**
 * E2B's control plane with the person's own E2B key (D-89). Relay's broker (D-50) keeps Relay's key on relayevals.com;
 * a person who sets `E2B_API_KEY` runs queue tasks in their own E2B account instead, so the harness creates, extends,
 * snapshots and kills sandboxes itself, with plain `fetch` and no SDK. Each sandbox is then driven over envd with its
 * own access token (`envd.ts`), as the check runner does. The key only ever goes to E2B's API, in its header.
 */

import type { FetchLike, SandboxConnection } from "./envd.js";

export const E2B_API_KEY_ENV = "E2B_API_KEY";
const E2B_API_URL_ENV = "E2B_API_URL";
const DEFAULT_API = "https://api.e2b.app";
const REQUEST_TIMEOUT_MS = 30_000;

/** E2B refused a request or could not be reached. Its message never carries the key. */
export class E2BApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
		this.name = "E2BApiError";
	}
}

/** What a sandbox is provisioned with, which is what E2B bills by the second. */
export interface SandboxSize {
	cpuCount: number;
	memoryMB: number;
}

export interface E2BApiOptions {
	key: string;
	/** `https://api.e2b.app` unless `E2B_API_URL` says otherwise. */
	baseUrl?: string;
	fetch?: FetchLike;
}

export class E2BApi {
	private readonly base: string;

	constructor(private readonly options: E2BApiOptions) {
		this.base = (options.baseUrl ?? DEFAULT_API).replace(/\/+$/u, "");
	}

	static fromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: FetchLike): E2BApi | undefined {
		const key = env[E2B_API_KEY_ENV]?.trim();
		if (!key) return undefined;
		const baseUrl = env[E2B_API_URL_ENV]?.trim();
		return new E2BApi({ key, ...(baseUrl ? { baseUrl } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) });
	}

	/** A sandbox from `template` (E2B's `base`, or a snapshot id), killed by E2B after `timeoutSeconds` unless extended. */
	async createSandbox(input: {
		template: string;
		timeoutSeconds: number;
		metadata: Readonly<Record<string, string>>;
	}): Promise<SandboxConnection> {
		const value = await this.json(
			await this.call("POST", "/sandboxes", {
				templateID: input.template,
				timeout: Math.max(1, Math.floor(input.timeoutSeconds)),
				secure: true,
				autoPause: false,
				metadata: input.metadata,
			}),
			"creating a sandbox",
		);
		const sandboxId = value.sandboxID;
		const token = value.envdAccessToken;
		if (typeof sandboxId !== "string" || !sandboxId) {
			throw new E2BApiError("E2B created a sandbox without an id");
		}
		if (typeof token !== "string" || !token) {
			// Never drive a sandbox that anyone with its id could drive.
			await this.kill(sandboxId).catch(() => undefined);
			throw new E2BApiError("E2B created a sandbox without an access token");
		}
		const domain = value.domain;
		const envdVersion = value.envdVersion;
		return {
			sandboxId,
			accessToken: token,
			...(typeof domain === "string" && domain ? { domain } : {}),
			...(typeof envdVersion === "string" && envdVersion ? { envdVersion } : {}),
		};
	}

	/** E2B kills the sandbox `seconds` from now unless this is called again. */
	async setTimeout(sandboxId: string, seconds: number): Promise<void> {
		const response = await this.call("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/timeout`, {
			timeout: Math.max(1, Math.floor(seconds)),
		});
		if (!response.ok) {
			throw new E2BApiError(`extending a sandbox failed with HTTP ${response.status}`, response.status);
		}
	}

	/** The sandbox's CPUs and memory, for its cost. */
	async size(sandboxId: string): Promise<SandboxSize> {
		const value = await this.json(
			await this.call("GET", `/sandboxes/${encodeURIComponent(sandboxId)}`),
			"reading a sandbox",
		);
		const cpuCount = value.cpuCount;
		const memoryMB = value.memoryMB;
		if (typeof cpuCount !== "number" || !(cpuCount > 0) || typeof memoryMB !== "number" || !(memoryMB > 0)) {
			throw new E2BApiError("E2B described a sandbox without its size");
		}
		return { cpuCount, memoryMB };
	}

	/** Resolves when the sandbox is gone, including when it already was. */
	async kill(sandboxId: string): Promise<void> {
		const response = await this.call("DELETE", `/sandboxes/${encodeURIComponent(sandboxId)}`);
		if (!response.ok && response.status !== 404) {
			throw new E2BApiError(`killing a sandbox failed with HTTP ${response.status}`, response.status);
		}
	}

	/** A snapshot of the sandbox's filesystem, usable as a template id. */
	async snapshot(sandboxId: string): Promise<string> {
		const value = await this.json(
			await this.call("POST", `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`, {}),
			"snapshotting a sandbox",
		);
		const id = value.snapshotID;
		if (typeof id !== "string" || !id) {
			throw new E2BApiError("E2B took a snapshot without an id");
		}
		return id;
	}

	/** Resolves when the snapshot is gone, including when it already was. */
	async deleteSnapshot(snapshotId: string): Promise<void> {
		// A snapshot id carries a tag (`abc:default`); deleting takes the bare id (D-50).
		const bare = snapshotId.split(":")[0] ?? snapshotId;
		const response = await this.call("DELETE", `/templates/${encodeURIComponent(bare)}`);
		if (!response.ok && response.status !== 404) {
			throw new E2BApiError(`deleting a snapshot failed with HTTP ${response.status}`, response.status);
		}
	}

	private async call(method: string, path: string, body?: unknown): Promise<Response> {
		try {
			return await (this.options.fetch ?? fetch)(`${this.base}${path}`, {
				method,
				headers: { "X-API-Key": this.options.key, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new E2BApiError(
				`${method} ${path} could not reach E2B: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async json(response: Response, what: string): Promise<Record<string, unknown>> {
		if (!response.ok) {
			if (response.status === 401 || response.status === 403) {
				throw new E2BApiError(`${what} failed: E2B did not accept the key in E2B_API_KEY`, response.status);
			}
			throw new E2BApiError(`${what} failed with HTTP ${response.status}`, response.status);
		}
		const value: unknown = await response.json().catch(() => undefined);
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw new E2BApiError(`${what} answered something other than an object`);
		}
		return value as Record<string, unknown>;
	}
}
