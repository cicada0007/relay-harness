import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	browserFileKind,
	type CheckFile,
	type CheckRequest,
	type CheckResult,
	type CheckRunner,
	capFiles,
	LOCAL_CHECKS,
	LocalCheckRunner,
	MAX_CHECK_FILES_BYTES,
} from "../src/checks.js";
import { RunEventLog } from "../src/events.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type { RunRequest, RunResult, TaskRunner } from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

class WritingRunner implements TaskRunner {
	async run({ cwd }: RunRequest): Promise<RunResult> {
		writeFileSync(join(cwd, "done.txt"), "ok\n");
		return { turns: 1 };
	}
}

/** Answers every check with `answer`, and keeps the requests. */
class FakeCheckRunner implements CheckRunner {
	readonly requests: CheckRequest[] = [];
	constructor(private readonly answer: (request: CheckRequest) => CheckResult | Promise<CheckResult>) {}
	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		return this.answer(request);
	}
}

function commands(gates: string[], extra: Partial<QueueCommands> = {}): QueueCommands {
	return { initialize: [], maintenance: [], gates, ...extra };
}

function file(command: string, kind: CheckFile["kind"], path: string, text: string): CheckFile {
	return { command, kind, path, content: new TextEncoder().encode(text) };
}

function sized(kind: CheckFile["kind"], path: string, bytes: number): CheckFile {
	// A real buffer this large would cost the test hundreds of megabytes; only the length matters to the cap.
	const content = new Uint8Array(1);
	Object.defineProperty(content, "byteLength", { value: bytes });
	return { command: "gate", kind, path, content };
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

const JUNIT_XML = '<testsuites><testsuite name="ui"><testcase name="loads"/></testsuite></testsuites>';

describe("LocalCheckRunner (D-50, D-51)", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("checks-test-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	async function request(gates: string[], extra: Partial<QueueCommands> = {}): Promise<CheckRequest> {
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });
		return {
			task,
			attempt: 1,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: commands(gates, extra),
			timeoutMs: 30_000,
		};
	}

	it("checks the commit in a clean checkout, and hands back each gate's JUnit file and its new browser results", async () => {
		writeFileSync(join(repo, "untracked.txt"), "only in the main checkout\n");
		const first = [
			"test -f README.md && test ! -f untracked.txt",
			"mkdir -p reports .relay/browser/results/a",
			`printf '%s' '${JUNIT_XML}' > reports/ui.xml`,
			"printf png > .relay/browser/results/a/shot.png",
		].join(" && ");
		const second = [
			"mkdir -p .relay/browser/results/b",
			"printf zip > .relay/browser/results/b/trace.zip",
			"printf webm > .relay/browser/results/b/video.webm",
			"printf notes > .relay/browser/results/b/notes.txt",
		].join(" && ");
		const checked = await request([first, second], { junit: { [first]: "reports/ui.xml" } });

		const result = await new LocalCheckRunner({ repo, worktreesDir }).check(checked);

		expect(result.where).toBe(LOCAL_CHECKS);
		expect(result.place).toBe(`a clean checkout of commit ${checked.head.slice(0, 12)}`);
		expect(result.failedStage).toBeUndefined();
		expect(result.report.passed).toBe(true);
		expect(result.report.runs.map((run) => run.exitCode)).toEqual([0, 0]);
		expect(
			result.files.map((found) => [found.command, found.kind, found.path, Buffer.from(found.content).toString()]),
		).toEqual([
			[first, "junit", "reports/ui.xml", JUNIT_XML],
			[first, "screenshot", ".relay/browser/results/a/shot.png", "png"],
			[second, "trace", ".relay/browser/results/b/trace.zip", "zip"],
			[second, "video", ".relay/browser/results/b/video.webm", "webm"],
		]);
		expect(existsSync(join(worktreesDir, `${checked.task.id}.verify`))).toBe(false);
	});

	it("stops at a failing preparation step, names the stage, and runs no gate", async () => {
		const marker = join(root, "gate-ran");
		const checked = await request([`touch ${marker}`], { initialize: ["true"], maintenance: ["exit 4"] });

		const result = await new LocalCheckRunner({ repo, worktreesDir }).check(checked);

		expect(result.failedStage).toBe("maintenance");
		expect(result.report.passed).toBe(false);
		expect(result.report.runs.map((run) => [run.command, run.exitCode])).toEqual([["exit 4", 4]]);
		expect(result.files).toEqual([]);
		expect(existsSync(marker)).toBe(false);
	});

	it("stops at the first failing gate, keeping what the gates before it wrote", async () => {
		const marker = join(root, "third-ran");
		const first = `mkdir -p out && printf '%s' '${JUNIT_XML}' > out/a.xml`;
		const checked = await request([first, "exit 2", `touch ${marker}`], { junit: { [first]: "out" } });

		const result = await new LocalCheckRunner({ repo, worktreesDir }).check(checked);

		expect(result.report.passed).toBe(false);
		expect(result.report.runs.map((run) => run.exitCode)).toEqual([0, 2]);
		expect(result.files.map((found) => [found.kind, found.path])).toEqual([["junit", "out/a.xml"]]);
		expect(existsSync(marker)).toBe(false);
	});
});

