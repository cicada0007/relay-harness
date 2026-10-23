import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type BlueprintService,
	composeStartCommand,
	listedServicesLine,
	parseBlueprint,
	parseBlueprintWithWarnings,
	renderBlueprint,
} from "../src/blueprint.js";
import { detectBlueprint } from "../src/blueprint-detect.js";
import { LocalCheckRunner } from "../src/checks.js";
import type { CommandOptions, GateRun } from "../src/gates.js";
import {
	bringDownLiveServices,
	DockerCheck,
	type DockerRunner,
	downCommands,
	parseComposePs,
	readiness,
	ServiceSession,
	watchProcess,
	withServices,
} from "../src/services.js";
import { formatDeferred } from "../src/setup.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

/**
 * A stand-in for Docker: it answers each command as `answer` says, records it, and starts nothing. No test here runs
 * `docker`, and none starts a container.
 */
class FakeDocker implements DockerRunner {
	readonly calls: Array<{ command: string; cwd: string; env?: Record<string, string>; signal: boolean; sync?: true }> =
		[];

	constructor(
		private readonly answer: (command: string) => Partial<GateRun> | Promise<Partial<GateRun>> = () => ({}),
		/** Also written here, one line each, to put them in order with the commands a test runs. */
		private readonly orderFile?: string,
	) {}

	async run(command: string, cwd: string, options: CommandOptions): Promise<GateRun> {
		this.calls.push({
			command,
			cwd,
			...(options.env ? { env: options.env } : {}),
			signal: options.signal !== undefined,
		});
		if (this.orderFile) appendFileSync(this.orderFile, `docker: ${command}\n`);
		const answered = await this.answer(command);
		return { command, exitCode: 0, timedOut: false, durationMs: 5, output: "", ...answered };
	}

	runSync(command: string, cwd: string, options: { timeoutMs: number; env?: Record<string, string> }): void {
		this.calls.push({ command, cwd, ...(options.env ? { env: options.env } : {}), signal: false, sync: true });
	}

	/** The watches asked for, and whether each was ended. It never runs anything: a real one would outlive the test. */
	readonly watches: Array<{ commands: readonly string[]; env: Record<string, string>; ended: boolean }> = [];

	watch(commands: readonly string[], _cwd: string, env: Record<string, string>): () => void {
		const watch = { commands, env, ended: false };
		this.watches.push(watch);
		return () => {
			watch.ended = true;
		};
	}

	commands(): string[] {
		return this.calls.map((call) => call.command);
	}
}

/** Compose's answer for containers that are up and healthy. */
const HEALTHY = (...services: string[]) =>
	services.map((service) => JSON.stringify({ Service: service, State: "running", Health: "healthy" })).join("\n");

/** Docker that answers, and whose containers report healthy at once. */
function healthyDocker(orderFile?: string, services: string[] = ["postgres"]): FakeDocker {
	return new FakeDocker((command) => (command.includes(" ps ") ? { output: HEALTHY(...services) } : {}), orderFile);
}

const POSTGRES: BlueprintService = { name: "postgres", start: "docker compose -f compose.yaml up -d postgres" };
const REDIS: BlueprintService = { name: "redis", start: "docker compose -f compose.test.yaml up -d redis" };
const FAST = { pollMs: 5, settleMs: 0, readyTimeoutMs: 200 };

