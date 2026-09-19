/**
 * The sandbox check runner end to end (D-50, D-51), against a fake E2B and a fake Relay broker. The fakes keep each
 * "sandbox" as a local folder standing in for /home/user, and run its commands for real, so the tarball, the diff, the
 * template's snapshot and the file listing are all exercised as they would be in E2B.
 */

import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type CheckRequest,
	type CommandOptions,
	type DockerRunner,
	type GateRun,
	LOCAL_CHECKS,
	type QueueCommands,
	QueueStore,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrokerClient } from "../src/core/sandbox/broker.js";
import {
	BUILDING_IN_BACKGROUND,
	SANDBOX_SETUP,
	SandboxCheckRunner,
	type SandboxCheckRunnerOptions,
} from "../src/core/sandbox/check-runner.js";
import { frame } from "../src/core/sandbox/envd.js";

const SERVER = "https://relay.test";
const SIGN_IN_TOKEN = "relay-sign-in-token";
const JUNIT = '<testsuites><testsuite name="s"><testcase name="works"/></testsuite></testsuites>';
const INITIALIZE = "printf ready > .installed";
const QUOTA = { task_minutes: 0, task_limit: 60, day_minutes: 10, day_limit: 600 };

interface FakeSandbox {
	id: string;
	token: string;
	home: string;
	killed: boolean;
}

interface ProcessCall {
	sandbox: string;
	command: string;
	cwd: string;
	envs: Record<string, string>;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function text(content: Uint8Array): string {
	return Buffer.from(content).toString("utf8");
}

/** Sandboxes as local folders: `/home/user` in paths and commands becomes the sandbox's folder. */
class FakeE2B {
	readonly sandboxes = new Map<string, FakeSandbox>();
	readonly processes: ProcessCall[] = [];
	readonly uploads: { sandbox: string; path: string }[] = [];
	readonly tokensSeen = new Set<string>();
	/** The sandbox whose next command start fails with HTTP 502. */
	breakIn?: string;
	private count = 0;

	constructor(private readonly root: string) {}

	create(from?: string): FakeSandbox {
		this.count += 1;
		const id = `sbx-${this.count}`;
		const home = join(this.root, id);
		if (from) {
			cpSync(from, home, { recursive: true });
		} else {
			mkdirSync(home, { recursive: true });
		}
		const sandbox = { id, token: `envd-token-${this.count}`, home, killed: false };
		this.sandboxes.set(id, sandbox);
		return sandbox;
	}

