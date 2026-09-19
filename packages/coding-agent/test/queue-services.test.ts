/**
 * The services the tests need, in setup, in a run and in Verify now (REPO-08). Docker is a stub throughout: no test here
 * runs `docker` or starts a container.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CommandOptions,
	type DockerRunner,
	type GateRun,
	gateCommands,
	parseBlueprint,
	type RepoIdentity,
	readSetupRecord,
	writeSetupRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noGatesMessage } from "../src/cli/queue-command.js";
import { verifyBlueprint } from "../src/core/queue/blueprint-verify.js";
import { prepareBlueprint, type SetupProgress, trySetupCommands } from "../src/core/queue/control.js";

/** A stand-in for Docker that answers as told, records each command, and starts nothing. */
class FakeDocker implements DockerRunner {
	readonly calls: Array<{ command: string; cwd: string; env?: Record<string, string> }> = [];

	constructor(
		private readonly answer: (command: string) => Partial<GateRun> = () => ({}),
		private readonly orderFile?: string,
	) {}

	async run(command: string, cwd: string, options: CommandOptions): Promise<GateRun> {
		this.calls.push({ command, cwd, ...(options.env ? { env: options.env } : {}) });
		if (this.orderFile) appendFileSync(this.orderFile, `docker: ${command}\n`);
		return { command, exitCode: 0, timedOut: false, durationMs: 5, output: "", ...this.answer(command) };
	}

	runSync(command: string, cwd: string): void {
		this.calls.push({ command, cwd });
	}

	/** Never runs anything: a real watcher would outlive the test. */
	watch(): () => void {
		return () => undefined;
	}

	commands(): string[] {
		return this.calls.map((call) => call.command);
	}
}

/** Docker that answers, with postgres healthy at once. */
const healthy = (orderFile?: string) =>
	new FakeDocker(
		(command) =>
			command.includes(" ps ") ? { output: '{"Service":"postgres","State":"running","Health":"healthy"}' } : {},
		orderFile,
	);

/** Docker that is not here: `docker compose version` does not answer. */
const missing = () =>
	new FakeDocker((command) => (command === "docker compose version" ? { exitCode: 127, output: "not found" } : {}));

const DOWN = "docker compose -f compose.yaml down --volumes --remove-orphans";
const NOT_HERE = "Docker is not available here (`docker compose version` did not answer)";

/** The timed result lines of a log, without their times. */
function results(lines: readonly string[]): string[] {
	return lines.filter((line) => /^[✓✗·] /u.test(line)).map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""));
}

/** A repository with a Makefile of these targets and postgres in compose.yaml. */
function makeRepo(root: string, targets: Record<string, string>): string {
	const repo = join(root, "shop");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	const makefile = Object.entries(targets).flatMap(([target, recipe]) => [`${target}:`, `\t${recipe}`, ""]);
	writeFileSync(join(repo, "Makefile"), makefile.join("\n"));
	writeFileSync(join(repo, "compose.yaml"), "services:\n  postgres:\n    image: postgres:16\n");
	git("add", "Makefile", "compose.yaml");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return repo;
}