describe("check files", () => {
	it("tells browser results apart by extension", () => {
		expect(
			["t.zip", "s.PNG", "s.jpg", "s.jpeg", "v.webm", "v.mp4", "notes.txt", "results.json", "noext"].map(
				browserFileKind,
			),
		).toEqual(["trace", "screenshot", "screenshot", "screenshot", "video", "video", undefined, undefined, undefined]);
	});

	it("keeps JUnit files first and leaves out whatever would pass the total cap", () => {
		const mb = 1024 * 1024;
		const kept = capFiles([
			sized("video", "big.webm", 120 * mb),
			sized("trace", "trace.zip", 90 * mb),
			sized("junit", "a.xml", 30 * mb),
			sized("screenshot", "shot.png", 40 * mb),
		]);

		expect(kept.map((found) => found.path)).toEqual(["a.xml", "big.webm", "shot.png"]);
		expect(kept.reduce((total, found) => total + found.content.byteLength, 0)).toBeLessThanOrEqual(
			MAX_CHECK_FILES_BYTES,
		);
	});
});

describe("runSupervisor with a check runner (D-50, D-51)", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;

	beforeEach(async () => {
		root = scratch("checks-supervisor-test-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
		events = new RunEventLog(join(root, "run"), "r1");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("runs the checks through the runner, keeps its files by digest, and logs the sandbox and its minutes", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const gate = "npm test";
		const checks = new FakeCheckRunner(() => ({
			where: "sandbox sbx-1",
			place: "a fresh sandbox (sbx-1) at commit abc",
			report: {
				passed: true,
				runs: [{ command: gate, exitCode: 0, timedOut: false, durationMs: 2100, output: "ok" }],
			},
			files: [
				file(gate, "junit", ".relay/junit/test.xml", JUNIT_XML),
				file(gate, "screenshot", ".relay/browser/results/home.png", "png-bytes"),
				file(gate, "trace", ".relay/browser/results/trace.zip", "zip-bytes"),
			],
			sandbox: {
				id: "sbx-1",
				template: "snap-1:default",
				minutes: 2.5,
				quota: { taskMinutes: 2.5, taskLimit: 60, dayMinutes: 12, dayLimit: 600 },
			},
		}));

		const summary = await runSupervisor({
			repo,
			store,
			runner: new WritingRunner(),
			checkRunner: checks,
			commands: commands([gate]),
			worktreesDir,
			events,
		});

		expect(summary.verified).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(checks.requests).toHaveLength(1);
		expect(checks.requests[0]).toMatchObject({
			attempt: 1,
			head: saved?.commit,
			base: "main",
			commands: { gates: [gate] },
		});
		expect(checks.requests[0]?.task.id).toBe(task.id);
		expect(saved?.history[0]?.gates).toEqual([
			expect.objectContaining({ command: gate, exitCode: 0, where: "sandbox sbx-1" }),
		]);

		const logged = readEvents(events).filter((event) => String(event.type).match(/^(check|quota)\./u));
		expect(logged.map((event) => event.type)).toEqual([
			"check.sandbox",
			"quota.tick",
			"check.tests",
			"check.artifact",
			"check.artifact",
		]);
		expect(logged[0]).toMatchObject({
			taskId: task.id,
			attempt: 1,
			sandboxId: "sbx-1",
			template: "snap-1:default",
			minutes: 2.5,
			commands: [{ command: gate, exitCode: 0, timedOut: false, durationMs: 2100 }],
			artifacts: [sha256(JUNIT_XML), sha256("png-bytes"), sha256("zip-bytes")],
		});
		expect(logged[1]).toMatchObject({ minutes: 2.5, taskMinutes: 2.5, taskLimit: 60, dayMinutes: 12, dayLimit: 600 });
		expect(logged[2]).toMatchObject({ command: gate, tests: 1, failed: 0, where: "sandbox sbx-1" });
		expect(logged[3]).toMatchObject({
			kind: "screenshot",
			path: ".relay/browser/results/home.png",
			digest: sha256("png-bytes"),
			artifact: `artifacts/${sha256("png-bytes")}.png`,
			bytes: 9,
		});
		expect(readFileSync(join(root, "run", `artifacts/${sha256("zip-bytes")}.zip`), "utf8")).toBe("zip-bytes");
		expect(readFileSync(join(root, "run", `artifacts/${sha256(JUNIT_XML)}.xml`), "utf8")).toBe(JUNIT_XML);

		const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
		expect(report).toContain("t0001 Create done.txt is done: its checks passed in a fresh sandbox of");
		expect(report).toContain("| loads | pass | 0 ms | sandbox sbx-1 |  |");
		expect(report).toContain("Browser results, kept by digest:");
		expect(report).toContain(
			`- screenshot \`${sha256("png-bytes").slice(0, 12)}\`, \`.relay/browser/results/home.png\` from \`npm test\` (9 B; artifacts/${sha256("png-bytes")}.png in the run's folder)`,
		);
		expect(report).toContain("Sandbox minutes: 2.5. Where checks ran: sandbox sbx-1.");
	});

	it("says in the report when the checks fell back to this machine because the sandbox minutes ran out", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const checks = new FakeCheckRunner(async (request) => ({
			...(await new LocalCheckRunner({ repo, worktreesDir }).check(request)),
			fallback: "the account's sandbox minutes are used up",
			quotaExhausted: true,
		}));

		await runSupervisor({
			repo,
			store,
			runner: new WritingRunner(),
			checkRunner: checks,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			events,
		});

		const logged = readEvents(events);
		expect(logged.filter((event) => event.type === "check.fallback")).toEqual([
			expect.objectContaining({
				taskId: task.id,
				attempt: 1,
				reason: "the account's sandbox minutes are used up",
				quotaExhausted: true,
			}),
		]);
		expect(logged.some((event) => event.type === "check.sandbox")).toBe(false);
		const [saved] = (await store.read()).tasks;
		const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
		expect(report).toContain(
			"- [ ] Sandbox minutes ran out, so the checks of t0001 Create done.txt ran local, not sandboxed",
		);
		expect(report).toContain("is done: its checks passed in a clean checkout of");
		expect(report).toContain("Sandbox minutes: 0. Where checks ran: local, not sandboxed.");
	});

	it("names the sandbox when a gate fails there, and retries with that failure", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		let calls = 0;
		const checks = new FakeCheckRunner(() => {
			calls += 1;
			const passed = calls > 1;
			return {
				where: `sandbox sbx-${calls}`,
				place: `a fresh sandbox (sbx-${calls}) at commit abc`,
				report: {
					passed,
					runs: [
						{
							command: "npm test",
							exitCode: passed ? 0 : 1,
							timedOut: false,
							durationMs: 10,
							output: passed ? "" : "1 failing",
						},
					],
				},
				files: [],
				sandbox: { id: `sbx-${calls}`, template: "snap-1:default", minutes: 1 },
			};
		});
		const requests: RunRequest[] = [];
		const runner: TaskRunner = {
			async run(request) {
				requests.push(request);
				writeFileSync(join(request.cwd, `try-${request.attempt}.txt`), "x\n");
				return {};
			},
		};

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			checkRunner: checks,
			commands: commands(["npm test"]),
			worktreesDir,
			events,
		});

		expect(summary).toMatchObject({ verified: 1, retried: 1 });
		expect(requests[1]?.retry?.failure).toContain("a fresh sandbox (sbx-1) at commit abc");
		expect(requests[1]?.retry?.failure).toContain(
			"That sandbox holds only committed files; anything git ignores in the task's copy of the repository is not there.",
		);
		expect(requests[1]?.retry?.failure).toContain("1 failing");
		const [saved] = (await store.read()).tasks;
		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).toContain("Sandbox minutes: 2. Where checks ran: sandbox sbx-2.");
	});

	it("names the preparation stage that failed in a sandbox", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const checks = new FakeCheckRunner(() => ({
			where: "sandbox sbx-1",
			place: "a fresh sandbox (sbx-1) at commit abc",
			failedStage: "initialize",
			report: {
				passed: false,
				runs: [{ command: "true", exitCode: 1, timedOut: false, durationMs: 10, output: "ERESOLVE" }],
			},
			files: [],
		}));

		await runSupervisor({
			repo,
			store,
			runner: new WritingRunner(),
			checkRunner: checks,
			// The worktree runs `initialize` too, so it must pass here and fail only in the sandbox.
			commands: commands(["npm test"], { initialize: ["true"] }),
			worktreesDir,
		});

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("parked");
		expect(saved?.parkedReason).toContain(
			"Preparing a fresh sandbox (sbx-1) at commit abc failed during initialize.",
		);
		expect(saved?.history.at(-1)?.failingCommand).toBe("true");
	});

	it("keeps browser results under .relay/browser/results out of the task's commits (D-51)", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const runner: TaskRunner = {
			async run({ cwd }) {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
				mkdirSync(join(cwd, ".relay", "browser", "results"), { recursive: true });
				writeFileSync(join(cwd, ".relay", "browser", "results", "shot.png"), "png");
				return {};
			},
		};

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(git(repo, "show", "--name-only", "--format=", `${task.branch}~1`)).toBe("done.txt");
	});
});
