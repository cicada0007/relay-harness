import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { changedFilesSince, defaultBaseBranch, mainCheckout, pushBranch } from "../src/git.js";
import { ENV_CREDENTIAL_HELPER } from "../src/github.js";
import { localIdentity, parseGitHubRemote, queueDirFor, resolveRepoIdentity } from "../src/identity.js";
import { configureGit, git, initRepo, scratch } from "./helpers.js";

describe("parseGitHubRemote", () => {
	it("reads owner and name from every spelling of a github.com remote", () => {
		for (const url of [
			"https://github.com/acme/app.git",
			"https://github.com/acme/app",
			"https://x-access-token@github.com/acme/app.git",
			"git@github.com:acme/app.git",
			"ssh://git@github.com/acme/app.git",
			"ssh://git@github.com:22/acme/app",
			"https://github.com/acme/app/",
		]) {
			expect(parseGitHubRemote(url), url).toEqual({ owner: "acme", name: "app" });
		}
		expect(parseGitHubRemote("https://github.com/acme/my.app.git")).toEqual({ owner: "acme", name: "my.app" });
	});

	it("reads nothing from a remote somewhere else", () => {
		expect(parseGitHubRemote("https://gitlab.com/acme/app.git")).toBeUndefined();
		expect(parseGitHubRemote("/srv/git/app.git")).toBeUndefined();
		expect(parseGitHubRemote("https://github.com/acme")).toBeUndefined();
	});
});

describe("repository identity", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("identity-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("is owner/name when origin is on GitHub, and the same from inside a worktree", async () => {
		git(repo, "remote", "add", "origin", "git@github.com:acme/app.git");
		const top = git(repo, "rev-parse", "--show-toplevel");
		git(repo, "worktree", "add", "-q", join(root, "wt"), "-b", "feature");

		for (const cwd of [repo, join(root, "wt")]) {
			expect(await resolveRepoIdentity(cwd)).toEqual({ owner: "acme", name: "app", path: top, github: "acme/app" });
		}
	});

	it("is local and the folder name with a hash of its path otherwise", async () => {
		const top = git(repo, "rev-parse", "--show-toplevel");
		const hash = createHash("sha256").update(top).digest("hex").slice(0, 8);

		expect(await resolveRepoIdentity(repo)).toEqual({ owner: "local", name: `repo-${hash}`, path: top });
		expect(localIdentity(top)).toEqual(localIdentity(top));
		expect(queueDirFor("/home/me/.relay/agent/supervisor", { owner: "acme", name: "app" })).toBe(
			"/home/me/.relay/agent/supervisor/acme/app",
		);
	});
});

describe("git helpers", () => {
	let root: string;

	beforeEach(() => {
		root = scratch("queue-git-");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("finds the main checkout from a worktree", async () => {
		const repo = join(root, "repo");
		initRepo(repo);
		git(repo, "worktree", "add", "-q", join(root, "wt"), "-b", "side");

		expect(await mainCheckout(join(root, "wt"))).toBe(git(repo, "rev-parse", "--show-toplevel"));
	});

	it("bases new tasks on origin's default branch, or on the current branch without one", async () => {
		const seed = join(root, "seed");
		initRepo(seed);
		execFileSync("git", ["clone", "-q", "--bare", seed, join(root, "origin.git")]);
		const clone = join(root, "clone");
		execFileSync("git", ["clone", "-q", join(root, "origin.git"), clone]);

		expect(await defaultBaseBranch(clone)).toBe("origin/main");
		expect(await defaultBaseBranch(seed)).toBe("main");
	});

	it("lists every file a task changed: committed, staged, unstaged and untracked", async () => {
		const repo = join(root, "repo");
		initRepo(repo);
		git(repo, "checkout", "-q", "-b", "task");
		writeFileSync(join(repo, "a.txt"), "committed\n");
		git(repo, "add", "a.txt");
		git(repo, "commit", "-q", "-m", "a");
		writeFileSync(join(repo, "README.md"), "changed\n");
		writeFileSync(join(repo, "b.txt"), "untracked\n");
		writeFileSync(join(repo, "c.txt"), "staged\n");
		git(repo, "add", "c.txt");

		expect(await changedFilesSince(repo, "main")).toEqual(["README.md", "a.txt", "b.txt", "c.txt"]);
	});

	it("pushes a task branch, with or without a token helper", async () => {
		const seed = join(root, "seed");
		initRepo(seed);
		const origin = join(root, "origin.git");
		execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
		const clone = join(root, "clone");
		execFileSync("git", ["clone", "-q", origin, clone]);
		configureGit(clone);
		git(clone, "checkout", "-q", "-b", "relay/push-me");
		writeFileSync(join(clone, "pushed.txt"), "x\n");
		git(clone, "add", "pushed.txt");
		git(clone, "commit", "-q", "-m", "push me");

		await pushBranch(clone, "relay/push-me", {
			helper: ENV_CREDENTIAL_HELPER,
			env: { RELAY_GITHUB_TOKEN: "unused" },
		});

		expect(git(origin, "rev-parse", "refs/heads/relay/push-me")).toBe(git(clone, "rev-parse", "HEAD"));
	});

	it("offers the token only to github.com, and never writes it to config", () => {
		const repo = join(root, "scoped");
		execFileSync("git", ["init", "-q", repo]);
		const globalConfig = join(root, "global.gitconfig");
		execFileSync("git", [
			"config",
			"--file",
			globalConfig,
			"credential.helper",
			"!f() { echo username=someone; echo password=from-the-user-helper; }; f",
		]);
		const fill = (host: string) =>
			execFileSync(
				"git",
				[
					"-C",
					repo,
					"-c",
					"credential.https://github.com.helper=",
					"-c",
					`credential.https://github.com.helper=${ENV_CREDENTIAL_HELPER}`,
					"credential",
					"fill",
				],
				{
					input: `protocol=https\nhost=${host}\n\n`,
					encoding: "utf8",
					env: {
						...process.env,
						GIT_CONFIG_GLOBAL: globalConfig,
						GIT_CONFIG_NOSYSTEM: "1",
						RELAY_GITHUB_TOKEN: "token-for-github",
						GIT_TERMINAL_PROMPT: "0",
					},
				},
			);

		expect(fill("github.com")).toContain("username=x-access-token");
		expect(fill("github.com")).toContain("password=token-for-github");
		const elsewhere = fill("git.example.com");
		expect(elsewhere).not.toContain("token-for-github");
		expect(elsewhere).toContain("password=from-the-user-helper");
		expect(execFileSync("git", ["-C", repo, "config", "--local", "--list"], { encoding: "utf8" })).not.toContain(
			"token-for-github",
		);
	});
});
