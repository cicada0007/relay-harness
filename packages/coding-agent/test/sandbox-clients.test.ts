/**
 * The pieces of sandbox checks (D-50): the envd client that drives one sandbox with its own token, the broker client
 * that speaks to Relay with the sign-in token, the key that names a template, and how sandbox minutes reach `/account`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueCommands, Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { QueueUsageReporter } from "../src/core/queue/usage.js";
import { toUsagePayload } from "../src/core/relay-account/usage.js";
import { BrokerClient, BrokerError } from "../src/core/sandbox/broker.js";
import { templateKey } from "../src/core/sandbox/check-runner.js";
import { EnvdClient, frame, SandboxError } from "../src/core/sandbox/envd.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { SessionUsage } from "../src/core/telemetry.js";

interface Call {
	url: string;
	init: RequestInit;
}

/** A fetch that records each call and answers with `respond`. */
function recording(respond: (call: Call) => Response | Promise<Response>) {
	const calls: Call[] = [];
	const fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
		init.signal?.throwIfAborted();
		const call = { url, init };
		calls.push(call);
		return respond(call);
	};
	return { calls, fetch };
}

/** The bytes, split into pieces of `size`, as a response body. */
function streamOf(parts: Uint8Array[], size = 3): ReadableStream<Uint8Array> {
	const bytes = Buffer.concat(parts);
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + size)));
			offset += size;
		},
	});
}

function data(stream: "stdout" | "stderr", text: string): Uint8Array {
	return frame({ event: { data: { [stream]: Buffer.from(text).toString("base64") } } });
}

