import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoIdentity } from "../src/types.js";

export function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function scratch(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function configureGit(dir: string): void {
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	git(dir, "config", "commit.gpgsign", "false");
}

/** A repository on `main` with one commit. */
export function initRepo(dir: string): void {
	execFileSync("git", ["init", "-q", "-b", "main", dir]);
	configureGit(dir);
	writeFileSync(join(dir, "README.md"), "base\n");
	git(dir, "add", "README.md");
	git(dir, "commit", "-q", "-m", "base");
}

export function localRepo(path: string): RepoIdentity {
	return { owner: "local", name: "repo", path };
}
