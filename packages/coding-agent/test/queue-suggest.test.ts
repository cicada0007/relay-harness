/**
 * The F4 screen in the terminal (REPO-11): `relay queue suggest`, and a queue's first run once setup is done. A real
 * repository with no GitHub origin, so issues never contribute and nothing reaches the network; the agent directory is
 * a scratch folder.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	emptySetupRecord,
	QueueStore,
	queueDirFor,
	resolveRepoIdentity,
	type SetupRecord,
	writeSetupRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { offerFirstTask, runQueueCommand, supervisorHome } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const AT = "2026-09-19T10:00:00.000Z";

/** What setup kept when `npm test` failed with one named test and lint failed with two errors. */
function setupFound(): SetupRecord {
	return {
		...emptySetupRecord(AT),
		base: "main",
		commit: "abcdef1234567890",
		unverified: [
			{
				field: "test",
				command: "npm test",
				reason: "exit 1, 1 passed, 1 failed",
				at: AT,
				tests: { tests: 2, failed: 1, skipped: 0 },
				failing: [
					{ suite: "test", name: "takes the discount off once", file: "test/cart.test.js", message: "8.1 !== 9" },
				],
			},
			{
				field: "lint",
				command: "npm run lint",
				reason: "exit 1",
				at: AT,
				lint: { errors: 2, files: ["src/cart.js"], lines: ["src/cart.js:3:1: no-console Unexpected console"] },
			},
		],
	};
}