	async handle(url: URL, init: RequestInit): Promise<Response> {
		const id = /^49983-(.+)\.e2b\.app$/u.exec(url.host)?.[1];
		const sandbox = id ? this.sandboxes.get(id) : undefined;
		if (!sandbox) {
			return new Response("no such sandbox", { status: 502 });
		}
		const headers = new Headers(init.headers);
		const token = headers.get("x-access-token") ?? "";
		this.tokensSeen.add(token);
		if (token !== sandbox.token || headers.get("authorization") !== "Basic dXNlcjo=") {
			return new Response("unauthorized", { status: 401 });
		}
		if (sandbox.killed) {
			return new Response("sandbox not found", { status: 502 });
		}
		if (url.pathname === "/files") {
			const path = url.searchParams.get("path") ?? "";
			const local = localPath(sandbox, path);
			if (init.method === "POST") {
				const file = init.body instanceof FormData ? init.body.get("file") : null;
				if (!(file instanceof Blob)) {
					return new Response("no file", { status: 400 });
				}
				mkdirSync(dirname(local), { recursive: true });
				writeFileSync(local, new Uint8Array(await file.arrayBuffer()));
				this.uploads.push({ sandbox: sandbox.id, path });
				return json([{ name: path, type: "file", path }]);
			}
			return existsSync(local) ? new Response(readFileSync(local)) : new Response("not found", { status: 404 });
		}
		if (url.pathname === "/process.Process/Start") {
			if (this.breakIn === sandbox.id) {
				this.breakIn = undefined;
				return new Response("bad gateway", { status: 502 });
			}
			if (!(init.body instanceof Uint8Array)) {
				return new Response("no body", { status: 400 });
			}
			const length = new DataView(init.body.buffer, init.body.byteOffset, init.body.byteLength).getUint32(1);
			const { process: started } = JSON.parse(new TextDecoder().decode(init.body.subarray(5, 5 + length))) as {
				process: { args: string[]; cwd: string; envs: Record<string, string> };
			};
			const command = started.args.at(-1) ?? "";
			this.processes.push({ sandbox: sandbox.id, command, cwd: started.cwd, envs: started.envs });
			// Never run sudo on the machine running the tests.
			const body =
				command === SANDBOX_SETUP
					? streamOf([exited(0)])
					: await runProcess(sandbox, command, started, Number(headers.get("connect-timeout-ms")));
			return new Response(body, { headers: { "content-type": "application/connect+json" } });
		}
		return new Response("not found", { status: 404 });
	}
}

function localPath(sandbox: FakeSandbox, path: string): string {
	return path.startsWith("/home/user") ? `${sandbox.home}${path.slice("/home/user".length)}` : path;
}

function exited(exitCode: number): Uint8Array {
	return frame({ event: { end: { ...(exitCode ? { exitCode } : {}), exited: true } } });
}

function streamOf(frames: Uint8Array[]): ReadableStream<Uint8Array> {
	const bytes = Buffer.concat([...frames, frame({}, 2)]);
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + 16)));
			offset += 16;
		},
	});
}

/** Runs the command to its end or its deadline, and answers as envd's Connect stream does, in small pieces. */
async function runProcess(
	sandbox: FakeSandbox,
	command: string,
	started: { cwd: string; envs: Record<string, string> },
	timeoutMs: number,
): Promise<ReadableStream<Uint8Array>> {
	const frames: Uint8Array[] = [];
	const child = spawn("bash", ["-c", command.replaceAll("/home/user", sandbox.home)], {
		cwd: localPath(sandbox, started.cwd),
		env: {
			PATH: process.env.PATH ?? "",
			HOME: sandbox.home,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			...started.envs,
		},
	});
	frames.push(frame({ event: { start: { pid: child.pid } } }));
	child.stdout.on("data", (chunk: Buffer) => {
		frames.push(frame({ event: { data: { stdout: chunk.toString("base64") } } }));
	});
	child.stderr.on("data", (chunk: Buffer) => {
		frames.push(frame({ event: { data: { stderr: chunk.toString("base64") } } }));
	});
	const ended = await new Promise<{ timedOut: boolean; code: number | null }>((resolve) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			resolve({ timedOut: true, code: null });
		}, timeoutMs);
		child.on("error", () => {
			clearTimeout(timer);
			resolve({ timedOut: false, code: 127 });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ timedOut: false, code });
		});
	});
	if (ended.timedOut) {
		frames.push(frame({ error: { code: "deadline_exceeded", message: "context deadline exceeded" } }, 2));
	} else {
		const exitCode = ended.code ?? 1;
		frames.push(frame({ event: { end: { ...(exitCode ? { exitCode } : {}), exited: true } } }));
		frames.push(frame({}, 2));
	}
	const bytes = Buffer.concat(frames);
	let offset = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (offset >= bytes.length) {
				controller.close();
				return;
			}
			controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + 16)));
			offset += 16;
		},
	});
}

interface FakeTemplate {
	id: string;
	key: string;
	build: FakeSandbox;
	snapshotDir?: string;
	commit?: string;
}

/** Relay's broker: templates by key, one sandbox per check, one minute per check. */
class FakeBroker {
	readonly calls: { path: string; body: Record<string, unknown>; authorization: string | null }[] = [];
	readonly hosts = new Set<string>();
	readonly templates = new Map<string, FakeTemplate>();
	readonly checks = new Map<string, FakeSandbox>();
	/** An answer that replaces the fake service's, for the paths it returns one for. */
	answer?: (path: string) => Response | undefined;
	building = false;
	checkTimeoutMs = 600_000;
	private count = 0;