describe("setup with services (REPO-08)", () => {
	let root: string;
	let queueDir: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-services-")));
		queueDir = join(root, "queue");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("starts postgres for the test command, brings it down after, and records that it was up", async () => {
		const order = join(root, "order.log");
		const repo = makeRepo(root, {
			install: "true",
			test: `echo "test in $$COMPOSE_PROJECT_NAME" >> ${order}`,
			lint: "true",
		});
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		const docker = healthy(order);
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker,
			log: (line) => lines.push(line),
		});

		const project = docker.calls.find((call) => call.command.includes(" up "))?.env?.COMPOSE_PROJECT_NAME;
		expect(readFileSync(order, "utf8").trim().split("\n")).toEqual([
			"docker: docker compose version",
			"docker: docker compose -f compose.yaml up -d postgres",
			"docker: docker compose -f compose.yaml ps --all --format json",
			`test in ${project}`,
			`docker: ${DOWN}`,
		]);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ services     docker compose -f compose.yaml up -d postgres   up",
			"✓ services     postgres   ready (healthy)",
			"✓ test         make test   ok",
			"✓ lint         make lint   ok",
		]);
		expect(lines).toContain(
			`saved ${join(repo, ".relay", "blueprint.yaml")}, not committed: initialize \`make install\`; test \`make test\`; lint \`make lint\`; services postgres`,
		);
		expect(gateCommands(prepared.blueprint)).toEqual(["make test", "make lint"]);
		expect(prepared.blueprint.services).toEqual([
			{ name: "postgres", start: "docker compose -f compose.yaml up -d postgres" },
		]);
		expect((await readSetupRecord(queueDir))?.services).toEqual({
			docker: true,
			up: ["postgres"],
			at: expect.any(String),
		});
	});

	it("without Docker, says so once, marks the test command, keeps it out of the gates, and runs the rest", async () => {
		const repo = makeRepo(root, { install: "true", test: "true", lint: "true" });
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		const docker = missing();
		const lines: string[] = [];
		const progress: SetupProgress[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker,
			log: (line) => lines.push(line),
			onProgress: (event) => progress.push(event),
		});

		expect(docker.commands()).toEqual(["docker compose version"]);
		expect(lines.filter((line) => line.startsWith("Docker is not available"))).toEqual([
			`${NOT_HERE}, so postgres is not started, and the test command that needs it is not verified here: \`make test\``,
		]);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"· test         make test   needs services: not verified here",
			"✓ lint         make lint   ok",
		]);
		// The panel shows the same line, with why.
		expect(progress.find((event) => event.type === "deferred")).toMatchObject({
			line: "· test         make test   needs services: not verified here",
			command: { reason: `needs postgres, and ${NOT_HERE}`, needsServices: true },
		});
		expect(gateCommands(prepared.blueprint)).toEqual(["make lint"]);
		expect(prepared.notYetVerified).toEqual([
			{ field: "test", command: "make test", reason: `needs postgres, and ${NOT_HERE}`, needsServices: true },
		]);
		const record = await readSetupRecord(queueDir);
		expect(record?.notYetVerified).toEqual(prepared.notYetVerified);
		expect(record?.unverified).toEqual([]);
		expect(record?.services).toEqual({ docker: false, up: [], reason: NOT_HERE, at: expect.any(String) });
		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(parseBlueprint(text).test).toEqual([]);
		expect(text).toContain(`# Not yet verified: test \`make test\`: needs postgres, and ${NOT_HERE}.`);

		// The next run tries it first. Still no Docker: it waits again, said once, and is not counted as a failure.
		const next: string[] = [];
		const again = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker: missing(),
			log: (line) => next.push(line),
		});
		expect(next.filter((line) => line.startsWith("Docker is not available"))).toHaveLength(1);
		expect(results(next)).toEqual([
			"✓ initialize   make install   ok",
			"· test         make test   needs services: not verified here",
		]);
		expect(gateCommands(again.blueprint)).toEqual(["make lint"]);
		expect((await readSetupRecord(queueDir))?.unverified).toEqual([]);

		// With Docker, the run after that verifies it and writes it into the file.
		const docker3 = healthy();
		const third = await prepareBlueprint({ identity, queueDir, baseBranch: "main", docker: docker3 });
		expect(gateCommands(third.blueprint)).toEqual(["make test", "make lint"]);
		expect(parseBlueprint(readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8")).test).toEqual(["make test"]);
		expect(docker3.commands().at(-1)).toBe(DOWN);
		expect((await readSetupRecord(queueDir))?.notYetVerified).toEqual([]);
	});

	it("names the waiting test command when it was the only gate", async () => {
		const repo = makeRepo(root, { test: "true" });
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };

		const prepared = await prepareBlueprint({ identity, queueDir, baseBranch: "main", docker: missing() });

		expect(gateCommands(prepared.blueprint)).toEqual([]);
		expect(noGatesMessage(prepared)).toBe(
			`.relay/blueprint.yaml has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: test \`make test\` (needs services). A command that needs services waits until they can be up here: it needs postgres, and ${NOT_HERE}. Fix what failed in the file and run \`relay queue run\` again; each is tried once on the base branch first.`,
		);
	});

	it("leaves a test command verified earlier out of a run's gates without Docker, and keeps it verified", async () => {
		const repo = makeRepo(root, { test: "true", lint: "true" });
		mkdirSync(join(repo, ".relay"), { recursive: true });
		// A file with no record of setup here, a teammate's, whose services are written the explicit way.
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test\nlint: make lint\nservices:\n  - name: postgres\n    start: docker compose -f compose.yaml up -d postgres\n",
		);
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker: missing(),
			log: (line) => lines.push(line),
		});

		expect(lines).toEqual([
			`${NOT_HERE}, so postgres is not started, and the test command that needs it is not verified here: \`make test\``,
		]);
		expect(gateCommands(prepared.blueprint)).toEqual(["make lint"]);
		expect(prepared.blueprint.services).toEqual([]);
		// Found as it was (D-09): it stays verified, and is a gate again on a run that has Docker.
		const record = await readSetupRecord(queueDir);
		expect(record?.verified.map((entry) => entry.command)).toEqual(["make test", "make lint"]);

		const withDocker = await prepareBlueprint({ identity, queueDir, baseBranch: "main", docker: healthy() });
		expect(gateCommands(withDocker.blueprint)).toEqual(["make test", "make lint"]);
		expect(withDocker.blueprint.services).toEqual([
			{ name: "postgres", start: "docker compose -f compose.yaml up -d postgres" },
		]);
	});

	it("starts nothing for services listed the old way, even with Docker, runs the tests as before, and says so once", async () => {
		const repo = makeRepo(root, { test: "true", lint: "true" });
		mkdirSync(join(repo, ".relay"), { recursive: true });
		// How detection wrote services before relay started them, and how the spec's example writes one.
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test\nlint: make lint\nservices:\n  - postgres (compose.yaml)\n  - docker compose up -d redis\n",
		);
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		const docker = healthy();
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker,
			log: (line) => lines.push(line),
		});

		expect(docker.calls).toEqual([]);
		expect(lines).toEqual([
			"services are listed but not started; write them as `{name, start}` (or run setup again) to have relay start them before tests (postgres (compose.yaml), docker compose up -d redis)",
		]);
		// The gates are what they were before relay started services: the tests too, with nothing started for them.
		expect(gateCommands(prepared.blueprint)).toEqual(["make test", "make lint"]);
		expect(prepared.blueprint.services).toEqual([]);
		expect(prepared.notYetVerified).toEqual([]);
		expect((await readSetupRecord(queueDir))?.services).toBeUndefined();

		// A changed test command is tried as before, with no services either.
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test && true\nlint: make lint\nservices:\n  - postgres (compose.yaml)\n",
		);
		const next: string[] = [];
		const again = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			docker,
			log: (line) => next.push(line),
		});
		expect(docker.calls).toEqual([]);
		expect(results(next)).toEqual(["✓ test         make test && true   ok"]);
		expect(next.filter((line) => line.startsWith("services are listed but not started"))).toHaveLength(1);
		expect(gateCommands(again.blueprint)).toEqual(["make test && true", "make lint"]);
	});

	it("brings the services down when a test command fails, and when setup is stopped mid-test", async () => {
		const repo = makeRepo(root, { test: "true", lint: "true" });
		const identity: RepoIdentity = { owner: "local", name: "shop", path: repo };
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test\nservices:\n  - name: postgres\n    start: docker compose up -d postgres\n",
		);
		await writeSetupRecord(queueDir, {
			updatedAt: new Date().toISOString(),
			verified: [],
			notYetVerified: [],
			unverified: [],
			steps: [],
		});

		const failing = healthy();
		const tried = await trySetupCommands({
			identity,
			queueDir,
			baseBranch: "main",
			docker: failing,
			commands: [{ field: "test", command: "exit 4" }],
		});
		expect(tried.steps.map((step) => step.outcome)).toEqual(["failed"]);
		expect(failing.commands()).toEqual([
			"docker compose version",
			"docker compose up -d postgres",
			"docker compose ps --all --format json",
			"docker compose down --volumes --remove-orphans",
		]);
		// A test command that ran with its services and failed has failed; it is not waiting.
		const record = await readSetupRecord(queueDir);
		expect(record?.unverified.map((entry) => entry.command)).toEqual(["exit 4"]);
		expect(record?.services).toMatchObject({ docker: true, up: ["postgres"] });

		const controller = new AbortController();
		const stopped = new FakeDocker((command) => {
			if (command.includes(" ps ")) {
				setTimeout(() => controller.abort(), 200);
				return { output: '{"Service":"postgres","State":"running","Health":"healthy"}' };
			}
			return {};
		});
		await expect(
			trySetupCommands({
				identity,
				queueDir,
				baseBranch: "main",
				docker: stopped,
				signal: controller.signal,
				commands: [
					{ field: "test", command: "sleep 20" },
					{ field: "test", command: "true" },
				],
			}),
		).rejects.toThrow();
		expect(stopped.commands().at(-1)).toBe("docker compose down --volumes --remove-orphans");
	});
});

