/**
 * Teaching (D-94): which lessons qualify to be shared, the redaction that refuses a path, a secret or a name, the
 * person's opt-in, exactly what a send carries, delete on request, and that with either switch off nothing is written
 * or sent. Every request goes to a fake fetch; nothing reaches the network.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModels } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS, SKILLS_COMMAND_SPECS } from "../src/cli/command-registry.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { keepProposal, prepareStore, recordUse, submitProposal } from "../src/core/learning/proposals.js";
import type { RefinementEdit } from "../src/core/refinement/refinement.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { MIN_PASSING_TASKS, publicModelTag, qualifyLessons } from "../src/core/teaching/qualify.js";
import { type MachineNames, screenLesson } from "../src/core/teaching/redact.js";
import {
	deleteSharedLessons,
	type Fetch,
	lessonsAddress,
	previewShare,
	SHARE_CONSENT,
	setSharing,
	shareLessons,
	teachingPath,
} from "../src/core/teaching/share.js";
import { TEACHING_DEFAULT, teachingEnabled } from "../src/core/teaching/switch.js";
import { readLearningView } from "../src/panel/learning-view.js";
import { PanelState } from "../src/panel/state.js";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const MODEL = `anthropic/${getModels("anthropic")[0]!.id}`;
const NO_NAMES: MachineNames = { names: [], repos: [] };

const made: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	made.push(dir);
	return dir;
}

let agentDir: string;
let harnessDir: string;
let queueDir: string;
const saved: Record<string, string | undefined> = {};
const ENV = [ENV_AGENT_DIR, "RELAY_LEARNING_PROPOSALS", "RELAY_TEACHING", "RELAY_LESSONS_URL"];

beforeEach(() => {
	for (const name of ENV) saved[name] = process.env[name];
	agentDir = tempDir("teaching-agent-");
	process.env[ENV_AGENT_DIR] = agentDir;
	process.env.RELAY_LEARNING_PROPOSALS = "1";
	delete process.env.RELAY_TEACHING;
	delete process.env.RELAY_LESSONS_URL;
	harnessDir = join(agentDir, "harness");
	queueDir = join(tempDir("teaching-queue-"), "acme-corp", "secret-project");
	mkdirSync(queueDir, { recursive: true });
	prepareStore(harnessDir, { now: T0 });
});

afterEach(() => {
	for (const name of ENV) {
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name];
	}
	while (made.length > 0) rmSync(made.pop()!, { recursive: true, force: true });
});

function edit(overrides: Partial<RefinementEdit> = {}): RefinementEdit {
	return {
		action: "create",
		kind: "memory",
		id: "run_tests_first",
		title: "Run the tests before pushing",
		content: "Run `npm test` before you push; Vitest prints the failures last, so read the end of its output.",
		reason: "A push failed its checks twice.",
		...overrides,
	};
}

function accept(overrides: Partial<RefinementEdit> = {}, input: Partial<Parameters<typeof submitProposal>[1]> = {}) {
	return submitProposal(harnessDir, {
		edit: edit(overrides),
		why: "A push failed its checks twice.",
		model: MODEL,
		via: "refine",
		sessionId: "session-1234",
		task: { id: "T-0", source: "text", queueDir },
		inputs: ["the conversation"],
		marks: [],
		now: T0,
		...input,
	}).proposal;
}

/** Tasks in this queue, verified unless said otherwise, each used with `keys` a day apart from T0. */
function tasks(keys: string[], statuses: Array<"verified" | "parked" | "queued">, startDay = 1): void {
	const file = join(queueDir, "queue.json");
	const existing = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { tasks: unknown[] }).tasks : [];
	const added = statuses.map((status, index) => ({
		id: `T-${existing.length + index + 1}`,
		title: "a task",
		brief: "b",
		status,
		finishedAt: T0 + (startDay + index) * DAY,
	}));
	writeFileSync(
		file,
		JSON.stringify({
			version: 2,
			repo: {
				owner: "acme-corp",
				name: "secret-project",
				path: "/work/secret-project",
				github: "acme-corp/secret-project",
			},
			baseBranch: "origin/main",
			nextSeq: 1,
			tasks: [...existing, ...added],
		}),
	);
	for (const [index, task] of added.entries()) {
		recordUse(
			harnessDir,
			keys,
			{ task: { id: task.id, source: "text", queueDir } },
			T0 + (startDay + index) * DAY - 1,
		);
	}
}