	constructor(
		private readonly e2b: FakeE2B,
		private readonly root: string,
	) {}

	readonly fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
		init.signal?.throwIfAborted();
		const url = new URL(input);
		this.hosts.add(url.host);
		if (url.origin !== SERVER) {
			return this.e2b.handle(url, init);
		}
		const path = url.pathname.replace(/^\/api\/sandbox/u, "");
		const body = JSON.parse(String(init.body)) as Record<string, unknown>;
		this.calls.push({ path, body, authorization: new Headers(init.headers).get("authorization") });
		const replaced = this.answer?.(path);
		if (replaced) {
			return replaced;
		}
		if (path === "/templates") {
			if (this.building) {
				return json({ state: "building" });
			}
			const key = String(body.key);
			const existing = this.templates.get(key);
			if (existing?.snapshotDir) {
				return json({ state: "ready", template: this.describe(existing) });
			}
			this.count += 1;
			const template: FakeTemplate = { id: `tpl-${this.count}`, key, build: this.e2b.create() };
			this.templates.set(key, template);
			return json({
				state: "build",
				build: { id: template.id, sandbox: sandboxJson(template.build), timeout_ms: 2_700_000 },
			});
		}
		const built = /^\/templates\/(.+)$/u.exec(path)?.[1];
		if (built) {
			const template = [...this.templates.values()].find((candidate) => candidate.id === built);
			if (!template) {
				return json({ error: "unknown_build" }, 409);
			}
			template.build.killed = true;
			if (body.state === "failed") {
				this.templates.delete(template.key);
				return json({});
			}
			template.snapshotDir = join(this.root, template.id);
			cpSync(template.build.home, template.snapshotDir, { recursive: true });
			template.commit = String(body.commit);
			return json({ template: this.describe(template) });
		}
		if (path === "/checks") {
			const template = [...this.templates.values()].find((candidate) => candidate.id === body.template);
			if (!template?.snapshotDir) {
				return json({ error: "unknown_template" }, 409);
			}
			const sandbox = this.e2b.create(template.snapshotDir);
			this.checks.set(`chk-${sandbox.id}`, sandbox);
			return json({
				check: { id: `chk-${sandbox.id}`, sandbox: sandboxJson(sandbox), timeout_ms: this.checkTimeoutMs },
				quota: QUOTA,
			});
		}
		const finished = /^\/checks\/(.+)\/finish$/u.exec(path)?.[1];
		const sandbox = finished ? this.checks.get(finished) : undefined;
		if (sandbox) {
			sandbox.killed = true;
			return json({ minutes: 1, quota: { ...QUOTA, task_minutes: 1, day_minutes: 11 } });
		}
		return json({ error: "not_found" }, 404);
	};

	private describe(template: FakeTemplate): Record<string, unknown> {
		return { id: template.id, snapshot_id: `${template.id}-snap:default`, commit: template.commit };
	}
}

function sandboxJson(sandbox: FakeSandbox): Record<string, unknown> {
	return { id: sandbox.id, domain: null, envd_version: "0.6.10", access_token: sandbox.token };
}

