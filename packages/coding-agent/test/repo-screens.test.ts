/**
 * The repo screens' behaviour (T01, T02, P0), with stand-in agents and keys: what each key does, what is written,
 * and the snapshot run in a clean copy of a real repository.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CLAUDE_MD_IMPORT, runSetUpOnce } from "../src/cli/init-command.js";
import type { TerminalKeys } from "../src/cli/relay-sign-in-terminal.js";
import {
	githubAppInstallUrl,
	InlineScreen,
	NOT_NOW_FILE,
	needsRepoFirstRun,
	type RepoScreenPorts,
	rememberNotNow,
	runRepoFirstRun,
	runSnapshot,
	saidNotNow,
	withoutFoot,
} from "../src/cli/repo-screens.js";
import { mainWords, type SnapshotStep } from "../src/modes/interactive/components/repo-first-run.js";
import type { OnboardingAgentsPorts } from "../src/modes/interactive/onboarding-agents.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rrs-"));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});
beforeAll(() => {
	chalk.level = 3;
	initTheme("relay");
});

function repo(files: Record<string, string>): string {
	const dir = join(scratch(), "scriptonia");
	mkdirSync(dir, { recursive: true });
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text);
	}
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("-c", "user.email=t@e.st", "-c", "user.name=t", "add", "-A");
	git("-c", "user.email=t@e.st", "-c", "user.name=t", "commit", "-q", "-m", "init");
	return dir;
}

/** Keys pressed one after another, once the screen listens. */
function pressing(...keys: string[]): TerminalKeys {
	return {
		listen(onKey) {
			let stopped = false;
			void (async () => {
				for (const key of keys) {
					await new Promise((resolve) => setTimeout(resolve, 5));
					if (!stopped) onKey(key);
				}
			})();
			return () => {
				stopped = true;
			};
		},
	};
}

function standInPorts(): RepoScreenPorts {
	const agents: OnboardingAgentsPorts = {
		detect: async (name) => ({
			name,
			installed: true,
			signedIn: true,
			plan: name === "claude" ? "Claude Max" : "ChatGPT Pro",
		}),
		install: async () => ({ ok: true, ms: 0 }),
		login: async () => {},
		check: async (name) => ({ ok: true, ms: 1, model: name === "claude" ? "opus-5.5" : "gpt-6.1-sol" }),
		planUsage: async (name) => ({ provider: name, fiveHourPct: 34, weekPct: 52 }),
		envKey: () => undefined,
	};
	return { agents, env: {}, agentDir: scratch() };
}

const plainOf = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

describe("P0 · relay init's Set up once", () => {
	it("Looks right saves .relay/config.toml, makes CLAUDE.md follow AGENTS.md, and says so", async () => {
		const top = repo({ "AGENTS.md": "# rules\n", "package.json": JSON.stringify({ scripts: { test: "vitest" } }) });
		let drawn = "";
		const out: string[] = [];
		const code = await runSetUpOnce(
			top,
			join(scratch(), "supervisor"),
			{ write: (text) => (drawn += text), keys: pressing("\r"), width: () => 139, ports: standInPorts() },
			(line) => out.push(line),
		);
		expect(code).toBe(0);
		expect(plainOf(drawn)).toContain("Rules     AGENTS.md   one file for both agents · CLAUDE.md kept in sync");
		expect(plainOf(drawn)).toContain("❯ 1. Looks right, save to .relay/config");
		expect(existsSync(join(top, ".relay", "config.toml"))).toBe(true);
		expect(readFileSync(join(top, "CLAUDE.md"), "utf8")).toBe(CLAUDE_MD_IMPORT);
		expect(plainOf(out.join("\n"))).toBe("✓ Saved .relay/config.toml. Commit it to share with your team.");
	});

	it("Esc saves nothing", async () => {
		const top = repo({ "README.md": "x\n" });
		const out: string[] = [];
		await runSetUpOnce(
			top,
			join(scratch(), "supervisor"),
			{ write: () => {}, keys: pressing("\u001b"), width: () => 100, ports: standInPorts() },
			(line) => out.push(line),
		);
		expect(existsSync(join(top, ".relay", "config.toml"))).toBe(false);
		expect(out.join("\n")).toMatch(/^Nothing connected/);
	});

	it("2 Change something saves, then opens the file in the editor", async () => {
		const top = repo({ "README.md": "x\n" });
		const edited: string[] = [];
		const before = process.env.EDITOR;
		process.env.EDITOR = "true";
		try {
			await runSetUpOnce(
				top,
				join(scratch(), "supervisor"),
				{
					write: () => {},
					keys: pressing("2"),
					width: () => 100,
					ports: standInPorts(),
					edit: async (path) => {
						edited.push(path);
					},
				},
				() => {},
			);
		} finally {
			if (before === undefined) delete process.env.EDITOR;
			else process.env.EDITOR = before;
		}
		expect(edited).toEqual([join(top, ".relay", "config.toml")]);
	});
});

