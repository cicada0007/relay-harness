/**
 * Fake `claude` and `codex` for D-98's tests: small Node scripts put on a PATH of the test's own, which answer the
 * commands an arm runs (`--version`, the login check, and an unattended run) the way the real CLIs do, write a file in
 * their working folder and print stream-json or `exec --json` events. Nothing reaches a model: in "proxy" mode a fake
 * makes its model call to the base URL it is given, which is the meta-harness's model proxy.
 *
 * What each does is set by variables: FAKE_CLAUDE_MODE / FAKE_CODEX_MODE (work, spend, hang, fail, proxy),
 * FAKE_CLAUDE_LOGGED_IN / FAKE_CODEX_LOGGED_IN (0 for signed out). Each writes its arguments and environment to
 * `$HOME/<name>-call.json` for the test to read.
 *
 * Claude's "log" mode (E1) plans with TodoWrite, writes and edits files, and runs a passing and a failing command.
 *
 * Claude's "file" mode (D-103) writes FAKE_CLAUDE_TEXT to FAKE_CLAUDE_FILE in its working folder, or, when its prompt
 * is the verifier's send-back ("these checks failed") and FAKE_CLAUDE_FOLLOW_UP_TEXT is set, that instead; every
 * prompt it gets is appended to `$HOME/claude-prompts.jsonl`. D-98's amendment: a first round waits
 * FAKE_CLAUDE_DELAY_MS before it ends, so a test can steer it meanwhile, and a round a person's message started also
 * writes `steered.txt`. Codex's "hang" mode starts its turn and never ends it, saying nothing of its spend.
 *
 * D-107 (30 Oct 2026), the plan meter: `auth status` says FAKE_CLAUDE_AUTH (default claude.ai) and, when set,
 * FAKE_CLAUDE_API_KEY_SOURCE. Claude's "limit" mode, on its first call, writes `half.txt`, says its 5-hour window is at
 * 83% and then refuses (`rate_limit_event` rejected, resetting at FAKE_CLAUDE_RESETS_AT, epoch seconds) and fails as
 * Claude Code does; every later call writes `claude.txt` and says the new window is at 5%. "usage" says the window
 * climbs from 10% by 10 points every FAKE_CLAUDE_STEP_MS until it is stopped. "switch" answers from opus, then sonnet.
 * Codex's "limit" mode, on its first call, writes a session file under $CODEX_HOME/sessions whose last token_count says
 * the 5-hour window is full, and fails with Codex's own words; later calls work and say 7%.
 *
 * E7 (D-108), parked questions; every prompt is appended to `$HOME/<name>-ask-prompts.jsonl`:
 * - Claude's "ask" mode, on a first round, writes `half.txt`, tries `pnpm add -D ioredis-mock` and is refused it in
 *   Claude Code's own words, then would go on for 10 minutes (the arm stops it); a round told the answer ("You asked
 *   the person") writes `claude.txt` with the prompt's answer line and finishes. "ask-denials" says the refusal only in
 *   its result's `permission_denials`, as Claude Code does at the end of a run.
 * - Claude's "ask-file" mode, on a first round, writes QUESTION.md as the prompt asks and finishes; told the answer, it
 *   writes `claude.txt`.
 * - Codex's "approval" mode, on a first round, asks for an approval in the protocol's `exec_approval_request` shape
 *   and hangs; told the answer, it writes `codex.txt`. With FAKE_CODEX_DELAY_MS, its normal "work" waits that long
 *   first, so another arm can ask while it works.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const COMMON = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const print = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const record = (name) => {
	try {
		fs.writeFileSync(path.join(process.env.HOME || ".", name + "-call.json"), JSON.stringify({ args, env: process.env, cwd: process.cwd() }));
	} catch {}
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function call(url, headers, body) {
	const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const text = await response.text();
	return { status: response.status, text };
}
`;

export const FAKE_CLAUDE = String.raw`#!/usr/bin/env node
${COMMON}
(async () => {
	if (args[0] === "--version") { console.log("2.1.303 (Claude Code)"); return; }
	if (args[0] === "auth" && args[1] === "status") {
		const status = { loggedIn: process.env.FAKE_CLAUDE_LOGGED_IN !== "0", authMethod: process.env.FAKE_CLAUDE_AUTH || "claude.ai" };
		if (process.env.FAKE_CLAUDE_API_KEY_SOURCE) status.apiKeySource = process.env.FAKE_CLAUDE_API_KEY_SOURCE;
		console.log(JSON.stringify(status, null, 2));
		return;
	}
	record("claude");
	const mode = process.env.FAKE_CLAUDE_MODE || "work";
	print({ type: "system", subtype: "init", model: mode === "limit" || mode === "switch" ? "claude-opus-5-5" : "claude-sonnet-5-5", cwd: process.cwd() });
	if (mode === "fail") {
		print({ type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login", total_cost_usd: 0 });
		process.exit(1);
	}
	if (mode === "spend") {
		for (let n = 1; ; n++) {
			print({ type: "assistant", message: { id: "msg_" + n, model: "claude-sonnet-5-5", content: [{ type: "text", text: "thinking" }], usage: { input_tokens: 100000, output_tokens: 1000 } } });
			await sleep(20);
		}
	}
	if (mode === "hang") {
		await sleep(600000);
		return;
	}
	if (mode === "ask" || mode === "ask-denials" || mode === "ask-file") {
		const prompt = args[args.indexOf("-p") + 1] || "";
		fs.appendFileSync(path.join(process.env.HOME, "claude-ask-prompts.jsonl"), JSON.stringify({ prompt, cwd: process.cwd() }) + "\n");
		if (prompt.includes("You asked the person")) {
			const answer = prompt.split("\n").find((line) => line.startsWith("Their answer:") || line.startsWith("They allowed")) || "";
			fs.writeFileSync(path.join(process.cwd(), "claude.txt"), "after the answer: " + answer + "\n");
			print({ type: "assistant", message: { id: "msg_9", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_9", name: "Write", input: { file_path: "claude.txt", content: "x" } }], usage: { input_tokens: 100, output_tokens: 10 } } });
			print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "File created successfully" }] } });
			print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1, total_cost_usd: 0.05 });
			return;
		}
		fs.writeFileSync(path.join(process.cwd(), "half.txt"), "half done\n");
		if (mode === "ask-file") {
			fs.writeFileSync(path.join(process.cwd(), "QUESTION.md"), "Question: UTC or the viewer's timezone?\n1. UTC (recommended)\n2. The viewer's timezone\nWhy: the export has no timezone column\n");
			print({ type: "result", subtype: "success", is_error: false, result: "I asked.", num_turns: 1, total_cost_usd: 0.05 });
			return;
		}
		const command = "pnpm add -D ioredis-mock";
		print({ type: "assistant", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command, description: "mock Redis in the limit tests" } }], usage: { input_tokens: 100, output_tokens: 10 } } });
		if (mode === "ask-denials") {
			print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Exit code 1\nnot found", is_error: true }] } });
			print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1, total_cost_usd: 0.05, permission_denials: [{ tool_name: "Bash", tool_use_id: "toolu_1", tool_input: { command } }] });
			return;
		}
		print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Permission to use Bash with command " + command + " has been denied.", is_error: true }] } });
		await sleep(600000);
		return;
	}
	const prompts = path.join(process.env.HOME, "claude-plan-prompts.jsonl");
	const window = (fiveHour, resetsAt, extra = {}) => ({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt, rateLimitType: "five_hour", utilization: fiveHour, unifiedWindows: { five_hour: { utilization: fiveHour, resetsAt }, seven_day: { utilization: 0.64, resetsAt: resetsAt + 86400 } }, ...extra }, uuid: "u", session_id: "s" });
	if (mode === "limit") {
		fs.appendFileSync(prompts, JSON.stringify({ prompt: args[args.indexOf("-p") + 1] || "", args }) + "\n");
		const marker = path.join(process.env.HOME, "claude-limited");
		const resetsAt = Number(process.env.FAKE_CLAUDE_RESETS_AT || "0");
		if (!fs.existsSync(marker)) {
			fs.writeFileSync(marker, "1");
			fs.writeFileSync(path.join(process.cwd(), "half.txt"), "half done\n");
			print(window(0.83, resetsAt));
			print({ type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: "half.txt", content: "half done\n" } }], usage: { input_tokens: 1000, output_tokens: 100 } } });
			print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "File created successfully" }] } });
			print({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour", utilization: 1, unifiedWindows: { five_hour: { utilization: 1, resetsAt }, seven_day: { utilization: 0.64, resetsAt: resetsAt + 86400 } } }, uuid: "u2", session_id: "s" });
			await sleep(5000);
			print({ type: "result", subtype: "success", is_error: true, result: "You've hit your session limit · resets 9pm", num_turns: 1, total_cost_usd: 0.1 });
			process.exit(1);
		}
		const half = fs.existsSync(path.join(process.cwd(), "half.txt"));
		fs.writeFileSync(path.join(process.cwd(), "claude.txt"), half ? "from claude, after the reset\n" : "from claude, from nothing\n");
		print(window(0.05, resetsAt + 5 * 3600));
		print({ type: "assistant", message: { id: "msg_2", model: "claude-opus-5-5", content: [{ type: "tool_use", id: "toolu_2", name: "Write", input: { file_path: "claude.txt", content: "from claude\n" } }], usage: { input_tokens: 1000, output_tokens: 100 } } });
		print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "File created successfully" }] } });
		print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1, total_cost_usd: 0.2 });
		return;
	}
	if (mode === "usage") {
		const resetsAt = Number(process.env.FAKE_CLAUDE_RESETS_AT || "0");
		fs.writeFileSync(path.join(process.cwd(), "claude.txt"), "some of it\n");
		for (let pct = 10; ; pct += 10) {
			print(window(pct / 100, resetsAt));
			print({ type: "assistant", message: { id: "msg_" + pct, model: "claude-sonnet-5-5", content: [{ type: "text", text: "working" }], usage: { input_tokens: 100, output_tokens: 10 } } });
			await sleep(Number(process.env.FAKE_CLAUDE_STEP_MS || "30"));
		}
	}
	if (mode === "switch") {
		fs.writeFileSync(path.join(process.cwd(), "claude.txt"), "from opus\n");
		print({ type: "assistant", message: { id: "msg_1", model: "claude-opus-5-5", content: [{ type: "text", text: "on opus" }], usage: { input_tokens: 100, output_tokens: 10 } } });
		print({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Number(process.env.FAKE_CLAUDE_RESETS_AT || "0"), rateLimitType: "seven_day_opus", utilization: 1 }, uuid: "u3", session_id: "s" });
		print({ type: "assistant", message: { id: "msg_2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "on sonnet now" }], usage: { input_tokens: 100, output_tokens: 10 } } });
		await sleep(5000);
		print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 2, total_cost_usd: 0.1 });
		return;
	}
	if (mode === "file") {
		const prompt = args[args.indexOf("-p") + 1] || "";
		fs.appendFileSync(path.join(process.env.HOME, "claude-prompts.jsonl"), JSON.stringify({ prompt, cwd: process.cwd() }) + "\n");
		const followUp = prompt.includes("these checks failed") && process.env.FAKE_CLAUDE_FOLLOW_UP_TEXT !== undefined;
		const again = prompt.includes("You have already worked on this task");
		if (!again && process.env.FAKE_CLAUDE_DELAY_MS) await sleep(Number(process.env.FAKE_CLAUDE_DELAY_MS));
		if (prompt.includes("A person watching the run says:")) fs.writeFileSync(path.join(process.cwd(), "steered.txt"), "steered\n");
		const file = process.env.FAKE_CLAUDE_FILE || "claude.txt";
		const text = followUp ? process.env.FAKE_CLAUDE_FOLLOW_UP_TEXT : process.env.FAKE_CLAUDE_TEXT || "from claude\n";
		fs.mkdirSync(path.dirname(path.join(process.cwd(), file)), { recursive: true });
		fs.writeFileSync(path.join(process.cwd(), file), text);
		print({ type: "assistant", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: file, content: text } }], usage: { input_tokens: 1000, output_tokens: 100 } } });
		print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "File written" }] } });
		print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 1, total_cost_usd: 0.25 });
		return;
	}
	if (mode === "log") {
		// E1: a run whose every action goes in the task's log: its plan, a file written whole, an edit, a test run that
		// passes and a lint that fails, with its usage on each message.
		const todos = (now) => [
			{ content: "Read the code", activeForm: "Reading the code", status: "completed" },
			{ content: "Write claude.txt", activeForm: "Writing claude.txt", status: now === 1 ? "in_progress" : "completed" },
			{ content: "Run the checks", activeForm: "Running the checks", status: now === 2 ? "in_progress" : "pending" },
		];
		const usage = { input_tokens: 3000, output_tokens: 400, cache_creation_input_tokens: 2000, cache_read_input_tokens: 50000 };
		const say = (id, name, input, result, isError) => {
			print({ type: "assistant", message: { id: "msg_" + id, model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_" + id, name, input }], usage } });
			print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_" + id, content: result, ...(isError ? { is_error: true } : {}) }] } });
		};
		say(1, "TodoWrite", { todos: todos(1) }, "ok");
		fs.writeFileSync(path.join(process.cwd(), "claude.txt"), "one\ntwo\n");
		say(2, "Write", { file_path: path.join(process.cwd(), "claude.txt"), content: "one\ntwo\n" }, "File created successfully");
		fs.writeFileSync(path.join(process.cwd(), "README.md"), "base\nmore\n");
		say(3, "Edit", { file_path: path.join(process.cwd(), "README.md"), old_string: "base", new_string: "base\nmore" }, "The file has been updated");
		say(4, "TodoWrite", { todos: todos(2) }, "ok");
		say(5, "Bash", { command: "npm test" }, " Test Files  1 passed (1)\n      Tests  3 passed (3)\n");
		say(6, "Bash", { command: "npm run lint" }, "Exit code 2\nsrc/a.ts: 1 problem", true);
		print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 6, total_cost_usd: 0.3 });
		return;
	}
	if (mode === "proxy") {
		const base = process.env.ANTHROPIC_BASE_URL;
		for (const turn of [1, 2]) {
			const answer = await call(base + "/v1/messages", { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" }, { model: "claude-sonnet-5-5", stream: true, messages: [{ role: "user", content: "turn " + turn }] });
			fs.appendFileSync(path.join(process.env.HOME, "claude-answers.txt"), answer.status + " " + answer.text + "\n");
			if (answer.status !== 200) {
				print({ type: "result", subtype: "success", is_error: true, result: "API Error: " + answer.status + " " + answer.text });
				process.exit(1);
			}
		}
	}
	fs.writeFileSync(path.join(process.cwd(), "claude.txt"), "from claude\n");
	print({ type: "assistant", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "text", text: "I will write the file." }], usage: { input_tokens: 1000, output_tokens: 100 } } });
	print({ type: "assistant", message: { id: "msg_1", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "toolu_1", name: "Write", input: { file_path: "claude.txt", content: "from claude\n" } }], usage: { input_tokens: 1000, output_tokens: 100 } } });
	print({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "File created successfully" }] } });
	print({ type: "assistant", message: { id: "msg_2", model: "claude-sonnet-5-5", content: [{ type: "text", text: "Done: I wrote claude.txt and it is perfect." }], usage: { input_tokens: 1200, output_tokens: 20 } } });
	print({ type: "result", subtype: "success", is_error: false, result: "Done.", num_turns: 2, total_cost_usd: 0.25 });
})();
`;

export const FAKE_CODEX = String.raw`#!/usr/bin/env node
${COMMON}
(async () => {
	if (args[0] === "--version") { console.log("codex-cli 0.146.0"); return; }
	if (args[0] === "login" && args[1] === "status") {
		if (process.env.FAKE_CODEX_LOGGED_IN === "0") { console.error("Not logged in"); process.exit(1); }
		console.log("Logged in using ChatGPT");
		return;
	}
	record("codex");
	const mode = process.env.FAKE_CODEX_MODE || "work";
	const cd = args[args.indexOf("--cd") + 1] || ".";
	if (mode === "approval") {
		const prompt = args[args.length - 1] || "";
		fs.appendFileSync(path.join(process.env.HOME, "codex-ask-prompts.jsonl"), JSON.stringify({ prompt }) + "\n");
		print({ type: "thread.started", thread_id: "thread-ask" });
		print({ type: "turn.started" });
		if (prompt.includes("You asked the person")) {
			fs.writeFileSync(path.join(path.resolve(cd), "codex.txt"), "after the approval\n");
			print({ type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "codex.txt", kind: "add" }], status: "completed" } });
			print({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 30 } });
			return;
		}
		print({ id: "1", msg: { type: "exec_approval_request", call_id: "c1", command: ["bash", "-lc", process.env.FAKE_CODEX_COMMAND || "printf ok > allowed.txt"], cwd: path.resolve(cd), reason: "it needs a file only you can allow" } });
		await sleep(600000);
		return;
	}
	if (mode === "work" && process.env.FAKE_CODEX_DELAY_MS) await sleep(Number(process.env.FAKE_CODEX_DELAY_MS));
	if (mode !== "limit") {
		print({ type: "thread.started", thread_id: "thread-1" });
		print({ type: "turn.started" });
	}
	if (mode === "fail") {
		print({ type: "error", message: "stream disconnected" });
		print({ type: "turn.failed", error: { message: "unexpected status 401 Unauthorized" } });
		process.exit(1);
	}
	if (mode === "hang") {
		await sleep(600000);
		return;
	}
	if (mode === "limit") {
		const marker = path.join(process.env.HOME, "codex-limited");
		const first = !fs.existsSync(marker);
		const now = new Date();
		const dir = path.join(process.env.CODEX_HOME, "sessions", String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0"));
		fs.mkdirSync(dir, { recursive: true });
		const thread = first ? "0199aaaa-0000-7000-8000-000000000001" : "0199aaaa-0000-7000-8000-000000000002";
		const resetsAt = Number(process.env.FAKE_CODEX_RESETS_AT || "0");
		const used = first ? 100 : 7;
		const rollout = path.join(dir, "rollout-2026-10-30T10-00-00-" + thread + ".jsonl");
		fs.writeFileSync(rollout, [
			JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: thread } }),
			JSON.stringify({ timestamp: "t", type: "event_msg", payload: { type: "token_count", info: null, rate_limits: { limit_id: "codex", limit_name: null, primary: { used_percent: used, window_minutes: 300, resets_at: first ? resetsAt : resetsAt + 18000 }, secondary: { used_percent: 30, window_minutes: 10080, resets_at: resetsAt + 86400 }, credits: { has_credits: false, unlimited: false, balance: "0" }, plan_type: "pro", rate_limit_reached_type: null } } }),
		].join("\n") + "\n");
		print({ type: "thread.started", thread_id: thread });
		print({ type: "turn.started" });
		if (first) {
			fs.writeFileSync(marker, "1");
			fs.writeFileSync(path.join(path.resolve(cd), "half.txt"), "half done\n");
			const said = "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at " + (process.env.FAKE_CODEX_TRY_AGAIN || "9:00 PM") + ".";
			print({ type: "error", message: said });
			print({ type: "turn.failed", error: { message: said } });
			process.exit(1);
		}
		fs.writeFileSync(path.join(path.resolve(cd), "codex.txt"), "from codex, after the reset\n");
		print({ type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "codex.txt", kind: "add" }], status: "completed" } });
		print({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 } });
		return;
	}
	if (mode === "proxy") {
		const setting = args.find((arg) => arg.startsWith("model_providers.relay.base_url="));
		const base = JSON.parse(setting.slice(setting.indexOf("=") + 1));
		const answer = await call(base + "/responses", { authorization: "Bearer " + process.env.OPENAI_API_KEY }, { model: "gpt-5.6-sol", stream: true, input: "go" });
		fs.appendFileSync(path.join(process.env.HOME, "codex-answers.txt"), answer.status + " " + answer.text + "\n");
	}
	fs.writeFileSync(path.join(path.resolve(cd), "codex.txt"), "from codex\n");
	print({ type: "item.started", item: { id: "item_0", type: "command_execution", command: "bash -lc ls", aggregated_output: "", status: "in_progress" } });
	print({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "bash -lc ls", aggregated_output: "README.md\n", exit_code: 0, status: "completed" } });
	print({ type: "item.completed", item: { id: "item_1", type: "reasoning", text: "I should write codex.txt" } });
	print({ type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "codex.txt", kind: "add" }], status: "completed" } });
	print({ type: "item.completed", item: { id: "item_3", type: "agent_message", text: "All done, and it is excellent." } });
	print({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300 } });
})();
`;

/** Writes `claude` and `codex` into `dir`, which a test puts first on the PATH of the arms' environment. */
export function installFakeHarnesses(dir: string): { claude: string; codex: string } {
	mkdirSync(dir, { recursive: true });
	const claude = join(dir, "claude");
	const codex = join(dir, "codex");
	writeFileSync(claude, FAKE_CLAUDE);
	writeFileSync(codex, FAKE_CODEX);
	chmodSync(claude, 0o755);
	chmodSync(codex, 0o755);
	return { claude, codex };
}
