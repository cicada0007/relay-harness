/**
 * Y on the task card started nothing in 0.6.126 (3 Nov 2026). The founder's chat folded the card, drew no agent block
 * and left the task queued; eight tries left "8 queued", and the queue's runs/unattended.log ended in eight lines of
 * `Error: Unknown option: --attached-to`.
 *
 * Root cause: the chat starts the queue's run as a child of itself, `<execPath> [execArgv] <process.argv[1]> queue run
 * --attached-to <pid>`. In the native build (bun --compile) `process.argv[1]` is the bundle's virtual path
 * `/$bunfs/root/relay`, so the child's own arguments began with that path: not the `queue` command, and the top-level
 * parser refused `--attached-to`. Tests ran from source, where argv[1] is a real script, so nothing failed.
 *
 * These tests hold the three parts of the fix: every child Relay launches of itself goes through one helper that
 * starts a native build with its arguments alone; a run that stops before it takes the queue is said in the chat with
 * its cause; and a retry does not add the task a second time. `scripts/check-binary-launch.mjs` checks the same
 * helper inside a real bun-compiled binary, as a release step.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { QueueStore } from "@relay/supervisor";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, describe, expect, test } from "vitest";
import { createCliSubprocessLaunchSpec } from "../src/cli/subprocess-launch.js";
import { runStopCause, startUnattendedRun, waitForRunStart } from "../src/core/queue/control.js";
import { understandRequest } from "../src/core/tasks/draft.js";
import type { ChatSurfaceHost } from "../src/modes/interactive/components/chat-surface.js";
import { startProblem, TaskCard } from "../src/modes/interactive/components/task-card.js";
import { queueStartPorts, RunDidNotStartError } from "../src/modes/interactive/components/task-card-ports.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const VIRTUAL_ENTRY = "/$bunfs/root/relay";
const REQUEST = "add a size limit of 10 MB to upload in upload.js and reject larger files";
const flush = async () => {
	for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const folders: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-launch-"));
	folders.push(dir);
	return dir;
}

/** The chat around a card, as much as a card uses. */
function chatHost(): ChatSurfaceHost {
	let editor = "";
	return {
		requestRender: () => {},
		columns: () => 120,
		rows: () => 40,
		cwd: () => "/repo",
		now: () => 10_000,
		board: () => undefined,
		refreshBoard: async () => undefined,
		appendToChat: () => {},
		isLatestInChat: () => true,
		focus: () => {},
		focusEditor: () => {},
		editorText: () => editor,
		setEditorText: (text: string) => {
			editor = text;
		},
		typeIntoEditor: () => {},
		openUrl: () => {},
		runTaskVerb: async () => {},
		showOverlay: () => ({}) as never,
		showStatus: () => {},
		isStreaming: () => false,
	} as unknown as ChatSurfaceHost;
}

beforeAll(() => {
	initTheme("dark");
});

