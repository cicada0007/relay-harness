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
	needsRepoFirstRun,
	type RepoScreenPorts,
	runRepoFirstRun,
	runSnapshot,
	withoutFoot,
} from "../src/cli/repo-screens.js";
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
		expect(plainOf(out.join("\n"))).toBe("✓ Saved to .relay/config — commit it to share with your team");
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

describe("T02 · first run in a repo", () => {
	it("writes the defaults as it opens, and Y opens the app's install page", async () => {
		const top = repo({ "README.md": "x\n" });
		execFileSync("git", ["remote", "add", "origin", "https://github.com/relayevals/scriptonia.git"], { cwd: top });
		const ports = { ...standInPorts(), env: { RELAY_GITHUB_APP_URL: "https://example.test/install?repo={repo}" } };
		const opened: string[] = [];
		let drawn = "";
		const end = await runRepoFirstRun({
			top,
			ports,
			write: (text) => (drawn += text),
			keys: pressing("x", "Y"),
			size: () => ({ columns: 137, rows: 40 }),
			open: (url) => opened.push(url),
		});
		expect(end).toBe("continue");
		expect(opened).toEqual(["https://example.test/install?repo=relayevals/scriptonia"]);
		expect(existsSync(join(top, ".relay", "config.toml"))).toBe(true);
		const screen = plainOf(drawn);
		expect(screen).toContain("relay 0.");
		expect(screen).toContain("first run in scriptonia");
		expect(screen).toContain("6  GitHub        ? Install the Relay app on scriptonia so @relay works on issues?");
		expect(screen).toContain("Saved to .relay/config, commit it to share with your team.");
		expect(needsRepoFirstRun(top, true)).toBe(false);
	});

	it("asks nothing about GitHub where there is no app to install, and Enter goes on", async () => {
		const top = repo({ "README.md": "x\n" });
		let drawn = "";
		const end = await runRepoFirstRun({
			top,
			ports: standInPorts(),
			write: (text) => (drawn += text),
			keys: pressing("n", "\r"),
			size: () => ({ columns: 137, rows: 40 }),
			open: () => {},
		});
		expect(end).toBe("continue");
		expect(plainOf(drawn)).not.toContain("GitHub");
		expect(githubAppInstallUrl({}, "a/b")).toBeUndefined();
	});

	it("is needed only once first run is done and the repo has no config", () => {
		const top = repo({ "README.md": "x\n" });
		expect(needsRepoFirstRun(top, false)).toBe(false);
		expect(needsRepoFirstRun(top, true)).toBe(true);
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
