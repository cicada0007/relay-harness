/**
 * `relay uninstall` removes what Relay installed and nothing else, in a scratch home: the app (through a fake npm), the
 * background service (through a fake stopper), the Python runtime Relay set up, uv and its Python only when the record
 * says Relay installed them, and Relay's PATH lines. A repository with relay/* branches, the person's own uv and the
 * rest of each shell profile stay exactly as they were.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	describePlan,
	detectInstalledApp,
	findRelayPathLines,
	planUninstall,
	removeTextFromFile,
	runUninstallCommand,
	type UninstallContext,
} from "../src/cli/uninstall-command.js";
import { installRecordPath } from "../src/core/install-record.js";

let home: string;

function write(file: string, text: string): void {
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, text);
}

const RELAY_PATH = (bin: string) => `\n# Relay: npm global bin folder\nexport PATH="${bin}:$PATH"\n`;
const UV_LINE = '\n. "$HOME/.local/bin/env"\n';

/** A home as the installer and a first Python run leave it, plus things that are the person's own. */
function seedHome(options: { relayInstalledUv: boolean }): void {
	write(join(home, ".zshrc"), `export EDITOR=vim\nalias gs="git status"\n${UV_LINE}${RELAY_PATH("/opt/npm/bin")}`);
	write(join(home, ".profile"), `export LANG=en_US.UTF-8\n${UV_LINE}`);
	write(join(home, ".bashrc"), "# my bashrc\n");
	write(join(home, ".relay", "agent", "settings.json"), "{}\n");
	write(join(home, ".relay", "agent", "sessions", "a.jsonl"), "{}\n");
	write(join(home, ".relay", "agent", "kernel-venv", "bin", "python"), "#!/bin/sh\n");
	write(join(home, ".relay", "agent", "uv", "bin", "uv"), "uv\n");
	write(join(home, ".relay", "agent", "uv", "python", "cpython-3.11-linux-x86_64-gnu", "bin", "python3.11"), "py\n");
	write(join(home, ".relay", "agent", "bin", "rg"), "#!/bin/sh\n");
	write(join(home, ".relay", "agent", "runtimes", "claude-agent-sdk", "x"), "x\n");
	write(join(home, ".local", "bin", "uv"), "uv\n");
	write(join(home, ".local", "bin", "uvx"), "uvx\n");
	write(join(home, ".local", "bin", "env"), "env\n");
	write(join(home, ".local", "bin", "my-tool"), "mine\n");
	write(join(home, ".local", "share", "uv", "python", "cpython-3.11-macos-aarch64-none", "bin", "python3.11"), "py\n");
	write(join(home, ".local", "share", "uv", "python", "cpython-3.12-mine", "bin", "python3.12"), "py\n");
	write(join(home, ".cache", "uv", "wheels", "w"), "w\n");
	if (options.relayInstalledUv) {
		write(
			installRecordPath(home),
			JSON.stringify({
				version: 1,
				uv: {
					installedAt: "2026-10-24T00:00:00.000Z",
					files: [
						join(home, ".local", "bin", "uv"),
						join(home, ".local", "bin", "uvx"),
						join(home, ".local", "bin", "env"),
					],
					profileLines: [
						{ file: join(home, ".zshrc"), text: UV_LINE },
						{ file: join(home, ".profile"), text: UV_LINE },
					],
					cacheDir: join(home, ".cache", "uv"),
				},
				python: [join(home, ".local", "share", "uv", "python", "cpython-3.11-macos-aarch64-none")],
			}),
		);
	}
	// A repository of the person's, with a branch Relay made.
	const repo = join(home, "code", "acme");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start");
	git("branch", "relay/fix-login");
}

function context(overrides: Partial<UninstallContext> = {}): UninstallContext & { lines: string[]; calls: string[] } {
	const lines: string[] = [];
	const calls: string[] = [];
	return {
		home,
		agentDir: join(home, ".relay", "agent"),
		app: { kind: "npm", prefix: join(home, ".relay", "npm-global"), packageName: "relay-worker" },
		env: {},
		stopBackgroundService: async () => {
			calls.push("stop");
			return { stopped: 1, failed: [] };
		},
		exportHistory: async (dir) => {
			calls.push(`export ${dir}`);
			const file = join(dir, "relay-export-test.tar.gz");
			writeFileSync(file, "archive");
			return file;
		},
		removeApp: (app) => {
			calls.push(`npm uninstall -g --prefix ${app.prefix} ${app.packageName}`);
			return undefined;
		},
		ask: async () => true,
		isTTY: true,
		log: (line) => lines.push(line),
		lines,
		calls,
		...overrides,
	};
}

