/**
 * The chat list `relay remote on --share-chats` sends (founder decision of 2 Oct 2026, amending D-57): titles and
 * numbers only, never what a chat said beyond its first line, and only when the machine opted in. Then its statuses,
 * the window and the cap, the reader that reads a session file on from where it stopped, the daemons' wake-ups, and a
 * site that does not take the block yet. Nothing here reaches the network, a daemon, or this machine's config.
 */

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { chatStatus, chatStatuses, sameChatStatuses } from "../src/core/fleet/chat-status.js";
import { EXTENSION_RETRY_MS, SNAPSHOT_EXTENSIONS } from "../src/core/fleet/extensions.js";
import { nudgeRemoteSync, remoteNudgePath } from "../src/core/fleet/nudge.js";
import { changeRemote, type RemoteAgentControl, runRemoteLoop } from "../src/core/fleet/remote.js";
import { readRemoteState, remotePidPath, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import {
	ChatFiles,
	chatFolder,
	chatTitle,
	type FleetChat,
	readFleetSessions,
	SESSION_LIMITS,
} from "../src/core/fleet/sessions.js";
import {
	buildFleetSnapshot,
	type FleetSnapshot,
	type FleetSnapshotServices,
	sanitizeLine,
} from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { LiveSession } from "../src/panel/fleet.js";
import { PanelState } from "../src/panel/state.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The real clock, so the files written here are inside the window by their own time too. */
const NOW = Date.now();

/* ── SENTINELS: what a chat holds that must never leave the machine ── */
// Built from parts, so no credential shape is written out in this file.
const KEY = ["sk", "ant", "api03", "SENTINELKEY0123456789abcdefghij"].join("-");
const AWS = ["AKIA", "SENTINEL01234567"].join("");
const CWD = "/srv/sentinel/SENTINEL-CWD/app";
const REMOTE = "https://x-access-token:SENTINELTOKEN@github.com/octo/app.git";

const ITEM_KEYS = [
	"archived",
	"costUsd",
	"folder",
	"id",
	"lastActiveAt",
	"model",
	"startedAt",
	"status",
	"title",
	"turns",
].sort();

let roots: string[] = [];

function scratchAgent(): { root: string; agentDir: string; sessions: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-chats-")));
	roots.push(root);
	const agentDir = join(root, "agent");
	const sessions = join(agentDir, "sessions");
	mkdirSync(sessions, { recursive: true });
	return { root, agentDir, sessions };
}

afterEach(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
	roots = [];
});

/** A session file as `SessionManager` writes one: a header, then one entry per line, each at the time given. */
class Chat {
	readonly entries: Array<Record<string, unknown>> = [];

	constructor(
		readonly id: string,
		options: { at: number; cwd?: string; remote?: string; rlmDepth?: number } = { at: NOW - HOUR },
	) {
		this.entries.push({
			type: "session",
			version: 3,
			id,
			timestamp: iso(options.at),
			cwd: options.cwd ?? CWD,
			...(options.rlmDepth === undefined ? {} : { rlmDepth: options.rlmDepth }),
			...(options.remote ? { git: { repoUrl: options.remote, branch: "SENTINEL-BRANCH", commit: "abc" } } : {}),
		});
	}

	entry(type: string, at: number, fields: Record<string, unknown>): this {
		this.entries.push({ type, id: `e${this.entries.length}`, parentId: null, timestamp: iso(at), ...fields });
		return this;
	}

	user(text: string | unknown[], at: number): this {
		return this.entry("message", at, { message: { role: "user", content: text, timestamp: at } });
	}

