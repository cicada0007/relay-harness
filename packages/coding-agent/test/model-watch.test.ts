/**
 * Model watch (D-93): a model the catalogue adds is recorded, shown, and kept out of the team's automatic choice until
 * relay-bench records a passing exam for it. No network and no real catalogue: the models are named directly.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { chooseTeamModel, ModelHealth, TEAM_CANDIDATES } from "../src/core/model-team.js";
import {
	connectedByAuth,
	connectedIn,
	MODEL_EXAM_FORMAT,
	MODEL_WATCH_DEFAULT,
	ModelWatch,
	modelExamHash,
	modelExamsDir,
	modelWatchEnabled,
	newModelWords,
	parseModelExam,
	readModelExams,
	waitingModels,
	watchName,
} from "../src/core/model-watch.js";
import { readModelWatchPart } from "../src/core/self/self-models.js";
import { SettingsManager } from "../src/core/settings-manager.js";

/** The exam relay-bench's own test hashes too (relay-bench scripts/model-watch.test.mjs): one value, both languages. */
const VECTOR = {
	format: "relay-model-exam/1",
	model: "anthropic/claude-sonnet-6",
	tiers: ["all"],
	verdict: "PASS",
	label: "no worse",
	champion: "relay@0.6.121",
	championModel: "anthropic/claude-haiku-5-5",
	candidate: "relay@0.6.121+all+claude-sonnet-6",
	test: "model-claude-sonnet-6-on-0.6.121",
	tier: "exam",
	gate: { tasks: 120, difference: 1.5, low: -2.1, high: 5, costRatio: 1.02, timeRatio: 0.97, look: 3, looks: 3 },
	gateSha256: "0".repeat(64),
	decidedAt: "2026-10-23T12:00:00.000Z",
	writtenAt: "2026-10-23T12:00:05.000Z",
};
const VECTOR_SHA256 = "84846d3fc4527ea584977b74b5868367be537dc09be44d8a78b968d0661105da";

function exam(model: string, verdict: string, decidedAt = "2026-10-23T12:00:00.000Z"): Record<string, unknown> {
	const body = { ...VECTOR, model, verdict, label: verdict === "PASS" ? "no worse" : "worse", decidedAt };
	return { ...body, sha256: modelExamHash(body) };
}

describe("model watch's switch (D-93)", () => {
	it("is off unless RELAY_MODEL_WATCH turns it on", () => {
		expect(MODEL_WATCH_DEFAULT).toBe(false);
		expect(modelWatchEnabled({})).toBe(false);
		expect(modelWatchEnabled({ RELAY_MODEL_WATCH: "1" })).toBe(true);
		expect(modelWatchEnabled({ RELAY_MODEL_WATCH: "off" })).toBe(false);
	});
});

describe("new-model detection (D-93)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "model-watch-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("takes every model as known the first time, then records each model the catalogue adds, once", () => {
		const watch = ModelWatch.forAgentDir(dir);
		expect(watch.recorded).toBe(false);

		expect(watch.observe(["anthropic/claude-sonnet-5-5", "openai/gpt-6-sol"], 100)).toEqual([]);
		expect(watch.recorded).toBe(true);
		expect(watch.added()).toEqual([]);

		expect(
			watch.observe(["anthropic/claude-sonnet-5-5", "openai/gpt-6-sol", "anthropic/claude-sonnet-6"], 200),
		).toEqual(["anthropic/claude-sonnet-6"]);
		// Seen again later: still first seen at 200.
		expect(watch.observe(["anthropic/claude-sonnet-6"], 300)).toEqual([]);

		const again = ModelWatch.forAgentDir(dir);
		expect(again.added()).toEqual([{ model: "anthropic/claude-sonnet-6", firstSeen: 200, waiting: true }]);
		const file = JSON.parse(readFileSync(join(dir, "model-watch.json"), "utf8"));
		expect(file).toMatchObject({
			version: 1,
			since: 100,
			added: { "anthropic/claude-sonnet-6": { firstSeen: 200 } },
		});
	});

	it("keeps a Claude plan model as the Anthropic model of the same id", () => {
		expect(watchName("claude-plan/claude-sonnet-6")).toBe("anthropic/claude-sonnet-6");
		expect(watchName({ provider: "anthropic", id: "claude-sonnet-6" })).toBe("anthropic/claude-sonnet-6");
		const watch = ModelWatch.inMemory(["anthropic/claude-sonnet-5-5"]);
		// The route being turned on adds no model.
		expect(watch.observe(["anthropic/claude-sonnet-5-5", "claude-plan/claude-sonnet-5-5"])).toEqual([]);
	});

	it("says one line for each new model of a provider this machine has connected", () => {
		const watch = ModelWatch.inMemory(["anthropic/claude-sonnet-5-5"]);
		watch.observe(["anthropic/claude-sonnet-6", "openai/gpt-7-sol"], 5);

		const connected = connectedByAuth({ hasAuth: (provider) => provider === "claude-plan" });
		const waiting = waitingModels(watch, connected);

		expect(waiting.map((entry) => entry.model)).toEqual(["anthropic/claude-sonnet-6"]);
		expect(newModelWords("anthropic/claude-sonnet-6")).toBe(
			"New model: anthropic/claude-sonnet-6. Relay will use it after it passes the exam.",
		);
	});

	it("reads connection from the registry, through the Claude plan for an Anthropic model", () => {
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		const registry = ModelRegistry.inMemory(auth);
		const connected = connectedIn(registry);
		expect(connected("anthropic/claude-sonnet-5-5")).toBe(true);
		expect(connected("openai/gpt-6-sol")).toBe(false);
		expect(connected("no-slash")).toBe(false);
	});
});

