/**
 * The command set's words (decision 20, 1 Nov 2026): /login, /logout, /model, /resume and /status, and the argument
 * completions of the set (tasks, models, chats). Plain functions over plain data; the tmux runs in the PR show them live.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.js";
import {
	agentModelChoices,
	ago,
	bareVerbLine,
	loginRows,
	logoutRows,
	machineLines,
	matchAgentModel,
	modelRows,
	modelTargetCompletions,
	type PastChat,
	resumeCompletions,
	resumeRows,
	type SignIns,
	taskCompletions,
} from "../src/modes/interactive/components/command-set.js";
import { issue214, pr231 } from "./fixtures/task-views.js";

const SIGNED_IN: SignIns = {
	relay: { signedIn: true, detail: "@relayevals" },
	claude: { signedIn: true, detail: "Claude Max" },
	codex: { signedIn: true, detail: "ChatGPT" },
	chat: "stub-model · standin",
};

const FRESH: SignIns = {
	relay: { signedIn: false },
	claude: { signedIn: false, missing: true },
	codex: { signedIn: false },
};

describe("/login: everything Relay signs in to, in one list", () => {
	it("says where each one stands and what Enter does", () => {
		expect(loginRows(SIGNED_IN).map((row) => [row.id, row.line])).toEqual([
			["relay", "Relay account   ✓ signed in as @relayevals · Enter signs in again"],
			["claude", "claude          ✓ Claude Max plan"],
			["codex", "codex           ✓ ChatGPT plan"],
			["api", "chat AI         stub-model · standin · an API key, Copilot or another provider"],
		]);
		expect(loginRows(FRESH).map((row) => row.line)).toEqual([
			"Relay account   ✗ not signed in · free, needed before your first task",
			"claude          ✗ not installed · installs claude (asks first), then its own login",
			"codex           ✗ not signed in · runs codex's own login here; Relay never sees it",
			"chat AI         none yet · an API key, Copilot or another provider",
		]);
	});

	it("says an agent too old to run needs an update, never that it is not signed in", () => {
		const rows = loginRows({ ...FRESH, claude: { signedIn: false, updateCommand: "claude update" } });
		expect(rows.find((row) => row.id === "claude")?.line).toBe(
			"claude          ✗ needs an update · run claude update",
		);
	});
});

describe("/logout: only what is signed in", () => {
	it("lists the Relay account and the agents that are signed in, then the chat's providers", () => {
		expect(logoutRows(SIGNED_IN).map((row) => row.id)).toEqual(["relay", "claude", "codex", "api"]);
		expect(logoutRows(FRESH).map((row) => row.id)).toEqual(["api"]);
	});
});

describe("/model: the chat's model and each agent's, with the plan each pays with", () => {
	it("shows a set model, else the agent's own setting, and says when an agent cannot run", () => {
		expect(
			modelRows({
				chat: "stub-model · standin",
				agents: { claude: { model: "opus", state: SIGNED_IN.claude }, codex: { state: SIGNED_IN.codex } },
			}).map((row) => row.line),
		).toEqual([
			"chat            stub-model · standin",
			"claude          opus · your Claude Max plan",
			"codex           default (what codex is set to) · your ChatGPT plan",
		]);
		expect(
			modelRows({ agents: { claude: { state: FRESH.claude }, codex: { state: FRESH.codex } } }).map(
				(row) => row.line,
			),
		).toEqual([
			"chat            none yet · Enter connects one",
			"claude          default (what claude is set to) · not installed: /login",
			"codex           default (what codex is set to) · not signed in: /login",
		]);
	});

	it("shows how hard the chat's model thinks under it, so /effort is found where the model is", () => {
		expect(
			modelRows({
				chat: "glm-4.7 · relay",
				effort: "high · how hard the chat's model thinks (off, high) · also /effort",
				agents: {},
			}).map((row) => [row.id, row.line]),
		).toEqual([
			["chat", "chat            glm-4.7 · relay"],
			["effort", "effort          high · how hard the chat's model thinks (off, high) · also /effort"],
			["claude", "claude          default (what claude is set to)"],
			["codex", "codex           default (what codex is set to)"],
		]);
	});

	it("offers each agent its own setting first, its short names, then the catalogue's models", () => {
		const claude = agentModelChoices("claude").map((choice) => choice.value);
		expect(claude.slice(0, 4)).toEqual(["default", "opus", "sonnet", "haiku"]);
		expect(claude).toContain("claude-opus-5-5");
		expect(claude.some((id) => /-\d{8}$/u.test(id))).toBe(false);
		const codex = agentModelChoices("codex").map((choice) => choice.value);
		expect(codex[0]).toBe("default");
		expect(codex).toContain("gpt-5.5");
		expect(matchAgentModel("claude", "Opus")).toBe("opus");
		expect(matchAgentModel("codex", "gpt-5.5")).toBe("gpt-5.5");
		expect(matchAgentModel("codex", "nope")).toBeUndefined();
	});

	it("completes the place, then that place's models", () => {
		expect(modelTargetCompletions("")?.map((item) => item.label)).toEqual(["chat", "claude", "codex"]);
		expect(modelTargetCompletions("c")?.map((item) => item.label)).toEqual(["chat", "claude", "codex"]);
		expect(modelTargetCompletions("cl")?.map((item) => item.value)).toEqual(["claude "]);
		expect(modelTargetCompletions("claude so")?.map((item) => item.value)).toEqual(["claude sonnet"]);
		expect(modelTargetCompletions("codex gpt-5.5")?.map((item) => item.value)).toContain("codex gpt-5.5");
		expect(modelTargetCompletions("haiku")).toBeNull();
	});
});

describe("the agent's model is saved for every repo on this machine", () => {
	let dir: string | undefined;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	it("sets, reads back and clears one agent's model, in the global settings", async () => {
		dir = mkdtempSync(join(tmpdir(), "relay-agent-models-"));
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir, { recursive: true });
		const settings = SettingsManager.create(join(dir, "repo"), agentDir);
		expect(settings.getAgentModels()).toEqual({});
		settings.setAgentModel("claude", "opus");
		settings.setAgentModel("codex", "gpt-5.5");
		await settings.flush();
		expect(SettingsManager.create(join(dir, "repo"), agentDir).getAgentModels()).toEqual({
			claude: "opus",
			codex: "gpt-5.5",
		});
		settings.setAgentModel("claude", "default");
		await settings.flush();
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).meta.agentModels).toEqual({
			codex: "gpt-5.5",
		});
	});
});

describe("task verbs complete the tasks they can act on", () => {
	const views = [pr231, issue214];

	it("offers each task by its pull request or name, with its state", () => {
		expect(taskCompletions("why", views, "")?.map((item) => [item.label, item.description])).toEqual([
			["231", "proven · Per-user rate limit on POST /api/upload"],
			["#214", "stopped · Login loops on Safari"],
		]);
		expect(taskCompletions("why", views, "up")?.map((item) => item.label)).toEqual(["231"]);
		expect(taskCompletions("why", views, "231 ")).toBeNull();
	});

	it("leaves out the tasks a verb does not fit", () => {
		expect(taskCompletions("merge", views, "")?.map((item) => item.label)).toEqual(["231"]);
		expect(taskCompletions("retry", views, "")?.map((item) => item.label)).toEqual(["#214"]);
		expect(taskCompletions("stop", views, "")).toBeNull();
		expect(taskCompletions("answer", views, "")).toBeNull();
	});
});

describe("/resume: this repo's past chats, newest first", () => {
	const now = Date.UTC(2026, 10, 1, 12, 0);
	const chat = (id: string, minutesAgo: number, first: string, extra: Partial<PastChat> = {}): PastChat => ({
		path: `/s/${id}.jsonl`,
		id,
		modified: new Date(now - minutesAgo * 60_000),
		messageCount: 4,
		firstMessage: first,
		...extra,
	});
	const chats = [
		chat("aaaa1111", 5, "where do we check the upload size?"),
		chat("bbbb2222", 150, "add rate limiting\nto uploads", { name: "rate limits" }),
		chat("cccc3333", 60 * 30, "empty", { messageCount: 0 }),
		chat("dddd4444", 60 * 24 * 9, "old one"),
	];

	it("says when, how long and the first line (or the name), leaving out the open chat and empty ones", () => {
		expect(resumeRows(chats, now, "/s/aaaa1111.jsonl").map((row) => row.line)).toEqual([
			"2h ago     4 msg    rate limits",
			`${ago(now - 60 * 24 * 9 * 60_000, now).padEnd(11)}4 msg    old one`,
		]);
		expect(resumeRows(chats, now).map((row) => row.id)).toEqual([
			"/s/aaaa1111.jsonl",
			"/s/bbbb2222.jsonl",
			"/s/dddd4444.jsonl",
		]);
	});

	it("completes a chat by id or by words in its first line", () => {
		expect(resumeCompletions(chats, "bb", now)?.map((item) => item.value)).toEqual(["bbbb2222"]);
		expect(resumeCompletions(chats, "upload", now)?.map((item) => [item.value, item.description])).toEqual([
			["aaaa1111", "5m ago · where do we check the upload size?"],
		]);
		expect(resumeCompletions(chats, "zzz", now)).toBeNull();
	});

	it("says how long ago in plain words", () => {
		expect(ago(now - 10_000, now)).toBe("just now");
		expect(ago(now - 5 * 60_000, now)).toBe("5m ago");
		expect(ago(now - 3 * 3_600_000, now)).toBe("3h ago");
		expect(ago(now - 30 * 3_600_000, now)).toBe("yesterday");
		expect(ago(now - 4 * 86_400_000, now)).toBe("4d ago");
	});
});

describe("/status: this machine under the tasks", () => {
	it("says the service and every sign-in in one line each, with the command that fixes what is off", () => {
		expect(machineLines({ service: { running: true, detail: "pid 41490 · 0.6.125" }, signIns: SIGNED_IN })).toEqual([
			"This machine",
			"  background      ✓ running · pid 41490 · 0.6.125",
			"  Relay account   ✓ @relayevals",
			"  agents          claude ✓ Claude Max · codex ✓ ChatGPT",
			"  chat AI         stub-model · standin",
		]);
		expect(
			machineLines({ service: { running: true, detail: "pid 7", chatAttached: false }, signIns: SIGNED_IN })[1],
		).toBe("  background      ✓ running · pid 7 · this chat is not in it; quit and run relay again");
		expect(machineLines({ service: { running: false }, signIns: FRESH })).toEqual([
			"This machine",
			"  background      ✗ not running · tasks run only while this chat is open · relay doctor says why",
			"  Relay account   ✗ not signed in · /login",
			"  agents          claude ✗ not installed · codex ✗ not signed in · /login",
		]);
	});
});

describe("a task verb typed with no task", () => {
	it("names the tasks it fits, or says there is none and how to start one", () => {
		expect(bareVerbLine("why", [pr231, issue214])).toBe(
			"/why needs a task: /why 231 (proven) · /why #214 (stopped). Type /why and a space to pick one.",
		);
		expect(bareVerbLine("merge", [issue214])).toBe("No task here to merge right now. /status lists them all.");
		expect(bareVerbLine("diff", [])).toBe(
			"No tasks here yet. Describe one in the chat to start it; /diff works on it after.",
		);
	});
});