describe("the services field, in both its forms (REPO-08)", () => {
	it("lists an older file's entries and starts none of them: upgrading starts nobody's containers", () => {
		const parsed = parseBlueprintWithWarnings(
			[
				"test: npm test",
				"services:",
				"  - postgres",
				"  - redis (compose.test.yaml)",
				"  - docker compose up -d search",
				"  - docker compose -p dev up -d mailhog",
				"  - postgres on port 5432",
				"  - name: cache",
			].join("\n"),
		);

		expect(parsed.blueprint.services).toEqual([]);
		expect(parsed.blueprint.listedServices).toEqual([
			"postgres",
			"redis (compose.test.yaml)",
			"docker compose up -d search",
			"docker compose -p dev up -d mailhog",
			"postgres on port 5432",
			"cache",
		]);
		// Nothing is refused or passed over: each is listed, as the field always was.
		expect(parsed.warnings).toEqual([]);
		expect(parsed.blueprint.test).toEqual(["npm test"]);
		expect(listedServicesLine(parsed.blueprint)).toBe(
			"services are listed but not started; write them as `{name, start}` (or run setup again) to have relay start them before tests (postgres, redis (compose.test.yaml), docker compose up -d search, docker compose -p dev up -d mailhog, postgres on port 5432, cache)",
		);
		expect(parseBlueprint("services: postgres").listedServices).toEqual(["postgres"]);
		expect(parseBlueprint("services:\n  - name: db; rm -rf ~\n").listedServices).toEqual(["db; rm -rf ~"]);
		expect(listedServicesLine(parseBlueprint("services: []"))).toBeUndefined();
		expect(parseBlueprint("services: []").listedServices).toBeUndefined();
	});

	it("starts only an explicit entry: a mapping with a start command, compose's or a person's with its stop", () => {
		const parsed = parseBlueprintWithWarnings(
			[
				"services:",
				"  - name: postgres",
				"    start: docker compose -f compose.yaml up -d --wait postgres",
				"  - start: docker compose up -d search",
				"  - name: mailer",
				"    start: ./scripts/mailer start",
				"    stop: ./scripts/mailer stop",
			].join("\n"),
		);

		expect(parsed.blueprint.services).toEqual([
			{ name: "postgres", start: "docker compose -f compose.yaml up -d --wait postgres" },
			// Named from its command when the entry gives no name.
			{ name: "search", start: "docker compose up -d search" },
			{ name: "mailer", start: "./scripts/mailer start", stop: "./scripts/mailer stop" },
		]);
		expect(parsed.blueprint.listedServices).toBeUndefined();
		expect(parsed.warnings).toEqual([]);
	});

	it("writes each service with its start command, keeps a listed one as written, and reads both back the same", () => {
		const services = [POSTGRES, { name: "mailer", start: "./scripts/mailer start", stop: "./scripts/mailer stop" }];
		const text = renderBlueprint({
			...parseBlueprint("test: npm test"),
			services,
			listedServices: ["redis (compose.yaml)"],
		});

		expect(text).toContain(
			"services:\n  - name: postgres\n    start: docker compose -f compose.yaml up -d postgres\n  - name: mailer\n",
		);
		expect(text).toContain("  - redis (compose.yaml)\n");
		expect(text).toContain(
			"# services start before the test commands, in a compose project relay names itself, and come down after.",
		);
		expect(parseBlueprint(text).services).toEqual(services);
		expect(parseBlueprint(text).listedServices).toEqual(["redis (compose.yaml)"]);
	});

	it("still refuses a misspelling, and an explicit start relay could not bring down", () => {
		expect(() => parseBlueprint("services:\n  - name: postgres\n    strat: docker compose up -d postgres\n")).toThrow(
			'"services.strat" is not a field, and looks like a misspelling of "services.start"',
		);
		expect(() => parseBlueprint("servces: [postgres]\n")).toThrow('looks like a misspelling of "services"');
		expect(() => parseBlueprint("services:\n  - name: mailer\n    start: ./scripts/mailer start\n")).toThrow(
			'a start command that is not `docker compose ... up` needs a "stop" command',
		);
		// Relay names the project, so what it starts is its own; a start that names one could reach the developer's.
		expect(() => parseBlueprint("services:\n  - start: docker compose -p dev up -d postgres\n")).toThrow(
			"leave out -p and COMPOSE_PROJECT_NAME",
		);
		expect(() =>
			parseBlueprint("services:\n  - name: db\n    start: COMPOSE_PROJECT_NAME=dev docker compose up -d db\n"),
		).toThrow("leave out -p and COMPOSE_PROJECT_NAME");
		expect(() =>
			parseBlueprint("services:\n  - name: db\n    start: |\n      docker compose up -d db\n      true\n"),
		).toThrow('"start" must be one line of shell');
		expect(() => parseBlueprint("services:\n  - stop: ./scripts/mailer stop\n")).toThrow(
			'"services" entry 1 needs a "name" and a "start" command',
		);
		expect(() => parseBlueprint("services:\n  postgres:\n    image: postgres\n")).toThrow(
			'"services" must be a list of mappings with "name" and "start", or of service names',
		);
	});

	it("passes over a field of an entry it does not know, with the warning", () => {
		const parsed = parseBlueprintWithWarnings(
			"test: npm test\nservices:\n  - name: redis\n    start: docker compose up -d redis\n    healthcheck: redis-cli ping\n",
		);

		expect(parsed.blueprint.services).toEqual([{ name: "redis", start: "docker compose up -d redis" }]);
		expect(parsed.warnings).toEqual([
			'.relay/blueprint.yaml: ignored the unknown field "services.healthcheck". A newer relay may have written it; if not, check its spelling.',
		]);
	});

	it("brings down each compose file's services with that file, and runs each hand-written stop", () => {
		expect(
			downCommands([
				POSTGRES,
				{ name: "db2", start: "docker compose -f compose.yaml up -d db2" },
				REDIS,
				{ name: "mailer", start: "./mailer start", stop: "./mailer stop" },
			]),
		).toEqual([
			"./mailer stop",
			"docker compose -f compose.test.yaml down --volumes --remove-orphans",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
		expect(composeStartCommand("postgres")).toBe("docker compose up -d postgres");
	});
});

describe("reading compose's answer", () => {
	it("reads the JSON array of older Compose and the lines of newer, past its warnings", () => {
		expect(parseComposePs('[{"Service":"db","State":"running","Health":"starting"}]')).toEqual([
			{ service: "db", state: "running", health: "starting" },
		]);
		expect(
			parseComposePs(
				'WARN[0000] The "PGPASS" variable is not set.\n{"Service":"db","State":"running","Health":"healthy"}\n{"Service":"migrate","State":"exited","Health":"","ExitCode":0}\n',
			),
		).toEqual([
			{ service: "db", state: "running", health: "healthy" },
			{ service: "migrate", state: "exited", health: "", exitCode: 0 },
		]);
		expect(parseComposePs("")).toEqual([]);
		expect(parseComposePs("{not json")).toBeUndefined();
	});

	it("is ready once nothing is starting, and fails on a container that is unhealthy or crashed", () => {
		expect(readiness([{ service: "db", state: "running", health: "starting" }])).toEqual({
			state: "waiting",
			on: ["db"],
		});
		expect(
			readiness([
				{ service: "db", state: "running", health: "healthy" },
				{ service: "migrate", state: "exited", health: "", exitCode: 0 },
			]),
		).toEqual({ state: "ready", healthchecks: true });
		expect(readiness([{ service: "cache", state: "running", health: "" }])).toEqual({
			state: "ready",
			healthchecks: false,
		});
		expect(readiness([{ service: "db", state: "running", health: "unhealthy" }])).toEqual({
			state: "failed",
			reason: "db unhealthy",
		});
		expect(readiness([{ service: "db", state: "exited", health: "", exitCode: 1 }])).toEqual({
			state: "failed",
			reason: "db exited 1",
		});
	});
});

describe("ServiceSession (REPO-08)", () => {
	let root: string;

	beforeEach(() => {
		root = scratch("services-session-");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("starts each service in its own compose project, waits until compose says healthy, and brings it down after", async () => {
		let polls = 0;
		const docker = new FakeDocker((command) => {
			if (!command.includes(" ps ")) return {};
			polls++;
			return {
				output: polls < 3 ? '[{"Service":"postgres","State":"running","Health":"starting"}]' : HEALTHY("postgres"),
			};
		});
		const lines: string[] = [];
		const session = new ServiceSession({
			services: [POSTGRES],
			cwd: root,
			runner: docker,
			env: { EXTRA: "1" },
			log: (line) => lines.push(line),
			timing: FAST,
		});

		const up = await session.start();
		await session.stop();

		expect(up).toMatchObject({ ok: true, up: ["postgres"] });
		expect(session.project).toMatch(/^relay-[0-9a-f]{8}$/u);
		expect(session.env).toEqual({ EXTRA: "1", COMPOSE_PROJECT_NAME: session.project });
		expect(docker.commands()).toEqual([
			"docker compose -f compose.yaml up -d postgres",
			"docker compose -f compose.yaml ps --all --format json",
			"docker compose -f compose.yaml ps --all --format json",
			"docker compose -f compose.yaml ps --all --format json",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
		// Every command, the down included, runs in relay's own project.
		expect(docker.calls.every((call) => call.env?.COMPOSE_PROJECT_NAME === session.project)).toBe(true);
		expect(lines.map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""))).toEqual([
			"✓ services     docker compose -f compose.yaml up -d postgres   up",
			"✓ services     postgres   ready (healthy)",
			expect.stringMatching(/^brought the services down: postgres \(\d+\.\d s\)$/u),
		]);
	});

	it("brings down what started when a later service does not start, and says what did not", async () => {
		const docker = new FakeDocker((command) =>
			command.includes("up -d redis") ? { exitCode: 1, output: "Error: port 6379 is already allocated\n" } : {},
		);
		const session = new ServiceSession({ services: [POSTGRES, REDIS], cwd: root, runner: docker, timing: FAST });

		const up = await session.start();
		await session.stop();

		expect(up.ok).toBe(false);
		expect(up.failure).toBe("redis did not start: exit 1 (Error: port 6379 is already allocated)");
		expect(up.runs.at(-1)?.command).toBe(REDIS.start);
		expect(docker.commands().slice(-2)).toEqual([
			"docker compose -f compose.test.yaml down --volumes --remove-orphans",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
	});

	it("fails a service that turns unhealthy, and one still starting when the wait runs out", async () => {
		const unhealthy = new FakeDocker((command) =>
			command.includes(" ps ") ? { output: '{"Service":"postgres","State":"running","Health":"unhealthy"}' } : {},
		);
		const first = new ServiceSession({ services: [POSTGRES], cwd: root, runner: unhealthy, timing: FAST });
		const sick = await first.start();
		await first.stop();
		expect(sick).toMatchObject({ ok: false, failure: "postgres did not get ready: postgres unhealthy" });
		expect(unhealthy.commands().at(-1)).toContain("down --volumes --remove-orphans");

		const slow = new FakeDocker((command) =>
			command.includes(" ps ") ? { output: '{"Service":"postgres","State":"running","Health":"starting"}' } : {},
		);
		const second = new ServiceSession({ services: [POSTGRES], cwd: root, runner: slow, timing: FAST });
		const late = await second.start();
		await second.stop();
		expect(late.ok).toBe(false);
		expect(late.failure).toMatch(/^postgres did not get ready: postgres still starting after 0\.2 s$/u);
		expect(slow.commands().at(-1)).toContain("down --volumes --remove-orphans");
	});

	it("waits a moment for a command a person wrote, and runs its stop after", async () => {
		const docker = new FakeDocker();
		const mailer = { name: "mailer", start: "./mailer start", stop: "./mailer stop" };
		const session = new ServiceSession({ services: [mailer], cwd: root, runner: docker, timing: FAST });

		expect((await session.start()).ok).toBe(true);
		await session.stop();
		await session.stop();

		// No compose project to ask about, and the stop runs once however often `stop` is called.
		expect(docker.commands()).toEqual(["./mailer start", "./mailer stop"]);
	});

	it("brings its services down when stopped halfway, without listening to the stop itself", async () => {
		const controller = new AbortController();
		const docker = new FakeDocker((command) => {
			if (command.includes("up -d redis")) controller.abort();
			return {};
		});
		const session = new ServiceSession({
			services: [POSTGRES, REDIS],
			cwd: root,
			runner: docker,
			signal: controller.signal,
			timing: FAST,
		});

		await expect(session.start()).rejects.toThrow();
		await session.stop();

		// The start stopped halfway may have made containers, so its file is brought down as well as the first's.
		const downs = docker.calls.filter((call) => call.command.includes(" down "));
		expect(downs.map((call) => call.command)).toEqual([
			"docker compose -f compose.test.yaml down --volumes --remove-orphans",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
		expect(downs.every((call) => !call.signal)).toBe(true);
	});

	it("leaves a watcher for every service before starting any, and ends it once they are down", async () => {
		const docker = new FakeDocker((command) => {
			// Asked for before the first start, so a process killed during a start still has its containers removed.
			expect(docker.watches).toHaveLength(1);
			return command.includes(" ps ") ? { output: HEALTHY("postgres", "redis") } : {};
		});
		const session = new ServiceSession({ services: [POSTGRES, REDIS], cwd: root, runner: docker, timing: FAST });

		await session.start();
		expect(docker.watches).toEqual([
			{
				commands: [
					"docker compose -f compose.test.yaml down --volumes --remove-orphans",
					"docker compose -f compose.yaml down --volumes --remove-orphans",
				],
				env: { COMPOSE_PROJECT_NAME: session.project },
				ended: false,
			},
		]);
		await session.stop();

		expect(docker.watches[0]?.ended).toBe(true);
	});

	it("brings every session's services down, blocking, as the process exits", async () => {
		const docker = healthyDocker();
		const session = new ServiceSession({ services: [POSTGRES], cwd: root, runner: docker, timing: FAST });
		await session.start();

		// What `process.on("exit")` calls: a second Ctrl+C forces the exit with services up.
		bringDownLiveServices();
		await session.stop();

		expect(docker.calls.at(-1)).toMatchObject({
			command: "docker compose -f compose.yaml down --volumes --remove-orphans",
			sync: true,
			env: { COMPOSE_PROJECT_NAME: session.project },
		});
		expect(docker.calls.filter((call) => call.command.includes(" down "))).toHaveLength(1);
		expect(docker.watches[0]?.ended).toBe(true);
	});

	it("lets one set of services up at a time in a process, since they would share host ports", async () => {
		const order: string[] = [];
		const docker = new FakeDocker((command) => {
			order.push(command);
			return command.includes(" ps ") ? { output: HEALTHY("postgres") } : {};
		});
		const first = new ServiceSession({ services: [POSTGRES], cwd: root, runner: docker, timing: FAST });
		const second = new ServiceSession({ services: [POSTGRES], cwd: root, runner: docker, timing: FAST });

		await first.start();
		const waiting = second.start();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(order.filter((command) => command.includes(" up "))).toHaveLength(1);
		await first.stop();
		await waiting;
		await second.stop();

		expect(order.map((command) => command.replace("docker compose -f compose.yaml ", ""))).toEqual([
			"up -d postgres",
			"ps --all --format json",
			"down --volumes --remove-orphans",
			"up -d postgres",
			"ps --all --format json",
			"down --volumes --remove-orphans",
		]);
	});
});

describe("the watcher left for a process killed outright (REPO-08)", () => {
	let root: string;

	beforeEach(() => {
		root = scratch("services-watch-");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** Waits up to `ms` for `path` to appear. */
	async function appears(path: string, ms: number): Promise<boolean> {
		for (const until = Date.now() + ms; Date.now() < until; ) {
			if (existsSync(path)) return true;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		return existsSync(path);
	}

	// Its commands here only touch a file: the test proves the watch, and runs no Docker.
	it("runs its commands once the process it watches is killed, and not while it lives", async () => {
		const watched = spawn("sleep", ["30"], { stdio: "ignore" });
		const marker = join(root, "brought-down");
		watchProcess(watched.pid ?? 0, [`touch ${marker}`], root, { COMPOSE_PROJECT_NAME: "relay-test" });

		expect(await appears(marker, 1500)).toBe(false);
		watched.kill("SIGKILL");

		expect(await appears(marker, 5000)).toBe(true);
	});

	it("runs nothing once it is ended, however the process goes after", async () => {
		const watched = spawn("sleep", ["30"], { stdio: "ignore" });
		const marker = join(root, "brought-down");
		const end = watchProcess(watched.pid ?? 0, [`touch ${marker}`], root, {});

		end();
		watched.kill("SIGKILL");

		expect(await appears(marker, 2500)).toBe(false);
	});
});

describe("withServices (REPO-08)", () => {
	it("without Docker, runs nothing, says so once, and says why", async () => {
		const docker = new FakeDocker((command) => (command === "docker compose version" ? { exitCode: 127 } : {}));
		const check = new DockerCheck(docker, "/");
		const lines: string[] = [];
		let ran = false;
		const input = {
			services: [POSTGRES],
			cwd: "/",
			docker: check,
			commands: ["npm test"],
			log: (line: string) => lines.push(line),
		};

		const first = await withServices(input, async () => {
			ran = true;
		});
		const second = await withServices(input, async () => {
			ran = true;
		});

		expect(ran).toBe(false);
		expect(first).toEqual({
			ran: false,
			reason: "Docker is not available here (`docker compose version` did not answer)",
			outcome: {
				docker: false,
				up: [],
				reason: "Docker is not available here (`docker compose version` did not answer)",
			},
		});
		expect(second.ran).toBe(false);
		expect(docker.commands()).toEqual(["docker compose version"]);
		expect(lines).toEqual([
			"Docker is not available here (`docker compose version` did not answer), so postgres is not started, and the test command that needs it is not verified here: `npm test`",
		]);
	});

	it("brings the services down when the work throws", async () => {
		const docker = healthyDocker();

		await expect(
			withServices(
				{ services: [POSTGRES], cwd: "/", docker: new DockerCheck(docker, "/"), commands: ["npm test"] },
				() => Promise.reject(new Error("stopped")),
			),
		).rejects.toThrow("stopped");

		expect(docker.commands().at(-1)).toBe("docker compose -f compose.yaml down --volumes --remove-orphans");
	});
});

/** A repository whose Makefile installs, tests, lints and builds, and which declares postgres in compose.yaml. */
function composeRepo(root: string, test: string): string {
	const repo = join(root, "repo");
	initRepo(repo);
	writeFileSync(
		join(repo, "Makefile"),
		["install:", "\ttrue", "", "test:", `\t${test}`, "", "lint:", "\ttrue", "", "build:", "\ttrue", ""].join("\n"),
	);
	writeFileSync(join(repo, "compose.yaml"), "services:\n  postgres:\n    image: postgres:16\n");
	git(repo, "add", "Makefile", "compose.yaml");
	git(repo, "commit", "-q", "-m", "services");
	return repo;
}

describe("setup with services (REPO-08)", () => {
	let root: string;

	beforeEach(() => {
		root = scratch("services-setup-");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("starts the services in the clean checkout before the test command, and brings them down after it", async () => {
		const order = join(root, "order.log");
		const repo = composeRepo(root, `echo "test in $$COMPOSE_PROJECT_NAME" >> ${order}`);
		const docker = healthyDocker(order);
		const lines: string[] = [];

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			docker: new DockerCheck(docker, repo),
			log: (line) => lines.push(line),
		});

		const project = docker.calls.find((call) => call.command.includes(" up "))?.env?.COMPOSE_PROJECT_NAME;
		expect(readFileSync(order, "utf8").trim().split("\n")).toEqual([
			"docker: docker compose version",
			"docker: docker compose -f compose.yaml up -d postgres",
			"docker: docker compose -f compose.yaml ps --all --format json",
			`test in ${project}`,
			"docker: docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
		// Compose ran in the checkout the tests ran in, which is gone now.
		expect(docker.calls[1]?.cwd).toContain(join(root, "scratch", "detect-"));
		expect(detected.blueprint.test).toEqual(["make test"]);
		expect(detected.blueprint.services).toEqual([
			{ name: "postgres", start: "docker compose -f compose.yaml up -d postgres" },
		]);
		// Detection writes the explicit form, so the file it writes starts the service on every run after.
		const written = renderBlueprint(detected.blueprint, { detectedOn: "main" });
		expect(written).toContain(
			"services:\n  - name: postgres\n    start: docker compose -f compose.yaml up -d postgres\n",
		);
		expect(parseBlueprint(written).services).toEqual(detected.blueprint.services);
		expect(parseBlueprint(written).listedServices).toBeUndefined();
		expect(detected.deferred).toEqual([]);
		expect(detected.services).toEqual({ docker: true, up: ["postgres"] });
		expect(lines.some((line) => /^✓ test {9}make test {3}ok {3}/u.test(line))).toBe(true);
	});

	it("without Docker, marks the test command as needing services, keeps it out, and runs the rest", async () => {
		const repo = composeRepo(root, "true");
		const docker = new FakeDocker((command) => (command === "docker compose version" ? { exitCode: 1 } : {}));
		const lines: string[] = [];
		const deferred: string[] = [];

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			docker: new DockerCheck(docker, repo),
			log: (line) => lines.push(line),
			onDeferred: (command) => deferred.push(formatDeferred(command)),
		});

		expect(docker.commands()).toEqual(["docker compose version"]);
		expect(detected.blueprint.test).toEqual([]);
		expect(detected.blueprint.lint).toEqual(["make lint"]);
		expect(detected.blueprint.build).toEqual(["make build"]);
		expect(detected.deferred).toEqual([
			{
				field: "test",
				command: "make test",
				reason: "needs postgres, and Docker is not available here (`docker compose version` did not answer)",
				needsServices: true,
			},
		]);
		expect(detected.services).toEqual({
			docker: false,
			up: [],
			reason: "Docker is not available here (`docker compose version` did not answer)",
		});
		expect(deferred).toEqual(["· test         make test   needs services: not verified here"]);
		expect(lines.filter((line) => line.startsWith("Docker is not available"))).toEqual([
			"Docker is not available here (`docker compose version` did not answer), so postgres is not started, and the test command that needs it is not verified here: `make test`",
		]);
		// Setup went on with the rest.
		expect(lines.some((line) => line.startsWith("✓ lint"))).toBe(true);
		// The file's note says why the test command is not in it, and that the next run tries it first.
		const text = renderBlueprint(detected.blueprint, { deferred: detected.deferred });
		expect(text).toContain(
			"# Not yet verified: test `make test`: needs postgres, and Docker is not available here (`docker compose version` did not answer). The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.",
		);
	});

	it("keeps the test command out when a service does not come up, and brings down what did", async () => {
		const repo = composeRepo(root, "true");
		const docker = new FakeDocker((command) =>
			command.includes(" up ")
				? { exitCode: 1, output: "Bind for 0.0.0.0:5432 failed: port is already allocated" }
				: {},
		);

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			docker: new DockerCheck(docker, repo),
		});

		expect(detected.blueprint.test).toEqual([]);
		expect(detected.deferred[0]?.reason).toBe(
			"needs postgres, and postgres did not start: exit 1 (Bind for 0.0.0.0:5432 failed: port is already allocated)",
		);
		expect(docker.commands().at(-1)).toBe("docker compose -f compose.yaml down --volumes --remove-orphans");
		expect(detected.services).toMatchObject({ docker: true, up: [] });
	});
});

class WritingRunner implements TaskRunner {
	async run({ cwd }: RunRequest): Promise<RunResult> {
		writeFileSync(join(cwd, "done.txt"), "ok\n");
		return { turns: 1 };
	}
}

describe("a task attempt's gates with services (REPO-08)", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("services-gates-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const commands = (gates: string[], tests: string[]): QueueCommands => ({
		initialize: [],
		maintenance: [],
		gates,
		tests,
		services: [POSTGRES],
	});

	async function request(gates: string[], tests: string[], signal?: AbortSignal) {
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });
		return {
			task,
			attempt: 1,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: commands(gates, tests),
			timeoutMs: 30_000,
			...(signal ? { signal } : {}),
		};
	}

	it("starts the services before the test gate, runs the gates in their project, and brings them down after", async () => {
		const order = join(root, "order.log");
		const docker = healthyDocker(order);
		const test = `echo "test in $COMPOSE_PROJECT_NAME" >> ${order}`;
		const lint = `echo lint >> ${order}`;
		const lines: string[] = [];

		const checked = await request([test, lint], [test]);
		const result = await new LocalCheckRunner({ repo, worktreesDir, docker, log: (line) => lines.push(line) }).check(
			checked,
		);

		const project = docker.calls[0]?.env?.COMPOSE_PROJECT_NAME;
		expect(result.report.passed).toBe(true);
		expect(readFileSync(order, "utf8").trim().split("\n")).toEqual([
			"docker: docker compose -f compose.yaml up -d postgres",
			"docker: docker compose -f compose.yaml ps --all --format json",
			`test in ${project}`,
			"lint",
			"docker: docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
		// From the checkout's root, which is gone once the check is over.
		expect(docker.calls[0]?.cwd).toBe(join(worktreesDir, `${checked.task.id}.verify`));
		expect(lines[0]).toMatch(
			new RegExp(`^${checked.task.id} ✓ services {5}docker compose -f compose\\.yaml up -d postgres {3}up`, "u"),
		);
	});

	it("brings them down after a gate fails, and after the check is stopped", async () => {
		const failing = healthyDocker();
		const failed = await new LocalCheckRunner({ repo, worktreesDir, docker: failing }).check(
			await request(["exit 3"], ["exit 3"]),
		);
		expect(failed.report.passed).toBe(false);
		expect(failing.commands().at(-1)).toBe("docker compose -f compose.yaml down --volumes --remove-orphans");

		const controller = new AbortController();
		const stopped = healthyDocker();
		setTimeout(() => controller.abort(), 300);
		const result = await new LocalCheckRunner({ repo, worktreesDir, docker: stopped }).check(
			await request(["sleep 20"], ["sleep 20"], controller.signal),
		);
		expect(result.report.runs[0]?.exitCode).not.toBe(0);
		const down = stopped.calls.at(-1);
		expect(down?.command).toBe("docker compose -f compose.yaml down --volumes --remove-orphans");
		expect(down?.signal).toBe(false);
	});

	it("runs no gate when a service does not start, fails the check, and still brings down what it tried", async () => {
		const docker = new FakeDocker((command) =>
			command.includes(" up ") ? { exitCode: 1, output: "Error: port is already allocated" } : {},
		);
		const marker = join(root, "gate-ran");

		const result = await new LocalCheckRunner({ repo, worktreesDir, docker }).check(
			await request([`touch ${marker}`], [`touch ${marker}`]),
		);

		expect(result.failedStage).toBe("services");
		expect(result.servicesFailure).toBe("postgres did not start: exit 1 (Error: port is already allocated)");
		expect(() => readFileSync(marker)).toThrow();
		expect(docker.commands()).toEqual([
			"docker compose -f compose.yaml up -d postgres",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);
	});

	it("starts nothing for services a blueprint lists the old way, and runs its test gate as before", async () => {
		const docker = healthyDocker();
		const legacy = parseBlueprint("test: make test\nservices:\n  - postgres (compose.yaml)\n");
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });

		const result = await new LocalCheckRunner({ repo, worktreesDir, docker }).check({
			task,
			attempt: 1,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: {
				initialize: [],
				maintenance: [],
				gates: ['test -z "$COMPOSE_PROJECT_NAME"'],
				tests: ['test -z "$COMPOSE_PROJECT_NAME"'],
				services: legacy.services,
			},
			timeoutMs: 30_000,
		});

		expect(legacy.services).toEqual([]);
		expect(result.report.passed).toBe(true);
		expect(docker.calls).toEqual([]);
	});

	it("starts nothing when no gate is a test command", async () => {
		const docker = healthyDocker();

		const result = await new LocalCheckRunner({ repo, worktreesDir, docker }).check(await request(["true"], []));

		expect(result.report.passed).toBe(true);
		expect(docker.calls).toEqual([]);
	});

	it("verifies a task whose test gate needs the services, and fails an attempt whose services do not come up", async () => {
		const docker = healthyDocker();
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });

		const summary = await runSupervisor({
			repo,
			store,
			runner: new WritingRunner(),
			commands: commands(
				['test -f done.txt && test -n "$COMPOSE_PROJECT_NAME"'],
				['test -f done.txt && test -n "$COMPOSE_PROJECT_NAME"'],
			),
			worktreesDir,
			docker,
		});

		expect(summary.verified).toBe(1);
		expect(docker.commands()).toEqual([
			"docker compose -f compose.yaml up -d postgres",
			"docker compose -f compose.yaml ps --all --format json",
			"docker compose -f compose.yaml down --volumes --remove-orphans",
		]);

		const broken = new FakeDocker((command) =>
			command.includes(" up ") ? { exitCode: 1, output: "Cannot connect to the Docker daemon" } : {},
		);
		const { task } = await store.addTask({ title: "Create done.txt again", brief: "Create done.txt" });
		const second = await runSupervisor({
			repo,
			store,
			runner: new WritingRunner(),
			commands: commands(["test -f done.txt"], ["test -f done.txt"]),
			worktreesDir,
			docker: broken,
		});

		expect(second.verified).toBe(0);
		const failed = (await store.read()).tasks.find((each) => each.id === task.id);
		expect(failed?.lastFailure).toContain(
			"The services the test commands need did not come up in a clean checkout of commit",
		);
		expect(failed?.lastFailure).toContain(
			"postgres did not start: exit 1 (Cannot connect to the Docker daemon). No check ran.",
		);
		// Each attempt brought down what it tried.
		expect(broken.commands().filter((command) => command.includes(" down "))).toHaveLength(
			broken.commands().filter((command) => command.includes(" up ")).length,
		);
	});
});
