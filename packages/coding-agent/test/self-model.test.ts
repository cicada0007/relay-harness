/**
 * The self model (D-91): what Relay is, how well it does each kind of task on this computer, from its queues' own
 * records, and what it cannot see. Off unless RELAY_SELF_MODEL turns it on; off, nothing a person sees changes.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AttemptRecord,
	DEFAULT_SUITABILITY,
	type ModelPolicy,
	type PlannedTask,
	type QueueFile,
	type Task,
	type TaskKind,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatPlan } from "../src/cli/queue-command.js";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import {
	measureCapabilities,
	passWords,
	type QueueEvidence,
	readCapabilities,
	selfArchitecture,
	selfBlindSpots,
} from "../src/core/self/self-model.js";
import { SELF_MODEL_DEFAULT, SELF_MODEL_ENV, selfModelEnabled } from "../src/core/self/self-model-switch.js";
import { buildSelfRecord, SelfMemory, type SelfSources } from "../src/core/self/self-record.js";
import { PanelState, tildePath } from "../src/panel/state.js";
import { TaskSuggestions } from "../src/panel/suggestions.js";

const MINUTE_MS = 60_000;
const NOW = Date.UTC(2026, 9, 23, 12, 0, 0);

let seq = 0;

/** A finished or waiting task of a kind, with one attempt per cost given (undefined: an attempt that recorded none). */
function task(
	kind: TaskKind | undefined,
	status: Task["status"],
	attempts: Array<{ minutes: number; costUsd?: number }> = [{ minutes: 10, costUsd: 0.5 }],
): Task {
	seq += 1;
	let at = NOW - 30 * 24 * 60 * MINUTE_MS;
	const history: AttemptRecord[] = attempts.map((attempt, index) => {
		const startedAt = at;
		at += attempt.minutes * MINUTE_MS;
		return {
			attempt: index + 1,
			startedAt,
			finishedAt: at,
			outcome: status === "verified" && index === attempts.length - 1 ? "verified" : "gate_failed",
			...(attempt.costUsd === undefined ? {} : { costUsd: attempt.costUsd }),
		};
	});
	return {
		id: `t${String(seq).padStart(4, "0")}`,
		slug: `task-${seq}`,
		title: `Task ${seq}`,
		brief: "Do it.",
		source: { kind: "text" },
		priority: "normal",
		seq,
		status,
		attempts: history.length,
		maxAttempts: 2,
		branch: `relay/task-${seq}`,
		budgets: { turns: 80 },
		history,
		...(kind
			? {
					profile: {
						size: "S",
						risk: "low",
						kind,
						crossFile: false,
						singleLanguage: true,
						testsExist: true,
					},
				}
			: {}),
		createdAt: NOW,
		updatedAt: NOW,
	};
}

function queueFile(name: string, tasks: Task[]): QueueFile {
	return {
		version: 2,
		repo: { owner: "acme", name, path: `/work/${name}`, github: `acme/${name}` },
		baseBranch: "main",
		nextSeq: tasks.length + 1,
		tasks,
	};
}

function repeat(count: number, make: () => Task): Task[] {
	return Array.from({ length: count }, make);
}

describe("the self model's switch (D-91)", () => {
	it("is off by default, and RELAY_SELF_MODEL turns it on or off", () => {
		expect(SELF_MODEL_DEFAULT).toBe(false);
		expect(selfModelEnabled({})).toBe(false);
		expect(selfModelEnabled({ [SELF_MODEL_ENV]: "1" })).toBe(true);
		expect(selfModelEnabled({ [SELF_MODEL_ENV]: "on" })).toBe(true);
		expect(selfModelEnabled({ [SELF_MODEL_ENV]: "0" })).toBe(false);
		expect(selfModelEnabled({ [SELF_MODEL_ENV]: "maybe" })).toBe(false);
	});
});