function signIn(): void {
	mkdirSync(join(agentDir, "relay-account"), { recursive: true });
	writeFileSync(
		join(agentDir, "relay-account", "account.json"),
		JSON.stringify({
			server: "https://relayevals.example",
			producerId: "prod_1",
			token: "cli_token_value_1234567890",
			githubLogin: "octo-person",
			linkedAt: "2026-10-01T00:00:00.000Z",
		}),
	);
}

function recorder(
	answer: (init: RequestInit) => { status: number; json: unknown } = () => ({
		status: 200,
		json: { accepted: 1, refused: 0 },
	}),
) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetcher: Fetch = async (url, init) => {
		calls.push({ url, init });
		const { status, json } = answer(init);
		return { status, json: async () => json };
	};
	return { calls, fetcher };
}

describe("the switch", () => {
	it("is off by default, and RELAY_TEACHING turns it on or off", () => {
		expect(TEACHING_DEFAULT).toBe(false);
		expect(teachingEnabled({})).toBe(false);
		expect(teachingEnabled({ RELAY_TEACHING: "1" })).toBe(true);
		expect(teachingEnabled({ RELAY_TEACHING: "0" })).toBe(false);
	});

	it("has no relay skills command while it is off", () => {
		expect(process.env.RELAY_TEACHING).toBeUndefined();
		expect(COMMAND_SPECS.some((spec) => spec.path[0] === "skills")).toBe(false);
		expect(SKILLS_COMMAND_SPECS.map((spec) => spec.path.join(" "))).toEqual(["skills", "skills pack"]);
	});
});

describe("which lessons qualify", () => {
	it("an accepted, clean lesson used in enough passing tasks, as exactly the five fields", () => {
		const live = accept();
		expect(live.status).toBe("live");
		tasks([live.key], ["verified", "verified", "verified"]);
		const result = qualifyLessons(agentDir, { names: NO_NAMES });
		expect(result.gate).toBe(true);
		expect(result.qualified).toHaveLength(1);
		expect(result.qualified[0]!.lesson).toEqual({
			kind: "memory",
			title: "Run the tests before pushing",
			text: "Run `npm test` before you push; Vitest prints the failures last, so read the end of its output.",
			model: MODEL,
			passes: 3,
		});
		expect(Object.keys(result.qualified[0]!.lesson).sort()).toEqual(["kind", "model", "passes", "text", "title"]);
	});

	it(`waits until ${MIN_PASSING_TASKS} different tasks passed; parked tasks and the same task twice do not count`, () => {
		const live = accept();
		tasks([live.key], ["verified", "verified", "parked", "queued"]);
		// The same verified task used again.
		recordUse(harnessDir, [live.key], { task: { id: "T-1", source: "text", queueDir } }, T0 + 9 * DAY);
		const result = qualifyLessons(agentDir, { names: NO_NAMES });
		expect(result.qualified).toEqual([]);
		expect(result.waiting).toEqual([
			expect.objectContaining({
				key: live.key,
				passes: 2,
				why: `used in 2 of the ${MIN_PASSING_TASKS} passing tasks it needs`,
			}),
		]);
	});

	it("counts only uses since this version of the lesson went live", () => {
		const first = accept();
		tasks([first.key], ["verified", "verified", "verified"]);
		// A later version of the same lesson: its earlier uses were of different words.
		submitProposal(harnessDir, {
			edit: edit({ action: "update", content: "Run `npm test` before you push, and read the end of its output." }),
			why: "shorter",
			model: MODEL,
			via: "refine",
			inputs: ["the conversation"],
			marks: [],
			now: T0 + 10 * DAY,
		});
		const result = qualifyLessons(agentDir, { names: NO_NAMES });
		expect(result.qualified).toEqual([]);
		expect(result.waiting[0]).toMatchObject({ passes: 0 });
	});

	it("refuses a tainted lesson a person kept, a held one a person kept, and a skill entry", () => {
		const tainted = submitProposal(harnessDir, {
			edit: edit({ id: "from_issue", title: "From an issue" }),
			why: "x",
			model: MODEL,
			via: "refine",
			inputs: [],
			marks: [{ seq: 1, at: T0, kind: "issue", how: "data-flow", what: "issue text: #12" }],
			now: T0,
		}).proposal;
		expect(tainted.status).toBe("held");
		const skill = accept({
			kind: "skill",
			id: "lint_fix",
			title: "Lint fix",
			content: "Fix lint with the skill.",
			reference: { type: "python", import: "lint_fix", call_pattern: "await lint_fix()" },
			arguments: {},
		});
		const kept = keepProposal(harnessDir, tainted.id, T0 + 1);
		tasks([kept.key, skill.key], ["verified", "verified", "verified"]);
		const result = qualifyLessons(agentDir, { names: NO_NAMES });
		expect(result.qualified).toEqual([]);
		expect(result.refused.map((lesson) => [lesson.key, lesson.why])).toEqual([
			["memory:from_issue", "its session read untrusted input before it was written"],
			["skill:lint_fix", "a skill entry points at Python code on this machine, and code is never shared"],
		]);
	});

	it("qualifies nothing with the learning gate off", () => {
		const live = accept();
		tasks([live.key], ["verified", "verified", "verified"]);
		delete process.env.RELAY_LEARNING_PROPOSALS;
		expect(qualifyLessons(agentDir, { names: NO_NAMES })).toMatchObject({
			gate: false,
			qualified: [],
			refused: [],
			waiting: [],
		});
	});

	it("redacts the repositories its tasks ran in, and refuses a lesson that keeps a path", () => {
		const named = accept({
			id: "repo_ci",
			title: "CI of the project",
			content: "In acme-corp/secret-project the CI takes ten minutes; wait for it.",
		});
		const pathy = accept({ id: "entry", title: "Entry point", content: "The entry point is src/index.ts." });
		tasks([named.key, pathy.key], ["verified", "verified", "verified"]);
		const result = qualifyLessons(agentDir);
		expect(result.qualified.map((lesson) => lesson.lesson.text)).toEqual([
			"In <repo> the CI takes ten minutes; wait for it.",
		]);
		expect(result.qualified[0]!.replaced).toEqual(["<repo>"]);
		expect(result.refused).toEqual([
			expect.objectContaining({ key: pathy.key, why: "it holds a file path", passes: 3 }),
		]);
	});

	it("shares a model tag only for a public provider's catalogued model", () => {
		expect(publicModelTag(MODEL)).toBe(MODEL);
		expect(publicModelTag("anthropic/acme-internal-finetune")).toBe("anthropic/other");
		expect(publicModelTag("acme-gateway/gpt-4")).toBe("unknown");
		expect(publicModelTag("unknown")).toBe("unknown");
	});
});