describe("T02 · the first relay in a repository", () => {
	it("asks before writing: y saves .relay/config.toml, then Y opens the app's install page", async () => {
		const top = repo({ "README.md": "x\n" });
		execFileSync("git", ["remote", "add", "origin", "https://github.com/relayevals/scriptonia.git"], { cwd: top });
		const ports = { ...standInPorts(), env: { RELAY_GITHUB_APP_URL: "https://example.test/install?repo={repo}" } };
		const opened: string[] = [];
		let drawn = "";
		let beforeAnswer: boolean | undefined;
		const end = await runRepoFirstRun({
			top,
			ports,
			write: (text) => {
				drawn += text;
				beforeAnswer ??= existsSync(join(top, ".relay", "config.toml"));
			},
			keys: pressing("x", "y", "Y"),
			size: () => ({ columns: 137, rows: 40 }),
			open: (url) => opened.push(url),
		});
		expect(end).toBe("continue");
		// Nothing was written while the question was on the screen.
		expect(beforeAnswer).toBe(false);
		expect(opened).toEqual(["https://example.test/install?repo=relayevals/scriptonia"]);
		expect(existsSync(join(top, ".relay", "config.toml"))).toBe(true);
		const screen = plainOf(drawn);
		expect(screen).toContain("  scriptonia · main");
		expect(screen).toContain("  AI       Claude Code on your Claude Max plan · Codex CLI on your ChatGPT Pro plan");
		expect(screen).toContain("  Save these to .relay/config.toml so your team gets them too?");
		expect(screen).toContain("  ✓ Saved .relay/config.toml. Commit it to share with your team.");
		expect(screen).toContain("  Install the Relay app on scriptonia so @relay works on issues?");
		expect(screen).not.toContain("first run");
		expect(needsRepoFirstRun(top, true, ports.agentDir)).toBe(false);
	});

	it("n writes nothing, and is remembered on this machine, not in the repository", async () => {
		const top = repo({ "README.md": "x\n" });
		const ports = standInPorts();
		let drawn = "";
		const end = await runRepoFirstRun({
			top,
			ports,
			write: (text) => (drawn += text),
			keys: pressing("n"),
			size: () => ({ columns: 120, rows: 40 }),
			open: () => {},
		});
		expect(end).toBe("continue");
		expect(existsSync(join(top, ".relay"))).toBe(false);
		expect(execFileSync("git", ["status", "--porcelain"], { cwd: top, encoding: "utf8" })).toBe("");
		expect(plainOf(drawn)).toContain("  Nothing saved. relay init saves these any time.");
		expect(plainOf(drawn)).not.toContain("GitHub");
		// The screen does not come back here; another machine (another agent folder) still asks.
		expect(needsRepoFirstRun(top, true, ports.agentDir)).toBe(false);
		expect(needsRepoFirstRun(top, true, scratch())).toBe(true);
		expect(existsSync(join(ports.agentDir, NOT_NOW_FILE))).toBe(true);
	});

	it("esc writes nothing and skips the GitHub question too; ctrl+c leaves and remembers nothing", async () => {
		const top = repo({ "README.md": "x\n" });
		execFileSync("git", ["remote", "add", "origin", "https://github.com/relayevals/scriptonia.git"], { cwd: top });
		const ports = { ...standInPorts(), env: { RELAY_GITHUB_APP_URL: "https://example.test/install?repo={repo}" } };
		const opened: string[] = [];
		const run = (key: string, agentDir: string) =>
			runRepoFirstRun({
				top,
				ports: { ...ports, agentDir },
				write: () => {},
				keys: pressing(key),
				size: () => ({ columns: 120, rows: 40 }),
				open: (url) => opened.push(url),
			});
		const quitDir = scratch();
		expect(await run("\u0003", quitDir)).toBe("quit");
		expect(needsRepoFirstRun(top, true, quitDir)).toBe(true);
		expect(await run("\u001b", ports.agentDir)).toBe("continue");
		expect(opened).toEqual([]);
		expect(existsSync(join(top, ".relay"))).toBe(false);
		expect(needsRepoFirstRun(top, true, ports.agentDir)).toBe(false);
	});

	it("is needed only once first run is done and the repo has no config", () => {
		const top = repo({ "README.md": "x\n" });
		expect(needsRepoFirstRun(top, false)).toBe(false);
		expect(needsRepoFirstRun(top, true)).toBe(true);
		rememberNotNow(scratch(), top);
		const agentDir = scratch();
		expect(saidNotNow(agentDir, top)).toBe(false);
		rememberNotNow(agentDir, top);
		rememberNotNow(agentDir, top);
		expect(saidNotNow(agentDir, top)).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, NOT_NOW_FILE), "utf8")).repos).toHaveLength(1);
	});
});

