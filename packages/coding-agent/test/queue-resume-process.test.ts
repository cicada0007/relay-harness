/**
 * D-40's done check with real processes, under Node 22 (D-21). A queue run is killed with SIGKILL while its tool call is
 * still running. The next run resumes the attempt, closes that call instead of running it again, and finishes the
 * attempt within the turn budget the first run started.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { QueueStore } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IN_FLIGHT_TOOL_RESULT } from "../src/core/in-flight-tools.js";
import { readTurnCheckpoint } from "../src/core/turn-checkpoint.js";

const childPath = resolve(__dirname, "fixtures/queue-resume-child.ts");
// The loader runs the child in one process, so SIGKILL reaches the queue run itself rather than a wrapper around it.
const tsxLoader = pathToFileURL(resolve(__dirname, "../../../node_modules/tsx/dist/esm/index.mjs")).href;
const tsconfigPath = resolve(__dirname, "../../../tsconfig.json");

interface QueueRun {
	child: ChildProcess;
	output: string;
	exited: Promise<number | null>;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function startRun(root: string, run: "first" | "second"): QueueRun {
	const child = spawn(process.execPath, ["--import", tsxLoader, childPath, root, run], {
		cwd: root,
		env: { ...process.env, TSX_TSCONFIG_PATH: tsconfigPath },
		stdio: ["ignore", "pipe", "pipe"],
	});
	const handle: QueueRun = {
		child,
		output: "",
		exited: new Promise((resolveExit) => {
			child.on("exit", (code) => resolveExit(code));
		}),
	};
	child.stdout?.on("data", (chunk: Buffer) => {
		handle.output += chunk.toString();
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		handle.output += chunk.toString();
	});
	return handle;
}

async function waitFor(run: QueueRun, what: string, condition: () => boolean, timeoutMs = 90_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (run.child.exitCode !== null || run.child.signalCode !== null) {
			throw new Error(`The run exited before ${what}:\n${run.output}`);
		}
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for ${what}:\n${run.output}`);
		}
		await new Promise((resolveWait) => setTimeout(resolveWait, 100));
	}
}

describe("a queue run killed while its tool call runs (D-40)", () => {
	let root: string;
	const runs: QueueRun[] = [];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "queue-resume-process-"));
	});

	afterEach(() => {
		for (const run of runs.splice(0)) {
			run.child.kill("SIGKILL");
		}
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	it("resumes the attempt without running the killed call again, within the budget it started", async () => {
		const repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		const store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		const { task } = await store.addTask({
			title: "Write the marker",
			brief: "Append one line to marker.txt.",
			budgets: { turns: 4 },
		});
		const sessions = join(root, "state", "sessions");
		const hasCheckpoint = () =>
			existsSync(sessions) &&
			readdirSync(sessions, { recursive: true, encoding: "utf8" }).some((path) => path.endsWith(".checkpoint.json"));

		const first = startRun(root, "first");
		runs.push(first);
		await waitFor(
			first,
			"its tool call to start after the first checkpoint",
			() => existsSync(join(root, "tool-started")) && hasCheckpoint(),
		);
		first.child.kill("SIGKILL");
		await first.exited;

		const [killed] = (await store.read()).tasks;
		expect(killed?.status).toBe("running");
		expect(readFileSync(join(root, "worktrees", task.id, "marker.txt"), "utf8")).toBe("once\n");
		expect(readTurnCheckpoint(killed?.sessionFile ?? "")).toMatchObject({ attempt: 1, turns: 1 });

		const second = startRun(root, "second");
		runs.push(second);
		expect(await second.exited, second.output).toBe(0);

		const [saved] = (await store.read()).tasks;
		expect(saved?.status, `${saved?.lastFailure}\n${second.output}`).toBe("verified");
		expect(saved?.attempts).toBe(1);
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["interrupted", "verified"]);
		expect(saved?.history.reduce((total, entry) => total + (entry.turns ?? 0), 0)).toBe(4);
		expect(git(repo, "show", `${task.branch}:marker.txt`)).toBe("once");
		const transcript = readFileSync(saved?.sessionFile ?? "", "utf8");
		expect(transcript).toContain(IN_FLIGHT_TOOL_RESULT);
		expect(transcript).toContain("stopped part-way through attempt 1 of 2, after 1 of its 4 turns");
	}, 240_000);
});