describe("redaction", () => {
	const names: MachineNames = {
		names: ["alice", "Alice Smith", "Smith", "alice@example.org"],
		repos: ["acme-corp/widgets", "widgets", "acme-corp"],
	};
	const screen = (text: string, title = "A lesson") =>
		screenLesson({ title, text }, names, ["machine-secret-value-123456"]);

	it("keeps a lesson that names nobody and nowhere as it is", () => {
		expect(screen("Run `npm test` before you push; Vitest prints the failures last.")).toEqual({
			ok: true,
			title: "A lesson",
			text: "Run `npm test` before you push; Vitest prints the failures last.",
			replaced: [],
		});
	});

	it.each([
		["/Users/alice/proj/src/x.ts holds the config."],
		["The config lives in ~/work/config.json."],
		["Edit ./scripts/build.sh first."],
		["The entry point is src/index.ts."],
		["Builds go to C:\\build\\out on that box."],
		["Logs are in /tmp before upload."],
	])("refuses a path: %s", (text) => {
		expect(screen(text)).toEqual({ ok: false, why: "it holds a file path" });
	});

	it.each([
		["Use sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 for the tests."],
		["The token is ghp_abcdefghijklmnopqrstuvwxyz0123456789AB."],
		["Set password=hunter2hunter2 in the env."],
		["The fix landed in 3f9a1c0b7e2d4a6f8c1b3d5e7f9a0b2c4d6e8f0a."],
		["Pass machine-secret-value-123456 to the script."],
	])("refuses a secret: %s", (text) => {
		expect(screen(text)).toEqual({ ok: false, why: "it holds something that looks like a secret" });
	});

	it("refuses a name it does not know, and a repository it does not know", () => {
		expect(screen("Ask Jane before merging anything big.")).toEqual({
			ok: false,
			why: 'it may name a person or a company ("Jane")',
		});
		expect(screen("Clone other-org/their-repo for the fixtures.")).toEqual({
			ok: false,
			why: "it may name a repository (other-org/their-repo)",
		});
	});

	it("replaces the names it knows, emails, links and handles", () => {
		expect(
			screen("Alice Smith reviews widgets; mail alice@example.org or @bob, see https://acme.example/docs."),
		).toEqual({
			ok: false,
			why: "most of it was about this machine",
		});
		expect(screen("alice prefers small commits in widgets.")).toEqual({
			ok: true,
			title: "A lesson",
			text: "<name> prefers small commits in <repo>.",
			replaced: ["<name>", "<repo>"],
		});
		expect(screen("Read the guide at https://docs.example.dev/guide before a release.")).toMatchObject({
			ok: true,
			text: "Read the guide at <link> before a release.",
		});
	});

	it("refuses code, and a lesson too long once redacted", () => {
		expect(screen("Do this:\n```\nrm -rf build\n```")).toEqual({ ok: false, why: "it holds code" });
		expect(screen("x".repeat(2_001))).toEqual({ ok: false, why: "it is too long to share" });
		// 120 characters the receiver counts as 240.
		expect(screenLesson({ title: "\u{1F600}".repeat(61), text: "Keep commits small." }, NO_NAMES)).toEqual({
			ok: false,
			why: "it is too long to share",
		});
	});
});