describe("exam results (D-93)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "model-exams-"));
		mkdirSync(modelExamsDir(dir), { recursive: true });
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("hashes an exam as relay-bench does", () => {
		expect(modelExamHash(VECTOR)).toBe(VECTOR_SHA256);
		expect(modelExamHash({ ...VECTOR, sha256: "anything" })).toBe(VECTOR_SHA256);
		expect(MODEL_EXAM_FORMAT).toBe(VECTOR.format);
	});

	it("uses only a file in the format whose hash holds", () => {
		const good = exam("anthropic/claude-sonnet-6", "PASS");
		expect(parseModelExam(good, "f")).toMatchObject({
			model: "anthropic/claude-sonnet-6",
			verdict: "PASS",
			label: "no worse",
		});
		expect(parseModelExam({ ...good, verdict: "BLOCK" }, "f")).toContain("hash does not match");
		expect(parseModelExam({ ...good, format: "other/1" }, "f")).toContain("format");
		expect(parseModelExam([], "f")).toBe("it is not a JSON object");
		const practice = { ...VECTOR, tier: "practice" };
		expect(parseModelExam({ ...practice, sha256: modelExamHash(practice) }, "f")).toBe(
			"it is a gate on the practice tier, and only the exam counts",
		);
		const noModel = { ...VECTOR, model: "sonnet" };
		expect(parseModelExam({ ...noModel, sha256: modelExamHash(noModel) }, "f")).toBe(
			"it names no model as provider/id",
		);
	});

	it("keeps the latest result for each model and says why a file was refused", () => {
		writeFileSync(
			join(modelExamsDir(dir), "a.json"),
			JSON.stringify(exam("anthropic/claude-sonnet-6", "BLOCK", "2026-10-20T00:00:00.000Z")),
		);
		writeFileSync(
			join(modelExamsDir(dir), "b.json"),
			JSON.stringify(exam("anthropic/claude-sonnet-6", "PASS", "2026-10-22T00:00:00.000Z")),
		);
		writeFileSync(
			join(modelExamsDir(dir), "c.json"),
			JSON.stringify({ ...exam("openai/gpt-7-sol", "PASS"), label: "edited" }),
		);
		writeFileSync(join(modelExamsDir(dir), "d.json"), "{");

		const { exams, refused } = readModelExams(dir);

		expect([...exams.keys()]).toEqual(["anthropic/claude-sonnet-6"]);
		expect(exams.get("anthropic/claude-sonnet-6")?.verdict).toBe("PASS");
		expect(refused.map((entry) => entry.file.split("/").pop())).toEqual(["c.json", "d.json"]);
	});
});

