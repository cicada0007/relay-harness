/**
 * The three-arm learning ablation (TEAM-15): the gate that decides how much of the learning store a session gets, and
 * the panel's reading of the arms. No model is called and nothing touches the network.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPolicyCommand } from "../src/cli/policy-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { readOrgPolicy } from "../src/core/queue/policy.js";
import { LearningStoreGate, learningMode } from "../src/core/refinement/learning-mode.js";
import {
	applyRefinementProposal,
	getHarnessStatePath,
	getRefinementHistoryPath,
	type HarnessEntry,
	type HarnessState,
	loadHarnessState,
	type RefinementProposal,
	saveHarnessState,
} from "../src/core/refinement/refinement.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { PanelEvent } from "../src/panel/api-types.js";
import { wilson } from "../src/panel/experiments.js";
import { computeIndicators } from "../src/panel/indicators.js";
import { measureAblation } from "../src/panel/learning-ablation.js";

function entry(id: string): HarnessEntry {
	return {
		id,
		kind: "memory",
		title: `memory ${id}`,
		content: `What ${id} says.`,
		path: "general",
		scope: "global",
		reference: {},
		arguments: {},
		metadata: {},
		source: "refine",
		created_at: "2026-09-01T00:00:00.000Z",
		updated_at: "2026-09-02T00:00:00.000Z",
		version: 1,
	};
}

function learned(ids: string[]): HarnessState {
	const state: HarnessState = {
		schema: 1,
		entries: { prompt: {}, memory: {}, skill: {}, subagent: {} },
		refinements: [],
	};
	for (const id of ids) state.entries.memory[id] = entry(id);
	return state;
}

/** What a task's /refine would add: one new memory entry. */
const proposal: RefinementProposal = {
	summary: "Remember the build command",
	rationale: "It was looked up twice.",
	expectedOutcome: "The next task does not look it up.",
	edits: [
		{
			action: "create",
			kind: "memory",
			id: "build_command",
			title: "Build command",
			content: "npm run build",
			reason: "Looked up twice",
		},
	],
};

