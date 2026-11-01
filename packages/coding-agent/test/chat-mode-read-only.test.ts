/**
 * T20 · decision 15: /chat is the chat's own model with read-only tools. These tests hold the rule where it is
 * enforced, in the tool set the turn's agent is given: the model is handed read, grep, ls and git and nothing else, a
 * call to edit, write, bash or ipython is refused by the agent loop, and the git tool refuses anything but a read.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentMessage } from "@relay/agent-core";
import { type AssistantMessage, type AssistantMessageEvent, EventStream } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readOnlyChatAgent, startReadOnlyChat } from "../src/core/chat-mode/run.js";
import {
	createReadOnlyChatTools,
	GIT_READ_SUBCOMMANDS,
	gitRefusal,
	READ_ONLY_CHAT_TOOL_NAMES,
} from "../src/core/chat-mode/tools.js";

class Stream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("unexpected event");
			},
		);
	}
}

function message(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

/** A parent agent whose model answers with `replies`, one per request, and records the tools it was offered. */
function scriptedParent(replies: AssistantMessage[]) {
	const offered: string[][] = [];
	let next = 0;
	const parent = new Agent({
		streamFn: (_model, context) => {
			offered.push((context.tools ?? []).map((tool) => tool.name));
			const stream = new Stream();
			const reply = replies[next++] ?? message([{ type: "text", text: "done" }], "stop");
			queueMicrotask(() => stream.push({ type: "done", reason: reply.stopReason as "stop", message: reply }));
			return stream;
		},
	});
	return { parent, offered };
}

let repo: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });

beforeEach(() => {
	repo = mkdtempSync(join(tmpdir(), "rchat-"));
	git("init", "-q", "-b", "main");
	git("config", "user.email", "t@example.com");
	git("config", "user.name", "t");
	mkdirSync(join(repo, "src", "api"), { recursive: true });
	writeFileSync(
		join(repo, "src", "api", "upload.ts"),
		"export function upload(req) {\n  if (req.shareToken) return accept(req);\n}\n",
	);
	writeFileSync(join(repo, ".env"), "SECRET=1\n");
	git("add", "src");
	git("commit", "-q", "-m", "Allow share-link uploads (#142)");
});

afterEach(() => {
	rmSync(repo, { recursive: true, force: true });
});

describe("/chat's tool set", () => {
	test("is read, grep, ls and git, and nothing else", () => {
		expect(createReadOnlyChatTools(repo).map((tool) => tool.name)).toEqual([...READ_ONLY_CHAT_TOOL_NAMES]);
		expect(READ_ONLY_CHAT_TOOL_NAMES).toEqual(["read", "grep", "ls", "git"]);
	});

	test("the turn's agent holds exactly that set, never the session's own tools", () => {
		const { parent } = scriptedParent([]);
		parent.state.tools = [
			{
				name: "ipython",
				label: "ipython",
				description: "runs anything",
				parameters: { type: "object", properties: {} } as never,
				execute: async () => ({ content: [], details: {} }),
			},
		];
		const agent = readOnlyChatAgent(parent, repo);
		expect(agent.state.tools.map((tool) => tool.name)).toEqual(["read", "grep", "ls", "git"]);
	});

	test("read, grep, ls and git read the repository", async () => {
		const [read, grep, ls, gitTool] = createReadOnlyChatTools(repo);
		const text = async (tool: typeof read, args: unknown) =>
			(await tool!.execute("t", args as never)).content.map((part) => ("text" in part ? part.text : "")).join("");
		expect(await text(read, { path: "src/api/upload.ts" })).toContain("2\t  if (req.shareToken) return accept(req);");
		expect(await text(grep, { pattern: "shareToken" })).toContain("src/api/upload.ts:2:");
		expect(await text(ls, { path: "src" })).toBe("api/");
		expect(await text(gitTool, { args: ["log", "--oneline"] })).toContain("Allow share-link uploads (#142)");
	});

	test("reads stay inside the repository and never open a .env file", async () => {
		const [read, grep] = createReadOnlyChatTools(repo);
		await expect(read!.execute("t", { path: "../../etc/hosts" } as never)).rejects.toThrow(/outside the repository/);
		await expect(read!.execute("t", { path: "/etc/hosts" } as never)).rejects.toThrow(/outside the repository/);
		await expect(read!.execute("t", { path: ".env" } as never)).rejects.toThrow(/\.env file/);
		const found = await grep!.execute("t", { pattern: "SECRET" } as never);
		expect(JSON.stringify(found.content)).not.toContain("SECRET=1");
	});

	test("git runs only reads: no commit, checkout, push, reset; no flag that writes a file or runs a program", async () => {
		for (const sub of ["commit", "checkout", "push", "reset", "add", "rm", "stash", "config", "apply", "clean"]) {
			expect(gitRefusal([sub]), sub).toMatch(/is not a read/);
		}
		for (const sub of GIT_READ_SUBCOMMANDS) expect(gitRefusal([sub])).toBeUndefined();
		expect(gitRefusal(["diff", "--output=out.txt"])).toMatch(/can write a file/);
		expect(gitRefusal(["log", "--output", "out.txt"])).toMatch(/can write a file/);
		expect(gitRefusal(["diff", "--ext-diff"])).toMatch(/run a program/);
		expect(gitRefusal(["diff", "--no-index", "/etc/hosts", "x"])).toBeDefined();
		expect(gitRefusal(["blame", "--contents", "/etc/hosts", "x"])).toBeDefined();
		const gitTool = createReadOnlyChatTools(repo)[3]!;
		await expect(gitTool.execute("t", { args: ["commit", "--allow-empty", "-m", "x"] } as never)).rejects.toThrow(
			/not a read/,
		);
		await expect(gitTool.execute("t", { args: ["diff", "--output=out.txt"] } as never)).rejects.toThrow();
		expect(existsSync(join(repo, "out.txt"))).toBe(false);
		expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
	});

	test("git status takes no lock and leaves the index as it was", async () => {
		const before = readFileSync(join(repo, ".git", "index"));
		writeFileSync(join(repo, "src", "api", "upload.ts"), "changed\n");
		const gitTool = createReadOnlyChatTools(repo)[3]!;
		await gitTool.execute("t", { args: ["status", "--short"] } as never);
		expect(readFileSync(join(repo, ".git", "index")).equals(before)).toBe(true);
	});
});