describe("routing waits for a pass (D-93)", () => {
	let dir: string;
	let registry: ModelRegistry;
	const settings = SettingsManager.inMemory();
	const [first, second] = TEAM_CANDIDATES.strong;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "model-watch-team-"));
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey("anthropic", "test-key");
		registry = ModelRegistry.inMemory(auth);
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	/** A catalogue as if the strong tier's first model had just been added to it. */
	function watchWithNewFirst(): ModelWatch {
		const watch = ModelWatch.forAgentDir(dir);
		const all = registry.getAll().map((model) => `${model.provider}/${model.id}`);
		watch.observe(
			all.filter((name) => watchName(name) !== first),
			1,
		);
		watch.observe(all, 2);
		return watch;
	}

	const pick = async (watch: ModelWatch | null, pinned?: string) =>
		(
			await chooseTeamModel("strong", {
				registry,
				settings: pinned ? SettingsManager.inMemory({ models: { tiers: { strong: pinned } } }) : settings,
				health: ModelHealth.inMemory(),
				watch,
			})
		)?.model;

	it("never chooses a new model by itself until a passing exam is recorded", async () => {
		const watch = watchWithNewFirst();
		expect(watch.held(first ?? "")).toBe(`${first} is new and has not passed the exam yet`);

		const before = await pick(watch);
		expect(`${before?.provider}/${before?.id}`).toBe(second);

		mkdirSync(modelExamsDir(dir), { recursive: true });
		writeFileSync(join(modelExamsDir(dir), "x.json"), JSON.stringify(exam(first ?? "", "BLOCK")));
		expect(watch.held(first ?? "")).toBe(`${first} is new and its exam did not pass (BLOCK, worse)`);
		const blocked = await pick(watch);
		expect(`${blocked?.provider}/${blocked?.id}`).toBe(second);

		writeFileSync(
			join(modelExamsDir(dir), "y.json"),
			JSON.stringify(exam(first ?? "", "PASS", "2026-10-24T00:00:00.000Z")),
		);
		expect(watch.held(first ?? "")).toBeUndefined();
		const after = await pick(watch);
		expect(`${after?.provider}/${after?.id}`).toBe(first);
		expect(watch.added()).toMatchObject([{ model: first, waiting: false, exam: { verdict: "PASS" } }]);
	});

	it("holds a model it has not recorded yet, and nothing before the catalogue was first recorded", async () => {
		const watch = ModelWatch.forAgentDir(dir);
		expect(watch.held(first ?? "")).toBeUndefined();
		watch.observe(
			registry
				.getAll()
				.map((model) => `${model.provider}/${model.id}`)
				.filter((name) => watchName(name) !== first),
			1,
		);
		expect(watch.held(first ?? "")).toBe(`${first} is new and has not passed the exam yet`);
		const chosen = await pick(watch);
		expect(`${chosen?.provider}/${chosen?.id}`).toBe(second);
	});

	it("never holds a model a person set in models.tiers", async () => {
		const watch = watchWithNewFirst();
		const chosen = await pick(watch, first);
		expect(`${chosen?.provider}/${chosen?.id}`).toBe(first);
	});

	it("changes nothing while it is off", async () => {
		watchWithNewFirst();
		const chosen = await pick(null);
		expect(`${chosen?.provider}/${chosen?.id}`).toBe(first);
	});
});

describe("the self record's new models (D-93)", () => {
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "model-watch-self-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("lists the connected new models that wait, each with its line, and the ones that passed", () => {
		const watch = ModelWatch.forAgentDir(dir);
		watch.observe(["anthropic/claude-sonnet-5-5"], 1);
		watch.observe(["anthropic/claude-sonnet-6", "anthropic/claude-haiku-6", "openai/gpt-7-sol"], 2);
		mkdirSync(modelExamsDir(dir), { recursive: true });
		writeFileSync(join(modelExamsDir(dir), "h.json"), JSON.stringify(exam("anthropic/claude-haiku-6", "PASS")));
		writeFileSync(
			join(modelExamsDir(dir), "s.json"),
			JSON.stringify(exam("anthropic/claude-sonnet-6", "UNRESOLVED")),
		);

		const part = readModelWatchPart(dir, 9, (name) => name.startsWith("anthropic/"));

		expect(part.waiting).toEqual([
			{
				model: "anthropic/claude-sonnet-6",
				firstSeen: 2,
				words: "New model: anthropic/claude-sonnet-6. Relay will use it after it passes the exam.",
				exam: { verdict: "UNRESOLVED", label: "worse", decidedAt: "2026-10-23T12:00:00.000Z" },
			},
		]);
		expect(part.passed).toEqual([
			{ model: "anthropic/claude-haiku-6", firstSeen: 2, decidedAt: "2026-10-23T12:00:00.000Z" },
		]);
		expect(part.at).toBe(9);
		expect(part.source).toContain("model-watch.json");
	});
});