describe("the snapshot", () => {
	it("runs install, test and build once in a clean copy, never in the working tree", async () => {
		const top = repo({
			Makefile: "install:\n\t@echo installed > made-here\ntest:\n\t@echo '3 passed'\nbuild:\n\t@echo built\n",
		});
		const views: Array<{ steps: readonly { label: string; state: string; passed?: number }[]; commit?: string }> = [];
		const result = await runSnapshot(top, (view) => views.push(view), new AbortController().signal);
		const last = views.at(-1);
		expect(result?.green ?? false).toBe(true);
		expect(last?.commit).toMatch(/^[0-9a-f]{6}$/);
		expect(last?.steps.map((step) => `${step.label}:${step.state}`)).toEqual(
			last?.steps.map((step) => `${step.label}:passed`),
		);
		expect(existsSync(join(top, "made-here"))).toBe(false);
	});

	it("says which tool is missing when the tests cannot run, and does not call it failing tests", async () => {
		const top = repo({
			"package.json": JSON.stringify({ scripts: { test: "relay-missing-tool-xyz --run" } }),
		});
		const views: Array<{ steps: readonly SnapshotStep[] }> = [];
		const result = await runSnapshot(top, (view) => views.push(view), new AbortController().signal);
		expect(result?.green).toBe(false);
		const test = views.at(-1)?.steps.find((step) => step.label === "test");
		expect(test).toMatchObject({ state: "failed", missing: { tool: "relay-missing-tool-xyz", next: "npm install" } });
		expect(mainWords({ elapsedMs: 1, steps: views.at(-1)?.steps ?? [], done: { green: false } })).toBe(
			"relay-missing-tool-xyz isn't installed here, so the tests can't run yet · → npm install",
		);
	});
});

describe("drawing inline", () => {
	it("redraws in place and leaves the content without its bottom rows", () => {
		let text = "";
		const screen = new InlineScreen((chunk) => (text += chunk));
		screen.draw(["a", "b", "", "rule", "foot"]);
		screen.draw(["a", "c", "", "rule", "foot"]);
		expect(text).toContain("\u001b[5A\r\u001b[J");
		expect(withoutFoot(["a", "b", "", "rule", "foot"])).toEqual(["a", "b"]);
	});

	it("on a terminal shorter than the lines, redraws only what is still on the screen", () => {
		let text = "";
		const screen = new InlineScreen(
			(chunk) => (text += chunk),
			() => 4,
		);
		screen.draw(["1", "2", "3", "4", "5"]);
		text = "";
		screen.draw(["1", "2", "3", "4", "6"]);
		// Two lines scrolled off: the three still on screen are redrawn.
		expect(text).toBe("\u001b[3A\r\u001b[J3\n4\n6\n");
	});
});