afterEach(() => {
	for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the command a child of Relay is started with", () => {
	test("a native build starts `queue run --attached-to` with its arguments alone, never its virtual entry path", () => {
		const args = ["queue", "run", "--attached-to", "4242", "--model", "standin/standin-1"];
		const launch = createCliSubprocessLaunchSpec(
			args,
			"/home/u/.relay/versions/9.9.9/relay",
			[],
			VIRTUAL_ENTRY,
			true,
		);
		expect(launch).toEqual({ command: "/home/u/.relay/versions/9.9.9/relay", args });
		expect(launch.args.join(" ")).not.toContain("$bunfs");
	});

	test("under Node it is node, its flags, the entry script, then the arguments", () => {
		const launch = createCliSubprocessLaunchSpec(
			["queue", "run", "--attached-to", "4242"],
			"/usr/bin/node",
			["--import", "tsx"],
			"/repo/dist/cli.js",
			false,
		);
		expect(launch).toEqual({
			command: "/usr/bin/node",
			args: ["--import", "tsx", "/repo/dist/cli.js", "queue", "run", "--attached-to", "4242"],
		});
	});

	test("no source file starts Relay by hand with process.execPath and argv[1]; they all use the helper", () => {
		const src = join(__dirname, "..", "src");
		const offenders: string[] = [];
		const walk = (dir: string) => {
			for (const name of readdirSync(dir)) {
				const path = join(dir, name);
				if (statSync(path).isDirectory()) walk(path);
				else if (path.endsWith(".ts") && !path.endsWith("subprocess-launch.ts")) {
					const text = readFileSync(path, "utf8");
					// spawn(process.execPath, …) / spawnSync(process.execPath, …), on one line or across lines.
					if (/spawn(?:Sync)?\(\s*process\.execPath\s*,/u.test(text)) offenders.push(relative(src, path));
					// The pre-fix /update relaunch: the link or execPath, then argv[1] passed on.
					if (/\.\.\.process\.execArgv,\s*entrypoint/u.test(text)) offenders.push(relative(src, path));
				}
			}
		};
		walk(src);
		expect(offenders).toEqual([]);
	});
});

describe("a run that stops before it takes the queue is said, never a silent vanish", () => {
	test("the founder's log: the cause is the refused option", () => {
		const log = [
			"Queue for cicada0007/linkly: 5 verified  ·  not running",
			"  last run report  /Users/x/.relay/agent/supervisor/cicada0007/linkly/reports/r.md",
			"Error: Unknown option: --attached-to",
		].join("\n");
		expect(runStopCause(log)).toBe("Unknown option: --attached-to");
	});

	test("a repository with nothing to verify with: the cause is the blueprint line, not the 'saved' line before it", () => {
		const log = [
			"[2026-11-02T21:19:06.647Z] detected: nothing recognised",
			"[2026-11-02T21:19:06.781Z] saved /r/.relay/blueprint.yaml, not committed: no commands",
			".relay/blueprint.yaml has no test, lint or build command, so no task could be verified. Add one and run again.",
			"[2026-11-02T21:19:06.791Z] run report /h/.relay/agent/supervisor/local/r/reports/x.md",
			"Queue for local/r: 2 queued  ·  not running",
			"  last run report  /h/.relay/agent/supervisor/local/r/reports/x.md",
		].join("\n");
		expect(runStopCause(log)).toBe(
			".relay/blueprint.yaml has no test, lint or build command, so no task could be verified. Add one and run again.",
		);
	});

	test("a started child that exits at once is a stop, with the cause from this start's lines only", async () => {
		const dir = scratch();
		const queueDir = join(dir, "queue");
		const child = join(dir, "child.mjs");
		writeFileSync(child, 'console.error("Error: Unknown option: --attached-to"); process.exit(1);\n');
		const started = await startUnattendedRun({
			repoPath: dir,
			queueDir,
			attachedTo: process.pid,
			entrypoint: child,
			execArgv: [],
		});
		const outcome = await waitForRunStart(queueDir, started, { waitMs: 10_000, pollMs: 20 });
		expect(outcome).toEqual({
			kind: "stopped",
			cause: "Unknown option: --attached-to",
			logFile: join(queueDir, "runs", "unattended.log"),
		});
		// A second start reads only its own lines, not the first one's.
		writeFileSync(child, 'console.error("Error: something else entirely failed"); process.exit(1);\n');
		const again = await startUnattendedRun({ repoPath: dir, queueDir, entrypoint: child, execArgv: [] });
		const second = await waitForRunStart(queueDir, again, { waitMs: 10_000, pollMs: 20 });
		expect(second.kind === "stopped" && second.cause).toBe("something else entirely failed");
	});

	test("a child that takes the queue (its pid file) counts as started", async () => {
		const dir = scratch();
		const queueDir = join(dir, "queue");
		const child = join(dir, "child.mjs");
		writeFileSync(
			child,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(queueDir, "supervisor.pid"))}, String(process.pid));
setTimeout(() => process.exit(0), 3000);
`,
		);
		const started = await startUnattendedRun({ repoPath: dir, queueDir, entrypoint: child, execArgv: [] });
		try {
			expect(await waitForRunStart(queueDir, started, { waitMs: 10_000, pollMs: 20 })).toEqual({ kind: "started" });
		} finally {
			if (started.pid) process.kill(started.pid, "SIGTERM");
			await started.exited;
		}
	});

	test("a run still getting ready after the wait is not a failure; it is watched on", async () => {
		const dir = scratch();
		const never = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(() => {});
		const outcome = await waitForRunStart(
			join(dir, "queue"),
			{ logFile: join(dir, "log"), exited: never },
			{ waitMs: 60, pollMs: 10 },
		);
		expect(outcome.kind).toBe("starting");
	});

	test("with the task: a run that holds the queue but stops before taking the task is a stop (blueprint, plan)", async () => {
		const dir = scratch();
		const queueDir = join(dir, "queue");
		const store = await QueueStore.init(queueDir, { repo: { path: dir, name: "repo" } as never, baseBranch: "main" });
		const { task } = await store.addTask({ title: "Size limit", brief: "add a size limit" });
		const child = join(dir, "child.mjs");
		// What a real run does in a repository with nothing to verify with: takes the queue, then stops, task queued.
		writeFileSync(
			child,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(queueDir, "supervisor.pid"))}, String(process.pid));
setTimeout(() => {
	console.log(".relay/blueprint.yaml has no test, lint or build command, so no task could be verified. Add one and run again.");
	console.log("Queue for local/repo: 1 queued  ·  not running");
	process.exit(0);
}, 300);
`,
		);
		const started = await startUnattendedRun({ repoPath: dir, queueDir, entrypoint: child, execArgv: [] });
		const outcome = await waitForRunStart(queueDir, started, { taskId: task.id, waitMs: 10_000, pollMs: 20 });
		expect(outcome).toEqual({
			kind: "stopped",
			cause: ".relay/blueprint.yaml has no test, lint or build command, so no task could be verified. Add one and run again.",
			logFile: join(queueDir, "runs", "unattended.log"),
		});
	});

	test("with the task: once the task leaves the queue the run took it", async () => {
		const dir = scratch();
		const queueDir = join(dir, "queue");
		const store = await QueueStore.init(queueDir, { repo: { path: dir, name: "repo" } as never, baseBranch: "main" });
		const { task } = await store.addTask({ title: "Size limit", brief: "add a size limit" });
		const never = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(() => {});
		const watching = waitForRunStart(
			queueDir,
			{ logFile: join(dir, "log"), exited: never },
			{ taskId: task.id, waitMs: 5_000, pollMs: 10 },
		);
		await store.removeTask(task.id);
		expect(await watching).toEqual({ kind: "started" });
	});

	test("the chat's real ports: a run that stops before taking the added task throws, with its cause", async () => {
		const dir = scratch();
		const repo = join(dir, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		writeFileSync(join(repo, "a.js"), "export const a = 1;\n");
		execFileSync("git", ["-C", repo, "add", "."]);
		execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
		const agentDir = join(dir, "agent");
		const child = join(dir, "child.mjs");
		writeFileSync(child, 'console.error("Error: Unknown option: --attached-to"); process.exit(1);\n');
		const ports = queueStartPorts(repo, {
			agentDir,
			startRun: (input) =>
				startUnattendedRun({ ...input, attachedTo: process.pid, entrypoint: child, execArgv: [] }),
		});
		const draft = await understandRequest(REQUEST, { meta: false, max: 8, now: () => 1_000 });
		const added = await ports.add(draft);
		const stoppedLater: RunDidNotStartError[] = [];
		const error = await ports
			.run({ taskId: added.taskId, stopped: (each) => stoppedLater.push(each) })
			.then(() => undefined)
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(RunDidNotStartError);
		expect((error as RunDidNotStartError).reason).toBe("Unknown option: --attached-to");
		expect(stoppedLater).toEqual([]);
	});

	test("a stop after the wait reaches the folded card as one line under the request", async () => {
		let stop: (error: RunDidNotStartError) => void = () => {};
		const host = chatHost();
		const card = new TaskCard(host, REQUEST, {
			understand: (request) => understandRequest(request, { meta: false, max: 8, now: () => 1_000 }),
			start: {
				add: async () => ({ taskId: "t1", name: "size-limit" }),
				run: async (watch) => {
					stop = (error) => watch?.stopped(error);
					return "started";
				},
			},
			sendToChat: () => {},
		});
		await card.open();
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("settled");
		expect(stripAnsi(card.render(120).join("\n")).trim()).toBe(`› ${REQUEST}`);
		stop(new RunDidNotStartError("No test command to verify with", "/q/runs/unattended.log"));
		const shown = stripAnsi(card.render(120).join(" ")).replace(/\s+/gu, " ");
		expect(shown).toContain(
			"Your task didn't start: its run stopped before it took it (No test command to verify with). It's still queued: relay queue run starts it again; relay doctor checks this install, and the run's log is /q/runs/unattended.log.",
		);
	});

	test("the card says it in one line: didn't start, why, still queued, y again, doctor and the log", () => {
		const line = startProblem(
			"start",
			new RunDidNotStartError("Unknown option: --attached-to", "/nowhere/supervisor/o/linkly/runs/unattended.log"),
		);
		expect(line).toBe(
			"Your task didn't start: its run stopped before it took it (Unknown option: --attached-to). It's still queued: press y to try again; relay doctor checks this install, and the run's log is /nowhere/supervisor/o/linkly/runs/unattended.log.",
		);
		expect(line).not.toContain("\n");
	});

	test("on the card: the line shows, the card asks again, and y retries the start without adding the task twice", async () => {
		let adds = 0;
		let runs = 0;
		const host = chatHost();
		const card = new TaskCard(host, REQUEST, {
			understand: (request) => understandRequest(request, { meta: false, max: 8, now: () => 1_000 }),
			start: {
				add: async () => {
					adds += 1;
					return { taskId: "t1", name: "size-limit" };
				},
				run: async () => {
					runs += 1;
					if (runs === 1) throw new RunDidNotStartError("Unknown option: --attached-to", "/q/runs/unattended.log");
					return "started";
				},
			},
			sendToChat: () => {},
		});
		await card.open();
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("gate");
		const shown = stripAnsi(card.render(120).join(" ")).replace(/\s+/gu, " ");
		expect(shown).toContain(
			"Your task didn't start: its run stopped before it took it (Unknown option: --attached-to).",
		);
		expect(shown).toContain("press y to try again");
		card.handleInput("y");
		await flush();
		expect(card.state()).toBe("settled");
		expect(adds).toBe(1);
		expect(runs).toBe(2);
	});
});