describe("sharing", () => {
	function proven() {
		const live = accept();
		tasks([live.key], ["verified", "verified", "verified"]);
		return live;
	}

	it("with teaching off, writes nothing, sends nothing and has no line on the page", async () => {
		proven();
		signIn();
		const { calls, fetcher } = recorder();
		expect(() => setSharing(agentDir, true)).toThrow("Teaching is not switched on");
		await expect(shareLessons(agentDir, { fetch: fetcher })).rejects.toThrow("Teaching is not switched on");
		previewShare(agentDir, { names: NO_NAMES });
		const view = await readLearningView(
			new PanelState(tempDir("teaching-home-")),
			SettingsManager.inMemory({}),
			agentDir,
			T0,
		);
		expect(view.share).toBeUndefined();
		expect(existsSync(teachingPath(agentDir))).toBe(false);
		expect(calls).toEqual([]);
	});

	it("with teaching on and the person's yes not given, writes nothing and sends nothing", async () => {
		process.env.RELAY_TEACHING = "1";
		process.env.RELAY_LESSONS_URL = "http://127.0.0.1:9/api/teaching/lessons";
		proven();
		signIn();
		const { calls, fetcher } = recorder();
		const preview = previewShare(agentDir, { names: NO_NAMES });
		expect(preview).toMatchObject({ on: false, signedIn: true, gate: true });
		expect(preview.lines).toHaveLength(1);
		expect(preview.machine).toBeUndefined();
		expect(await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).toMatchObject({
			sent: 0,
			words: "Sharing is off. Nothing was sent.",
		});
		setSharing(agentDir, false);
		const view = await readLearningView(
			new PanelState(tempDir("teaching-home-")),
			SettingsManager.inMemory({}),
			agentDir,
			T0,
		);
		expect(view.share).toMatchObject({ on: false, consent: SHARE_CONSENT });
		expect(view.share?.words.join(" ")).toContain("never sends your code");
		expect(existsSync(teachingPath(agentDir))).toBe(false);
		expect(calls).toEqual([]);
	});

	it("sends exactly the consent, a random machine id and the five fields of each lesson, with the sign-in", async () => {
		process.env.RELAY_TEACHING = "1";
		process.env.RELAY_LESSONS_URL = "http://127.0.0.1:9/api/teaching/lessons";
		proven();
		signIn();
		setSharing(agentDir, true, T0);
		const machine = (JSON.parse(readFileSync(teachingPath(agentDir), "utf8")) as { machine: string }).machine;
		expect(machine).toMatch(/^m_[0-9a-f]{32}$/u);
		const { calls, fetcher } = recorder();
		const result = await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES, now: T0 });
		expect(result).toMatchObject({ sent: 1, refused: 0, words: "Shared 1 lesson." });
		expect(calls).toHaveLength(1);
		const call = calls[0]!;
		expect(call.url).toBe("http://127.0.0.1:9/api/teaching/lessons");
		expect(call.init.method).toBe("POST");
		expect(call.init.headers).toEqual({
			authorization: "Bearer cli_token_value_1234567890",
			"content-type": "application/json",
		});
		const sent = JSON.parse(String(call.init.body));
		expect(sent).toEqual({
			consent: SHARE_CONSENT,
			machine,
			lessons: [
				{
					kind: "memory",
					title: "Run the tests before pushing",
					text: "Run `npm test` before you push; Vitest prints the failures last, so read the end of its output.",
					model: MODEL,
					passes: 3,
				},
			],
		});
		for (const never of [
			"session-1234",
			"secret-project",
			"acme-corp",
			queueDir,
			"octo-person",
			"T-1",
			"run_tests_first",
		]) {
			expect(String(call.init.body)).not.toContain(never);
		}
		// Sent once; again only when it has passed more tasks.
		expect(await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).toMatchObject({
			words: "Nothing new to share.",
		});
		expect(calls).toHaveLength(1);
		tasks(["memory:run_tests_first"], ["verified"], 20);
		await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES });
		expect(calls).toHaveLength(2);
		expect(JSON.parse(String(calls[1]!.init.body)).lessons[0].passes).toBe(4);
	});

	it("sends nothing without a sign-in, under a test runner without an address, or in offline mode", async () => {
		process.env.RELAY_TEACHING = "1";
		proven();
		setSharing(agentDir, true, T0);
		const { calls, fetcher } = recorder();
		expect((await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).words).toBe(
			"This machine is not signed in to Relay, so nothing was sent.",
		);
		signIn();
		expect(lessonsAddress(agentDir)).toBeUndefined();
		expect((await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).words).toBe(
			"There is no address to share with from here. Nothing was sent.",
		);
		expect(
			lessonsAddress(agentDir, { RELAY_OFFLINE: "1", RELAY_LESSONS_URL: "http://127.0.0.1:9/x" }),
		).toBeUndefined();
		expect(lessonsAddress(agentDir, {})).toBe("https://relayevals.example/api/teaching/lessons");
		expect(calls).toEqual([]);
	});

	it("records nothing as sent when relayevals.com does not take lessons", async () => {
		process.env.RELAY_TEACHING = "1";
		process.env.RELAY_LESSONS_URL = "http://127.0.0.1:9/api/teaching/lessons";
		proven();
		signIn();
		setSharing(agentDir, true, T0);
		const { fetcher } = recorder(() => ({ status: 404, json: {} }));
		expect(await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).toMatchObject({
			sent: 0,
			unchanged: 1,
			words: "relayevals.com does not take shared lessons yet. Nothing was sent.",
		});
		expect(previewShare(agentDir, { names: NO_NAMES }).lines[0]?.state).toBe("new");
	});

	it("asks relayevals.com to delete what it sent, then forgets it and takes a new id", async () => {
		process.env.RELAY_TEACHING = "1";
		process.env.RELAY_LESSONS_URL = "http://127.0.0.1:9/api/teaching/lessons";
		proven();
		signIn();
		setSharing(agentDir, true, T0);
		await shareLessons(agentDir, { fetch: recorder().fetcher, names: NO_NAMES });
		const before = JSON.parse(readFileSync(teachingPath(agentDir), "utf8")) as { machine: string };
		const { calls, fetcher } = recorder(() => ({ status: 200, json: { deleted: 1 } }));
		expect(await deleteSharedLessons(agentDir, { fetch: fetcher })).toEqual({
			deleted: 1,
			words: "relayevals.com deleted 1 lesson this machine shared.",
		});
		expect(calls[0]).toMatchObject({ url: "http://127.0.0.1:9/api/teaching/lessons", init: { method: "DELETE" } });
		expect(calls[0]!.init.body).toBeUndefined();
		const after = JSON.parse(readFileSync(teachingPath(agentDir), "utf8")) as { machine: string; sent: object };
		expect(after.machine).not.toBe(before.machine);
		expect(after.sent).toEqual({});
		expect(previewShare(agentDir, { names: NO_NAMES }).lines[0]?.state).toBe("new");
	});

	it("turning it off keeps the record, marked off, and nothing more is sent", async () => {
		process.env.RELAY_TEACHING = "1";
		process.env.RELAY_LESSONS_URL = "http://127.0.0.1:9/api/teaching/lessons";
		proven();
		signIn();
		setSharing(agentDir, true, T0);
		setSharing(agentDir, false, T0 + 1);
		const { calls, fetcher } = recorder();
		expect((await shareLessons(agentDir, { fetch: fetcher, names: NO_NAMES })).words).toBe(
			"Sharing is off. Nothing was sent.",
		);
		expect(JSON.parse(readFileSync(teachingPath(agentDir), "utf8")).share).toMatchObject({
			on: false,
			consent: SHARE_CONSENT,
		});
		expect(calls).toEqual([]);
	});
});