function decodeFrame(body: unknown): unknown {
	if (!(body instanceof Uint8Array)) {
		throw new Error("the body is not a frame");
	}
	const length = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(1);
	return JSON.parse(new TextDecoder().decode(body.subarray(5, 5 + length)));
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

const CONNECTION = { sandboxId: "sbx-9", accessToken: "envd-token" };

describe("EnvdClient", () => {
	it("runs a command with only the sandbox's token, and reads its output and exit code from the stream", async () => {
		const { calls, fetch } = recording(
			() =>
				new Response(
					streamOf([
						frame({ event: { start: { pid: 7 } } }),
						data("stdout", "hel"),
						data("stderr", "warn\n"),
						data("stdout", "lo\n"),
						frame({ event: { end: { exitCode: 3, exited: true, status: "exit status 3" } } }),
						frame({}, 2),
					]),
				),
		);

		const run = await new EnvdClient(CONNECTION, fetch).run("echo hi", { cwd: "/home/user/repo", timeoutMs: 1500 });

		expect(run).toMatchObject({ exitCode: 3, timedOut: false, output: "helwarn\nlo\n" });
		expect(calls[0]?.url).toBe("https://49983-sbx-9.e2b.app/process.Process/Start");
		expect(calls[0]?.init.method).toBe("POST");
		expect(calls[0]?.init.headers).toEqual({
			"X-Access-Token": "envd-token",
			Authorization: "Basic dXNlcjo=",
			"content-type": "application/connect+json",
			"connect-protocol-version": "1",
			"connect-timeout-ms": "1500",
			"keepalive-ping-interval": "50",
		});
		expect(decodeFrame(calls[0]?.init.body)).toEqual({
			process: { cmd: "/bin/bash", args: ["-l", "-c", "echo hi"], envs: {}, cwd: "/home/user/repo" },
		});
	});

	it("reads an end without an exit code as success, and keeps only the end of long output", async () => {
		const { fetch } = recording(
			() =>
				new Response(
					streamOf([data("stdout", "1234567890"), frame({ event: { end: { exited: true } } }), frame({}, 2)]),
				),
		);

		const run = await new EnvdClient(CONNECTION, fetch).run("seq", { cwd: "/", timeoutMs: 100, outputLimit: 5 });

		expect(run).toMatchObject({ exitCode: 0, timedOut: false, output: "67890" });
	});

	it("reads a deadline as a timeout, and a command killed by a signal as one without an exit code", async () => {
		const deadline = recording(
			() =>
				new Response(
					streamOf([data("stdout", "slow"), frame({ error: { code: "deadline_exceeded", message: "late" } }, 2)]),
				),
		);
		const killed = recording(
			() => new Response(streamOf([frame({ event: { end: { exited: false, status: "signal: killed" } } })])),
		);

		const late = await new EnvdClient(CONNECTION, deadline.fetch).run("sleep 9", { cwd: "/", timeoutMs: 10 });
		const signalled = await new EnvdClient(CONNECTION, killed.fetch).run("x", { cwd: "/", timeoutMs: 10 });

		expect(late).toMatchObject({ exitCode: null, timedOut: true, output: "slow" });
		expect(signalled).toMatchObject({ exitCode: null, timedOut: false });
	});

	it("fails when the stream ends with an error, or before the command does, or cannot start", async () => {
		const client = (response: () => Response) => new EnvdClient(CONNECTION, recording(response).fetch);
		const options = { cwd: "/", timeoutMs: 60_000 };

		await expect(
			client(() => new Response(streamOf([frame({ error: { code: "unavailable" } }, 2)]))).run("x", options),
		).rejects.toThrow(new SandboxError("the command stream ended with unavailable"));
		await expect(
			client(() => new Response(streamOf([frame({ event: { start: { pid: 1 } } })]))).run("x", options),
		).rejects.toThrow(new SandboxError("the command stream ended before the command did"));
		await expect(client(() => new Response("gone", { status: 502 })).run("x", options)).rejects.toThrow(
			new SandboxError("starting a command failed with HTTP 502"),
		);
	});

	it("uploads and downloads files at the sandbox's own domain", async () => {
		const { calls, fetch } = recording(({ init }) =>
			init.method === "POST" ? json([]) : new Response(new Uint8Array([1, 2, 255])),
		);
		const envd = new EnvdClient({ ...CONNECTION, domain: "sandbox.example" }, fetch);

		await envd.upload("/home/user/relay.patch", new Uint8Array([9, 8, 7]));
		const content = await envd.download("/home/user/repo/a b.png");

		expect(envd.base).toBe("https://49983-sbx-9.sandbox.example");
		expect(calls.map((call) => call.url)).toEqual([
			"https://49983-sbx-9.sandbox.example/files?path=%2Fhome%2Fuser%2Frelay.patch&username=user",
			"https://49983-sbx-9.sandbox.example/files?path=%2Fhome%2Fuser%2Frepo%2Fa%20b.png&username=user",
		]);
		const form = calls[0]?.init.body;
		const file = form instanceof FormData ? form.get("file") : null;
		expect(file instanceof Blob ? [...new Uint8Array(await file.arrayBuffer())] : undefined).toEqual([9, 8, 7]);
		expect([...content]).toEqual([1, 2, 255]);
	});

	it("says what failed when a file cannot be moved, and lets a stop through", async () => {
		const missing = new EnvdClient(CONNECTION, recording(() => new Response("", { status: 404 })).fetch);
		const offline = new EnvdClient(CONNECTION, async () => {
			throw new TypeError("connect ECONNREFUSED");
		});
		const controller = new AbortController();
		controller.abort();

		await expect(missing.download("/x")).rejects.toThrow(new SandboxError("downloading /x failed with HTTP 404"));
		await expect(missing.upload("/x", new Uint8Array())).rejects.toThrow(
			new SandboxError("uploading /x failed with HTTP 404"),
		);
		await expect(offline.download("/x")).rejects.toThrow(
			new SandboxError("the sandbox could not be reached: connect ECONNREFUSED"),
		);
		await expect(missing.download("/x", controller.signal)).rejects.toMatchObject({ name: "AbortError" });
	});
});

const QUOTA = { task_minutes: 3, task_limit: 60, day_minutes: 40, day_limit: 600 };
const SANDBOX = { id: "sbx-1", domain: null, envd_version: "0.6.10", access_token: "envd-token" };

describe("BrokerClient", () => {
	function broker(respond: (call: Call) => Response) {
		const recorded = recording(respond);
		return {
			calls: recorded.calls,
			client: new BrokerClient({ server: "https://relay.test/", token: "sign-in", fetch: recorded.fetch }),
		};
	}

	it("asks for a template with the sign-in token, and reads each kind of answer", async () => {
		const answers = [
			json({ state: "ready", template: { id: "tpl-1", snapshot_id: "snap:default", commit: "abc" } }),
			json({ state: "build", build: { id: "b-1", sandbox: { ...SANDBOX, domain: "e2b.dev" }, timeout_ms: 90 } }),
			json({ state: "building" }),
		];
		const { calls, client } = broker(() => answers.shift() ?? json({}, 500));

		const ready = await client.prepareTemplate({ repo: "r", key: "k" });
		const build = await client.prepareTemplate({ repo: "r", key: "k" });
		const building = await client.prepareTemplate({ repo: "r", key: "k" });

		expect(ready).toEqual({ state: "ready", template: { id: "tpl-1", snapshotId: "snap:default", commit: "abc" } });
		expect(build).toEqual({
			state: "build",
			buildId: "b-1",
			sandbox: { sandboxId: "sbx-1", accessToken: "envd-token", domain: "e2b.dev", envdVersion: "0.6.10" },
			timeoutMs: 90,
		});
		expect(building).toEqual({ state: "building" });
		expect(calls[0]?.url).toBe("https://relay.test/api/sandbox/templates");
		expect(calls[0]?.init).toMatchObject({
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer sign-in" },
			body: JSON.stringify({ repo: "r", key: "k" }),
		});
	});

	it("reports a build as ready or failed", async () => {
		const { calls, client } = broker(({ init }) =>
			String(init.body).includes('"ready"')
				? json({ template: { id: "tpl-1", snapshot_id: "snap:default", commit: "abc" } })
				: json({}),
		);

		const template = await client.templateReady("b/1", "abc");
		await client.templateFailed("b/1", "x".repeat(600));

		expect(template).toEqual({ id: "tpl-1", snapshotId: "snap:default", commit: "abc" });
		expect(calls.map((call) => call.url)).toEqual([
			"https://relay.test/api/sandbox/templates/b%2F1",
			"https://relay.test/api/sandbox/templates/b%2F1",
		]);
		expect(JSON.parse(String(calls[1]?.init.body))).toEqual({ state: "failed", reason: "x".repeat(500) });
	});

	it("starts and finishes a check, with the account's minutes", async () => {
		const { calls, client } = broker(({ url }) =>
			url.endsWith("/finish")
				? json({ minutes: 2, quota: { ...QUOTA, task_minutes: 5 } })
				: json({ check: { id: "chk-1", sandbox: SANDBOX, timeout_ms: 1_800_000 }, quota: QUOTA }),
		);

		const started = await client.startCheck({ repo: "r", task: "t0001", template: "tpl-1" });
		const finished = await client.finishCheck("chk-1");

		expect(started).toEqual({
			id: "chk-1",
			sandbox: { sandboxId: "sbx-1", accessToken: "envd-token", envdVersion: "0.6.10" },
			timeoutMs: 1_800_000,
			quota: { taskMinutes: 3, taskLimit: 60, dayMinutes: 40, dayLimit: 600 },
		});
		expect(finished).toEqual({
			minutes: 2,
			quota: { taskMinutes: 5, taskLimit: 60, dayMinutes: 40, dayLimit: 600 },
		});
		expect(calls.map((call) => call.url)).toEqual([
			"https://relay.test/api/sandbox/checks",
			"https://relay.test/api/sandbox/checks/chk-1/finish",
		]);
	});

	it.each([
		{ status: 401, body: { error: "invalid_token" }, kind: "signed_out" },
		{ status: 404, body: {}, kind: "not_configured" },
		{ status: 503, body: { error: "not_configured" }, kind: "not_configured" },
		{ status: 429, body: { error: "quota_exhausted", quota: QUOTA }, kind: "quota_exhausted" },
		{ status: 429, body: { error: "slow_down" }, kind: "refused" },
		{ status: 500, body: {}, kind: "unreachable" },
		{ status: 503, body: { error: "unavailable" }, kind: "unreachable" },
		{ status: 400, body: { error: "invalid_request" }, kind: "refused" },
	])("reads HTTP $status $body.error as $kind", async ({ status, body, kind }) => {
		const { client } = broker(() => json(body, status));

		const error = await client.startCheck({ repo: "r", task: "t", template: "tpl" }).catch((thrown) => thrown);

		expect(error).toBeInstanceOf(BrokerError);
		expect(error).toMatchObject({ kind });
		if (kind === "quota_exhausted") {
			expect(error).toMatchObject({ quota: { taskMinutes: 3, taskLimit: 60, dayMinutes: 40, dayLimit: 600 } });
		}
	});

	it("refuses answers it cannot read, and says when the service cannot be reached", async () => {
		const odd = broker(() => json({ state: "queued" })).client;
		const partial = broker(() => json({ check: { sandbox: SANDBOX, timeout_ms: 1 }, quota: QUOTA })).client;
		const garbled = broker(() => new Response("<html>", { status: 200 })).client;
		const offline = new BrokerClient({
			server: "https://relay.test",
			token: "sign-in",
			fetch: async () => {
				throw new TypeError("fetch failed");
			},
		});

		await expect(odd.prepareTemplate({ repo: "r", key: "k" })).rejects.toMatchObject({ kind: "refused" });
		await expect(partial.startCheck({ repo: "r", task: "t", template: "x" })).rejects.toThrow(
			"the sandbox service's answer has no check.id",
		);
		await expect(garbled.finishCheck("c")).rejects.toMatchObject({ kind: "refused" });
		await expect(offline.finishCheck("c")).rejects.toMatchObject({
			kind: "unreachable",
			message: "the sandbox service could not be reached: fetch failed",
		});
	});

	it("lets a stop through rather than calling it an unreachable service", async () => {
		const { client } = broker(() => json({ state: "building" }));
		const controller = new AbortController();
		controller.abort();

		const error = await client.prepareTemplate({ repo: "r", key: "k" }, controller.signal).catch((thrown) => thrown);

		expect(error).not.toBeInstanceOf(BrokerError);
		expect(error).toMatchObject({ name: "AbortError" });
	});
});

describe("templateKey", () => {
	let repo: string;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	}

	function commitFiles(files: Record<string, string>): string {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(join(repo, path, ".."), { recursive: true });
			writeFileSync(join(repo, path), content);
		}
		git("add", "-A");
		git("commit", "-q", "-m", "change");
		return git("rev-parse", "HEAD");
	}

	const commands = (extra: Partial<QueueCommands> = {}): QueueCommands => ({
		initialize: ["npm ci"],
		maintenance: [],
		gates: ["npm test"],
		...extra,
	});

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "template-key-"));
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		git("config", "commit.gpgsign", "false");
	});

	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("stays the same while the lockfiles and initialize do, and changes when either does", async () => {
		const first = commitFiles({ "package-lock.json": "{}\n", "src/a.ts": "1\n" });
		const sourceOnly = commitFiles({ "src/a.ts": "2\n", "package.json": '{"name":"x"}\n' });
		const lockfile = commitFiles({ "package-lock.json": '{"v":2}\n' });
		const key = (commit: string, extra: Partial<QueueCommands> = {}, runtime?: string) =>
			templateKey(repo, commit, commands(extra), runtime);

		expect(await key(first)).toMatch(/^[0-9a-f]{64}$/u);
		expect(await key(sourceOnly)).toBe(await key(first));
		expect(await key(lockfile)).not.toBe(await key(first));
		expect(await key(first, { initialize: ["npm install"] })).not.toBe(await key(first));
		expect(await key(first, {}, "node 22")).not.toBe(await key(first));
		expect(await key(first, { gates: ["npm run lint"], maintenance: ["true"] })).toBe(await key(first));
	});

	it("follows the manifest when there is no lockfile, and the working directory's own lockfile", async () => {
		const bare = commitFiles({ "package.json": '{"name":"x"}\n' });
		const manifest = commitFiles({ "package.json": '{"name":"x","dependencies":{"y":"1"}}\n' });
		const web = commitFiles({ "web/pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
		const webChanged = commitFiles({ "web/pnpm-lock.yaml": "lockfileVersion: '9.1'\n" });
		const inWeb = (commit: string) => templateKey(repo, commit, commands({ workingDirectory: "web" }));

		expect(await templateKey(repo, manifest, commands())).not.toBe(await templateKey(repo, bare, commands()));
		expect(await inWeb(webChanged)).not.toBe(await inWeb(web));
	});
});

