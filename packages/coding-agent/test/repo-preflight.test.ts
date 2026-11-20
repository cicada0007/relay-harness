/** Each way a folder is not ready for a task, found with real git, and the fixes behind the keys. */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	fixRepoIssue,
	gitFailureLine,
	isRelayOwnPath,
	preflightRepo,
	repoIssueWords,
	statusPath,
} from "../src/core/repo-preflight.js";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	const dir = mkdtempSync(join(tmpdir(), "rpre-"));
	dirs.push(dir);
	return dir;
}

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();

describe("preflightRepo", () => {
	it("never offers git init in the home folder", async () => {
		const home = folder();
		const result = await preflightRepo(home, undefined, home);
		expect(result.issue).toEqual({ kind: "home" });
		expect(repoIssueWords({ kind: "home" }).key).toBeUndefined();
	});

	it("finds a folder that is not a repository, and g makes it one", async () => {
		const dir = folder();
		expect(await preflightRepo(dir)).toEqual({ issue: { kind: "not-git" }, notes: [] });
		await fixRepoIssue(dir, { kind: "not-git" });
		expect((await preflightRepo(dir)).issue).toEqual({ kind: "no-commits" });
	});

	it("finds a repository with no commits (git's 'ambiguous argument HEAD'), and c makes the first commit", async () => {
		const dir = folder();
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "a.txt"), "a\n");
		expect((await preflightRepo(dir)).issue).toEqual({ kind: "no-commits" });
		await fixRepoIssue(dir, { kind: "no-commits" }, async (cwd, args) => git(cwd, ...args));
		expect(git(dir, "log", "--format=%s")).toBe("First commit\n");
		expect(await preflightRepo(dir)).toEqual({ notes: [{ kind: "no-remote" }] });
	});

	it("does not count Relay's own .relay files as the person's uncommitted changes", async () => {
		const dir = folder();
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "a.txt"), "a\n");
		mkdirSync(join(dir, ".relay"));
		writeFileSync(join(dir, ".relay", "config.toml"), "[rules]\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "one");
		// The e2e: after a first task, .relay/.gitignore and .relay/blueprint.yaml were new, and each task asked.
		writeFileSync(join(dir, ".relay", ".gitignore"), "outcomes.jsonl\n");
		writeFileSync(join(dir, ".relay", "blueprint.yaml"), "version: 1\n");
		writeFileSync(join(dir, ".relay", "config.toml"), "[rules]\nnever = []\n");
		expect(await preflightRepo(dir)).toEqual({ notes: [{ kind: "no-remote" }] });
		expect(statusPath('?? ".relay/odd name.yaml"')).toBe(".relay/odd name.yaml");
		expect(statusPath("R  old.txt -> .relay/new.txt")).toBe(".relay/new.txt");
		expect(isRelayOwnPath(".relayrc")).toBe(false);
	});

	it("finds uncommitted changes, a detached HEAD and no remote", async () => {
		const dir = folder();
		git(dir, "init", "-q", "-b", "main");
		writeFileSync(join(dir, "a.txt"), "a\n");
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "one");
		writeFileSync(join(dir, "a.txt"), "b\n");
		writeFileSync(join(dir, "new.txt"), "n\n");
		expect(await preflightRepo(dir)).toEqual({ issue: { kind: "dirty", files: 2 }, notes: [{ kind: "no-remote" }] });
		// Relay's own files in .relay/ are not the person's changes (20 Nov 2026).
		mkdirSync(join(dir, ".relay"));
		writeFileSync(join(dir, ".relay", ".gitignore"), "outcomes.jsonl\n");
		writeFileSync(join(dir, ".relay", "blueprint.yaml"), "version: 1\n");
		expect((await preflightRepo(dir)).issue).toEqual({ kind: "dirty", files: 2 });
		git(dir, "stash", "-u", "-q");
		git(dir, "checkout", "-q", "--detach");
		expect((await preflightRepo(dir)).issue).toEqual({ kind: "detached" });
	});
});

describe("repoIssueWords", () => {
	it("is one plain sentence each, with the founder's words for no commits", () => {
		expect(repoIssueWords({ kind: "no-commits" })).toEqual({
			sentence: "This repo has no commits yet. Relay works from your last commit.",
			key: { key: "c", does: "make a first commit of what's here" },
		});
		for (const issue of [
			{ kind: "not-git" },
			{ kind: "detached" },
			{ kind: "dirty", files: 1 },
			{ kind: "no-remote" },
		] as const) {
			expect(repoIssueWords(issue).sentence).not.toMatch(/fatal|HEAD'|rev-parse|\n/u);
		}
	});

	it("turns git's refusal into its one line", () => {
		const error = Object.assign(new Error("Command failed: git commit -q -m x"), {
			stderr: "hint: something\nfatal: unable to auto-detect email address\n",
		});
		expect(gitFailureLine(error)).toBe("unable to auto-detect email address");
	});
});
