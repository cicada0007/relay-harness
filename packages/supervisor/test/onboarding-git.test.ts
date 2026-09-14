import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addDetachedWorktree, cloneRepository, removeWorktree, setCredentialHelper } from "../src/git.js";
import { ENV_CREDENTIAL_HELPER } from "../src/onboarding/github.js";

const GITHUB_HELPER_KEY = "credential.https://github.com.helper";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("clones, credential helpers and verification worktrees", () => {
	let root: string;
	let origin: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "onboarding-git-"));
		const seed = join(root, "seed");
		origin = join(root, "origin.git");
		execFileSync("git", ["init", "-q", "-b", "main", seed]);
		git(seed, "config", "user.name", "Test");
		git(seed, "config", "user.email", "test@example.com");
		git(seed, "config", "commit.gpgsign", "false");
		writeFileSync(join(seed, "README.md"), "base\n");
		git(seed, "add", "README.md");
		git(seed, "commit", "-q", "-m", "base");
		execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("clones with exactly one repository-local credential helper for github.com, and can swap it", async () => {
		const clone = join(root, "clone");

		await cloneRepository(origin, clone, "!echo first");
		expect(git(clone, "config", "--local", "--get-all", GITHUB_HELPER_KEY)).toBe("\n!echo first\n");

		git(clone, "config", "--local", "--add", "credential.helper", "!echo every-host");
		await setCredentialHelper(clone, "!echo second");
		expect(git(clone, "config", "--local", "--get-all", GITHUB_HELPER_KEY)).toBe("\n!echo second\n");
		expect(() => git(clone, "config", "--local", "--get-all", "credential.helper")).toThrow();
	});

	it("answers git from the environment token without storing it", async () => {
		const repo = join(root, "env-helper");
		execFileSync("git", ["init", "-q", repo]);
		await setCredentialHelper(repo, ENV_CREDENTIAL_HELPER);

		const filled = execFileSync("git", ["-C", repo, "credential", "fill"], {
			input: "protocol=https\nhost=github.com\n\n",
			encoding: "utf8",
			env: {
				...process.env,
				RELAY_GITHUB_TOKEN: "",
				GH_TOKEN: "gho_from_env",
				GITHUB_TOKEN: "ignored",
				GIT_TERMINAL_PROMPT: "0",
			},
		});

		expect(filled).toContain("username=x-access-token");
		expect(filled).toContain("password=gho_from_env");
		expect(git(repo, "config", "--local", "--list")).not.toContain("gho_from_env");
	});

	it("offers the token to github.com and to no other host", async () => {
		const repo = join(root, "scoped");
		execFileSync("git", ["init", "-q", repo]);
		await setCredentialHelper(repo, ENV_CREDENTIAL_HELPER);
		const globalConfig = join(root, "global.gitconfig");
		execFileSync("git", [
			"config",
			"--file",
			globalConfig,
			"credential.helper",
			"!f() { echo username=someone; echo password=from-the-user-helper; }; f",
		]);
		const fill = (host: string) =>
			execFileSync("git", ["-C", repo, "credential", "fill"], {
				input: `protocol=https\nhost=${host}\n\n`,
				encoding: "utf8",
				env: {
					...process.env,
					GIT_CONFIG_GLOBAL: globalConfig,
					GIT_CONFIG_NOSYSTEM: "1",
					RELAY_GITHUB_TOKEN: "gho_scoped",
					GIT_TERMINAL_PROMPT: "0",
				},
			});

		expect(fill("github.com")).toContain("password=gho_scoped");
		const elsewhere = fill("git.example.com");
		expect(elsewhere).not.toContain("gho_scoped");
		expect(elsewhere).toContain("password=from-the-user-helper");
	});

	it("verifies in a detached worktree of the remote base and cleans it up", async () => {
		const clone = join(root, "clone");
		await cloneRepository(origin, clone);
		const dir = join(root, "verify");

		await addDetachedWorktree(clone, dir, "origin/main");

		expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");
		expect(existsSync(join(dir, "README.md"))).toBe(true);
		expect(git(clone, "branch", "--list").trim()).toBe("* main");

		await removeWorktree(clone, dir);
		expect(existsSync(dir)).toBe(false);
	});
});