function branches(): string {
	return execFileSync("git", ["branch", "--list"], { cwd: join(home, "code", "acme"), encoding: "utf8" });
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "relay-uninstall-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

describe("relay uninstall", () => {
	it("lists exactly what it will remove before asking anything", () => {
		seedHome({ relayInstalledUv: true });
		const lines = describePlan(planUninstall(context()), home).join("\n");
		expect(lines).toContain("the app (relay-worker in ~/.relay/npm-global)");
		expect(lines).toContain("the background service, stopped cleanly (only Relay's own)");
		expect(lines).toContain("its environment in ~/.relay/agent/kernel-venv");
		expect(lines).toContain("uv and Python in ~/.relay/agent/uv");
		expect(lines).toContain("uv (~/.local/bin/uv, ~/.local/bin/uvx, ~/.local/bin/env)");
		expect(lines).toContain("the line uv added to ~/.zshrc and ~/.profile");
		expect(lines).toContain("the PATH line Relay added to ~/.zshrc");
		expect(lines).toContain("never touches your repositories, their relay/* branches");
		expect(lines).not.toContain("my-tool");
	});

	it("asks once to export and once to keep ~/.relay, removes, then says what it removed", async () => {
		seedHome({ relayInstalledUv: true });
		const questions: string[] = [];
		const ctx = context({
			ask: async (question) => {
				questions.push(question);
				return !question.startsWith("Keep");
			},
		});
		const before = branches();

		await expect(runUninstallCommand([], ctx)).resolves.toBe(0);

		expect(questions).toEqual([
			"Export your local history to your home folder first?",
			"Keep ~/.relay, with your settings, history and sign-ins?",
		]);
		expect(ctx.calls).toEqual([
			`export ${home}`,
			"stop",
			`npm uninstall -g --prefix ${join(home, ".relay", "npm-global")} relay-worker`,
		]);
		expect(existsSync(join(home, "relay-export-test.tar.gz"))).toBe(true);
		expect(existsSync(join(home, ".relay"))).toBe(false);
		for (const gone of ["uv", "uvx", "env"]) expect(existsSync(join(home, ".local", "bin", gone))).toBe(false);
		expect(existsSync(join(home, ".local", "share", "uv", "python", "cpython-3.11-macos-aarch64-none"))).toBe(false);
		expect(existsSync(join(home, ".cache", "uv"))).toBe(false);
		// The person's own things.
		expect(readFileSync(join(home, ".local", "bin", "my-tool"), "utf8")).toBe("mine\n");
		expect(existsSync(join(home, ".local", "share", "uv", "python", "cpython-3.12-mine"))).toBe(true);
		expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe('export EDITOR=vim\nalias gs="git status"\n');
		expect(readFileSync(join(home, ".profile"), "utf8")).toBe("export LANG=en_US.UTF-8\n");
		expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe("# my bashrc\n");
		expect(branches()).toBe(before);
		expect(branches()).toContain("relay/fix-login");

		const said = ctx.lines.join("\n");
		expect(said).toContain("Saved your history in ~/relay-export-test.tar.gz.");
		expect(said).toContain("Removed:");
		expect(said).toContain("✓ the app (relay-worker)");
		expect(said).toContain("✓ Relay's PATH line in ~/.zshrc");
		expect(said).toContain("✓ uv's line in ~/.profile");
		expect(said).toContain("✓ ~/.relay (settings, history and sign-ins)");
	});

	it("keeps ~/.relay when asked, removing only the app and what Relay rebuilds", async () => {
		seedHome({ relayInstalledUv: true });
		const ctx = context({ ask: async (question) => question.startsWith("Keep") });
		await expect(runUninstallCommand([], ctx)).resolves.toBe(0);
		expect(readFileSync(join(home, ".relay", "agent", "sessions", "a.jsonl"), "utf8")).toBe("{}\n");
		expect(existsSync(join(home, ".relay", "agent", "settings.json"))).toBe(true);
		for (const gone of ["kernel-venv", "uv", "bin", "runtimes"]) {
			expect(existsSync(join(home, ".relay", "agent", gone))).toBe(false);
		}
		expect(existsSync(installRecordPath(home))).toBe(false);
		expect(ctx.calls).not.toContain(`export ${home}`);
		expect(ctx.lines.join("\n")).toContain("Kept ~/.relay: your settings, history and sign-ins.");
	});

	it("never touches a uv or Python it did not install", async () => {
		seedHome({ relayInstalledUv: false });
		const plan = planUninstall(context());
		expect(plan.uv).toBeUndefined();
		await expect(runUninstallCommand(["--no-export", "--remove-data"], context())).resolves.toBe(0);
		for (const kept of ["uv", "uvx", "env"]) expect(existsSync(join(home, ".local", "bin", kept))).toBe(true);
		expect(existsSync(join(home, ".local", "share", "uv", "python", "cpython-3.11-macos-aarch64-none"))).toBe(true);
		expect(existsSync(join(home, ".cache", "uv"))).toBe(true);
		// uv's own line stays; Relay's PATH line goes.
		expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe(`export EDITOR=vim\nalias gs="git status"\n${UV_LINE}`);
		expect(existsSync(join(home, ".relay", "agent", "kernel-venv"))).toBe(false);
	});

	it("removes nothing without a terminal unless told to", async () => {
		seedHome({ relayInstalledUv: true });
		const ctx = context({ isTTY: false });
		await expect(runUninstallCommand([], ctx)).resolves.toBe(1);
		expect(ctx.calls).toEqual([]);
		expect(existsSync(join(home, ".relay", "agent", "sessions", "a.jsonl"))).toBe(true);
		expect(ctx.lines.join("\n")).toContain('Nothing was removed. Run "');

		const yes = context({ isTTY: false });
		await expect(runUninstallCommand(["--yes"], yes)).resolves.toBe(0);
		expect(yes.calls).toContain("stop");
		expect(existsSync(join(home, ".relay", "agent", "sessions", "a.jsonl"))).toBe(true);
	});

	it("says what it could not remove, and exits 1", async () => {
		seedHome({ relayInstalledUv: false });
		const ctx = context({
			stopBackgroundService: async () => ({ stopped: 0, failed: ["it did not answer"] }),
			removeApp: () => "permission denied",
		});
		await expect(runUninstallCommand(["--yes"], ctx)).resolves.toBe(1);
		const said = ctx.lines.join("\n");
		expect(said).toContain("✗ the background service: it did not answer");
		expect(said).toContain("✗ the app: permission denied");
	});
});

describe("findRelayPathLines", () => {
	it("finds each line install.sh added, by its comment, and nothing else", () => {
		write(
			join(home, ".zshrc"),
			`export PATH="/usr/local/bin:$PATH"\n${RELAY_PATH("/a/bin")}\n# Relay npm folder\nexport PATH="/b/bin:$PATH"\n# Relay npm folder\necho not an export\n`,
		);
		const found = findRelayPathLines([join(home, ".zshrc"), join(home, ".missing")]);
		expect(found.map((line) => line.text)).toEqual([
			RELAY_PATH("/a/bin"),
			'\n# Relay npm folder\nexport PATH="/b/bin:$PATH"\n',
		]);
	});

	it("takes the line install.sh put at the top of ~/.bashrc, and the blank line after it, leaving the rest as it was", () => {
		const original = "# ~/.bashrc\ncase $- in\n    *i*) ;;\n      *) return;;\nesac\n";
		const line = '# Relay native binary\nexport PATH="/h/.relay/bin:$PATH"\n';
		write(join(home, ".bashrc"), `${line}\n${original}`);
		write(join(home, ".profile"), line);
		const found = findRelayPathLines([join(home, ".bashrc"), join(home, ".profile")]);
		expect(found.map((entry) => entry.text)).toEqual([`${line}\n`, line]);
		for (const entry of found) removeTextFromFile(entry.file, entry.text);
		expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe(original);
		expect(readFileSync(join(home, ".profile"), "utf8")).toBe("");
	});
});

describe("detectInstalledApp", () => {
	it("knows an npm global install from where the package lives", () => {
		const dir = join(home, "prefix", "lib", "node_modules", "relay-worker");
		write(join(dir, "package.json"), '{"name":"relay-worker"}');
		expect(detectInstalledApp(dir)).toEqual({
			kind: "npm",
			prefix: join(home, "prefix"),
			packageName: "relay-worker",
		});
	});

	it("leaves a source checkout alone", () => {
		expect(detectInstalledApp(join(home, "src", "relay", "packages", "coding-agent")).kind).toBe("elsewhere");
	});
});