describe("Verify now with services (REPO-08)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "verify-services-")));
		repo = makeRepo(root, { test: "true", lint: "true" });
		queueDir = join(root, "queue");
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test\nlint: make lint\nservices:\n  - name: postgres\n    start: docker compose -f compose.yaml up -d postgres\n",
		);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("runs the test command with the services up, brings them down, and keeps what was up", async () => {
		const docker = healthy();
		const lines: string[] = [];

		const result = await verifyBlueprint({
			repoPath: repo,
			baseBranch: "main",
			queueDir,
			docker,
			onLine: (line) => lines.push(line),
			onStep: (_step, line) => lines.push(line),
		});

		expect(result.passed).toBe(true);
		expect(results(lines)).toEqual([
			"✓ services     docker compose -f compose.yaml up -d postgres   up",
			"✓ services     postgres   ready (healthy)",
			"✓ test         make test   ok",
			"✓ lint         make lint   ok",
		]);
		expect(docker.commands().at(-1)).toBe(DOWN);
		expect(result.services).toEqual({ docker: true, up: ["postgres"] });
		expect((await readSetupRecord(queueDir))?.services).toMatchObject({ docker: true, up: ["postgres"] });
	});

	it("starts nothing for services listed the old way, runs every command as before, and says so once", async () => {
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"test: make test\nlint: make lint\nservices:\n  - postgres (compose.yaml)\n",
		);
		const docker = healthy();
		const lines: string[] = [];

		const result = await verifyBlueprint({
			repoPath: repo,
			baseBranch: "main",
			queueDir,
			docker,
			onLine: (line) => lines.push(line),
			onStep: (_step, line) => lines.push(line),
		});

		expect(result.passed).toBe(true);
		expect(docker.calls).toEqual([]);
		expect(lines.map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""))).toEqual([
			"services are listed but not started; write them as `{name, start}` (or run setup again) to have relay start them before tests (postgres (compose.yaml))",
			"✓ test         make test   ok",
			"✓ lint         make lint   ok",
		]);
		expect(result.services).toBeUndefined();
	});

	it("without Docker, runs the rest, says the test command was not run, and does not pass", async () => {
		const lines: string[] = [];

		const result = await verifyBlueprint({
			repoPath: repo,
			baseBranch: "main",
			queueDir,
			docker: missing(),
			onLine: (line) => lines.push(line),
			onStep: (_step, line) => lines.push(line),
		});

		expect(result.passed).toBe(false);
		expect(result.message).toBe(
			"`make test` needs the blueprint's services, and Docker is not available here (`docker compose version` did not answer), so it was not run and the blueprint is not verified here.",
		);
		expect(results(lines)).toEqual([
			"· test         make test   needs services: not verified here",
			"✓ lint         make lint   ok",
		]);
		expect(result.steps.map((step) => step.command)).toEqual(["make lint"]);
	});
});
