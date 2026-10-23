import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Blueprint, DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY } from "../src/blueprint.js";
import { workingTreeChanges } from "../src/git.js";
import {
	applySetupSteps,
	commandsAwaitingMerge,
	describeBlueprintContents,
	emptySetupRecord,
	formatDeferred,
	formatSetupDuration,
	formatSetupStep,
	pendingSetupCommands,
	projectSetup,
	readSetupRecord,
	recordBranchPass,
	recordFoundBlueprint,
	runSetupStep,
	type SetupRecord,
	type SetupStep,
	setupRecordPath,
	updateSetupRecord,
	verifiedBlueprint,
	writeSetupRecord,
} from "../src/setup.js";
import { initRepo, scratch } from "./helpers.js";

const AT = "2026-09-18T10:00:00.000Z";

function blueprintWith(fields: Partial<Blueprint>): Blueprint {
	return {
		initialize: [],
		maintenance: [],
		test: [],
		lint: [],
		build: [],
		browserTests: [],
		services: [],
		secrets: [],
		scope: { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
		junit: {},
		...fields,
	};
}

describe("the line each setup command reads as (REPO-03)", () => {
	it("gives the field, the command, the test counts from JUnit and the time", () => {
		const passed: SetupStep = {
			field: "test",
			command: "npm test",
			outcome: "passed",
			exitCode: 0,
			durationMs: 18_340,
			tests: { tests: 42, failed: 0, skipped: 0 },
		};
		expect(formatSetupStep(passed)).toBe("✓ test         npm test   42 passed, 0 failed   18.3 s");
	});

	it("says ok for a pass without JUnit, and the exit code for a failure", () => {
		expect(
			formatSetupStep({
				field: "initialize",
				command: "npm ci",
				outcome: "passed",
				exitCode: 0,
				durationMs: 41_000,
			}),
		).toBe("✓ initialize   npm ci   ok   41.0 s");
		expect(
			formatSetupStep({ field: "lint", command: "npm run lint", outcome: "failed", exitCode: 1, durationMs: 2_100 }),
		).toBe("✗ lint         npm run lint   exit 1   2.1 s");
	});

	it("keeps a failing test run's counts, skipped tests included, and says when a command timed out", () => {
		expect(
			formatSetupStep({
				field: "test",
				command: "pytest",
				outcome: "failed",
				exitCode: 1,
				durationMs: 63_000,
				tests: { tests: 214, failed: 2, skipped: 3 },
			}),
		).toBe("✗ test         pytest   exit 1, 209 passed, 2 failed, 3 skipped   1 min 3 s");
		expect(
			formatSetupStep({
				field: "build",
				command: "make",
				outcome: "timed out",
				exitCode: null,
				durationMs: 1_200_000,
			}),
		).toBe("✗ build        make   timed out   20 min");
	});

	it("marks a command the guard put off as not yet verified", () => {
		expect(formatDeferred({ field: "build", command: "npm run build", reason: "put off" })).toBe(
			"· build        npm run build   not yet verified",
		);
	});

	it("reads a wait in seconds under a minute, then minutes and seconds", () => {
		expect(formatSetupDuration(2_140)).toBe("2.1 s");
		expect(formatSetupDuration(59_900)).toBe("59.9 s");
		expect(formatSetupDuration(59_960)).toBe("1 min");
		expect(formatSetupDuration(60_000)).toBe("1 min");
		expect(formatSetupDuration(125_000)).toBe("2 min 5 s");
	});
});

describe("the ten-minute guard's projection", () => {
	it("takes each command still to run at the average of the runs so far", () => {
		expect(projectSetup(9 * 60_000, 3, 1)).toEqual({
			elapsedMs: 9 * 60_000,
			perCommandMs: 3 * 60_000,
			projectedMs: 12 * 60_000,
		});
		expect(projectSetup(90_000, 3, 1).projectedMs).toBe(120_000);
		expect(projectSetup(5_000, 0, 2).projectedMs).toBe(15_000);
	});
});

describe("runSetupStep", () => {
	let dir: string;

	beforeEach(() => {
		dir = scratch("setup-step-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const junit = (failed: number) =>
		`<testsuite name="s"><testcase name="a"/><testcase name="b"/>${Array.from({ length: failed }, (_, index) => `<testcase name="f${index}"><failure message="no"/></testcase>`).join("")}</testsuite>`;

	it("reads the counts from every XML file in a JUnit folder the command wrote", async () => {
		writeFileSync(join(dir, "one.xml"), junit(0));
		const command = `mkdir -p out && cp one.xml out/a.xml && printf '%s' '${junit(1)}' > out/b.xml`;

		const tried = await runSetupStep("test", command, dir, { timeoutMs: 30_000, junitPath: "out" });

		expect(tried.junitWritten).toBe(true);
		expect(tried.step).toMatchObject({ outcome: "passed", exitCode: 0, tests: { tests: 5, failed: 1, skipped: 0 } });
		expect(tried.step.output).toBeUndefined();
	});

	it("keeps the end of a failing command's output, and no counts when no JUnit appeared", async () => {
		const tried = await runSetupStep("lint", "echo two problems; exit 3", dir, {
			timeoutMs: 30_000,
			junitPath: "missing.xml",
		});

		expect(tried.junitWritten).toBe(false);
		expect(tried.step).toMatchObject({ field: "lint", outcome: "failed", exitCode: 3 });
		expect(tried.step.tests).toBeUndefined();
		expect(tried.step.output).toContain("two problems");
	});
});

describe("the setup record, kept beside the queue (D-25)", () => {
	let queueDir: string;

	beforeEach(() => {
		queueDir = scratch("setup-record-");
	});

	afterEach(() => {
		rmSync(queueDir, { recursive: true, force: true });
	});

	it("takes a blueprint it found as verified, so an upgrade changes nothing", () => {
		const blueprint = blueprintWith({ initialize: ["npm ci"], test: ["npm test"], maintenance: ["npm run gen"] });

		const record = recordFoundBlueprint(blueprint, AT);

		expect(record.verified).toEqual([
			{ field: "initialize", command: "npm ci", at: AT, how: "found" },
			{ field: "test", command: "npm test", at: AT, how: "found" },
		]);
		expect(pendingSetupCommands(blueprint, record)).toEqual([]);
	});

	it("never takes an install filled from package_manager as found: nobody wrote it or ran it (D-64)", () => {
		const blueprint = blueprintWith({
			packageManager: "uv",
			initialize: ["uv sync"],
			initializeFromPackageManager: true,
			test: ["uv run pytest"],
		});

		const record = recordFoundBlueprint(blueprint, AT);

		expect(record.verified).toEqual([{ field: "test", command: "uv run pytest", at: AT, how: "found" }]);
		expect(pendingSetupCommands(blueprint, record)).toEqual([{ field: "initialize", command: "uv sync" }]);
		expect(verifiedBlueprint(blueprint, record).initialize).toEqual([]);
	});

	it("names what is new, changed or put off since setup, in the order setup tries them", () => {
		const record = {
			...recordFoundBlueprint(blueprintWith({ test: ["npm test"], lint: ["npm run lint"] }), AT),
			notYetVerified: [{ field: "build" as const, command: "npm run build", reason: "put off" }],
		};
		const edited = blueprintWith({ test: ["npm test"], lint: ["npm run lint -- --fix"] });

		expect(pendingSetupCommands(edited, record)).toEqual([
			{ field: "lint", command: "npm run lint -- --fix" },
			{ field: "build", command: "npm run build" },
		]);
		const usable = verifiedBlueprint(
			{ ...edited, junit: { "npm test": "a.xml", "npm run lint -- --fix": "b.xml" } },
			record,
		);
		expect(usable.lint).toEqual([]);
		expect(usable.test).toEqual(["npm test"]);
		expect(usable.junit).toEqual({ "npm test": "a.xml" });
	});

	it("verifies a pass, records a failure with its failing tests, and takes both off the put-off list", () => {
		const record = {
			...emptySetupRecord(AT),
			notYetVerified: [
				{ field: "build" as const, command: "make build", reason: "put off" },
				{ field: "build" as const, command: "make dist", reason: "put off" },
			],
		};
		const later = "2026-09-18T11:00:00.000Z";

		const applied = applySetupSteps(
			record,
			[
				{ field: "build", command: "make build", outcome: "passed", exitCode: 0, durationMs: 1 },
				{
					field: "build",
					command: "make dist",
					outcome: "failed",
					exitCode: 2,
					durationMs: 1,
					tests: { tests: 3, failed: 1, skipped: 0 },
					output: "boom",
				},
			],
			later,
		);

		expect(applied.updatedAt).toBe(later);
		expect(applied.notYetVerified).toEqual([]);
		expect(applied.verified).toEqual([{ field: "build", command: "make build", at: later, how: "passed" }]);
		expect(applied.unverified).toEqual([
			{
				field: "build",
				command: "make dist",
				reason: "exit 2, 2 passed, 1 failed",
				at: later,
				tests: { tests: 3, failed: 1, skipped: 0 },
			},
		]);
		expect(applied.steps.map((step) => [step.command, step.output])).toEqual([
			["make build", undefined],
			["make dist", undefined],
		]);
	});

	it("keeps which tests failed and what lint reported on the failing command, not on its line (REPO-11)", () => {
		const failing = [{ suite: "cart", name: "takes the discount off once", file: "test/checks.js" }];
		const lint = { errors: 2, files: ["src/a.ts"], lines: ["src/a.ts:1:1 error x"] };

		const applied = applySetupSteps(
			emptySetupRecord(AT),
			[
				{ field: "test", command: "npm test", outcome: "failed", exitCode: 1, durationMs: 1, failing },
				{ field: "lint", command: "npm run lint", outcome: "failed", exitCode: 1, durationMs: 1, lint },
			],
			AT,
		);

		expect(applied.unverified).toEqual([
			{ field: "test", command: "npm test", reason: "exit 1", at: AT, failing },
			{ field: "lint", command: "npm run lint", reason: "exit 1", at: AT, lint },
		]);
		expect(applied.steps.every((step) => step.failing === undefined && step.lint === undefined)).toBe(true);
	});

	it("runs a failing lint command and keeps its errors with paths in the repository", async () => {
		const checkout = join(queueDir, "checkout");
		mkdirSync(join(checkout, "web"), { recursive: true });
		const script = "printf 'src/a.ts:3:1: E1 bad\\nFound 1 error.\\n'; exit 1";

		const { step } = await runSetupStep("lint", script, join(checkout, "web"), { timeoutMs: 10_000, root: checkout });

		expect(step.outcome).toBe("failed");
		expect(step.lint).toEqual({ errors: 1, files: ["web/src/a.ts"], lines: ["src/a.ts:3:1: E1 bad"] });
	});

	it("keeps a pass on a fix task's branch while the command fails on the base, and needs it no more once it passes (REPO-06)", () => {
		const pass = { task: "t0001", branch: "relay/fix-tests", commit: "b1", at: AT, baseCommit: "m1" };
		const record: SetupRecord = {
			...emptySetupRecord(AT),
			unverified: [{ field: "test", command: "npm test", reason: "exit 1", at: AT, passedOn: pass }],
		};
		const failed: SetupStep = { field: "test", command: "npm test", outcome: "failed", exitCode: 1, durationMs: 1 };

		const again = applySetupSteps(record, [failed], AT, "m2");
		const passed = applySetupSteps(record, [{ ...failed, outcome: "passed", exitCode: 0 }], AT, "m3");

		// Still failing on the base: the branch may not be merged yet, and m2 is where it failed last.
		expect(again.unverified).toEqual([
			{ field: "test", command: "npm test", reason: "exit 1", at: AT, passedOn: { ...pass, baseCommit: "m2" } },
		]);
		expect(passed.unverified).toEqual([]);
		expect(passed.verified).toEqual([{ field: "test", command: "npm test", at: AT, how: "passed" }]);
	});

	it("records a pass on a branch only on a command setup lists as failing (REPO-06)", () => {
		const pass = { task: "t0001", branch: "relay/fix-tests", commit: "b1", at: "2026-09-19T09:00:00.000Z" };
		const record: SetupRecord = {
			...emptySetupRecord(AT),
			verified: [{ field: "lint", command: "npm run lint", at: AT, how: "passed" }],
			unverified: [
				{ field: "test", command: "npm test", reason: "exit 1", at: AT },
				{ field: "build", command: "npm run build", reason: "exit 2", at: AT },
			],
		};

		const recorded = recordBranchPass(record, { field: "test", command: "npm test" }, pass);

		expect(recorded?.updatedAt).toBe(pass.at);
		expect(recorded?.unverified).toEqual([
			{ field: "test", command: "npm test", reason: "exit 1", at: AT, passedOn: pass },
			{ field: "build", command: "npm run build", reason: "exit 2", at: AT },
		]);
		// One that is a gate already, or that setup no longer lists (an edit replaced it), is not brought back by a pass.
		expect(recordBranchPass(record, { field: "lint", command: "npm run lint" }, pass)).toBeUndefined();
		expect(recordBranchPass(record, { field: "test", command: "npm run test:unit" }, pass)).toBeUndefined();
	});

	it("names the commands a branch fixed that the base has moved past since they last failed there (REPO-06)", () => {
		const entry = (command: string, baseCommit?: string) => ({
			field: "test" as const,
			command,
			reason: "exit 1",
			at: AT,
			passedOn: { task: "t0001", branch: "relay/x", commit: "b1", at: AT, ...(baseCommit ? { baseCommit } : {}) },
		});
		const record: SetupRecord = {
			...emptySetupRecord(AT),
			unverified: [
				entry("waits for main to move", "m1"),
				entry("never tried on main"),
				{ field: "lint", command: "no pass", reason: "exit 1", at: AT },
				// Edited by hand into something that is not a pass.
				{ field: "lint", command: "unreadable", reason: "exit 1", at: AT, passedOn: "yes" as never },
			],
		};

		expect(commandsAwaitingMerge(record, "m1").map((waiting) => waiting.command)).toEqual(["never tried on main"]);
		expect(commandsAwaitingMerge(record, "m2").map((waiting) => waiting.command)).toEqual([
			"waits for main to move",
			"never tried on main",
		]);
		// Git could not say where main is: each is tried rather than left waiting.
		expect(commandsAwaitingMerge(record, undefined)).toHaveLength(2);
	});

	it("serializes the record's changes within the process, so two passes recorded at once are both kept (REPO-06)", async () => {
		await writeSetupRecord(queueDir, {
			...emptySetupRecord(AT),
			unverified: [
				{ field: "test", command: "npm test", reason: "exit 1", at: AT },
				{ field: "lint", command: "npm run lint", reason: "exit 1", at: AT },
			],
		});
		const pass = (task: string) => ({ task, branch: `relay/${task}`, commit: "b1", at: AT });

		await Promise.all([
			updateSetupRecord(queueDir, (record) =>
				recordBranchPass(record, { field: "test", command: "npm test" }, pass("a")),
			),
			updateSetupRecord(queueDir, (record) =>
				recordBranchPass(record, { field: "lint", command: "npm run lint" }, pass("b")),
			),
		]);

		expect((await readSetupRecord(queueDir))?.unverified.map((entry) => entry.passedOn?.task)).toEqual(["a", "b"]);
		// Nothing to change, nothing written.
		expect(await updateSetupRecord(join(queueDir, "none"), () => emptySetupRecord(AT))).toBeUndefined();
	});

	it("round-trips through setup.json, and reads a missing or broken file as no record", async () => {
		expect(await readSetupRecord(queueDir)).toBeUndefined();
		const record = { ...emptySetupRecord(AT), base: "origin/main", workingTree: { clean: false, changes: 2 } };

		await writeSetupRecord(queueDir, record);

		expect(await readSetupRecord(queueDir)).toEqual(record);
		expect(JSON.parse(readFileSync(setupRecordPath(queueDir), "utf8")).base).toBe("origin/main");
		writeFileSync(setupRecordPath(queueDir), "{ not json");
		expect(await readSetupRecord(queueDir)).toBeUndefined();
	});

	it("keeps the answer to the commit offer and the last verification, and drops either when it is damaged", async () => {
		const lastVerify = {
			startedAt: AT,
			finishedAt: AT,
			base: "main",
			commit: "abc123",
			passed: false,
			message: "`npm test` failed on main.",
			steps: [{ field: "test", command: "npm test", outcome: "failed" as const, exitCode: 1, durationMs: 5 }],
		};
		const record = { ...emptySetupRecord(AT), commitOffer: { at: AT, answer: "no" as const }, lastVerify };

		await writeSetupRecord(queueDir, record);
		expect(await readSetupRecord(queueDir)).toEqual(record);

		writeFileSync(
			setupRecordPath(queueDir),
			JSON.stringify({ ...emptySetupRecord(AT), commitOffer: { answer: "maybe" }, lastVerify: { steps: "none" } }),
		);
		const damaged = await readSetupRecord(queueDir);
		expect(damaged?.commitOffer).toBeUndefined();
		expect(damaged?.lastVerify).toBeUndefined();
	});
});

describe("describeBlueprintContents", () => {
	it("names the runtime, each command and the secret names, for the line that says the file was saved", () => {
		expect(
			describeBlueprintContents(
				blueprintWith({
					runtime: "node 22",
					initialize: ["npm ci"],
					test: ["npm test"],
					lint: ["npm run lint", "npm run typecheck"],
					secrets: ["DATABASE_URL"],
				}),
			),
		).toBe(
			"runtime node 22; initialize `npm ci`; test `npm test`; lint `npm run lint`, `npm run typecheck`; secret names DATABASE_URL",
		);
		expect(describeBlueprintContents(blueprintWith({}))).toBe("no commands");
		expect(
			describeBlueprintContents(
				blueprintWith({ packageManager: "pnpm", test: ["pnpm test"], browserTests: ["pnpm run e2e"] }),
			),
		).toBe("package manager pnpm; test `pnpm test`; browser tests `pnpm run e2e` (a check only under test)");
	});
});

describe("workingTreeChanges (LOGIN_BUILD §4.1)", () => {
	let repo: string;

	beforeEach(() => {
		repo = scratch("working-tree-");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("counts staged, unstaged and untracked paths, and nothing on a clean checkout", async () => {
		expect(await workingTreeChanges(repo)).toBe(0);
		writeFileSync(join(repo, "README.md"), "changed\n");
		mkdirSync(join(repo, "notes"));
		writeFileSync(join(repo, "notes", "new.md"), "new\n");

		expect(await workingTreeChanges(repo)).toBe(2);
	});
});