describe("relay queue suggest (REPO-11)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	let errorSpy: MockInstance<typeof console.error>;

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
	const logged = () => errorSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-suggest-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		mkdirSync(join(repo, "src"));
		mkdirSync(join(repo, "test"));
		writeFileSync(join(repo, "src", "cart.js"), "// FIXME: the discount is taken off twice\nmodule.exports = {};\n");
		writeFileSync(join(repo, "test", "cart.test.js"), "require('node:test');\n");
		git(repo, "add", "-A");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		queueDir = queueDirFor(supervisorHome(), await resolveRepoIdentity(repo));
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		errorSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("shows three first tasks with why each, says why issues are missing, and adds nothing without an answer", async () => {
		await writeSetupRecord(queueDir, setupFound());

		expect(await runQueueCommand(["suggest"], repo)).toBe(0);

		const screen = printed();
		expect(screen).toMatch(/^Three things Relay could do first on local\/repo-[0-9a-f]+:$/mu);
		expect(screen).toContain(
			"  1  Fix the failing test in test/cart.test.js\n     found during setup, failing under `npm test`",
		);
		expect(screen).toContain(
			"  2  Fix the 2 lint errors in src/cart.js\n     found during setup: `npm run lint` reported 2 errors",
		);
		expect(screen).toContain("  3  Resolve the FIXME in src/cart.js\n     1 FIXME note in a 3-line file");
		expect(screen).toContain("  Or type your own task.");
		expect(screen).toContain("  open issues are not among these: origin is not a GitHub repository");
		expect(screen).toContain("Add one with: relay queue suggest --pick <number>");
		expect((await new QueueStore(queueDir).read()).tasks).toEqual([]);
	});

	it("adds the chosen suggestion as a task with its brief, and starts nothing", async () => {
		await writeSetupRecord(queueDir, setupFound());

		expect(await runQueueCommand(["suggest", "--pick", "1"], repo)).toBe(0);

		const [task, ...others] = (await new QueueStore(queueDir).read()).tasks;
		expect(others).toEqual([]);
		expect(task).toMatchObject({
			id: "t0001",
			title: "Fix the failing test in test/cart.test.js",
			status: "queued",
			attempts: 0,
			source: { kind: "text" },
		});
		expect(task?.brief).toBe(
			[
				"Fix the failing test in test/cart.test.js",
				"During setup, `npm test` failed on main at abcdef1234 (1 of 2 tests failed in all). This test fails:",
				"- takes the discount off once: 8.1 !== 9",
				"Make it pass by fixing the code under test. Change a test only when the test itself is wrong, and say why in the report. Run `npm test` to check: the task is done when it passes as a whole.",
			].join("\n\n"),
		);
		// REPO-06: the task carries the command it was chosen to fix, which the run tries on its branch once it is verified.
		expect(task?.fixes).toEqual({ field: "test", command: "npm test" });
		expect(printed()).toContain("t0001  queued  normal  Fix the failing test in test/cart.test.js");
		expect(printed()).toContain("Queued, not started. `relay queue run` runs it.");

		// Once it is in the queue it is not suggested again.
		logSpy.mockClear();
		expect(await runQueueCommand(["suggest"], repo)).toBe(0);
		expect(printed()).not.toContain("Fix the failing test in test/cart.test.js");
	});

	it("links a lint fix to its command, and adds your own text with no link (REPO-06)", async () => {
		await writeSetupRecord(queueDir, setupFound());

		expect(await runQueueCommand(["suggest", "--pick", "2"], repo)).toBe(0);
		expect(await runQueueCommand(["add", "Write the changelog for 1.2"], repo)).toBe(0);

		const [lint, own] = (await new QueueStore(queueDir).read()).tasks;
		expect(lint).toMatchObject({
			title: "Fix the 2 lint errors in src/cart.js",
			fixes: { field: "lint", command: "npm run lint" },
		});
		expect(own?.title).toBe("Write the changelog for 1.2");
		expect(own?.fixes).toBeUndefined();
	});

	it("refuses a number no suggestion has", async () => {
		await writeSetupRecord(queueDir, setupFound());

		await expect(runQueueCommand(["suggest", "--pick", "9"], repo)).rejects.toThrow(
			"There is no suggestion 9: choose 1-3.",
		);
		await expect(runQueueCommand(["suggest", "--pick", "0"], repo)).rejects.toThrow(
			"--pick takes a positive whole number.",
		);
	});

	it("asks again after a number with no suggestion, and adds the person's own task as text", async () => {
		await writeSetupRecord(queueDir, setupFound());
		const identity = await resolveRepoIdentity(repo);
		const store = await QueueStore.init(queueDir, { repo: identity, baseBranch: "main" });
		const answers = ["7", "Write the changelog for 1.2"];
		const questions: string[] = [];
		const lines: string[] = [];

		const task = await offerFirstTask(
			{ identity, dir: queueDir, store },
			{
				print: (line) => lines.push(line),
				ask: async (question) => {
					questions.push(question);
					return answers.shift();
				},
			},
		);

		expect(questions).toEqual([
			"\nChoose 1-3, or type your own task (Enter to leave it for now): ",
			"\nChoose 1-3, or type your own task (Enter to leave it for now): ",
		]);
		expect(lines).toContain("There is no suggestion 7: choose 1-3.");
		expect(task).toMatchObject({ title: "Write the changelog for 1.2", brief: "Write the changelog for 1.2" });
		expect((await store.read()).tasks).toHaveLength(1);
	});

	it("asks the plan's gate before the question, so nobody chooses a task Free then refuses (D-63)", async () => {
		await writeSetupRecord(queueDir, setupFound());
		// Another repository's queue has work in it: Free takes one repository's queue at a time.
		const other = { owner: "acme", name: "other", path: join(root, "other"), github: "acme/other" };
		const busy = await QueueStore.init(queueDirFor(supervisorHome(), other), { repo: other, baseBranch: "main" });
		await busy.addTask({ title: "Work elsewhere", brief: "…" });
		const identity = await resolveRepoIdentity(repo);
		const store = await QueueStore.init(queueDir, { repo: identity, baseBranch: "main" });
		const questions: string[] = [];

		await expect(
			offerFirstTask(
				{ identity, dir: queueDir, store },
				{
					print: () => {},
					ask: async (question) => {
						questions.push(question);
						return "1";
					},
				},
			),
		).rejects.toThrow("acme/other");
		await expect(runQueueCommand(["suggest", "--pick", "1"], repo)).rejects.toThrow("acme/other");

		expect(questions).toEqual([]);
		expect((await store.read()).tasks).toEqual([]);
	});

	it("adds nothing when the person presses Enter", async () => {
		const store = await QueueStore.init(queueDir, { repo: await resolveRepoIdentity(repo), baseBranch: "main" });
		const lines: string[] = [];

		const task = await offerFirstTask(
			{ identity: await resolveRepoIdentity(repo), dir: queueDir, store },
			{ print: (line) => lines.push(line), ask: async () => "" },
		);

		expect(task).toBeUndefined();
		expect(lines).toContain(
			"  failing tests and lint errors are not among these: setup has not run on this machine yet",
		);
		expect(lines.at(-1)).toMatch(/^Nothing added\. Add one with: relay queue suggest --pick <number>/u);
		expect((await store.read()).tasks).toEqual([]);
	});

	it("ends a queue's first run with the suggestions in its log, once setup is done", async () => {
		// Nothing here for setup to detect, so the run stops for want of a gate, after the F4 lines.
		expect(await runQueueCommand(["run"], repo)).toBe(1);

		const log = logged();
		expect(log).toMatch(/\] One thing Relay could do first on local\/repo-[0-9a-f]+:$/mu);
		expect(log).toContain("  1  Resolve the FIXME in src/cart.js");
		expect(log).toContain("Add one with: relay queue suggest --pick <number>");
		expect(log.indexOf("One thing Relay could do first")).toBeLessThan(
			log.indexOf("has no test, lint or build command"),
		);
		expect((await new QueueStore(queueDir).read()).tasks).toEqual([]);
	});
});
