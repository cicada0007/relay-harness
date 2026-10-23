/**
 * D-97: `relay queue add --after` takes several tasks while workflows are switched on, as repeated flags or one list,
 * and exactly one, in the words it always had, while they are off.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { runQueueCommand, supervisorHome } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { afterIds, WORKFLOWS_ENV } from "../src/core/workflows/switch.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("afterIds", () => {
	it("reads one task, repeated flags and a comma list, each task once", () => {
		expect(afterIds(undefined, false)).toBeUndefined();
		expect(afterIds(["t0001"], false)).toEqual(["t0001"]);
		expect(afterIds(["t0001", "t0002,t0003", " t0001 "], true)).toEqual(["t0001", "t0002", "t0003"]);
		expect(() => afterIds(["t0001", "t0002"], false)).toThrow("A task builds on one task: give one --after.");
		expect(() => afterIds(["t0001,t0002"], false)).toThrow("give one --after");
		expect(() => afterIds([" , "], true)).toThrow("--after needs the id of a task to build on.");
	});
});

describe("relay queue add --after with several tasks", () => {
	let root: string;
	let repo: string;
	let previousAgentDir: string | undefined;
	let previousSwitch: string | undefined;
	let logSpy: MockInstance<typeof console.log>;

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-after-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		previousSwitch = process.env[WORKFLOWS_ENV];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		if (previousSwitch === undefined) delete process.env[WORKFLOWS_ENV];
		else process.env[WORKFLOWS_ENV] = previousSwitch;
		rmSync(root, { recursive: true, force: true });
	});

	async function queued() {
		const identity = await resolveRepoIdentity(repo);
		return (await new QueueStore(queueDirFor(supervisorHome(), identity)).read()).tasks;
	}

	it("refuses more than one while workflows are off, and adds nothing", async () => {
		delete process.env[WORKFLOWS_ENV];
		await runQueueCommand(["add", "First"], repo);
		await runQueueCommand(["add", "Second"], repo);

		await expect(runQueueCommand(["add", "Both", "--after", "t0001", "--after", "t0002"], repo)).rejects.toThrow(
			"A task builds on one task: give one --after.",
		);
		await expect(runQueueCommand(["add", "Both", "--after", "t0001,t0002"], repo)).rejects.toThrow(
			"give one --after",
		);
		expect(await runQueueCommand(["add", "One", "--after", "t0001"], repo)).toBe(0);
		expect((await queued()).map((task) => task.dependsOn)).toEqual([undefined, undefined, "t0001"]);
	});

	it("adds a task built on several while workflows are on, and lists what it waits for", async () => {
		process.env[WORKFLOWS_ENV] = "1";
		await runQueueCommand(["add", "First"], repo);
		await runQueueCommand(["add", "Second"], repo);

		expect(await runQueueCommand(["add", "Both", "--after", "t0001", "--after", "t0002"], repo)).toBe(0);
		expect(await runQueueCommand(["add", "Listed", "--after", "t0002,t0001"], repo)).toBe(0);

		expect(printed()).toContain("t0003  queued  normal  Both  (after t0001 and t0002)");
		expect((await queued()).map((task) => task.dependsOn)).toEqual([
			undefined,
			undefined,
			["t0001", "t0002"],
			["t0002", "t0001"],
		]);
		logSpy.mockClear();
		expect(await runQueueCommand(["list"], repo)).toBe(0);
		expect(printed()).toContain("after t0001 and t0002");
	});
});