describe("capabilities from queue history (D-91)", () => {
	const home = "/home/maya/.relay/agent/supervisor";
	const evidence = (tasks: Task[], name = "app"): QueueEvidence => ({
		file: queueFile(name, tasks),
		source: `${home}/acme/${name}/queue.json`,
	});

	it("counts each kind's finished tasks, with how many passed, what they cost and how long they took", () => {
		const queues = [
			evidence([
				...repeat(5, () => task("code", "verified", [{ minutes: 10, costUsd: 0.2 }])),
				task("code", "verified", [{ minutes: 30, costUsd: 0.4 }]),
				task("code", "verified", [{ minutes: 20 }]),
				task("code", "queued", []),
				task("code", "running"),
				task("code", "removed"),
			]),
			evidence(
				[
					task("code", "parked", [
						{ minutes: 15, costUsd: 0.3 },
						{ minutes: 15, costUsd: 0.3 },
					]),
					task("code", "parked"),
					task("code", "parked"),
				],
				"api",
			),
		];
		const [code] = measureCapabilities(queues, { now: NOW, home });
		expect(code).toEqual({
			kind: "code",
			sample: 10,
			verified: 7,
			parked: 3,
			minSample: RELAY_ARCH.selfModel.minSamples,
			known: true,
			passRate: 0.7,
			// Nine tasks recorded what every attempt cost; the one that did not is left out of the cost, not counted as free.
			cost: { middleUsd: 0.2, sample: 9 },
			minutes: { middle: 10, sample: 10 },
			source: `2 queues under ${tildePath(home)} (${home}/acme/app/queue.json, ${home}/acme/api/queue.json)`,
			at: NOW,
		});
	});

	it("says it does not know a kind with too few finished tasks, rather than giving a number", () => {
		const capabilities = measureCapabilities(
			[evidence([task("tests", "verified"), task("tests", "parked"), task(undefined, "parked")])],
			{ now: NOW, home },
		);
		expect(capabilities.map((each) => each.kind)).toEqual(["code", "tests", "research", "unprofiled"]);
		const byKind = Object.fromEntries(capabilities.map((each) => [each.kind, each]));
		expect(byKind.tests).toEqual({
			kind: "tests",
			sample: 2,
			verified: 1,
			parked: 1,
			minSample: 5,
			known: false,
			why: "Only 2 tests tasks have finished on this computer. Relay says how well it does a kind once 5 have.",
			source: `1 queue under ${tildePath(home)} (${home}/acme/app/queue.json)`,
			at: NOW,
		});
		expect(byKind.research).toMatchObject({
			sample: 0,
			known: false,
			why: "No research task has finished on this computer yet. Relay says how well it does a kind once 5 have.",
		});
		expect(byKind.unprofiled).toMatchObject({
			sample: 1,
			known: false,
			why: "Only 1 task no planner sized has finished on this computer. Relay says how well it does a kind once 5 have.",
		});
		for (const capability of capabilities.filter((each) => !each.known)) {
			expect(capability.passRate).toBeUndefined();
			expect(capability.cost).toBeUndefined();
			expect(capability.minutes).toBeUndefined();
		}
	});

	it("gives a number once a kind reaches relay.arch's minimum, and a minimum can be set", () => {
		const five = [evidence(repeat(5, () => task("research", "verified")))];
		const research = measureCapabilities(five, { now: NOW, home }).find((each) => each.kind === "research");
		expect(research).toMatchObject({ sample: 5, known: true, passRate: 1 });
		const stricter = measureCapabilities(five, { now: NOW, home, minSamples: 6 }).find(
			(each) => each.kind === "research",
		);
		expect(stricter).toMatchObject({ sample: 5, known: false });
		expect(measureCapabilities([], { now: NOW, home })[0]?.source).toBe(
			`${tildePath(home)}: no queue on this computer yet`,
		);
	});

	it("puts it in a plan's words, or says it does not know yet", () => {
		const capabilities = measureCapabilities(
			[evidence([...repeat(7, () => task("code", "verified")), ...repeat(3, () => task("code", "parked"))])],
			{ now: NOW, home },
		);
		expect(passWords(capabilities, "code")).toBe("tasks like this passed 7 of 10 times on this computer");
		expect(passWords(capabilities, "tests")).toBe(
			"how often tasks like this pass here: not known yet, 0 of the 5 it takes have finished on this computer",
		);
		expect(passWords(capabilities, "chores")).toBeUndefined();
	});

	it("reads every queue under the queues' home", async () => {
		const scratch = realpathSync(mkdtempSync(join(tmpdir(), "relay-self-model-")));
		try {
			const queuesHome = join(scratch, "supervisor");
			for (const [name, tasks] of [
				["app", repeat(4, () => task("code", "verified"))],
				["api", [task("code", "parked")]],
			] as const) {
				mkdirSync(join(queuesHome, "acme", name), { recursive: true });
				writeFileSync(join(queuesHome, "acme", name, "queue.json"), JSON.stringify(queueFile(name, [...tasks])));
			}
			const [code] = await readCapabilities(queuesHome, NOW);
			expect(code).toMatchObject({ kind: "code", sample: 5, verified: 4, parked: 1, known: true, passRate: 0.8 });
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

describe("what Relay is and cannot see (D-91)", () => {
	it("names relay.arch's version and hash, and each blind spot, with where and when", () => {
		expect(selfArchitecture(NOW)).toEqual({
			version: RELAY_ARCH.version,
			hash: RELAY_ARCH.hash,
			source: expect.stringMatching(/^relay\.arch\.json, compiled into Relay \d/u),
			at: NOW,
		});
		const spots = selfBlindSpots(NOW);
		expect(spots.map((spot) => spot.id)).toEqual(RELAY_ARCH.selfModel.blindSpots.map((spot) => spot.id));
		for (const spot of spots) {
			expect(spot.source).toBe(`relay.arch.json selfModel.blindSpots, version ${RELAY_ARCH.version}`);
			expect(spot.at).toBe(NOW);
			expect(spot.what).toMatch(/\S/u);
			expect(spot.why).toMatch(/\S/u);
		}
	});
});

describe("the self record with the self model (D-91)", () => {
	let root: string;
	let agentDir: string;
	let repo: string;
	let state: PanelState;

	const sources = (overrides: Partial<SelfSources> = {}): SelfSources => ({
		state,
		agentDir,
		github: { history: async () => ({ ok: false, reason: "No GitHub in this test." }) },
		suggestions: new TaskSuggestions(async () => ({ suggestions: [], excluded: [], notes: [] })),
		memory: new SelfMemory(),
		now: () => NOW,
		...overrides,
	});

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-self-model-record-")));
		agentDir = join(root, "agent");
		state = new PanelState(join(agentDir, "supervisor"));
		repo = join(root, "app");
		mkdirSync(repo, { recursive: true });
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=test@example.com", ...args], {
				cwd: repo,
				stdio: "ignore",
			});
		git("init", "-q", "-b", "main");
		writeFileSync(join(repo, "README.md"), "# app\n");
		git("add", "README.md");
		git("commit", "-q", "-m", "init");
		mkdirSync(join(agentDir, "supervisor", "acme", "other"), { recursive: true });
		writeFileSync(
			join(agentDir, "supervisor", "acme", "other", "queue.json"),
			JSON.stringify(queueFile("other", [...repeat(6, () => task("code", "verified")), task("tests", "parked")])),
		);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("shows nothing new while the switch is off", async () => {
		expect(process.env[SELF_MODEL_ENV]).toBeUndefined();
		const record = await buildSelfRecord(repo, sources());
		expect(Object.keys(record).sort()).toEqual(
			[
				"branch",
				"builtAt",
				"doing",
				"knows",
				"lately",
				"lookingAt",
				"needsYou",
				"project",
				"relayVersion",
				"unread",
				"worthDoing",
			].sort(),
		);
		expect(record.unread.flatMap((gap) => gap.parts)).not.toContain("capabilities");
	});

	it("says what Relay is, how well it does each kind of task here, and what it cannot see, while it is on", async () => {
		const record = await buildSelfRecord(repo, sources({ selfModel: true }));
		expect(record.architecture).toEqual(selfArchitecture(NOW));
		expect(record.blindSpots).toEqual(selfBlindSpots(NOW));
		const queue = tildePath(join(agentDir, "supervisor", "acme", "other", "queue.json"));
		expect(record.capabilities?.map((each) => [each.kind, each.sample, each.known, each.passRate])).toEqual([
			["code", 6, true, 1],
			["tests", 1, false, undefined],
			["research", 0, false, undefined],
		]);
		for (const capability of record.capabilities ?? []) {
			expect(capability.source).toContain(queue);
			expect(capability.at).toBe(NOW);
		}
	});
});

describe("calibration in a plan (D-91)", () => {
	const policy: ModelPolicy = {
		tiers: { decider: "faux/decider", strong: "faux/strong", fast: "faux/fast" },
		suitability: DEFAULT_SUITABILITY,
		deciderShare: 0.15,
	};
	const planned = (key: string, kind: TaskKind): PlannedTask => ({
		key,
		title: `Do ${key}`,
		brief: "Do it.",
		files: ["src/index.js"],
		doneCriteria: ["it is done"],
		profile: { size: "S", risk: "low", kind, crossFile: false, singleLanguage: true, testsExist: true },
		suggestedTier: "fast",
	});

	it("says how often tasks like each one passed here, or that Relay does not know yet, and nothing without the self model", () => {
		const tasks = [planned("a", "code"), planned("b", "tests")];
		const capabilities = measureCapabilities(
			[
				{
					file: queueFile("app", [
						...repeat(7, () => task("code", "verified")),
						...repeat(3, () => task("code", "parked")),
					]),
					source: "queue.json",
				},
			],
			{ now: NOW, home: "/home" },
		);
		expect(formatPlan(tasks, policy, new Map(), undefined, false, capabilities)).toEqual([
			"  a  Do a",
			"      on faux/fast",
			"      size S, low risk, code, one file, one language, with tests",
			"      tasks like this passed 7 of 10 times on this computer",
			"      done when: it is done",
			"  b  Do b",
			"      on faux/strong",
			"      size S, low risk, tests, one file, one language, with tests",
			"      how often tasks like this pass here: not known yet, 0 of the 5 it takes have finished on this computer",
			"      done when: it is done",
		]);
		expect(formatPlan(tasks, policy, new Map(), undefined)).toEqual(
			formatPlan(tasks, policy, new Map(), undefined, false, capabilities).filter(
				(line) => !line.includes("tasks like this"),
			),
		);
	});
});
