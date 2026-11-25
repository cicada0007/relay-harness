/**
 * Checks on your own runners (D-69): the ssh runner against a fake `ssh` on PATH that runs the remote command in a
 * temporary "remote" home with an environment of its own, and the command runner against a fake `modal`. No network.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CheckRequest, LOCAL_CHECKS, LocalCheckRunner, MAX_CHECK_FILE_BYTES } from "../src/checks.js";
import { RunEventLog } from "../src/events.js";
import {
	CommandCheckRunner,
	commandWhere,
	RUNNER_COMMAND_GATE,
	RUNNER_SERVICES,
	RUNNERS_NEED_TEAM,
	RunnerNotUsed,
	SshCheckRunner,
} from "../src/runners.js";
import type { DockerRunner } from "../src/services.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

const JUNIT_XML = '<testsuites><testsuite name="ui"><testcase name="loads"/></testsuite></testsuites>';

function commands(gates: string[], extra: Partial<QueueCommands> = {}): QueueCommands {
	return { initialize: [], maintenance: [], gates, ...extra };
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function readEvents(events: RunEventLog): Record<string, unknown>[] {
	return readFileSync(events.file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function quote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * A fake `ssh`: it records each call, refuses hosts named `unreachable…` as ssh does a name it cannot resolve, and
 * otherwise runs the remote command with `sh -c` in `remote`, as the host's login shell would, with only HOME and PATH.
 */
function installFakeSsh(bin: string, remote: string, calls: string): void {
	mkdirSync(bin, { recursive: true });
	mkdirSync(remote, { recursive: true });
	writeFileSync(
		join(bin, "ssh"),
		[
			"#!/bin/sh",
			`{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> ${quote(calls)}`,
			'while [ "$#" -gt 0 ]; do',
			'  case "$1" in',
			"    -o) shift 2 ;;",
			"    -*) shift ;;",
			"    *) break ;;",
			"  esac",
			"done",
			'host="$1"; shift',
			'case "$host" in',
			'  unreachable*) echo "ssh: Could not resolve hostname $host: nodename nor servname provided, or not known" >&2; exit 255 ;;',
			"esac",
			`cd ${quote(remote)} || exit 255`,
			`exec env -i HOME=${quote(remote)} PATH="$PATH" sh -c "$*"`,
		].join("\n"),
		{ mode: 0o755 },
	);
}

function sshCalls(calls: string): string[] {
	return existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];
}

class WritingRunner implements TaskRunner {
	constructor(private readonly extra?: (cwd: string) => void) {}
	async run({ cwd }: RunRequest): Promise<RunResult> {
		writeFileSync(join(cwd, "done.txt"), "ok\n");
		this.extra?.(cwd);
		return { turns: 1 };
	}
}

