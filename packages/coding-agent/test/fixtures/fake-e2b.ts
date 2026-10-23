/**
 * A fake E2B for D-89's tests: the control plane a person's E2B key reaches (create, extend, describe, snapshot, kill)
 * and each sandbox's envd (files, streaming processes with stdin, signals). A sandbox is a local folder standing in for
 * `/home/user`, and its commands run for real, so tarballs, diffs, git and the bring-back script are exercised as they
 * would be in E2B. Nothing reaches the network. Never runs sudo, and never installs Python: the kernel layer's install
 * is replaced by a `python` that runs a fake kernel for `-m rlm.repl` and the machine's python3 for anything else.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SANDBOX_SETUP } from "../../src/core/sandbox/check-runner.js";
import { frame } from "../../src/core/sandbox/envd.js";

export const FAKE_E2B_API = "https://api.e2b.test";
export const FAKE_E2B_KEY = "e2b_test_key";

export interface FakeSandbox {
	id: string;
	token: string;
	home: string;
	template: string;
	killed: boolean;
	timeouts: number[];
}

export interface FakeProcess {
	sandbox: string;
	cmd: string;
	args: string[];
	cwd: string;
	envs: Record<string, string>;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * A kernel that speaks the REPL protocol (relay-runtime's repl.md) well enough for a session: it answers every request,
 * and a cell with `# write <path> <text>` lines writes those files in its working directory.
 */
export const FAKE_KERNEL = `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "ready", protocol: 3, python: "fake" });
fs.writeFileSync(path.join(process.env.HOME, "kernel-env.json"), JSON.stringify(process.env));
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.type === "execute") {
		for (const match of String(request.code).matchAll(/^# write (\\S+) (.*)$/gmu)) {
			fs.mkdirSync(path.dirname(match[1]), { recursive: true });
			fs.writeFileSync(match[1], match[2] + "\\n");
			emit({ event: "stdout", id: request.id, text: "wrote " + match[1] + "\\n" });
		}
		emit({ event: "done", id: request.id, status: "ok" });
		return;
	}
	if (request.type === "restore") {
		emit({ event: "done", id: request.id, status: "ok", restored: [], failed: [] });
		return;
	}
	if (request.type === "snapshot") {
		emit({ event: "done", id: request.id, status: "ok", saved: [], skipped: [], bytes: 0 });
		return;
	}
	if (request.type === "list_names") {
		emit({ event: "done", id: request.id, status: "ok", names: [] });
		return;
	}
	if (request.type === "shutdown") {
		if (request.id) emit({ event: "done", id: request.id, status: "ok" });
		process.exit(0);
	}
});
input.on("close", () => process.exit(0));
`;

export class FakeE2BCloud {
	readonly sandboxes = new Map<string, FakeSandbox>();
	readonly snapshots = new Map<string, string>();
	readonly processes: FakeProcess[] = [];
	readonly apiCalls: { method: string; path: string; key: string | null; body: unknown }[] = [];
	readonly hosts = new Set<string>();
	private readonly live = new Map<string, Map<number, ChildProcessWithoutNullStreams>>();
	private count = 0;

	constructor(private readonly root: string) {}

	readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
		init.signal?.throwIfAborted();
		const url = new URL(input);
		this.hosts.add(url.host);
		if (url.origin === FAKE_E2B_API) {
			return this.api(url, init);
		}
		return this.envd(url, init);
	};

	/** Kills every process still running, for a test's cleanup. */
	stopAll(): void {
		for (const processes of this.live.values()) {
			for (const child of processes.values()) child.kill("SIGKILL");
		}
	}

	private create(template: string): FakeSandbox {
		this.count += 1;
		const id = `sbx-${this.count}`;
		const home = join(this.root, id);
		const snapshot = this.snapshots.get(template);
		if (snapshot) {
			cpSync(snapshot, home, { recursive: true, verbatimSymlinks: true });
		} else {
			mkdirSync(home, { recursive: true });
		}
		const sandbox = { id, token: `envd-token-${this.count}`, home, template, killed: false, timeouts: [] };
		this.sandboxes.set(id, sandbox);
		return sandbox;
	}

	private async api(url: URL, init: RequestInit): Promise<Response> {
		const key = new Headers(init.headers).get("x-api-key");
		const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
		const method = init.method ?? "GET";
		this.apiCalls.push({ method, path: url.pathname, key, body });
		if (key !== FAKE_E2B_KEY) {
			return json({ message: "invalid key" }, 401);
		}
		const path = url.pathname;
		if (method === "POST" && path === "/sandboxes") {
			const template = String(body?.templateID);
			if (template !== "base" && !this.snapshots.has(template)) {
				return json({ message: "template not found" }, 404);
			}
			const sandbox = this.create(template);
			sandbox.timeouts.push(Number(body?.timeout));
			return json({
				sandboxID: sandbox.id,
				templateID: template,
				clientID: "client",
				envdVersion: "0.4.0",
				envdAccessToken: sandbox.token,
			});
		}
		const match = /^\/sandboxes\/([^/]+)(\/timeout|\/snapshots)?$/u.exec(path);
		const sandbox = match?.[1] ? this.sandboxes.get(match[1]) : undefined;
		if (match && !sandbox) {
			return json({ message: "not found" }, 404);
		}
		if (sandbox && method === "GET" && !match?.[2]) {
			return json({ sandboxID: sandbox.id, cpuCount: 2, memoryMB: 1024, state: "running" });
		}
		if (sandbox && method === "DELETE") {
			sandbox.killed = true;
			for (const child of this.live.get(sandbox.id)?.values() ?? []) child.kill("SIGKILL");
			return new Response(null, { status: 204 });
		}
		if (sandbox && match?.[2] === "/timeout") {
			sandbox.timeouts.push(Number(body?.timeout));
			return new Response(null, { status: 204 });
		}
		if (sandbox && match?.[2] === "/snapshots") {
			const snapshotId = `snap-${sandbox.id}:default`;
			const dir = join(this.root, `snapshot-${sandbox.id}`);
			cpSync(sandbox.home, dir, { recursive: true, verbatimSymlinks: true });
			this.snapshots.set(snapshotId, dir);
			return json({ snapshotID: snapshotId });
		}
		const deleted = /^\/templates\/([^/]+)$/u.exec(path)?.[1];
		if (deleted && method === "DELETE") {
			for (const id of [...this.snapshots.keys()]) {
				if (id.split(":")[0] === deleted) this.snapshots.delete(id);
			}
			return new Response(null, { status: 204 });
		}
		return json({ message: "not found" }, 404);
	}

	private async envd(url: URL, init: RequestInit): Promise<Response> {
		const id = /^49983-(.+)\.e2b\.app$/u.exec(url.host)?.[1];
		const sandbox = id ? this.sandboxes.get(id) : undefined;
		if (!sandbox || sandbox.killed) {
			return new Response("sandbox not found", { status: 502 });
		}
		const headers = new Headers(init.headers);
		if (headers.get("x-access-token") !== sandbox.token) {
			return new Response("unauthorized", { status: 401 });
		}
		if (url.pathname === "/files") {
			const local = this.local(sandbox, url.searchParams.get("path") ?? "");
			if (init.method === "POST") {
				const file = init.body instanceof FormData ? init.body.get("file") : null;
				if (!(file instanceof Blob)) return new Response("no file", { status: 400 });
				mkdirSync(dirname(local), { recursive: true });
				writeFileSync(local, new Uint8Array(await file.arrayBuffer()));
				return json([{ name: local, type: "file", path: local }]);
			}
			return existsSync(local) ? new Response(readFileSync(local)) : new Response("not found", { status: 404 });
		}
		if (url.pathname === "/process.Process/SendInput" || url.pathname === "/process.Process/SendSignal") {
			const body = JSON.parse(String(init.body)) as {
				process: { pid: number };
				input?: { stdin: string };
				signal?: string;
			};
			const child = this.live.get(sandbox.id)?.get(body.process.pid);
			if (!child) return json({ code: "not_found" }, 404);
			if (body.input) child.stdin.write(Buffer.from(body.input.stdin, "base64"));
			if (body.signal) child.kill(body.signal === "SIGNAL_SIGKILL" ? "SIGKILL" : "SIGTERM");
			return json({});
		}
		if (url.pathname === "/process.Process/Start") {
			if (!(init.body instanceof Uint8Array)) return new Response("no body", { status: 400 });
			const length = new DataView(init.body.buffer, init.body.byteOffset, init.body.byteLength).getUint32(1);
			const request = JSON.parse(new TextDecoder().decode(init.body.subarray(5, 5 + length))) as {
				process: { cmd: string; args: string[]; cwd: string; envs: Record<string, string> };
				stdin?: boolean;
			};
			const started = request.process;
			this.processes.push({ sandbox: sandbox.id, ...started });
			const command = started.args.at(-1) ?? "";
			if (command === SANDBOX_SETUP) {
				return this.stream(sandbox, ["-c", "exit 0"], started, false, headers);
			}
			if (command.includes("relay-kernel.tar.gz")) {
				// The kernel layer: a python that runs the fake kernel, and the machine's python3 for the rest.
				this.installFakePython(sandbox);
				return this.stream(sandbox, ["-c", "exit 0"], started, false, headers);
			}
			return this.stream(sandbox, started.args, started, request.stdin === true, headers);
		}
		return new Response("not found", { status: 404 });
	}

	private installFakePython(sandbox: FakeSandbox): void {
		const bin = join(sandbox.home, ".relay-kernel", "venv", "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "fake-kernel.cjs"), FAKE_KERNEL);
		const python = join(bin, "python");
		writeFileSync(
			python,
			[
				"#!/bin/sh",
				'if [ "$1" = "-m" ] && [ "$2" = "rlm.repl" ]; then',
				`  exec "${process.execPath}" "$(dirname "$0")/fake-kernel.cjs"`,
				"fi",
				'exec python3 "$@"',
				"",
			].join("\n"),
		);
		chmodSync(python, 0o755);
	}

	/** `/home/user` in a sandbox path is its folder here. */
	local(sandbox: FakeSandbox, path: string): string {
		return path.startsWith("/home/user") ? `${sandbox.home}${path.slice("/home/user".length)}` : path;
	}

	/** Runs the process and answers as envd's Connect stream does, frame by frame as output comes. */
	private stream(
		sandbox: FakeSandbox,
		args: string[],
		started: { cwd: string; envs: Record<string, string> },
		keepStdin: boolean,
		headers: Headers,
	): Response {
		const mapped = args.map((arg) => arg.replaceAll("/home/user", sandbox.home));
		const child = spawn("bash", mapped[0] === "-l" ? mapped.slice(1) : mapped, {
			cwd: this.local(sandbox, started.cwd),
			env: {
				PATH: process.env.PATH ?? "",
				HOME: sandbox.home,
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				...Object.fromEntries(
					Object.entries(started.envs).map(([name, value]) => [
						name,
						value.replaceAll("/home/user", sandbox.home),
					]),
				),
			},
		});
		const pid = child.pid ?? 0;
		const processes = this.live.get(sandbox.id) ?? new Map<number, ChildProcessWithoutNullStreams>();
		processes.set(pid, child);
		this.live.set(sandbox.id, processes);
		if (!keepStdin) child.stdin.end();
		const deadline = Number(headers.get("connect-timeout-ms") ?? "0");
		let timer: NodeJS.Timeout | undefined;
		const body = new ReadableStream<Uint8Array>({
			start: (controller) => {
				controller.enqueue(frame({ event: { start: { pid } } }));
				child.stdout.on("data", (chunk: Buffer) => {
					controller.enqueue(frame({ event: { data: { stdout: chunk.toString("base64") } } }));
				});
				child.stderr.on("data", (chunk: Buffer) => {
					controller.enqueue(frame({ event: { data: { stderr: chunk.toString("base64") } } }));
				});
				let timedOut = false;
				if (deadline > 0) {
					timer = setTimeout(() => {
						timedOut = true;
						child.kill("SIGKILL");
					}, deadline);
				}
				child.on("close", (code, signal) => {
					if (timer) clearTimeout(timer);
					processes.delete(pid);
					if (timedOut) {
						controller.enqueue(frame({ error: { code: "deadline_exceeded", message: "deadline" } }, 2));
					} else {
						const exitCode = code ?? -1;
						controller.enqueue(
							frame({
								event: {
									end: { ...(exitCode ? { exitCode } : {}), exited: signal === null, status: String(code) },
								},
							}),
						);
						controller.enqueue(frame({}, 2));
					}
					controller.close();
				});
			},
		});
		return new Response(body, { headers: { "content-type": "application/connect+json" } });
	}
}

/** Removes the fake's folders. */
export function removeFakeCloud(root: string): void {
	rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
}