	reply(
		at: number,
		options: { text?: string; cost?: number; model?: string; command?: string; stop?: string } = {},
	): this {
		return this.entry("message", at, {
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "SENTINEL-THINKING", thinkingSignature: "sig" },
					...(options.text ? [{ type: "text", text: options.text }] : []),
					...(options.command
						? [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: options.command } }]
						: []),
				],
				provider: "p",
				model: options.model ?? "worker-1",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: options.cost ?? 0.1 },
				},
				stopReason: options.stop ?? (options.command ? "toolUse" : "stop"),
				timestamp: at,
			},
		});
	}

	result(text: string, at: number): this {
		return this.entry("message", at, {
			message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text }] },
		});
	}

	write(folder: string): string {
		const file = join(folder, `${this.id}.jsonl`);
		writeFileSync(file, `${this.entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
		return file;
	}
}

function iso(at: number): string {
	return new Date(at).toISOString();
}

function uuid(index: number): string {
	return `0199a${index.toString(16).padStart(3, "0")}-0000-7000-8000-000000000000`;
}

function services(agentDir: string): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory(),
		accountPath: relayAccountPath(agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(join(agentDir, "supervisor")),
		chatFiles: new ChatFiles(),
	};
}

function live(sessionId: string, fields: Partial<LiveSession> = {}): LiveSession {
	return {
		sessionId,
		subagent: false,
		activeSessionId: `active-${sessionId}`,
		isStreaming: false,
		isSessionActive: false,
		isCompacting: false,
		...fields,
	};
}

function namedArchivedChat(): Chat {
	return new Chat(uuid(4), { at: NOW - 3 * DAY, cwd: homedir() })
		.user("SENTINEL first prompt", NOW - 3 * DAY)
		.entry("session_info", NOW - 3 * DAY, { name: "Refactor src/auth.ts flow" })
		.entry("session_state", NOW - 3 * DAY, { state: { status: "archived" } });
}

/** A chat that says everything a chat can, almost all of which must stay on the machine. */
function talkativeChat(at: number): Chat {
	return new Chat(uuid(1), { at, remote: REMOTE })
		.user(
			`\n  Fix the login bug in /srv/sentinel/src/login.ts for bob@example.com with ${KEY}\nSENTINEL-SECOND-LINE of the first prompt`,
			at + MINUTE,
		)
		.reply(at + 2 * MINUTE, { text: "SENTINEL-REPLY", cost: 0.5, command: "cat /srv/sentinel/.env" })
		.result(`SENTINEL-TOOL-OUTPUT ${AWS} in /srv/sentinel/.env`, at + 3 * MINUTE)
		.user(
			"SENTINEL-LATER-PROMPT use password=hunter2 and /srv/sentinel/secret.txt\n```ts\nconst SENTINEL_CODE = 1;\n```",
			at + 4 * MINUTE,
		)
		.reply(at + 5 * MINUTE, {
			text: "SENTINEL-DIFF\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-old\n+new",
			cost: 0.25,
			model: "worker-2",
		})
		.entry("message", at + 6 * MINUTE, {
			message: { role: "bashExecution", command: "SENTINEL-BASH ls /srv/sentinel", output: "SENTINEL-BASH-OUTPUT" },
		})
		.entry("compaction", at + 7 * MINUTE, { summary: "SENTINEL-COMPACTION", firstKeptEntryId: "e1" })
		.entry("custom_message", at + 8 * MINUTE, { customType: "note", content: "SENTINEL-NOTE", display: true })
		.entry("git_state", at + 9 * MINUTE, { git: { repoUrl: REMOTE, branch: "SENTINEL-BRANCH-2" } })
		.entry("session_state", at + 10 * MINUTE, { state: { status: "active" } })
		.entry("agent_status", at + 11 * MINUTE, {
			status: { summary: "SENTINEL-RECAP", taskState: "needs_input", basedOnMessageCount: 6 },
		});
}

describe("the chat list in the snapshot", () => {
	it("sends titles and numbers only: nothing a chat said beyond its first line, and no path, key or email", async () => {
		const { agentDir, sessions } = scratchAgent();
		const start = NOW - 2 * HOUR;
		talkativeChat(start).write(sessions);

		const snapshot = await buildFleetSnapshot({
			agentDir,
			home: join(agentDir, "supervisor"),
			services: services(agentDir),
			acks: [],
			machine: { controlEnabled: false },
			shareChats: true,
			now: NOW,
		});
		const body = JSON.stringify(snapshot);
		for (const leak of [
			"SENTINEL",
			"/srv",
			"bob@",
			"example.com",
			KEY,
			"api03",
			AWS,
			"hunter2",
			"x-access-token",
			"login.ts",
			".env",
			"const ",
			"+++",
			"thinking",
		]) {
			expect(body, leak).not.toContain(leak);
		}

		const items = snapshot.sessions?.items ?? [];
		expect(items).toHaveLength(1);
		const [item] = items;
		expect(Object.keys(item ?? {}).sort()).toEqual(ITEM_KEYS);
		expect(item).toEqual({
			id: uuid(1),
			title: "Fix the login bug in … for … with …",
			folder: "octo/app",
			model: "p/worker-2",
			// No worker holds it: no daemon runs here.
			status: "closed",
			costUsd: 0.75,
			turns: 2,
			startedAt: iso(start + MINUTE),
			// The last message, not the status, state or note written after it.
			lastActiveAt: iso(start + 6 * MINUTE),
			archived: false,
		} satisfies FleetChat);
		expect(snapshot.sessions).not.toHaveProperty("childCount");
	});

	it("sends no chat list unless this machine shares its chats", async () => {
		const { agentDir, sessions } = scratchAgent();
		talkativeChat(NOW - HOUR).write(sessions);
		const build = (shareChats?: boolean) =>
			buildFleetSnapshot({
				agentDir,
				home: join(agentDir, "supervisor"),
				services: services(agentDir),
				acks: [],
				machine: { controlEnabled: false },
				...(shareChats === undefined ? {} : { shareChats }),
				now: NOW,
			});
		expect(await build()).not.toHaveProperty("sessions");
		expect(await build(false)).not.toHaveProperty("sessions");
		expect((await build(true)).sessions?.items).toHaveLength(1);
	});

	it("lists top-level chats active in the last 14 days, newest first, at most 100, and counts their subagents", async () => {
		const { agentDir, sessions } = scratchAgent();
		for (let index = 0; index < 103; index++) {
			new Chat(uuid(100 + index), { at: NOW - DAY })
				.user(`Chat ${index}`, NOW - DAY + index * MINUTE)
				.write(sessions);
		}
		// Older than the window, by its messages and its file's time.
		const old = new Chat(uuid(1), { at: NOW - 15 * DAY }).user("Old", NOW - 15 * DAY).write(sessions);
		utimesSync(old, new Date(NOW - 15 * DAY), new Date(NOW - 15 * DAY));
		// A draft: a header and no message.
		new Chat(uuid(2), { at: NOW - MINUTE }).write(sessions);
		// A subagent's session that sits in the folder: part of a chat, never listed as one.
		new Chat(uuid(3), { at: NOW - MINUTE, rlmDepth: 1 }).user("[task from parent] SENTINEL", NOW).write(sessions);
		// A named, archived chat, older than the hundred above.
		namedArchivedChat().write(sessions);
		// Not a session at all, and a name that is not a session id.
		writeFileSync(join(sessions, `${uuid(5)}.jsonl`), '{"type":"message"}\n');
		writeFileSync(join(sessions, "not a session id.jsonl"), "");
		// The newest chat ran two subagents in the window and one long before it.
		const artifacts = join(agentDir, "session-artifacts", uuid(202));
		for (const [folder, at] of [
			["sub-1a2b3c4d", NOW],
			["sub-1a2b3c4d/sub-5e6f7a8b", NOW],
			["sub-0f0f0f0f", NOW - 30 * DAY],
		] as const) {
			mkdirSync(join(artifacts, folder), { recursive: true });
			const file = join(artifacts, folder, "child.jsonl");
			writeFileSync(file, "{}\n");
			utimesSync(file, new Date(at), new Date(at));
		}

		const listed = await readFleetSessions({ folder: sessions, live: [], files: new ChatFiles(), now: NOW });
		expect(listed.items).toHaveLength(SESSION_LIMITS.items);
		expect(listed.items[0]?.id).toBe(uuid(202));
		expect(listed.items[0]?.title).toBe("Chat 102");
		const times = listed.items.map((item) => Date.parse(item.lastActiveAt));
		expect(times).toEqual([...times].sort((left, right) => right - left));
		const ids = listed.items.map((item) => item.id);
		for (const missing of [uuid(1), uuid(2), uuid(3), uuid(5)]) expect(ids).not.toContain(missing);
		// The oldest four chats fall below the cap: the archived one and three of the hundred and three.
		expect(ids).not.toContain(uuid(4));
		expect(listed.childCount).toBe(2);

		const alone = scratchAgent();
		namedArchivedChat().write(alone.sessions);
		const few = await readFleetSessions({ folder: alone.sessions, live: [], files: new ChatFiles(), now: NOW });
		// Its name is the title, through the same redaction; it worked in the home folder, and never named a model.
		expect(few.items).toEqual([
			expect.objectContaining({ id: uuid(4), title: "Refactor … flow", folder: "~", archived: true, model: null }),
		]);
		expect(JSON.stringify(few)).not.toContain("SENTINEL");
	});

	it("says a chat is working, needs its person, is idle or is closed, from what its daemon holds", async () => {
		const { sessions } = scratchAgent();
		for (let index = 1; index <= 5; index++) {
			new Chat(uuid(index), { at: NOW - HOUR }).user(`Chat ${index}`, NOW - HOUR + index).write(sessions);
		}
		// It asked its person something, and nothing came after.
		new Chat(uuid(6), { at: NOW - HOUR })
			.user("Chat 6", NOW - HOUR + 6)
			.reply(NOW - HOUR + 7, { text: "Which database should the migration target, **Postgres or MySQL?**" })
			.write(sessions);
		// An error stopped its turn.
		new Chat(uuid(7), { at: NOW - HOUR })
			.user("Chat 7", NOW - HOUR + 8)
			.reply(NOW - HOUR + 9, { text: "Calling the provider", stop: "error" })
			.write(sessions);
		const listed = await readFleetSessions({
			folder: sessions,
			live: [
				live(uuid(1), { isStreaming: true, model: "q/live-model", lastActivityAt: NOW - MINUTE }),
				// The summarizer's "needs input" is its fallback when it cannot tell, and is not evidence by itself.
				live(uuid(2), { taskState: "needs_input" }),
				live(uuid(3), { taskState: "completed" }),
				// A subagent's row never stands for a chat.
				live(uuid(4), { subagent: true, isStreaming: true }),
				live(uuid(5), { hasRunningRlmChildren: true }),
				live(uuid(6), { taskState: "completed" }),
				live(uuid(7)),
			],
			files: new ChatFiles(),
			now: NOW,
		});
		const status = Object.fromEntries(listed.items.map((item) => [item.id, item.status]));
		expect(status).toEqual({
			[uuid(1)]: "working",
			[uuid(2)]: "idle",
			[uuid(3)]: "idle",
			[uuid(4)]: "closed",
			[uuid(5)]: "working",
			[uuid(6)]: "needs_you",
			[uuid(7)]: "needs_you",
		});
		const working = listed.items.find((item) => item.id === uuid(1));
		// The daemon's model is the chat's current one, and its last message may be newer than the file's.
		expect(working).toMatchObject({ model: "q/live-model", lastActiveAt: iso(NOW - MINUTE) });
		expect(listed.items[0]?.id).toBe(uuid(1));
		expect(JSON.stringify(listed)).not.toContain("Postgres");
	});

	it("lists a chat with no turn yet as idle, not as needing its person", async () => {
		const { sessions } = scratchAgent();
		// An untitled chat whose only message is the agent's: no turn, no question asked, nothing failed.
		new Chat(uuid(1), { at: NOW - HOUR }).reply(NOW - HOUR + 1, { text: "Ready." }).write(sessions);
		const listed = await readFleetSessions({
			folder: sessions,
			live: [live(uuid(1), { taskState: "needs_input" })],
			files: new ChatFiles(),
			now: NOW,
		});
		expect(listed.items).toEqual([expect.objectContaining({ title: "Untitled chat", turns: 0, status: "idle" })]);
	});

	it("drops the evidence once something comes after it, and never counts a reply that calls a tool or was stopped", async () => {
		const { sessions } = scratchAgent();
		new Chat(uuid(1), { at: NOW - HOUR })
			.user("one", NOW - HOUR + 1)
			.reply(NOW - HOUR + 2, { text: "Shall I go on?" })
			.user("yes", NOW - HOUR + 3)
			.reply(NOW - HOUR + 4, { text: "Done." })
			.write(sessions);
		new Chat(uuid(2), { at: NOW - HOUR })
			.user("two", NOW - HOUR + 1)
			.reply(NOW - HOUR + 2, { text: "Run the tests?", command: "npm test" })
			.write(sessions);
		new Chat(uuid(3), { at: NOW - HOUR })
			.user("three", NOW - HOUR + 1)
			.reply(NOW - HOUR + 2, { text: "Should I keep going?", stop: "aborted" })
			.write(sessions);
		const listed = await readFleetSessions({
			folder: sessions,
			live: [live(uuid(1)), live(uuid(2)), live(uuid(3))],
			files: new ChatFiles(),
			now: NOW,
		});
		expect(listed.items.map((item) => item.status)).toEqual(["idle", "idle", "idle"]);
	});

	it("clamps a title to 120 characters of its first line, and names an untitled chat", () => {
		const long = chatTitle({ firstLine: "word ".repeat(60) });
		expect(long).toHaveLength(SESSION_LIMITS.title);
		expect(long.endsWith("…")).toBe(true);
		expect(chatTitle({ name: "Release notes", firstLine: "SENTINEL" })).toBe("Release notes");
		expect(chatTitle({ firstLine: "" })).toBe("Untitled chat");
		expect(chatTitle({})).toBe("Untitled chat");
		expect(chatTitle({ name: `ship it, mail ann@corp.io, token=${"x".repeat(20)}` })).toBe(
			"ship it, mail …, token=…",
		);
	});

	it("names a folder by its GitHub repository or its own name, never by a path", () => {
		expect(chatFolder({ cwd: CWD, remote: REMOTE })).toBe("octo/app");
		expect(chatFolder({ cwd: CWD, remote: "git@github.com:octo/site.git" })).toBe("octo/site");
		expect(chatFolder({ cwd: CWD, remote: "https://gitlab.com/octo/app.git" })).toBe("app");
		expect(chatFolder({ cwd: CWD })).toBe("app");
		expect(chatFolder({ cwd: `${CWD}/` })).toBe("app");
		expect(chatFolder({ cwd: "C:\\work\\client app" })).toBe("client app");
		expect(chatFolder({ cwd: homedir() })).toBe("~");
		expect(chatFolder({ cwd: "/" })).toBe("/");
		expect(chatFolder({ cwd: "" })).toBe("unknown");
		expect(chatFolder({ cwd: "/srv/x".padEnd(200, "y") }).length).toBeLessThanOrEqual(SESSION_LIMITS.folder);
	});
});

describe("redacting a line that leaves the machine", () => {
	it("blanks keys, tokens and email addresses as well as paths, in task titles too", () => {
		expect(sanitizeLine(`use ${KEY} now`, 200)).toBe("use … now");
		expect(sanitizeLine(`aws ${AWS} and jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl`, 200)).toBe("aws … and jwt …");
		expect(sanitizeLine("mail bob.smith+relay@example.co.uk today", 200)).toBe("mail … today");
		expect(sanitizeLine("password=hunter2, api_key: abc123; token = xyz", 200)).toBe(
			"password=…, api_key: …; token = …",
		);
		expect(sanitizeLine(`commit ${"a1b2c3d4".repeat(5)} broke it`, 200)).toBe("commit … broke it");
		// Words of a title are never that long, and stay.
		expect(sanitizeLine("Fix the token refresh: retry on 401", 200)).toBe("Fix the token refresh: retry on 401");
	});
});

describe("reading a chat's session file", () => {
	it("reads on from where it stopped, reads again when the file was replaced, and forgets deleted files", async () => {
		const { sessions } = scratchAgent();
		const files = new ChatFiles();
		const chat = new Chat(uuid(1), { at: NOW - HOUR }).user("First", NOW - HOUR).reply(NOW - HOUR + 1, { cost: 1 });
		const file = chat.write(sessions);
		expect(await files.read(file)).toMatchObject({ turns: 1, costUsd: 1, firstLine: "First" });

		chat.user("Second", NOW - 30 * MINUTE).reply(NOW - 30 * MINUTE + 1, { cost: 0.5 });
		chat.write(sessions);
		expect(await files.read(file)).toMatchObject({
			turns: 2,
			costUsd: 1.5,
			firstLine: "First",
			lastActiveAt: NOW - 30 * MINUTE + 1,
		});

		// Replaced by a shorter file: read whole again, not on from the old end.
		new Chat(uuid(1), { at: NOW - HOUR }).user("Other", NOW - 10 * MINUTE).write(sessions);
		expect(await files.read(file)).toMatchObject({ turns: 1, costUsd: 0, firstLine: "Other" });

		files.keepOnly(new Set());
		expect(files.size).toBe(0);
		rmSync(file);
		expect(await files.read(file)).toBeUndefined();
	});

	it("takes the first line of a prompt too big to read from its first bytes, and counts it as a turn", async () => {
		const { sessions } = scratchAgent();
		const huge = `Summarise this log\n${"SENTINEL ".repeat(200_000)}`;
		const file = new Chat(uuid(1), { at: NOW - HOUR }).user(huge, NOW - HOUR).write(sessions);
		const record = await new ChatFiles().read(file);
		expect(record).toMatchObject({ turns: 1, firstLine: "Summarise this log", lastActiveAt: NOW - HOUR });
	});

	it("never follows a link out of the sessions folder", async () => {
		const { root, sessions } = scratchAgent();
		const outside = new Chat(uuid(9), { at: NOW - HOUR }).user("SENTINEL outside", NOW).write(root);
		symlinkSync(outside, join(sessions, `${uuid(9)}.jsonl`));
		const listed = await readFleetSessions({ folder: sessions, live: [], files: new ChatFiles(), now: NOW });
		expect(listed.items).toEqual([]);
	});
});

describe("waking a sync when a chat changes", () => {
	const summary = (sessionId: string, fields: Record<string, unknown> = {}) => ({
		sessionId,
		activeSessionId: `a-${sessionId}`,
		lifecycle: "live" as const,
		isStreaming: false,
		isSessionActive: false,
		isCompacting: false,
		...fields,
	});

	it("reads each chat's status the way the snapshot sends it, leaving out drafts and subagents", () => {
		const statuses = chatStatuses([
			summary("a", { isStreaming: true }),
			summary("b", { taskState: "needs_input" }),
			summary("b2", { taskState: "completed" }),
			summary("c"),
			summary("d", { activeSessionId: undefined }),
			summary("e", { lifecycle: "draft" }),
			summary("f", { runtimeKind: "subagent" }),
			summary("g", { rlmDepth: 2 }),
		]);
		// The daemons' roster carries no evidence, so an idle chat is idle there; the snapshot reads the file for it.
		expect(Object.fromEntries(statuses)).toEqual({ a: "working", b: "idle", b2: "idle", c: "idle", d: "closed" });
		expect(chatStatus(undefined)).toBe("closed");
		expect(chatStatus(summary("q"), "question")).toBe("needs_you");
		expect(chatStatus(summary("e"), "error")).toBe("needs_you");
		expect(chatStatus(summary("w", { isStreaming: true }), "question")).toBe("working");
		expect(chatStatus(summary("x", { activeSessionId: undefined }), "error")).toBe("closed");

		expect(sameChatStatuses(statuses, new Map(statuses))).toBe(true);
		expect(sameChatStatuses(statuses, new Map([...statuses, ["h", "idle"]]))).toBe(false);
		expect(sameChatStatuses(statuses, new Map([...statuses].slice(1)))).toBe(false);
		expect(sameChatStatuses(statuses, new Map([...statuses, ["a", "idle"]]))).toBe(false);
	});

	it("nudges the agent only when this machine shares its chats, and when the choice changes", async () => {
		const { agentDir } = scratchAgent();
		writeFileSync(remotePidPath(agentDir), `${process.pid}\n`);
		await writeRemoteSettings(agentDir, { enabled: true, control: false });
		nudgeRemoteSync("chat-status", agentDir);
		expect(existsSync(remoteNudgePath(agentDir))).toBe(false);

		saveRelayAccount(
			{
				server: "https://relay.test",
				producerId: "p1",
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-10-02T00:00:00Z",
			},
			relayAccountPath(agentDir),
		);
		const agent: RemoteAgentControl = {
			start: async (dir) => ({ alreadyRunning: process.pid, logFile: join(dir, "remote.log") }),
			stop: async () => undefined,
		};
		await changeRemote({ agentDir, agent, change: { shareChats: true } });
		expect(existsSync(remoteNudgePath(agentDir))).toBe(true);
		rmSync(remoteNudgePath(agentDir));

		nudgeRemoteSync("chat-status", agentDir);
		expect(existsSync(remoteNudgePath(agentDir))).toBe(true);
		rmSync(remoteNudgePath(agentDir));

		// The same choice again changes nothing, so it wakes nothing.
		await changeRemote({ agentDir, agent, change: { shareChats: true } });
		expect(existsSync(remoteNudgePath(agentDir))).toBe(false);
		await changeRemote({ agentDir, agent, change: { shareChats: false } });
		expect(existsSync(remoteNudgePath(agentDir))).toBe(true);
	});
});

/* ── A SITE THAT DOES NOT TAKE THE BLOCK YET (PRO-05's extensions) ── */

async function fakeRelay(refuse: (body: FleetSnapshot) => { unrecognized?: string[] } | undefined | false): Promise<{
	server: Server;
	origin: string;
	requests: FleetSnapshot[];
}> {
	const requests: FleetSnapshot[] = [];
	const server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FleetSnapshot;
			requests.push(body);
			const refusal = refuse(body);
			response.writeHead(refusal === false ? 200 : 400, { "content-type": "application/json" });
			response.end(
				JSON.stringify(
					refusal === false
						? { commands: [], nextSyncSeconds: 30 }
						: { error: "invalid_request", ...(refusal ?? {}) },
				),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("a site that does not take the chat list yet", () => {
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;
	let agentDir: string;

	beforeEach(async () => {
		const scratch = scratchAgent();
		agentDir = scratch.agentDir;
		talkativeChat(NOW - HOUR).write(scratch.sessions);
		await writeRemoteSettings(agentDir, { enabled: true, control: false, shareChats: true });
	});

	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
	});

	const signIn = (origin: string) =>
		saveRelayAccount(
			{ server: origin, producerId: "p1", token: "tok-1", githubLogin: "octo", linkedAt: "2026-10-02T00:00:00Z" },
			relayAccountPath(agentDir),
		);

	it("is an extension: a site that names it gets the rest of the snapshot at once, and the block an hour later", async () => {
		let deployed = false;
		relay = await fakeRelay((body) => (!deployed && "sessions" in body ? { unrecognized: ["sessions"] } : false));
		signIn(relay.origin);
		let clock = NOW;
		const controller = new AbortController();
		const offsets = [30_000, EXTENSION_RETRY_MS];
		await runRemoteLoop({
			signal: controller.signal,
			agentDir,
			home: join(agentDir, "supervisor"),
			services: services(agentDir),
			now: () => clock,
			nudges: false,
			sleep: async () => {
				const next = offsets.shift();
				if (next === undefined) {
					controller.abort();
					return;
				}
				if (offsets.length === 0) deployed = true;
				clock += next;
			},
		});
		const sent = relay.requests.map((body) => "sessions" in body);
		// Refused with it and taken without it; held out 30 s later; offered after the hour and taken.
		expect(sent).toEqual([true, false, false, true]);
		const [refused, resent] = relay.requests;
		expect(refused?.sessions?.items.map((item) => item.id)).toEqual([uuid(1)]);
		expect("usage" in (resent ?? {})).toBe("usage" in (refused ?? {}));
		expect(SNAPSHOT_EXTENSIONS.find((extension) => extension.name === "sessions")?.fields).toEqual(["sessions"]);
		expect(JSON.stringify(relay.requests)).not.toContain("SENTINEL");
		expect((await readRemoteState(agentDir)).lastError).toBeUndefined();
	});
});