describe("the learning store gate", () => {
	let dir: string;
	let statePath: string;
	let historyPath: string;

	beforeEach(() => {
		dir = join(mkdtempSync(join(tmpdir(), "learning-arm-")), "harness");
		saveHarnessState(dir, learned(["deploy_is_manual", "tests_are_slow"]));
		statePath = getHarnessStatePath(dir);
		historyPath = getRefinementHistoryPath(dir);
		writeFileSync(historyPath, "");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/** Everything a refine does to the global store, in the order the session does it. */
	function refine(gate: LearningStoreGate): { read: HarnessState; wroteTo: string } {
		const read = gate.load(dir, "global");
		const result = applyRefinementProposal(read, proposal, { id: "refine_1", scope: "global" });
		const wroteTo = gate.save(dir, read, "global");
		gate.appendGlobal(dir, result);
		return { read, wroteTo };
	}

	it("on reads what was learned and writes back, which is what every task did before the arms existed", () => {
		const gate = new LearningStoreGate("on");
		const { read, wroteTo } = refine(gate);

		expect(Object.keys(read.entries.memory).sort()).toEqual(["build_command", "deploy_is_manual", "tests_are_slow"]);
		expect(wroteTo).toBe(statePath);
		expect(Object.keys(loadHarnessState(dir, "global").entries.memory)).toContain("build_command");
		expect(readFileSync(historyPath, "utf8")).toContain("refine_1");
	});

	it("frozen reads the store as it stands and leaves it byte-identical", () => {
		const before = readFileSync(statePath);
		const beforeHistory = readFileSync(historyPath);
		const gate = new LearningStoreGate("frozen");
		const { read, wroteTo } = refine(gate);

		// It read everything the on arm read: frozen is about writing, not about being kept in the dark.
		expect(Object.keys(read.entries.memory).sort()).toEqual(["build_command", "deploy_is_manual", "tests_are_slow"]);
		expect(wroteTo).toBe("");
		expect(readFileSync(statePath).equals(before)).toBe(true);
		expect(readFileSync(historyPath).equals(beforeHistory)).toBe(true);
		expect(gate.reads).toBe(true);
		expect(gate.writes).toBe(false);
	});

	it("off neither reads nor writes: it plans against an empty store and leaves the file alone", () => {
		const before = readFileSync(statePath);
		const beforeHistory = readFileSync(historyPath);
		const gate = new LearningStoreGate("off");
		const { read, wroteTo } = refine(gate);

		expect(Object.keys(read.entries.memory)).toEqual(["build_command"]);
		expect(read.entries.memory.deploy_is_manual).toBeUndefined();
		expect(gate.loadGlobalHistory(dir)).toEqual([]);
		expect(wroteTo).toBe("");
		expect(readFileSync(statePath).equals(before)).toBe(true);
		expect(readFileSync(historyPath).equals(beforeHistory)).toBe(true);
	});

	it("leaves a session's own local state alone in every arm, because it is not learning between tasks", () => {
		const local = join(dir, "local");
		saveHarnessState(local, learned(["this_run_only"]));
		for (const mode of ["off", "frozen", "on"] as const) {
			const gate = new LearningStoreGate(mode);
			const state = gate.load(local, "local");
			expect(Object.keys(state.entries.memory)).toEqual(["this_run_only"]);
			expect(gate.save(local, state, "local")).toBe(getHarnessStatePath(local));
		}
	});

	it("takes an unknown word as learning on, so a typo never silently stops learning", () => {
		expect(learningMode(undefined)).toBe("on");
		expect(learningMode("frozen")).toBe("frozen");
		expect(learningMode("FROZEN")).toBe("on");
		expect(new LearningStoreGate(learningMode("nonsense")).writes).toBe(true);
	});
});

/** A finished task of one arm, with the attempt record the turns come from. */
function task(id: string, arm: Task["learningArm"], verified: boolean, turns: number, finishedAt: number): Task {
	return {
		id,
		slug: id,
		title: id,
		brief: id,
		source: { kind: "text" },
		priority: "normal",
		seq: 1,
		status: verified ? "verified" : "parked",
		attempts: 1,
		maxAttempts: 2,
		branch: `relay/${id}`,
		budgets: { turns: 30 },
		history: [{ attempt: 1, startedAt: finishedAt - 1000, finishedAt, outcome: "verified", turns }],
		createdAt: finishedAt - 2000,
		updatedAt: finishedAt,
		finishedAt,
		...(arm ? { learningArm: arm } : {}),
	};
}

function spend(taskId: string, costUsd: number, at: number): PanelEvent {
	return { ts: new Date(at).toISOString(), type: "attempt.finished", taskId, costUsd };
}

const NOW = Date.parse("2026-09-20T12:00:00.000Z");
const WINDOW = { from: NOW - 30 * 24 * 60 * 60 * 1000, to: NOW + 1 };

/** `count` finished tasks of one arm, `resolved` of them verified, each costing a dollar and taking ten turns. */
function arm(prefix: string, armName: "off" | "on" | "frozen", count: number, resolved: number) {
	const tasks: Task[] = [];
	const events: PanelEvent[] = [];
	for (let index = 0; index < count; index++) {
		const id = `${prefix}${index}`;
		const at = NOW - (index + 1) * 60_000;
		tasks.push(task(id, armName, index < resolved, 10, at));
		events.push(spend(id, 1, at));
	}
	return { tasks, events };
}

describe("measureAblation", () => {
	it("says plainly that it is off, and names no rate, when nothing is splitting the stream", () => {
		const result = measureAblation([], { ...WINDOW, enabled: false });
		expect(result.status).toBe("not_measurable");
		expect(result.enabled).toBe(false);
		expect(result.note).toContain("off");
		expect(result.arms.every((entry) => entry.rate === undefined)).toBe(true);
	});

	it("says how many more finished tasks each short arm needs rather than a rate off four tasks", () => {
		const one = arm("a", "on", 4, 3);
		const result = measureAblation([{ tasks: one.tasks, events: one.events }], { ...WINDOW, enabled: true });
		expect(result.status).toBe("not_measurable");
		expect(result.enabled).toBe(true);
		expect(result.needs).toEqual([
			{ arm: "off", tasks: 20 },
			{ arm: "on", tasks: 16 },
			{ arm: "frozen", tasks: 20 },
		]);
		expect(result.note).toContain("Not enough data yet");
	});

	it("reports each arm's rate, turns and spend once every arm has enough, with the same Wilson interval experiments.ts gives", () => {
		const off = arm("off", "off", 40, 20);
		const on = arm("on", "on", 40, 36);
		const frozen = arm("frozen", "frozen", 40, 28);
		const result = measureAblation(
			[
				{ tasks: off.tasks, events: off.events },
				{ tasks: on.tasks, events: on.events },
				{ tasks: frozen.tasks, events: frozen.events },
			],
			{ ...WINDOW, enabled: true },
		);

		expect(result.status).toBe("measured");
		expect(result.needs).toEqual([]);
		const byArm = new Map(result.arms.map((entry) => [entry.arm, entry]));
		expect(byArm.get("on")).toMatchObject({
			finished: 40,
			resolved: 36,
			rate: 0.9,
			turns: 10,
			usd: 40,
			usdPerTask: 1,
		});
		expect(byArm.get("off")).toMatchObject({ finished: 40, resolved: 20, rate: 0.5 });

		// The one statistics path: the interval here is the function the Experiments page uses on the bench's arms.
		const expected = wilson(36, 40);
		expect(byArm.get("on")?.low).toBeCloseTo(expected?.low ?? -1, 12);
		expect(byArm.get("on")?.high).toBeCloseTo(expected?.high ?? -1, 12);
		// 90% over 40 and 50% over 40 do not overlap at 95%; 70% sits between and overlaps both.
		expect(result.separated).toEqual([["off", "on"]]);
	});

	it("takes a task's arm from its route.assigned event when the task file no longer carries it", () => {
		const events: PanelEvent[] = [];
		const tasks: Task[] = [];
		for (let index = 0; index < 20; index++) {
			const id = `e${index}`;
			const at = NOW - (index + 1) * 60_000;
			tasks.push(task(id, undefined, true, 5, at));
			events.push({ ts: new Date(at).toISOString(), type: "route.assigned", taskId: id, learningArm: "frozen" });
		}
		const result = measureAblation([{ tasks, events }], { ...WINDOW, enabled: true });
		expect(result.arms.find((entry) => entry.arm === "frozen")).toMatchObject({ finished: 20, resolved: 20 });
	});

	it("leaves out a task that finished before the window", () => {
		const old = task("old", "on", true, 5, NOW - 60 * 24 * 60 * 60 * 1000);
		const result = measureAblation([{ tasks: [old], events: [] }], { ...WINDOW, enabled: true });
		expect(result.arms.find((entry) => entry.arm === "on")?.finished).toBe(0);
	});
});

describe("the Overview's continual-learning tile", () => {
	/** The Overview reads its queues through PanelState; the tile only needs the tasks and events of each. */
	function indicators(queues: Array<{ tasks: Task[]; events: PanelEvent[] }>, enabled: boolean) {
		const state = {
			async eventsSince() {
				return queues.map((queue, index) => ({
					queue: { key: `q${index}`, name: `q${index}`, path: "/repo", tasks: 0 },
					events: queue.events,
				}));
			},
			async readQueueFile(key: string) {
				return { tasks: queues[Number(key.slice(1))]?.tasks ?? [] };
			},
		};
		const github = {
			async history() {
				return { ok: false as const, reason: "no GitHub origin on this machine" };
			},
		};
		// The reader interfaces are wider than this tile needs; only these two members are touched.
		return computeIndicators({
			state: state as unknown as Parameters<typeof computeIndicators>[0]["state"],
			github: github as unknown as Parameters<typeof computeIndicators>[0]["github"],
			learningWrites: 7,
			learningAblation: enabled,
			now: NOW,
		});
	}

	it("shows no number, and says what it needs, while the arms are short", async () => {
		const short = arm("s", "on", 3, 2);
		const result = await indicators([{ tasks: short.tasks, events: short.events }], true);
		const tile = result.tiles.find((entry) => entry.id === "learning");
		expect(tile?.status).toBe("not_measurable");
		expect(tile?.value).toBeUndefined();
		expect(tile?.note).toContain("Not enough data yet");
		expect(tile?.note).toContain("17 more in on");
		expect(tile?.counter.value).toBe(7);
	});

	it("shows the difference between the learning-on and learning-off arms once both are long enough", async () => {
		const off = arm("off", "off", 40, 20);
		const on = arm("on", "on", 40, 36);
		const frozen = arm("frozen", "frozen", 40, 28);
		const result = await indicators(
			[
				{ tasks: off.tasks, events: off.events },
				{ tasks: on.tasks, events: on.events },
				{ tasks: frozen.tasks, events: frozen.events },
			],
			true,
		);
		const tile = result.tiles.find((entry) => entry.id === "learning");
		expect(tile?.status).toBe("measured");
		expect(tile?.value).toBeCloseTo(0.4, 10);
		expect(tile?.note).toContain("40 points more than learning off");
		expect(tile?.note).toContain("intervals are clear of each other");
	});
});

describe("the arm reaching a session", () => {
	const made: string[] = [];

	afterEach(() => {
		while (made.length > 0) {
			const path = made.pop();
			if (path) rmSync(path, { recursive: true, force: true });
		}
	});

	/** The seam the queue's task runner uses: `learningMode` given at creation is the session's arm. */
	async function sessionWith(mode: "off" | "on" | "frozen" | undefined) {
		const dir = mkdtempSync(join(tmpdir(), "learning-session-"));
		made.push(dir);
		mkdirSync(join(dir, "sessions"), { recursive: true });
		const services = await createAgentSessionServices({
			cwd: dir,
			agentDir: dir,
			settingsManager: SettingsManager.inMemory({ telemetry: { noticeShown: true } }),
			resourceLoaderOptions: { noPromptTemplates: true, noThemes: true },
		});
		return createAgentSessionFromServices({
			services,
			sessionManager: SessionManager.create(dir, join(dir, "sessions")),
			telemetryDisabled: true,
			...(mode ? { learningMode: mode } : {}),
		});
	}

	it("carries the arm the task runner gives it", async () => {
		for (const mode of ["off", "frozen", "on"] as const) {
			const { session } = await sessionWith(mode);
			try {
				expect(session.learningMode).toBe(mode);
			} finally {
				session.dispose();
			}
		}
	});

	it("learns as it always did when no arm is given", async () => {
		const { session } = await sessionWith(undefined);
		try {
			expect(session.learningMode).toBe("on");
		} finally {
			session.dispose();
		}
	});
});

describe("relay policy --learning-ablation", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "learning-policy-"));
		process.env[ENV_AGENT_DIR] = agentDir;
	});

	afterEach(() => {
		delete process.env[ENV_AGENT_DIR];
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("turns the split on and off, and leaves the other ceilings alone", async () => {
		await runPolicyCommand(["--day-usd", "50"]);
		await runPolicyCommand(["--learning-ablation", "on"]);
		expect(await readOrgPolicy(agentDir)).toMatchObject({ learningAblation: true, maxUsdPerDay: 50 });

		await runPolicyCommand(["--learning-ablation", "off"]);
		expect(await readOrgPolicy(agentDir)).toMatchObject({ learningAblation: false, maxUsdPerDay: 50 });
	});

	it("is off unless it is set, so nothing splits a task stream by accident", async () => {
		expect((await readOrgPolicy(agentDir)).learningAblation).toBeUndefined();
	});

	it("refuses a word that is neither on nor off", async () => {
		await expect(runPolicyCommand(["--learning-ablation", "yes"])).rejects.toThrow("on or off");
	});
});
