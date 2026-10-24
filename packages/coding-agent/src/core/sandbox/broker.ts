/**
 * The harness's side of Relay's sandbox broker (D-50). With the Relay sign-in token, it asks the web service for a
 * repository's template and for check sandboxes, and says when a build or a check is done. Relay's E2B key stays on the
 * service; what comes back is one sandbox's own access token.
 */

import { APP_NAME } from "../../config.js";
import type { FetchLike, SandboxConnection } from "./envd.js";

export const SANDBOX_API = "/api/sandbox";
const DEFAULT_TIMEOUT_MS = 30_000;

/** A repository's snapshot, ready for checks. */
export interface TemplateRef {
	id: string;
	snapshotId: string;
	/** The commit whose files the snapshot holds. */
	commit: string;
}

export type TemplatePreparation =
	| { state: "ready"; template: TemplateRef }
	| { state: "build"; buildId: string; sandbox: SandboxConnection; timeoutMs: number }
	| { state: "building" };

/** An account's sandbox minutes, as the service counts them (D-50). */
export interface SandboxQuota {
	taskMinutes: number;
	taskLimit: number;
	dayMinutes: number;
	dayLimit: number;
}

export interface CheckSandbox {
	id: string;
	sandbox: SandboxConnection;
	timeoutMs: number;
	quota: SandboxQuota;
}

export interface FinishedCheck {
	minutes: number;
	quota: SandboxQuota;
}

export type BrokerFailure =
	| "signed_out"
	| "not_configured"
	/** The account's plan does not include sandbox checks (D-63). Checks run on this machine instead. */
	| "plan_required"
	| "quota_exhausted"
	| "unreachable"
	| "refused";

export class BrokerError extends Error {
	constructor(
		readonly kind: BrokerFailure,
		message: string,
		readonly quota?: SandboxQuota,
	) {
		super(message);
	}
}

export interface BrokerClientOptions {
	/** The Relay origin the sign-in token was minted by. */
	server: string;
	token: string;
	fetch?: FetchLike;
	timeoutMs?: number;
}

export class BrokerClient {
	constructor(private readonly options: BrokerClientOptions) {}

	/** The repository's template: ready, to be built by this caller, or being built by another. */
	async prepareTemplate(body: { repo: string; key: string }, signal?: AbortSignal): Promise<TemplatePreparation> {
		const reply = await this.post("/templates", body, signal);
		const value = record(reply.body);
		if (value.state === "ready") {
			return { state: "ready", template: templateOf(value.template) };
		}
		if (value.state === "build") {
			const build = record(value.build);
			return {
				state: "build",
				buildId: text(build.id, "build.id"),
				sandbox: connectionOf(build.sandbox),
				timeoutMs: positive(build.timeout_ms, "build.timeout_ms"),
			};
		}
		if (value.state === "building") {
			return { state: "building" };
		}
		throw new BrokerError("refused", "the sandbox service answered a template request it does not describe");
	}

	/** Snapshots a finished build, which becomes the repository's template. */
	async templateReady(buildId: string, commit: string, signal?: AbortSignal): Promise<TemplateRef> {
		const reply = await this.post(`/templates/${encodeURIComponent(buildId)}`, { state: "ready", commit }, signal);
		return templateOf(record(reply.body).template);
	}

	/** Gives up a build, so its sandbox is killed and a later check builds again. */
	async templateFailed(buildId: string, reason: string, signal?: AbortSignal): Promise<void> {
		await this.post(
			`/templates/${encodeURIComponent(buildId)}`,
			{ state: "failed", reason: reason.slice(0, 500) },
			signal,
		);
	}

	/** A fresh sandbox from the template, for one check of one task. */
	async startCheck(
		body: { repo: string; task: string; template: string },
		signal?: AbortSignal,
	): Promise<CheckSandbox> {
		const reply = await this.post("/checks", body, signal);
		const value = record(reply.body);
		const check = record(value.check);
		return {
			id: text(check.id, "check.id"),
			sandbox: connectionOf(check.sandbox),
			timeoutMs: positive(check.timeout_ms, "check.timeout_ms"),
			quota: quotaOf(value.quota),
		};
	}