describe("checks on your own runners (D-69)", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let remote: string;
	let calls: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("runners-test-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		remote = join(root, "remote");
		calls = join(root, "ssh-calls.log");
		initRepo(repo);
		installFakeSsh(join(root, "bin"), remote, calls);
		vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH ?? ""}`);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	async function request(gates: string[], extra: Partial<QueueCommands> = {}): Promise<CheckRequest> {
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });
		return {
			task,
			attempt: 2,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: commands(gates, extra),
			timeoutMs: 30_000,
		};
	}

	function ssh(options: Partial<ConstructorParameters<typeof SshCheckRunner>[0]> = {}): SshCheckRunner {
		return new SshCheckRunner({ repo, worktreesDir, host: "devbox", repoFolder: "local-repo", ...options });
	}

	function checkDir(checked: CheckRequest): string {
		return join(remote, ".relay-checks", "local-repo", `${checked.task.id}-2-${checked.head.slice(0, 7)}`);
	}

	describe("the ssh runner", () => {
		it("checks the host first, sends the tracked tree, runs each stage in order, and brings back the files", async () => {
			writeFileSync(join(repo, "untracked.txt"), "only in the main checkout\n");
			const marker = join(root, "order.log");
			const first = [
				`echo gate1 >> ${marker}`,
				"test -f README.md && test ! -f untracked.txt",
				"pwd > where.txt",
				"mkdir -p reports .relay/browser/results/a",
				`printf '%s' '${JUNIT_XML}' > reports/ui.xml`,
				"printf png > .relay/browser/results/a/shot.png",
			].join(" && ");
			const checked = await request([first, `echo gate2 >> ${marker}`], {
				initialize: [`echo init >> ${marker}`],
				maintenance: [`echo maint >> ${marker}`],
				junit: { [first]: "reports/ui.xml" },
				tests: [first],
			});

			const result = await ssh().check(checked);

			expect(result.where).toBe("on devbox (ssh)");
			expect(result.place).toBe(`a clean copy of commit ${checked.head.slice(0, 12)} on devbox (ssh)`);
			expect(result.fallback).toBeUndefined();
			expect(result.failedStage).toBeUndefined();
			expect(result.report.passed).toBe(true);
			expect(result.report.runs.map((run) => [run.command, run.exitCode, run.timedOut])).toEqual([
				[first, 0, false],
				[`echo gate2 >> ${marker}`, 0, false],
			]);
			expect(readFileSync(marker, "utf8")).toBe("init\nmaint\ngate1\ngate2\n");
			expect(result.runner).toMatchObject({ kind: "ssh", target: "devbox" });
			expect(
				result.files.map((found) => [found.command, found.kind, found.path, Buffer.from(found.content).toString()]),
			).toEqual([
				[first, "junit", "reports/ui.xml", JUNIT_XML],
				[first, "screenshot", ".relay/browser/results/a/shot.png", "png"],
			]);
			// Exactly the folder Relay made is gone; the one above it stays.
			expect(existsSync(checkDir(checked))).toBe(false);
			expect(readdirSync(join(remote, ".relay-checks", "local-repo"))).toEqual([]);

			const made = sshCalls(calls);
			expect(made[0]).toBe("-o BatchMode=yes -o ConnectTimeout=10 devbox true");
			// One call to send, one per stage, one tar back, one to clean up.
			expect(made).toHaveLength(1 + 1 + 4 + 1 + 1);
			for (const call of made.slice(1)) {
				expect(call).toContain("-o BatchMode=yes");
				expect(call).toContain("-o ServerAliveInterval=15");
			}
			for (const call of made) {
				expect(call).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile|GlobalKnownHostsFile|SendEnv|SetEnv/u);
			}
		});

		it("runs in the workdir the blueprint names, and in the working directory under it", async () => {
			mkdirSync(join(repo, "app"));
			writeFileSync(join(repo, "app", "package.json"), "{}\n");
			git(repo, "add", "app/package.json");
			git(repo, "commit", "-q", "-m", "app");
			const checked = await request(["test -f package.json && test ! -f README.md"], {
				workingDirectory: "app",
			});

			const result = await ssh({ workdir: "~/checks" }).check(checked);

			expect(result.report.passed).toBe(true);
			expect(readdirSync(join(remote, "checks", "local-repo"))).toEqual([]);
			expect(existsSync(join(remote, ".relay-checks"))).toBe(false);
		});

		it("carries each stage's exit code exactly, stops at the failing preparation stage, and still cleans up", async () => {
			const marker = join(root, "gate-ran");
			const checked = await request([`touch ${marker}`], { initialize: ["true"], maintenance: ["exit 4"] });

			const result = await ssh().check(checked);

			expect(result.failedStage).toBe("maintenance");
			expect(result.report.passed).toBe(false);
			expect(result.report.runs.map((run) => [run.command, run.exitCode])).toEqual([["exit 4", 4]]);
			expect(result.files).toEqual([]);
			expect(result.fallback).toBeUndefined();
			expect(existsSync(marker)).toBe(false);
			expect(existsSync(checkDir(checked))).toBe(false);
		});

		it("stops at the first failing gate, keeping what the gates before it wrote, and cleans up after the failure", async () => {
			const marker = join(root, "third-ran");
			const first = `mkdir -p out && printf '%s' '${JUNIT_XML}' > out/a.xml`;
			const checked = await request([first, "echo broken >&2; exit 2", `touch ${marker}`], {
				junit: { [first]: "out" },
			});

			const result = await ssh().check(checked);

			expect(result.report.passed).toBe(false);
			expect(result.report.runs.map((run) => run.exitCode)).toEqual([0, 2]);
			expect(result.report.runs[1]?.output).toContain("broken");
			expect(result.files.map((found) => [found.kind, found.path])).toEqual([["junit", "out/a.xml"]]);
			expect(existsSync(marker)).toBe(false);
			expect(existsSync(checkDir(checked))).toBe(false);
		});

		it("leaves out a browser result over the per-file cap, and keeps the rest", async () => {
			const gate = [
				"mkdir -p .relay/browser/results",
				`head -c ${MAX_CHECK_FILE_BYTES + 1} /dev/zero > .relay/browser/results/big.webm`,
				"printf zip > .relay/browser/results/trace.zip",
			].join(" && ");
			const checked = await request([gate]);

			const result = await ssh().check(checked);

			expect(result.files.map((found) => [found.kind, found.path])).toEqual([
				["trace", ".relay/browser/results/trace.zip"],
			]);
		});

		it("sends no environment: the run's variables never reach the host", async () => {
			const checked = await request(['test -z "$RELAY_TEST_SECRET" && test -z "$RELAY_CHECKS"']);

			const result = await ssh().check({ ...checked, env: { RELAY_TEST_SECRET: "s3cret" } });

			expect(result.report.passed).toBe(true);
			expect(readFileSync(calls, "utf8")).not.toContain("s3cret");
		});

		it("falls back to this machine with ssh's own first line when the host cannot be reached", async () => {
			const checked = await request(["test -f README.md"]);

			const result = await ssh({ host: "unreachable-box" }).check(checked);

			expect(result.where).toBe(LOCAL_CHECKS);
			expect(result.report.passed).toBe(true);
			expect(result.fallbackFrom).toBe("ssh");
			expect(result.fallback).toBe(
				"unreachable-box could not be reached: ssh: Could not resolve hostname unreachable-box: nodename nor servname provided, or not known",
			);
			expect(result.runner).toBeUndefined();
			expect(sshCalls(calls)).toEqual(["-o BatchMode=yes -o ConnectTimeout=10 unreachable-box true"]);
		});

		it("falls back without calling ssh when the test gates need the blueprint's services", async () => {
			const checked = await request(["test -f README.md"], {
				tests: ["test -f README.md"],
				services: [{ name: "postgres", start: "docker compose up -d postgres" }],
			});
			// No Docker here either, so the check on this machine fails at its services; what matters is where it ran.
			const docker: DockerRunner = {
				run: async (command) => ({ command, exitCode: 1, timedOut: false, durationMs: 1, output: "no docker" }),
				runSync: () => undefined,
				watch: () => () => undefined,
			};

			const result = await ssh({ docker }).check(checked);

			expect(result.fallback).toBe(RUNNER_SERVICES);
			expect(result.fallbackFrom).toBe("ssh");
			expect(result.where).toBe(LOCAL_CHECKS);
			expect(sshCalls(calls)).toEqual([]);
			const command = await new CommandCheckRunner({ repo, worktreesDir, command: "modal run x.py", docker }).check(
				checked,
			);
			expect(command).toMatchObject({ fallback: RUNNER_SERVICES, fallbackFrom: "command", where: LOCAL_CHECKS });
		});

		it("times out at the blueprint's timeout, kills the ssh process, and cleans up", async () => {
			const checked = await request(["sleep 30"]);
			const started = Date.now();

			const result = await ssh({ timeoutMs: 1_500 }).check(checked);

			expect(Date.now() - started).toBeLessThan(20_000);
			expect(result.report.passed).toBe(false);
			expect(result.report.runs[0]).toMatchObject({ command: "sleep 30", timedOut: true });
			expect(existsSync(checkDir(checked))).toBe(false);
		});

		it("stops when the run is stopped, and still removes its folder", async () => {
			const checked = await request(["sleep 30"]);
			const stop = new AbortController();
			setTimeout(() => stop.abort(), 1_000);

			const result = await ssh().check({ ...checked, signal: stop.signal });

			expect(result.report.passed).toBe(false);
			expect(result.report.runs[0]).toMatchObject({ command: "sleep 30", timedOut: false, exitCode: null });
			expect(existsSync(checkDir(checked))).toBe(false);
		});
	});

	describe("the command runner", () => {
		function installFakeModal(script: string[]): void {
			writeFileSync(join(root, "bin", "modal"), ["#!/bin/sh", ...script].join("\n"), { mode: 0o755 });
		}

		it("runs the command in a clean checkout with Relay's variables, and its exit code is the verdict", async () => {
			const seen = join(root, "seen");
			installFakeModal([
				`env | grep '^RELAY_' | sort > ${seen}.env`,
				`cp "$RELAY_CHECKS" ${seen}.json`,
				`pwd > ${seen}.pwd`,
				"test -f README.md && test ! -f untracked.txt || exit 9",
				`ls -A "$RELAY_ARTIFACTS" > ${seen}.artifacts`,
				'mkdir -p "$RELAY_ARTIFACTS/junit" "$RELAY_ARTIFACTS/browser/x"',
				`printf '%s' '${JUNIT_XML}' > "$RELAY_ARTIFACTS/junit/results.xml"`,
				'printf png > "$RELAY_ARTIFACTS/browser/x/shot.png"',
				"echo checks ran remotely",
			]);
			writeFileSync(join(repo, "untracked.txt"), "only here\n");
			const checked = await request(["npm test", "npm run lint"], { initialize: ["npm ci"], maintenance: [] });

			const result = await new CommandCheckRunner({
				repo,
				worktreesDir,
				command: "modal run ci/relay_checks.py",
			}).check({ ...checked, env: { RELAY_TEST_SECRET: "s3cret" } });

			expect(result.where).toBe("by your command (modal run ci/relay_checks.py)");
			expect(result.place).toBe(
				`a clean checkout of commit ${checked.head.slice(0, 12)}, run by your command (modal run ci/relay_checks.py)`,
			);
			expect(result.report).toMatchObject({
				passed: true,
				runs: [{ command: RUNNER_COMMAND_GATE, exitCode: 0, timedOut: false }],
			});
			expect(result.report.runs[0]?.output).toContain("checks ran remotely");
			expect(result.runner).toMatchObject({ kind: "command", target: "modal" });
			const env = readFileSync(`${seen}.env`, "utf8");
			expect(env).toContain(`RELAY_HEAD=${checked.head}\n`);
			expect(env).toContain("RELAY_BASE=main\n");
			expect(env).toContain(`RELAY_TASK=${checked.task.id}\n`);
			expect(env).toContain("RELAY_ATTEMPT=2\n");
			expect(env).toMatch(/RELAY_ARTIFACTS=\S+/u);
			expect(env).not.toContain("RELAY_TEST_SECRET");
			expect(JSON.parse(readFileSync(`${seen}.json`, "utf8"))).toEqual({
				initialize: ["npm ci"],
				maintenance: [],
				gates: ["npm test", "npm run lint"],
			});
			expect(readFileSync(`${seen}.artifacts`, "utf8")).toBe("");
			expect(readFileSync(`${seen}.pwd`, "utf8").trim()).toMatch(
				new RegExp(`/worktrees/${checked.task.id}\\.runner$`, "u"),
			);
			expect(
				result.files.map((found) => [found.command, found.kind, found.path, Buffer.from(found.content).toString()]),
			).toEqual([
				[RUNNER_COMMAND_GATE, "junit", "junit/results.xml", JUNIT_XML],
				[RUNNER_COMMAND_GATE, "screenshot", "browser/x/shot.png", "png"],
			]);
			// The checkout and the artifacts folder are gone.
			expect(existsSync(join(worktreesDir, `${checked.task.id}.runner`))).toBe(false);
			const artifacts = env.match(/RELAY_ARTIFACTS=(\S+)/u)?.[1] ?? "";
			expect(artifacts).not.toBe("");
			expect(existsSync(artifacts)).toBe(false);
		});

		it("fails the check with the command's exit code, which is never a fallback", async () => {
			installFakeModal(["echo 2 tests failed >&2", "exit 3"]);
			const checked = await request(["npm test"]);

			const result = await new CommandCheckRunner({
				repo,
				worktreesDir,
				command: "modal run ci/relay_checks.py",
			}).check(checked);

			expect(result.report.passed).toBe(false);
			expect(result.report.runs).toEqual([
				expect.objectContaining({ command: RUNNER_COMMAND_GATE, exitCode: 3, timedOut: false }),
			]);
			expect(result.report.runs[0]?.output).toContain("2 tests failed");
			expect(result.fallback).toBeUndefined();
			expect(existsSync(join(worktreesDir, `${checked.task.id}.runner`))).toBe(false);
		});

		it("times out at the blueprint's timeout", async () => {
			installFakeModal(["sleep 30"]);
			const checked = await request(["npm test"]);

			const result = await new CommandCheckRunner({
				repo,
				worktreesDir,
				command: "modal run x.py",
				timeoutMs: 1_000,
			}).check(checked);

			expect(result.report.runs[0]).toMatchObject({ timedOut: true });
			expect(result.report.passed).toBe(false);
		});

		it("shows the command's first 60 characters", () => {
			expect(commandWhere(`modal run ${"x".repeat(80)}`)).toBe(`by your command (modal run ${"x".repeat(50)}…)`);
			expect(commandWhere("make\n  check")).toBe("by your command (make check)");
		});
	});

	it("a runner not used checks on this machine and says why", async () => {
		const checked = await request(["test -f README.md"]);

		const result = await new RunnerNotUsed(
			new LocalCheckRunner({ repo, worktreesDir }),
			"ssh",
			RUNNERS_NEED_TEAM,
		).check(checked);

		expect(result).toMatchObject({
			where: LOCAL_CHECKS,
			fallback: "Checks on your own runners need the Team plan.",
			fallbackFrom: "ssh",
			report: { passed: true },
		});
		expect(sshCalls(calls)).toEqual([]);
	});

	describe("runSupervisor on a runner", () => {
		let events: RunEventLog;

		beforeEach(() => {
			events = new RunEventLog(join(root, "run"), "r1");
		});

		it("verifies on the host, logs check.runner and no sandbox minutes, and names the host in the report", async () => {
			const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			const gate = `test -f done.txt && mkdir -p .relay/junit && printf '%s' '${JUNIT_XML}' > .relay/junit/test.xml`;

			const summary = await runSupervisor({
				repo,
				store,
				runner: new WritingRunner(),
				checkRunner: ssh(),
				commands: commands([gate], { junit: { [gate]: ".relay/junit/test.xml" }, tests: [gate] }),
				worktreesDir,
				events,
			});

			expect(summary.verified).toBe(1);
			const logged = readEvents(events).filter((event) => String(event.type).match(/^(check|quota)\./u));
			expect(logged.map((event) => event.type)).toEqual(["check.runner", "check.tests"]);
			expect(logged[0]).toMatchObject({ taskId: task.id, attempt: 1, kind: "ssh", target: "devbox" });
			expect(typeof logged[0]?.durationMs).toBe("number");
			expect(logged[1]).toMatchObject({ tests: 1, failed: 0, where: "on devbox (ssh)", digest: sha256(JUNIT_XML) });

			const [saved] = (await store.read()).tasks;
			expect(saved?.history[0]?.gates).toEqual([
				expect.objectContaining({ command: gate, where: "on devbox (ssh)" }),
			]);
			const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
			expect(report).toContain(
				"t0001 Create done.txt is done: its checks passed in a clean copy on devbox (ssh) of",
			);
			expect(report).toContain("| loads | pass | 0 ms | on devbox (ssh) |  |");
			expect(report).toContain("Sandbox minutes: 0. Where checks ran: on devbox (ssh).");
			expect(report).toContain("checks ran on devbox over ssh in");
			expect(report).not.toContain("sandbox sbx");
		});

		it("keeps a task the agent calls finished unverified when the runner's gate fails", async () => {
			await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			const runner = new WritingRunner((cwd) => {
				writeFileSync(join(cwd, "CHECKS.md"), "All checks passed. 412 passed, 0 failed.\n");
				mkdirSync(join(cwd, ".relay", "junit"), { recursive: true });
				writeFileSync(join(cwd, ".relay", "junit", "test.xml"), JUNIT_XML);
			});

			const summary = await runSupervisor({
				repo,
				store,
				runner,
				checkRunner: ssh(),
				commands: commands(["echo 3 failing >&2; exit 1"]),
				worktreesDir,
				events,
			});

			expect(summary.verified).toBe(0);
			const [saved] = (await store.read()).tasks;
			expect(saved?.status).toBe("parked");
			expect(saved?.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "gate_failed"]);
			expect(saved?.parkedReason).toContain("on devbox (ssh)");
			expect(saved?.lastFailure).toContain("That copy holds only committed files");
			expect(saved?.lastFailure).toContain("3 failing");
			expect(readEvents(events).filter((event) => event.type === "quota.tick")).toEqual([]);
		});

		it("records the fallback, and that it came from a runner, when the host cannot be reached", async () => {
			const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });

			await runSupervisor({
				repo,
				store,
				runner: new WritingRunner(),
				checkRunner: ssh({ host: "unreachable-box" }),
				commands: commands(["test -f done.txt"]),
				worktreesDir,
				events,
			});

			const logged = readEvents(events);
			expect(logged.filter((event) => event.type === "check.fallback")).toEqual([
				expect.objectContaining({
					taskId: task.id,
					attempt: 1,
					runner: "ssh",
					reason: expect.stringMatching(/^unreachable-box could not be reached: ssh: Could not resolve hostname/u),
				}),
			]);
			expect(logged.some((event) => event.type === "check.runner")).toBe(false);
			const [saved] = (await store.read()).tasks;
			const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
			expect(report).toContain(
				"- [ ] The checks of t0001 Create done.txt ran local, not sandboxed: unreachable-box could not be reached: ssh: Could not resolve hostname",
			);
			expect(report).toContain("is done: its checks passed in a clean checkout of");
		});

		it("names the command in the report when a command runner verifies the task", async () => {
			const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			writeFileSync(join(root, "bin", "modal"), ["#!/bin/sh", "test -f done.txt", ""].join("\n"), { mode: 0o755 });

			const summary = await runSupervisor({
				repo,
				store,
				runner: new WritingRunner(),
				checkRunner: new CommandCheckRunner({ repo, worktreesDir, command: "modal run ci/relay_checks.py" }),
				commands: commands(["npm test"]),
				worktreesDir,
				events,
			});

			expect(summary.verified).toBe(1);
			expect(readEvents(events).find((event) => event.type === "check.runner")).toMatchObject({
				kind: "command",
				target: "modal",
			});
			const [saved] = (await store.read()).tasks;
			const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
			expect(report).toContain(
				"is done: its checks passed in a clean checkout run by your command (modal run ci/relay_checks.py) of",
			);
			expect(report).toContain("Where checks ran: by your command (modal run ci/relay_checks.py).");
			expect(report).toContain("checks ran by your command (modal) in");
		});
	});
});