const USAGE: SessionUsage = {
	sessionId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
	durationMs: 60_000,
	promptCount: 1,
	runCount: 3,
	toolCallCount: 12,
	modelCallCount: 4,
	inputTokens: 1000,
	outputTokens: 200,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	costUsd: 0.25,
};

function task(id: string): Task {
	return {
		id,
		slug: id,
		title: id,
		brief: id,
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: "running",
		attempts: 0,
		maxAttempts: 2,
		branch: `relay/${id}`,
		budgets: { turns: 80 },
		history: [],
		createdAt: 0,
		updatedAt: 0,
	};
}

describe("sandbox minutes in /account reporting (D-50)", () => {
	it("puts a check's minutes on the row of the session that made the commit, and adds them up", () => {
		const reported: SessionUsage[] = [];
		const reporter = new QueueUsageReporter(
			(usage) => reported.push(usage),
			() => "new-session",
		);

		reporter.session(task("t0001"), USAGE);
		reporter.sandbox(task("t0001"), 2, 90_000);
		reporter.sandbox(task("t0001"), 1, 30_000);
		reporter.sandbox(task("t0002"), 0, 5_000);
		reporter.sandbox(task("t0002"), 3, 150_000);

		expect(reported.map((usage) => [usage.sessionId, usage.sandboxMinutes, usage.costUsd, usage.durationMs])).toEqual(
			[
				[USAGE.sessionId, undefined, 0.25, 60_000],
				[USAGE.sessionId, 2, 0.25, 60_000],
				[USAGE.sessionId, 3, 0.25, 60_000],
				["new-session", 3, 0, 150_000],
			],
		);
	});

	it("sends whole minutes, rounded up, and leaves the field out when there are none", () => {
		expect(toUsagePayload(USAGE)).not.toHaveProperty("sandbox_minutes");
		expect(toUsagePayload({ ...USAGE, sandboxMinutes: 0 })).not.toHaveProperty("sandbox_minutes");
		expect(toUsagePayload({ ...USAGE, sandboxMinutes: 2.1 }).sandbox_minutes).toBe(3);
		expect(toUsagePayload({ ...USAGE, sandboxMinutes: 5e9 }).sandbox_minutes).toBe(1_000_000);
	});

	it("runs checks in sandboxes unless the setting turns them off", () => {
		expect(SettingsManager.inMemory().getSandboxChecks()).toBe(true);
		expect(SettingsManager.inMemory({ sandboxChecks: false }).getSandboxChecks()).toBe(false);
	});
});
