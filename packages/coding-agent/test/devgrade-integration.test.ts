/**
 * The developer-grade stack wired together (1 Nov 2026): the chat's error line, /doctor's own question, and /resume
 * listing the same chats the "Last chat here" line counts.
 */

import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

vi.mock("../src/cli/daemon-ps.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cli/daemon-ps.js")>()),
	reapDaemonsInScope: async () => ({ reaped: [], others: 0 }),
}));

import { chatDoctorLine, type DoctorDeps, runDoctorCommand } from "../src/cli/doctor-command.js";
import type { RelayInstall } from "../src/cli/relay-installs.js";
import { errorLine, plainFailure } from "../src/core/friendly-errors.js";
import { listPastChats } from "../src/modes/interactive/components/command-set.js";
import { findSessionToContinue } from "../src/modes/interactive/continue-hint.js";

const strip = (text: string) => text.replace(/\u001b\[[0-9;]*m/gu, "");

describe("the chat's error line (decision 21)", () => {
	it("shows a plain one-line sentence as it is, without Error: in front", () => {
		const sentence =
			'I couldn\'t start it: this repository has no commits yet, so there is nothing to branch from. Make a first commit (git add -A && git commit -m "first commit"), then press y again.';
		expect(errorLine(sentence)).toBe(sentence);
		expect(errorLine(plainFailure("/stop failed", new Error("Command failed: git x\nfatal: bad thing")))).not.toMatch(
			/^Error: /u,
		);
		expect(errorLine("Relay's checks did not finish here. Logs are in ~/.relay/agent/logs.")).not.toMatch(
			/^Error: /u,
		);
	});

	it("keeps Error: on a raw message, so it still reads as an error", () => {
		expect(errorLine("ENOENT: no such file\n    at open (fs.js:1:1)")).toMatch(/^Error: /u);
		expect(errorLine("TypeError: x is not a function")).toBe("Error: TypeError: x is not a function");
		expect(errorLine("request failed")).toBe("Error: request failed");
	});
});

describe("/doctor --fix in the chat asks its own question", () => {
	const native: RelayInstall = {
		kind: "native",
		command: "/Users/x/.relay/bin/relay",
		target: "/Users/x/.relay/versions/0.6.126/relay",
		version: "0.6.126",
		current: true,
		pathRank: 0,
	};
	const npm: RelayInstall = {
		kind: "npm",
		command: "/opt/homebrew/bin/relay",
		target: "/opt/homebrew/lib/node_modules/relay-worker/dist/cli.js",
		version: "0.6.123",
		packageName: "relay-worker",
		packageDir: "/opt/homebrew/lib/node_modules/relay-worker",
		npmPrefix: "/opt/homebrew",
		current: false,
		pathRank: 1,
	};
	const deps: DoctorDeps = {
		socketPath: "/tmp/relay-test/daemon.sock",
		installs: () => [native, npm],
		serviceState: async () => ({ kind: "absent" }),
		agents: async () => [],
	};

	it("passes the removal question to the chat's confirm, never to stdin, and keeps the copy on no", async () => {
		const asked: string[] = [];
		const lines: string[] = [];
		await runDoctorCommand(
			{
				fix: true,
				all: false,
				json: false,
				confirm: async (question) => {
					asked.push(question);
					return false;
				},
			},
			deps,
			(line) => lines.push(strip(line)),
		);
		expect(asked).toHaveLength(1);
		expect(asked[0]).toContain("npm uninstall -g relay-worker");
		expect(lines.join("\n")).toContain("Left");
		expect(lines.join("\n")).toContain("installed. Remove it later with:");
	});
});

describe("/doctor's report in the chat", () => {
	it("names /doctor --fix, the command that works there", () => {
		expect(chatDoctorLine("Run relay doctor --fix to fix it.")).toBe("Run /doctor --fix to fix it.");
		expect(chatDoctorLine("relay doctor --fix will remove it (npm uninstall -g relay-worker).")).toBe(
			"/doctor --fix will remove it (npm uninstall -g relay-worker).",
		);
	});
});

describe("/resume and the 'Last chat here' line agree", () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-resume-"));
	afterAll(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "repo");
	const session = (name: string, minutesAgo: number, extra: { rlmDepth?: number; archived?: boolean } = {}) => {
		const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
		const id = `${name}-0000-0000-0000-000000000000`;
		const lines = [
			{
				type: "session",
				version: 3,
				id,
				timestamp: at,
				cwd,
				...(extra.rlmDepth ? { rlmDepth: extra.rlmDepth } : {}),
			},
			{
				type: "message",
				id: `${name}-m1`,
				parentId: null,
				timestamp: at,
				message: { role: "user", content: [{ type: "text", text: `${name} question` }], timestamp: Date.parse(at) },
			},
			...(extra.archived
				? [
						{
							type: "session_state",
							id: `${name}-s`,
							parentId: `${name}-m1`,
							timestamp: at,
							state: { status: "archived" },
						},
					]
				: []),
		];
		const file = join(dir, `${name}.jsonl`);
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		// The line reads file times: the archived chat's file is set older than the line's chat, its message newer.
		const mtime = extra.archived ? new Date(Date.now() - 50 * 60_000) : new Date(at);
		utimesSync(file, mtime, mtime);
	};

	it("lists no sub-agent or archived chat, so the line's chat is the first row", async () => {
		session("older", 120);
		session("archived", 1, { archived: true });
		session("line", 30);
		session("subagent", 5, { rlmDepth: 1 });
		const chats = await listPastChats(cwd, dir);
		const hint = await findSessionToContinue({ sessionDir: dir, cwd });
		expect(chats.map((chat) => chat.firstMessage)).toEqual(["line question", "older question"]);
		expect(hint?.path).toBe(chats[0]?.path);
	});
});
