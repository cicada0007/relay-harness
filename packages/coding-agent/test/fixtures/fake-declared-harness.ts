/**
 * A fake command-line harness for the round-3 tests of declared harnesses (D-98, D-101): a small Node script put on a
 * PATH of the test's own, which a declaration (`core/meta/arms/declared.ts`) drives like any harness of the person's.
 *
 * - `--version` prints `fakeagent version <FAKE_AGENT_VERSION or 1.4.2>`, so a test can change the installed version.
 * - `whoami` is its sign-in check: exit 0 ("signed in as you"), or exit 1 "not logged in" with FAKE_AGENT_SIGNED_IN=0.
 * - Anything else is a run. It reads its prompt from `--prompt-file <path>`, else its standard input, else its last
 *   argument, records what it got in `$HOME/fakeagent-call.json`, and by FAKE_AGENT_MODE: `jsonl` (default) writes
 *   FAKE_AGENT_TEXT (default "42\n") to FAKE_AGENT_FILE (default answer.txt) in its working folder and prints JSON
 *   lines: a note in its own words, two tool calls with their results, and its spend so far twice (0.12, then 0.31);
 *   `text` writes the same file and prints plain text, its calls after "$ "; `spend` prints a rising spend every 20 ms
 *   until it is stopped; `hang` waits ten minutes; `fail` says "boom: no network" on stderr and exits 3.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FAKE_AGENT = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const print = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
	if (args[0] === "--version") { console.log("fakeagent version " + (process.env.FAKE_AGENT_VERSION || "1.4.2")); return; }
	if (args[0] === "whoami") {
		if (process.env.FAKE_AGENT_SIGNED_IN === "0") { console.log("not logged in"); process.exit(1); }
		console.log("signed in as you");
		return;
	}
	let stdin = "";
	if (!process.stdin.isTTY) {
		try { stdin = fs.readFileSync(0, "utf8"); } catch {}
	}
	const fileAt = args.indexOf("--prompt-file");
	const promptFile = fileAt >= 0 ? args[fileAt + 1] : undefined;
	const prompt = promptFile ? fs.readFileSync(promptFile, "utf8") : stdin || args[args.length - 1] || "";
	fs.writeFileSync(path.join(process.env.HOME || ".", "fakeagent-call.json"), JSON.stringify({ args, cwd: process.cwd(), stdin, prompt, promptFile }));
	const mode = process.env.FAKE_AGENT_MODE || "jsonl";
	const file = process.env.FAKE_AGENT_FILE || "answer.txt";
	const text = process.env.FAKE_AGENT_TEXT || "42\n";
	if (mode === "fail") { console.error("starting"); console.error("boom: no network"); process.exit(3); }
	if (mode === "hang") { await sleep(600000); return; }
	if (mode === "spend") {
		for (let n = 1; ; n++) { print({ type: "usage", cost: { total: n * 0.5 } }); await sleep(20); }
	}
	fs.writeFileSync(path.join(process.cwd(), file), text);
	if (mode === "text") {
		console.log("Let me think. This will be a wonderful change.");
		console.log("$ ls");
		console.log("README.md");
		console.log("$ printf 42 > " + file);
		console.log("(done)");
		return;
	}
	print({ type: "note", text: "I will write the answer, and it will be perfect." });
	print({ type: "tool", tool: { name: "shell", command: "ls", result: "README.md" } });
	print({ type: "usage", cost: { total: 0.12 } });
	print({ type: "tool", tool: { name: "write", command: file, result: "written" } });
	print({ type: "usage", cost: { total: 0.31 } });
	print({ type: "note", text: "Done, flawlessly." });
})();
`;

/** Writes `fakeagent` into `dir`, which a test puts first on the PATH. */
export function installFakeAgent(dir: string): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "fakeagent");
	writeFileSync(path, FAKE_AGENT);
	chmodSync(path, 0o755);
	return path;
}

/** The declaration the tests start from: JSON lines, the prompt as its last argument, the spend read as it comes. */
export function fakeAgentDeclaration(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		name: "fakeagent",
		label: "Fake Agent",
		command: "fakeagent",
		args: ["run", "--yes"],
		modelArgs: ["--model", "{model}"],
		output: {
			format: "jsonl",
			when: { type: "tool" },
			call: "tool.command",
			name: "tool.name",
			output: "tool.result",
		},
		cost: { field: "cost.total" },
		signedIn: { args: ["whoami"], notSignedIn: "not logged in", signIn: "fakeagent login" },
		// E8: what it reads from the person's environment, beside every arm's allow-list.
		env: ["FAKE_AGENT_*"],
		...extra,
	};
}
