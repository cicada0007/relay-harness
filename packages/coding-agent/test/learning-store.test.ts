/**
 * What refine has learned, as a person manages it (D-56): listing, history, snapshots, restore and forgetting, and the
 * `relay learning` command over them. No model is called.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { runLearningCommand } from "../src/cli/learning-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import {
	forgetLearningEntry,
	learningHistory,
	listLearning,
	listLearningSnapshots,
	restoreLearningSnapshot,
	snapshotLearning,
} from "../src/core/refinement/learning-store.js";
import {
	appendGlobalRefinement,
	getGlobalHarnessStateDir,
	getHarnessStatePath,
	type HarnessEntry,
	type HarnessState,
	loadHarnessState,
	type RefinementKind,
	type RefinementResult,
	saveHarnessState,
} from "../src/core/refinement/refinement.js";
import { SettingsManager } from "../src/core/settings-manager.js";

function entry(kind: RefinementKind, id: string, updatedAt: string): HarnessEntry {
	return {
		id,
		kind,
		title: `${kind} ${id}`,
		content: `What ${id} says.\nOn two lines.`,
		path: "",
		scope: "global",
		reference: {},
		arguments: {},
		metadata: {},
		source: "refine",
		created_at: "2026-09-01T00:00:00.000Z",
		updated_at: updatedAt,
		version: 2,
	};
}

function state(entries: HarnessEntry[]): HarnessState {
	const value: HarnessState = {
		schema: 1,
		entries: { prompt: {}, memory: {}, skill: {}, subagent: {} },
		refinements: [],
	};
	for (const item of entries) {
		value.entries[item.kind][item.id] = item;
	}
	return value;
}

function refinement(id: string, applied: boolean[], extra: Partial<RefinementResult> = {}): RefinementResult {
	return {
		id,
		summary: `Summary of ${id}`,
		rationale: "Seen twice.",
		expectedOutcome: "Fewer failed test runs.",
		appliedEdits: applied.map((ok, index) => ({ action: "create", kind: "memory", id: `m${index}`, applied: ok })),
		harnessStatePath: "/somewhere",
		...extra,
	};
}

describe("the learning store", () => {
	let agentDir: string;
	let dir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "learning-store-"));
		dir = getGlobalHarnessStateDir(agentDir);
		saveHarnessState(
			dir,
			state([
				entry("memory", "uses_pnpm", "2026-09-10T00:00:00.000Z"),
				entry("skill", "run_tests", "2026-09-12T00:00:00.000Z"),
				entry("prompt", "be_brief", "2026-09-11T00:00:00.000Z"),
			]),
		);
		appendGlobalRefinement(dir, refinement("r1", [true, false]));
		appendGlobalRefinement(dir, refinement("r2", [true], { rollbackOf: "r1", scope: "global" }));
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("lists every entry, most recently updated first", async () => {
		const { statePath, entries } = await listLearning(agentDir);

		expect(statePath).toBe(getHarnessStatePath(dir));
		expect(entries.map((item) => `${item.kind}:${item.id}`)).toEqual([
			"skill:run_tests",
			"prompt:be_brief",
			"memory:uses_pnpm",
		]);
		expect(entries[0]).toEqual({
			kind: "skill",
			id: "run_tests",
			title: "skill run_tests",
			content: "What run_tests says.\nOn two lines.",
			scope: "global",
			source: "refine",
			createdAt: "2026-09-01T00:00:00.000Z",
			updatedAt: "2026-09-12T00:00:00.000Z",
			version: 2,
		});
	});

	it("reads the refinement history newest first, counting applied edits", async () => {
		expect(await learningHistory(agentDir)).toEqual([
			{
				id: "r2",
				summary: "Summary of r2",
				rationale: "Seen twice.",
				expectedOutcome: "Fewer failed test runs.",
				edits: 1,
				rollbackOf: "r1",
				scope: "global",
			},
			{
				id: "r1",
				summary: "Summary of r1",
				rationale: "Seen twice.",
				expectedOutcome: "Fewer failed test runs.",
				edits: 1,
				scope: "global",
			},
		]);
		expect((await learningHistory(agentDir, 1)).map((item) => item.id)).toEqual(["r2"]);
	});

	it("snapshots the state and restores it, snapshotting what it replaces first", async () => {
		const first = await snapshotLearning(agentDir, "  before the big run  ", Date.parse("2026-09-15T10:00:00Z"));
		expect(first).toEqual({
			id: expect.stringMatching(/^20260915T100000Z-[0-9a-f]{6}$/u),
			label: "before the big run",
			createdAt: Date.parse("2026-09-15T10:00:00Z"),
			entries: 3,
		});
		expect(readFileSync(join(dir, "snapshots", `${first.id}.json`), "utf8")).toBe(
			readFileSync(getHarnessStatePath(dir), "utf8"),
		);

		await forgetLearningEntry("memory", "uses_pnpm", agentDir);
		expect(loadHarnessState(dir).entries.memory).toEqual({});
		await expect(forgetLearningEntry("memory", "uses_pnpm", agentDir)).rejects.toThrow(
			"There is no memory entry uses_pnpm",
		);
		await expect(forgetLearningEntry("memory", "constructor", agentDir)).rejects.toThrow("There is no memory entry");

		const { restored, backup } = await restoreLearningSnapshot(
			first.id,
			agentDir,
			Date.parse("2026-09-16T10:00:00Z"),
		);

		expect(restored).toEqual(first);
		expect(backup).toMatchObject({ label: `before restoring ${first.id}`, entries: 2 });
		expect(Object.keys(loadHarnessState(dir).entries.memory)).toEqual(["uses_pnpm"]);
		expect((await listLearningSnapshots(agentDir)).map((snapshot) => snapshot.id)).toEqual([backup.id, first.id]);
	});

	it("refuses snapshot ids that are not ids, and snapshots that are missing or broken", async () => {
		await expect(restoreLearningSnapshot("../harness_state", agentDir)).rejects.toThrow(
			"Not a learning snapshot id: ../harness_state",
		);
		await expect(restoreLearningSnapshot("20260101T000000Z-abcdef", agentDir)).rejects.toThrow(
			"There is no learning snapshot 20260101T000000Z-abcdef.",
		);
		const snapshot = await snapshotLearning(agentDir);
		writeFileSync(join(dir, "snapshots", `${snapshot.id}.json`), "[1, 2]");
		const before = readFileSync(getHarnessStatePath(dir), "utf8");
		await expect(restoreLearningSnapshot(snapshot.id, agentDir)).rejects.toThrow("is not a harness state");
		expect(readFileSync(getHarnessStatePath(dir), "utf8")).toBe(before);
	});

	it("snapshots an empty state when nothing has been learned yet", async () => {
		const empty = mkdtempSync(join(tmpdir(), "learning-store-empty-"));
		try {
			const snapshot = await snapshotLearning(empty);
			expect(snapshot.entries).toBe(0);
			expect(snapshot.label).toBeUndefined();
			expect(await learningHistory(empty)).toEqual([]);
			expect((await listLearning(empty)).entries).toEqual([]);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});
});

describe("relay learning", () => {
	let agentDir: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-learning-command-"));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		saveHarnessState(
			getGlobalHarnessStateDir(agentDir),
			state([entry("memory", "uses_pnpm", "2026-09-10T00:00:00Z")]),
		);
		appendGlobalRefinement(getGlobalHarnessStateDir(agentDir), refinement("r1", [true]));
	});

	afterEach(() => {
		logSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("lists, snapshots, forgets and restores, and pauses and resumes automatic refinement", async () => {
		expect(await runLearningCommand(["list"], agentDir)).toBe(0);
		expect(printed()).toContain("1 entry in");
		expect(printed()).toContain("  memory   uses_pnpm  memory uses_pnpm");
		expect(printed()).toContain("           What uses_pnpm says. On two lines.");
		expect(await runLearningCommand(["history"], agentDir)).toBe(0);
		expect(printed()).toContain("r1  1 edit  Summary of r1");
		expect(printed()).toContain("  expected: Fewer failed test runs.");
		logSpy.mockClear();
		expect(await runLearningCommand(["list", "--json"], agentDir)).toBe(0);
		expect(JSON.parse(printed()).entries).toHaveLength(1);

		expect(await runLearningCommand(["snapshot", "safe", "point"], agentDir)).toBe(0);
		const [snapshot] = await listLearningSnapshots(agentDir);
		expect(snapshot?.label).toBe("safe point");
		expect(await runLearningCommand(["forget", "memory", "uses_pnpm"], agentDir)).toBe(0);
		expect(printed()).toContain("Removed memory uses_pnpm.");
		expect(await runLearningCommand(["restore", snapshot?.id ?? ""], agentDir)).toBe(0);
		expect(printed()).toContain(`Restored snapshot ${snapshot?.id}`);
		expect(await runLearningCommand(["snapshots"], agentDir)).toBe(0);
		expect(printed()).toContain("safe point");

		expect(await runLearningCommand(["pause"], agentDir)).toBe(0);
		expect(printed()).toContain("Automatic refinement is off.");
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
		expect(settings.autoRefine).toEqual({ enabled: false });
		expect(SettingsManager.create(agentDir, agentDir).getAutoRefineSettings().enabled).toBe(false);
		expect(await runLearningCommand(["resume"], agentDir)).toBe(0);
		expect(SettingsManager.create(agentDir, agentDir).getAutoRefineSettings().enabled).toBe(true);
		expect(existsSync(join(agentDir, "harness", "snapshots"))).toBe(true);

		await expect(runLearningCommand(["forget", "notes", "x"], agentDir)).rejects.toThrow(
			"Usage: relay learning forget <prompt|memory|skill|subagent> <id>",
		);
		await expect(runLearningCommand(["restore"], agentDir)).rejects.toThrow("Usage: relay learning restore <id>");
		await expect(runLearningCommand(["snapshot", "--json"], agentDir)).rejects.toThrow("--json is for");
		await expect(runLearningCommand(["unlearn"], agentDir)).rejects.toThrow("Unknown learning command: unlearn");
	});
});