describe("SandboxCheckRunner (D-50, D-51)", () => {
	let root: string;
	let repo: string;
	let e2b: FakeE2B;
	let broker: FakeBroker;
	let store: QueueStore;
	let logs: string[];
	let minutes: [string, number][];
	let tasks: number;

	function git(...args: string[]): string {
		return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	}

	function commit(message: string): string {
		git("add", "-A");
		git("commit", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	}

	/** Changes, removes, adds and rewrites a binary file, so a diff has every kind of change. */
	function secondCommit(): string {
		writeFileSync(join(repo, "a.txt"), "two\n");
		rmSync(join(repo, "gone.txt"));
		mkdirSync(join(repo, "dir"));
		writeFileSync(join(repo, "dir", "new.txt"), "new\n");
		writeFileSync(join(repo, "bin.dat"), Buffer.from([0x00, 0xff, 0x10, 0x0a, 0x00, 0x7f]));
		return commit("second");
	}

	/** A gate that holds only at the second commit, in a sandbox built from the template. */
	function secondGate(): string {
		const checksum = execFileSync("cksum", { input: readFileSync(join(repo, "bin.dat")), encoding: "utf8" }).trim();
		return [
			'test "$(cat .installed)" = ready',
			'test "$(cat a.txt)" = two',
			"test ! -e gone.txt",
			"test -f dir/new.txt",
			`test "$(cksum < bin.dat)" = "${checksum}"`,
		].join(" && ");
	}

	function runner(overrides: Partial<SandboxCheckRunnerOptions> = {}): SandboxCheckRunner {
		return new SandboxCheckRunner({
			repo,
			worktreesDir: join(root, "worktrees"),
			repoKey: "repo-key",
			broker: new BrokerClient({ server: SERVER, token: SIGN_IN_TOKEN, fetch: broker.fetch }),
			secrets: [],
			fetch: broker.fetch,
			log: (line) => logs.push(line),
			onMinutes: (task, used) => minutes.push([task.id, used]),
			...overrides,
		});
	}

	async function request(gates: string[], extra: Partial<QueueCommands> = {}): Promise<CheckRequest> {
		tasks += 1;
		const { task } = await store.addTask({ title: `Check number ${tasks}`, brief: "Check it" });
		return {
			task,
			attempt: 1,
			head: git("rev-parse", "HEAD"),
			base: "main",
			commands: { initialize: [INITIALIZE], maintenance: [], gates, ...extra },
			timeoutMs: 60_000,
		};
	}

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "sandbox-checks-"));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		git("config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
		writeFileSync(join(repo, "a.txt"), "one\n");
		writeFileSync(join(repo, "gone.txt"), "bye\n");
		writeFileSync(join(repo, "bin.dat"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
		commit("first");
		e2b = new FakeE2B(join(root, "e2b"));
		broker = new FakeBroker(e2b, join(root, "snapshots"));
		store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		logs = [];
		minutes = [];
		tasks = 0;
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("builds the template once, then checks each commit in a fresh sandbox from it, sending only the diff", async () => {
		const gate = [
			'test "$(cat .installed)" = ready',
			'test "$(cat a.txt)" = one',
			"mkdir -p reports .relay/browser/results",
			`printf '%s' '${JUNIT}' > reports/junit.xml`,
			"printf png > .relay/browser/results/shot.png",
		].join(" && ");
		const firstRequest = await request([gate], { junit: { [gate]: "reports/junit.xml" } });

		const first = await runner().check(firstRequest);

		expect(first.fallback).toBeUndefined();
		expect(first).toMatchObject({
			where: "sandbox sbx-2",
			place: `a fresh sandbox (sbx-2) at commit ${firstRequest.head.slice(0, 12)}`,
			report: { passed: true },
			sandbox: {
				id: "sbx-2",
				template: "tpl-1-snap:default",
				minutes: 1,
				quota: { taskMinutes: 1, taskLimit: 60, dayMinutes: 11, dayLimit: 600 },
			},
		});
		expect(first.files.map((found) => [found.command, found.kind, found.path, text(found.content)])).toEqual([
			[gate, "junit", "reports/junit.xml", JUNIT],
			[gate, "screenshot", ".relay/browser/results/shot.png", "png"],
		]);
		expect(broker.calls.map((call) => call.path)).toEqual([
			"/templates",
			"/templates/tpl-1",
			"/checks",
			"/checks/chk-sbx-2/finish",
		]);
		expect(broker.calls[1]?.body).toEqual({ state: "ready", commit: firstRequest.head });
		expect(broker.calls[2]?.body).toEqual({ repo: "repo-key", task: firstRequest.task.id, template: "tpl-1" });
		expect(e2b.uploads).toEqual([{ sandbox: "sbx-1", path: "/home/user/relay-tree.tar.gz" }]);

		secondCommit();
		const secondRequest = await request([secondGate()]);
		const second = await runner().check(secondRequest);

		expect(second.fallback).toBeUndefined();
		expect(second).toMatchObject({ where: "sandbox sbx-3", report: { passed: true }, files: [] });
		expect(broker.calls.slice(4).map((call) => call.path)).toEqual([
			"/templates",
			"/checks",
			"/checks/chk-sbx-3/finish",
		]);
		expect(e2b.uploads.slice(1)).toEqual([{ sandbox: "sbx-3", path: "/home/user/relay.patch" }]);
		expect(e2b.processes.filter((call) => call.command === INITIALIZE).map((call) => call.sandbox)).toEqual([
			"sbx-1",
		]);
		expect([...e2b.sandboxes.values()].map((sandbox) => [sandbox.id, sandbox.killed])).toEqual([
			["sbx-1", true],
			["sbx-2", true],
			["sbx-3", true],
		]);
		expect(minutes).toEqual([
			[firstRequest.task.id, 1],
			[secondRequest.task.id, 1],
		]);

		// Relay's sign-in goes only to Relay, each sandbox gets only its own token, and no environment is sent.
		expect(new Set(broker.calls.map((call) => call.authorization))).toEqual(new Set([`Bearer ${SIGN_IN_TOKEN}`]));
		expect([...broker.hosts].every((host) => host === "relay.test" || /^49983-sbx-\d+\.e2b\.app$/u.test(host))).toBe(
			true,
		);
		expect(e2b.tokensSeen).toEqual(new Set(["envd-token-1", "envd-token-2", "envd-token-3"]));
		expect(e2b.processes.flatMap((call) => Object.keys(call.envs)).every((name) => name === "RELAY_JUNIT")).toBe(
			true,
		);
		// Every sandbox is readied for browsers before anything else runs in it.
		for (const id of ["sbx-1", "sbx-2", "sbx-3"]) {
			expect(e2b.processes.find((call) => call.sandbox === id)?.command).toBe(SANDBOX_SETUP);
		}
	});

	it("sends the whole tree when this repository does not have the template's commit", async () => {
		await runner().check(await request(["true"]));
		const [template] = broker.templates.values();
		if (template) {
			template.commit = "0".repeat(40);
		}
		secondCommit();

		const result = await runner().check(await request([secondGate()]));

		expect(result.fallback).toBeUndefined();
		expect(result.report.passed).toBe(true);
		expect(e2b.uploads.slice(1)).toEqual([{ sandbox: "sbx-3", path: "/home/user/relay-tree.tar.gz" }]);
	});

	it("sends the whole tree when the diff does not apply to the template", async () => {
		await runner().check(await request(["true"]));
		const [template] = broker.templates.values();
		writeFileSync(join(template?.snapshotDir ?? "", "repo", "a.txt"), "changed by initialize\n");
		secondCommit();

		const result = await runner().check(await request([secondGate()]));

		expect(result.report.passed).toBe(true);
		expect(e2b.uploads.slice(1).map((upload) => upload.path)).toEqual([
			"/home/user/relay.patch",
			"/home/user/relay-tree.tar.gz",
		]);
		expect(logs.some((line) => line.includes("did not apply; sending the whole tree"))).toBe(true);
	});

	it("builds a new template when a lockfile changes", async () => {
		await runner().check(await request(["true"]));
		writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
		commit("lockfile");

		const result = await runner().check(await request(["true"]));

		expect(result.where).toBe("sandbox sbx-4");
		expect(broker.calls.map((call) => call.path).slice(4, 6)).toEqual(["/templates", "/templates/tpl-2"]);
		expect(e2b.processes.filter((call) => call.command === INITIALIZE).map((call) => call.sandbox)).toEqual([
			"sbx-1",
			"sbx-3",
		]);
	});

	it("hands back a gate that fails in the sandbox as a failure, not a fallback", async () => {
		const result = await runner().check(await request(["echo boom; exit 3", "touch never"]));

		expect(result.fallback).toBeUndefined();
		expect(result.where).toBe("sandbox sbx-2");
		expect(result.report.passed).toBe(false);
		expect(result.report.runs.map((run) => [run.command, run.exitCode, run.output.trim()])).toEqual([
			["echo boom; exit 3", 3, "boom"],
		]);
		expect(e2b.processes.some((call) => call.command === "touch never")).toBe(false);
		expect(broker.calls.at(-1)?.path).toBe("/checks/chk-sbx-2/finish");
	});

	it("stops at a failing maintenance step in the sandbox and runs no gate", async () => {
		const result = await runner().check(await request(["touch never"], { maintenance: ["exit 5"] }));

		expect(result.failedStage).toBe("maintenance");
		expect(result.report.runs.map((run) => run.exitCode)).toEqual([5]);
		expect(e2b.processes.some((call) => call.command === "touch never")).toBe(false);
	});

	it("times a command out at the sandbox's own limit", async () => {
		broker.checkTimeoutMs = 300;

		const result = await runner().check(await request(["sleep 5"]));

		expect(result.fallback).toBeUndefined();
		expect(result.report.passed).toBe(false);
		expect(result.report.runs[0]).toMatchObject({ command: "sleep 5", exitCode: null, timedOut: true });
	});

	it.each([
		{
			when: "the sign-in has expired",
			path: "/templates",
			answer: () => json({ error: "invalid_token" }, 401),
			reason: "the Relay sign-in is no longer valid; sign in again with /account login",
			quotaExhausted: false,
		},
		{
			when: "the server has no sandbox service",
			path: "/templates",
			answer: () => json({ error: "not_found" }, 404),
			reason: "this Relay server has no sandbox service",
			quotaExhausted: false,
		},
		{
			when: "the service is not set up",
			path: "/templates",
			answer: () => json({ error: "not_configured" }, 503),
			reason: "the sandbox service is not set up yet",
			quotaExhausted: false,
		},
		{
			when: "the service fails",
			path: "/checks",
			answer: () => new Response("", { status: 500 }),
			reason: "the sandbox service failed with HTTP 500",
			quotaExhausted: false,
		},
		{
			when: "the sandbox minutes are used up",
			path: "/checks",
			answer: () => json({ error: "quota_exhausted", quota: { ...QUOTA, day_minutes: 600 } }, 429),
			reason: "the account's sandbox minutes are used up",
			quotaExhausted: true,
		},
	])("checks on this machine when $when", async ({ path, answer, reason, quotaExhausted }) => {
		broker.answer = (asked) => (asked === path ? answer() : undefined);

		const result = await runner().check(await request(["test -f a.txt && pwd | grep -q worktrees/t0001.verify$"]));

		expect(result).toMatchObject({ where: LOCAL_CHECKS, fallback: reason, report: { passed: true } });
		expect(result.quotaExhausted === true).toBe(quotaExhausted);
		expect(result.sandbox).toBeUndefined();
		expect(minutes).toEqual([]);
		expect(logs).toContain(`t0001 checks run locally: ${reason}`);
	});

	it("checks on this machine when the service cannot be reached, or another run is building the template", async () => {
		broker.answer = () => {
			throw new TypeError("fetch failed");
		};
		const unreachable = await runner().check(await request(["true"]));
		broker.answer = undefined;
		broker.building = true;
		const building = await runner().check(await request(["true"]));

		expect(unreachable.fallback).toBe("the sandbox service could not be reached: fetch failed");
		expect(building.fallback).toBe("the repository's sandbox template is still being built by another run");
		expect(building.where).toBe(LOCAL_CHECKS);
	});

	it("never asks for a sandbox when the blueprint names secrets or the run passes environment", async () => {
		const secret = await runner({ secrets: ["STRIPE_KEY", "DB_URL"] }).check(await request(["true"]));
		const withEnv = await runner().check({ ...(await request(["true"])), env: { DEPLOY_TOKEN: "value-1" } });

		expect(secret.fallback).toBe(
			"the blueprint names secrets (STRIPE_KEY, DB_URL), and secret values are never sent to a sandbox",
		);
		expect(withEnv.fallback).toBe(
			"the run gives its commands extra environment (DEPLOY_TOKEN), and environment values are never sent to a sandbox",
		);
		expect(withEnv.where).toBe(LOCAL_CHECKS);
		expect(broker.calls).toEqual([]);
		expect(e2b.sandboxes.size).toBe(0);
	});

	it("checks on this machine, with the services up, when the test gates need the blueprint's services", async () => {
		// A stand-in for Docker: no test runs `docker` or starts a container (REPO-08).
		const docker: DockerRunner & { commands: string[] } = {
			commands: [],
			async run(command: string, _cwd: string, _options: CommandOptions): Promise<GateRun> {
				this.commands.push(command);
				const output = command.includes(" ps ")
					? '{"Service":"postgres","State":"running","Health":"healthy"}'
					: "";
				return { command, exitCode: 0, timedOut: false, durationMs: 1, output };
			},
			runSync(command: string) {
				this.commands.push(command);
			},
			watch: () => () => undefined,
		};
		const postgres = { name: "postgres", start: "docker compose up -d postgres" };

		const result = await runner({ docker }).check(
			await request(['test -n "$COMPOSE_PROJECT_NAME"'], {
				tests: ['test -n "$COMPOSE_PROJECT_NAME"'],
				services: [postgres],
			}),
		);

		expect(result.fallback).toBe(
			"the test commands need the blueprint's services (postgres), which start with Docker on this machine",
		);
		expect(result).toMatchObject({ where: LOCAL_CHECKS, report: { passed: true } });
		expect(docker.commands).toEqual([
			"docker compose up -d postgres",
			"docker compose ps --all --format json",
			"docker compose down --volumes --remove-orphans",
		]);
		expect(broker.calls).toEqual([]);
		expect(e2b.sandboxes.size).toBe(0);
	});

	it("gives up a template whose build fails, and checks on this machine", async () => {
		const result = await runner().check(await request(["true"], { initialize: ["echo nope; exit 9"] }));

		expect(broker.calls.map((call) => call.path)).toEqual(["/templates", "/templates/tpl-1"]);
		expect(broker.calls[1]?.body).toEqual({
			state: "failed",
			reason: "`echo nope; exit 9` failed while building the template: exited 9\nnope",
		});
		expect(result).toMatchObject({
			where: LOCAL_CHECKS,
			fallback: "`echo nope; exit 9` failed while building the template: exited 9\nnope",
			failedStage: "initialize",
		});
		expect(e2b.sandboxes.get("sbx-1")?.killed).toBe(true);
		expect(broker.templates.size).toBe(0);
	});

	it("closes the sandbox and checks on this machine when the sandbox breaks during a check", async () => {
		await runner().check(await request(["true"]));
		e2b.breakIn = "sbx-3";

		const result = await runner().check(await request(["true"]));

		expect(result.fallback).toBe("the sandbox check failed: starting a command failed with HTTP 502");
		expect(result.where).toBe(LOCAL_CHECKS);
		expect(broker.calls.at(-1)?.path).toBe("/checks/chk-sbx-3/finish");
		expect(e2b.sandboxes.get("sbx-3")?.killed).toBe(true);
		expect(minutes.map(([, used]) => used)).toEqual([1, 1]);
	});

	it("builds the template in the background once, and checks on this machine until it is ready (REPO-10)", async () => {
		// The stand-in builder is held at its last step, the snapshot, until the test lets it go.
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let reached: () => void = () => {};
		const atSnapshot = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
			if (new URL(input).pathname.startsWith("/api/sandbox/templates/")) {
				reached();
				await held;
			}
			return broker.fetch(input, init);
		};
		const background = runner({
			broker: new BrokerClient({ server: SERVER, token: SIGN_IN_TOKEN, fetch }),
			fetch,
		});
		const first = await request(["test -f .installed"]);
		const template = { head: first.head, commands: first.commands, timeoutMs: 60_000 };

		const building = background.buildInBackground(template);
		// Asked again, as a second worker or a second call would: the same build, never another.
		expect(background.buildInBackground(template)).toBe(building);
		await atSnapshot;

		const meanwhile = await background.check(first);

		expect(meanwhile).toMatchObject({
			where: LOCAL_CHECKS,
			fallback: BUILDING_IN_BACKGROUND,
			report: { passed: true },
		});
		expect(meanwhile.sandbox).toBeUndefined();
		// The check did not ask the broker for anything: the build is this run's own.
		expect(broker.calls.map((call) => call.path)).toEqual(["/templates"]);
		expect(logs).toContain(
			"building this repository's sandbox image in the background; checks run on this machine until it is ready",
		);
		expect(logs).toContain(`${first.task.id} checks run locally: ${BUILDING_IN_BACKGROUND}`);

		release();
		const outcome = await building;
		expect(outcome).toMatchObject({ state: "ready", built: true, template: { id: "tpl-1" } });

		const after = await background.check(await request(["test -f .installed"]));
		expect(after.fallback).toBeUndefined();
		expect(after).toMatchObject({ where: "sandbox sbx-2", report: { passed: true } });
		expect(broker.calls.map((call) => call.path)).toEqual([
			"/templates",
			"/templates/tpl-1",
			"/templates",
			"/checks",
			"/checks/chk-sbx-2/finish",
		]);
		expect(broker.templates.size).toBe(1);
		// Started once: a later ask gets the finished build back, and nothing new is built.
		expect(await background.buildInBackground(template)).toBe(outcome);
		expect(broker.calls.filter((call) => call.path === "/templates")).toHaveLength(2);
	});

	it("finds a ready template without building, and a failed background build leaves checks as they were", async () => {
		await runner().check(await request(["true"]));
		const ready = runner();
		const base = await request(["true"]);

		expect(
			await ready.buildInBackground({ head: base.head, commands: base.commands, timeoutMs: 60_000 }),
		).toMatchObject({ state: "ready", built: false });
		expect(logs.some((line) => line.includes("in the background"))).toBe(false);

		const failing = runner();
		const broken = await request(["true"], { initialize: ["echo nope; exit 9"] });
		const outcome = await failing.buildInBackground({
			head: broken.head,
			commands: broken.commands,
			timeoutMs: 60_000,
		});
		expect(outcome).toMatchObject({ state: "failed", reason: expect.stringContaining("exit 9") });
		// Once it is over, a check takes the path it always had, which tries the build again.
		const after = await failing.check(broken);
		expect(after.fallback).toContain("failed while building the template");
		expect(after.fallback).not.toBe(BUILDING_IN_BACKGROUND);

		// A blueprint that names secrets keeps every check here, so nothing is built for it.
		const calls = broker.calls.length;
		const withSecrets = runner({ secrets: ["DATABASE_URL"] });
		expect(
			await withSecrets.buildInBackground({ head: base.head, commands: base.commands, timeoutMs: 60_000 }),
		).toEqual({
			state: "failed",
			reason: "the blueprint names secrets (DATABASE_URL), and secret values are never sent to a sandbox",
		});
		expect(broker.calls).toHaveLength(calls);
	});

	it("stops, rather than checking on this machine, when the run is stopped", async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(runner().check({ ...(await request(["true"])), signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(existsSync(join(root, "worktrees"))).toBe(false);
	});
});