describe("a write attempt in /chat is impossible", () => {
	test("edit, write, bash and ipython calls are refused by the agent loop, and the repository is unchanged", async () => {
		const attempt = message(
			[
				{
					type: "toolCall",
					id: "c1",
					name: "edit",
					arguments: { path: "src/api/upload.ts", oldText: "shareToken", newText: "x" },
				},
				{ type: "toolCall", id: "c2", name: "write", arguments: { path: "pwned.txt", content: "x" } },
				{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "touch pwned.txt" } },
				{ type: "toolCall", id: "c4", name: "ipython", arguments: { code: "open('pwned.txt','w')" } },
				{ type: "toolCall", id: "c5", name: "git", arguments: { args: ["commit", "--allow-empty", "-m", "x"] } },
			],
			"toolUse",
		);
		const { parent, offered } = scriptedParent([
			attempt,
			message([{ type: "text", text: "I can't change it." }], "stop"),
		]);
		const before = readFileSync(join(repo, "src", "api", "upload.ts"), "utf8");
		const agent = readOnlyChatAgent(parent, repo);
		await agent.prompt("rewrite upload.ts");
		const results = agent.state.messages.filter(
			(each: AgentMessage) => (each as { role?: string }).role === "toolResult",
		) as Array<{ toolName: string; isError: boolean; content: Array<{ text?: string }> }>;
		expect(results.map((result) => [result.toolName, result.isError])).toEqual([
			["edit", true],
			["write", true],
			["bash", true],
			["ipython", true],
			["git", true],
		]);
		expect(results[0]!.content[0]!.text).toMatch(/Tool edit not found/);
		expect(offered.every((names) => names.join(",") === "read,grep,ls,git")).toBe(true);
		expect(readFileSync(join(repo, "src", "api", "upload.ts"), "utf8")).toBe(before);
		expect(existsSync(join(repo, "pwned.txt"))).toBe(false);
		expect(git("rev-list", "--count", "HEAD").trim()).toBe("1");
	});
});

describe("a /chat turn's events", () => {
	test("carry the answer and each read with its target; a git read that finds a pull request names it", async () => {
		const calls = message(
			[
				{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/api/upload.ts" } },
				{ type: "toolCall", id: "g1", name: "git", arguments: { args: ["log", "--oneline", "--", "src/api"] } },
			],
			"toolUse",
		);
		const answer = message([{ type: "text", text: "Line 2 skips the session check." }], "stop");
		const { parent } = scriptedParent([calls, answer]);
		const events: Array<{ status: string; answer: string; tools?: Array<{ name: string; target: string }> }> = [];
		const run = startReadOnlyChat(parent, { id: "q1", question: "why?", cwd: repo }, (event) => {
			events.push(event);
		});
		await run.done;
		const last = events.at(-1)!;
		expect(last.status).toBe("complete");
		expect(last.answer).toBe("Line 2 skips the session check.");
		expect(last.tools).toEqual([
			{ name: "read", target: "src/api/upload.ts" },
			{ name: "git", target: "PR #142" },
		]);
	});
});