	/** Kills the check's sandbox and books its minutes. */
	async finishCheck(checkId: string, signal?: AbortSignal): Promise<FinishedCheck> {
		const reply = await this.post(`/checks/${encodeURIComponent(checkId)}/finish`, {}, signal);
		const value = record(reply.body);
		return { minutes: nonNegative(value.minutes, "minutes"), quota: quotaOf(value.quota) };
	}

	private async post(path: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
		const timeout = AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		const url = `${this.options.server.replace(/\/+$/u, "")}${SANDBOX_API}${path}`;
		let response: Response;
		try {
			response = await (this.options.fetch ?? fetch)(url, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${this.options.token}` },
				body: JSON.stringify(body),
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			});
		} catch (error) {
			signal?.throwIfAborted();
			throw new BrokerError(
				"unreachable",
				`the sandbox service could not be reached: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const raw = await response.text().catch(() => "");
		let parsed: unknown = {};
		try {
			parsed = raw ? (JSON.parse(raw) as unknown) : {};
		} catch {
			parsed = {};
		}
		if (response.ok) {
			return { status: response.status, body: parsed };
		}
		const error = record(parsed).error;
		if (response.status === 401) {
			throw new BrokerError(
				"signed_out",
				`the Relay sign-in is no longer valid; sign in again with ${APP_NAME} login`,
			);
		}
		if (response.status === 404) {
			throw new BrokerError("not_configured", "this Relay server has no sandbox service");
		}
		if (response.status === 402) {
			/* D-63. The agent normally refuses this before asking, from the plan
			   it already holds; this is the answer for a machine whose cached
			   plan is out of date, and it means the same thing: check here. */
			throw new BrokerError(
				"plan_required",
				"this account's plan does not include tests in Relay sandboxes; run `relay upgrade` to add them",
			);
		}
		if (response.status === 429 && error === "quota_exhausted") {
			const quota = record(parsed).quota;
			throw new BrokerError(
				"quota_exhausted",
				"the account's sandbox minutes are used up",
				quota === undefined ? undefined : quotaOf(quota),
			);
		}
		if (response.status === 503 && error === "not_configured") {
			throw new BrokerError("not_configured", "the sandbox service is not set up yet");
		}
		if (response.status >= 500) {
			throw new BrokerError("unreachable", `the sandbox service failed with HTTP ${response.status}`);
		}
		throw new BrokerError(
			"refused",
			`the sandbox service refused the request (HTTP ${response.status}${typeof error === "string" ? `, ${error}` : ""})`,
		);
	}
}

function templateOf(value: unknown): TemplateRef {
	const template = record(value);
	return {
		id: text(template.id, "template.id"),
		snapshotId: text(template.snapshot_id, "template.snapshot_id"),
		commit: text(template.commit, "template.commit"),
	};
}

function connectionOf(value: unknown): SandboxConnection {
	const sandbox = record(value);
	const domain = sandbox.domain;
	const envdVersion = sandbox.envd_version;
	return {
		sandboxId: text(sandbox.id, "sandbox.id"),
		accessToken: text(sandbox.access_token, "sandbox.access_token"),
		...(typeof domain === "string" && domain ? { domain } : {}),
		...(typeof envdVersion === "string" && envdVersion ? { envdVersion } : {}),
	};
}

function quotaOf(value: unknown): SandboxQuota {
	const quota = record(value);
	return {
		taskMinutes: nonNegative(quota.task_minutes, "quota.task_minutes"),
		taskLimit: nonNegative(quota.task_limit, "quota.task_limit"),
		dayMinutes: nonNegative(quota.day_minutes, "quota.day_minutes"),
		dayLimit: nonNegative(quota.day_limit, "quota.day_limit"),
	};
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function text(value: unknown, name: string): string {
	if (typeof value !== "string" || !value) {
		throw new BrokerError("refused", `the sandbox service's answer has no ${name}`);
	}
	return value;
}

function positive(value: unknown, name: string): number {
	if (typeof value !== "number" || !(value > 0)) {
		throw new BrokerError("refused", `the sandbox service's answer has no ${name}`);
	}
	return value;
}

function nonNegative(value: unknown, name: string): number {
	if (typeof value !== "number" || !(value >= 0)) {
		throw new BrokerError("refused", `the sandbox service's answer has no ${name}`);
	}
	return value;
}
