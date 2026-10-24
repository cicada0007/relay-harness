/**
 * Clone by URL (REPO-04) against real git, with GitHub played by local bare repositories: git's `insteadOf` rewrites
 * `https://github.com/` to a scratch folder, and only the file protocol is allowed, so nothing here can reach the
 * network even if the rewrite were missing.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CloneRefused,
	cloneFailure,
	clonePathFor,
	cloneRepository,
	HISTORY_FETCH_LOG,
	PARTIAL_CLONES_DIR,
	readCloneSource,
} from "../src/clone.js";
import { configureGit, git, scratch } from "./helpers.js";

describe("readCloneSource", () => {
	it("reads every form of a GitHub repository down to its owner, name and https address", () => {
		for (const input of [
			"acme/app",
			"acme/app.git",
			"acme/app/",
			"  acme/app  ",
			"https://github.com/acme/app",
			"https://github.com/acme/app.git",
			"https://github.com/acme/app/",
			"HTTPS://GitHub.com/acme/app",
			"github.com/acme/app",
			"git@github.com:acme/app.git",
			"git@github.com:acme/app",
			"ssh://git@github.com/acme/app.git",
		]) {
			expect(readCloneSource(input), input).toEqual({
				owner: "acme",
				name: "app",
				fullName: "acme/app",
				url: "https://github.com/acme/app.git",
			});
		}
		expect(readCloneSource("octo-org/my.app_2").url).toBe("https://github.com/octo-org/my.app_2.git");
		expect(readCloneSource("acme/.github").name).toBe(".github");
	});

	const refused = (input: string): string => {
		try {
			readCloneSource(input);
		} catch (error) {
			expect(error, input).toBeInstanceOf(CloneRefused);
			return (error as Error).message;
		}
		throw new Error(`${JSON.stringify(input)} was accepted`);
	};

	it("refuses anything that starts with '-', so no option reaches git as a repository", () => {
		for (const input of [
			"-oProxyCommand=touch pwned",
			"--upload-pack=touch pwned",
			"--config=core.sshCommand=x",
			"-u",
			"--",
		]) {
			expect(refused(input), input).toContain('cannot start with "-"');
		}
	});

	it("refuses a user name or token in the address, and never repeats it", () => {
		for (const input of [
			"https://user:ghp_secret123@github.com/acme/app.git",
			"https://x-access-token@github.com/acme/app.git",
			"https://ghp_secret123@github.com/acme/app",
			"ssh://ghp_secret123@github.com/acme/app.git",
			"ghp_secret123@github.com:acme/app.git",
		]) {
			const message = refused(input);
			expect(message, input).toContain("user name or a token");
			expect(message, input).not.toContain("secret123");
		}
		// A token pasted where the owner goes is not repeated either.
		expect(refused("ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/app")).not.toContain("ghp_");
	});

	it("refuses other hosts, other schemes, local paths and file:// addresses", () => {
		expect(refused("https://gitlab.com/acme/app.git")).toContain("Only repositories on github.com");
		expect(refused("https://github.com.evil.example/acme/app")).toContain("Only repositories on github.com");
		expect(refused("git@gitlab.com:acme/app.git")).toContain("Only repositories on github.com");
		expect(refused("http://github.com/acme/app")).toContain("Only https://");
		expect(refused("ext::sh -c touch% /tmp/pwned")).toContain("no spaces");
		expect(refused("git://github.com/acme/app.git")).toContain("Only https://");
		expect(refused("file:///srv/git/app.git")).toContain("file:// address is a folder on this machine");
		for (const input of ["/srv/git/app.git", "./app", "../app", "~/code/app", "C:\\code\\app", ".", ".."]) {
			expect(refused(input), input).toContain("folder on this machine");
		}
	});

	it("refuses ports, queries, escapes, spaces and control characters", () => {
		expect(refused("https://github.com:8443/acme/app")).toContain("without a port");
		expect(refused("https://github.com/acme/app?tab=readme")).toContain("no query");
		expect(refused("https://github.com/acme/app#readme")).toContain("no query");
		expect(refused("https://github.com/acme/%2e%2e")).toContain("escaped characters");
		expect(refused("acme/app extra")).toContain("no spaces");
		expect(refused("acme/app\n--upload-pack=x")).toContain("no spaces");
		expect(refused("acme/app\u0000")).toContain("no spaces");
		expect(refused("")).toContain("Give the GitHub repository to clone");
	});

	it("refuses owners and names GitHub would not have, and any way out of the repos folder", () => {
		expect(refused("acme/..")).toContain("not a GitHub repository name");
		expect(refused("acme/.")).toContain("not a GitHub repository name");
		expect(refused("acme/.git")).toContain("not a GitHub repository name");
		expect(refused("acme/...")).toContain("not a GitHub repository name");
		expect(refused("https://github.com/acme/-x")).toContain("not a GitHub repository name");
		expect(refused(".../app")).toContain("not a GitHub account name");
		expect(refused("_acme/app")).toContain("not a GitHub account name");
		expect(refused("https://github.com/../..")).toContain("not a GitHub account name");
		expect(refused("https://github.com/../../etc/passwd")).toContain("not a repository's address");
		expect(refused("acme/app/tree/main")).toContain('one "/"');
		expect(refused("https://github.com/acme/app/tree/main")).toContain("not a repository's address");
		expect(refused("acme")).toContain('one "/"');
	});

	it("puts every spelling of one repository at one lower-case path under the repos folder", () => {
		expect(clonePathFor("/agent/repos", readCloneSource("Acme/App"))).toBe(join("/agent/repos", "acme", "app"));
		expect(clonePathFor("/agent/repos", readCloneSource("acme/app"))).toBe(join("/agent/repos", "acme", "app"));
	});
});

describe("cloneRepository", () => {
	let root: string;
	let remotes: string;
	let reposDir: string;
	const saved: Record<string, string | undefined> = {};
	const GIT_ENV = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_ALLOW_PROTOCOL"];

	/** A bare repository standing in for github.com/<owner>/<name>, with `commits` commits on main. */
	const remote = (owner: string, name: string, commits = 3): string => {
		const work = join(root, "work", owner, name);
		mkdirSync(work, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", work]);
		configureGit(work);
		for (let index = 1; index <= commits; index++) {
			writeFileSync(join(work, "README.md"), `version ${index}\n`);
			git(work, "add", "README.md");
			git(work, "commit", "-q", "-m", `commit ${index}`);
		}
		const bare = join(remotes, owner, `${name}.git`);
		mkdirSync(join(remotes, owner), { recursive: true });
		execFileSync("git", ["clone", "-q", "--bare", work, bare]);
		return bare;
	};

	beforeEach(() => {
		root = realpathSync(scratch("clone-"));
		remotes = join(root, "remotes");
		reposDir = join(root, "agent", "repos");
		mkdirSync(remotes, { recursive: true });
		for (const name of GIT_ENV) saved[name] = process.env[name];
		// GitHub is the scratch folder of bare repositories, and git may use nothing but files.
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = `url.file://${remotes}/.insteadOf`;
		process.env.GIT_CONFIG_VALUE_0 = "https://github.com/";
		process.env.GIT_ALLOW_PROTOCOL = "file";
	});

	afterEach(() => {
		for (const name of GIT_ENV) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
		rmSync(root, { recursive: true, force: true });
	});

	it("clones the latest commit into repos/<owner>/<name> and fetches the rest in the background, logged", async () => {
		const bare = remote("acme", "app");
		const lines: string[] = [];

		const cloned = await cloneRepository({
			source: readCloneSource("acme/app"),
			reposDir,
			log: (line) => lines.push(line),
		});

		// Resolved before the history arrived: the background fetch is still going when the clone is handed back.
		const history = cloned.history;
		expect(history).toBeDefined();
		const state = await Promise.race([history?.done.then(() => "ended"), Promise.resolve("still going")]);
		expect(state).toBe("still going");

		expect(cloned).toMatchObject({ path: join(reposDir, "acme", "app"), reused: false });
		expect(git(cloned.path, "rev-parse", "HEAD")).toBe(git(bare, "rev-parse", "main"));
		// The address kept is GitHub's, built from the owner and name, and the clone fetches every branch from now on.
		expect(git(cloned.path, "config", "remote.origin.url")).toBe("https://github.com/acme/app.git");
		expect(git(cloned.path, "config", "remote.origin.fetch")).toBe("+refs/heads/*:refs/remotes/origin/*");
		expect(readdirSync(join(reposDir, PARTIAL_CLONES_DIR))).toEqual([]);
		expect(lines[0]).toBe(
			"cloning acme/app from https://github.com/acme/app.git: the latest commit first, the rest of its history after",
		);
		expect(lines).toContain(`cloned acme/app into ${cloned.path}`);
		expect(lines.at(-1)).toMatch(
			/^fetching the rest of its history in the background \(pid \d+\); nothing waits for it\. Its log: .*relay-history-fetch\.log$/u,
		);

		expect(await history?.done).toBe(0);
		expect(git(cloned.path, "rev-parse", "--is-shallow-repository")).toBe("false");
		expect(git(cloned.path, "rev-list", "--count", "HEAD")).toBe("3");
		const log = readFileSync(join(cloned.path, ".git", HISTORY_FETCH_LOG), "utf8");
		expect(log).toMatch(/git fetch --unshallow origin: started \(pid \d+\)/u);
		expect(log).toContain("git fetch --unshallow origin: finished, the whole history is here");
		// The log is in the clone's .git, never in its working tree.
		expect(git(cloned.path, "status", "--porcelain")).toBe("");
	});

	it("clones with a GitHub App token (D-102), which nothing it leaves on disk holds", async () => {
		const bare = remote("acme", "private-app");
		const token = "ghs_D102_token_never_on_disk";

		const cloned = await cloneRepository({ source: readCloneSource("acme/private-app"), reposDir, token });
		expect(await cloned.history?.done).toBe(0);

		expect(git(cloned.path, "rev-parse", "HEAD")).toBe(git(bare, "rev-parse", "main"));
		expect(git(cloned.path, "config", "remote.origin.url")).toBe("https://github.com/acme/private-app.git");
		// The helper and the token were for that one git: neither is in the clone's config or its fetch log.
		expect(readFileSync(join(cloned.path, ".git", "config"), "utf8")).not.toMatch(/credential|ghs_/u);
		expect(readFileSync(join(cloned.path, ".git", HISTORY_FETCH_LOG), "utf8")).not.toContain(token);
	});

	it("says a token clone GitHub would not give is the app's to fix", () => {
		const failure = cloneFailure(
			readCloneSource("acme/app"),
			{ stderr: "remote: Repository not found." },
			undefined,
			true,
		);
		expect(failure.message).toBe(
			"GitHub did not give acme/app with the Relay app's token: the app may no longer be installed on it, or may not see it.",
		);
	});

	it("reuses a finished clone of the same repository, whatever case it is asked for in, and changes nothing in it", async () => {
		remote("acme", "app");
		const first = await cloneRepository({ source: readCloneSource("acme/app"), reposDir });
		await first.history?.done;
		writeFileSync(join(first.path, "notes.txt"), "mine\n");
		const head = git(first.path, "rev-parse", "HEAD");
		const lines: string[] = [];

		const again = await cloneRepository({
			source: readCloneSource("https://github.com/Acme/App.git"),
			reposDir,
			log: (line) => lines.push(line),
		});

		expect(again).toMatchObject({ path: first.path, reused: true });
		// Its history is all there, so no fetch is started.
		expect(again.history).toBeUndefined();
		expect(lines).toEqual([`Acme/App is already cloned in ${first.path}: using it as it is`]);
		expect(readFileSync(join(first.path, "notes.txt"), "utf8")).toBe("mine\n");
		expect(git(first.path, "rev-parse", "HEAD")).toBe(head);
	});

	it("starts the history fetch again for a clone that is still shallow", async () => {
		remote("acme", "app");
		const path = join(reposDir, "acme", "app");
		execFileSync("git", ["clone", "-q", "--depth", "1", "https://github.com/acme/app.git", path]);

		const again = await cloneRepository({ source: readCloneSource("acme/app"), reposDir });

		expect(again.reused).toBe(true);
		expect(await again.history?.done).toBe(0);
		expect(git(path, "rev-list", "--count", "HEAD")).toBe("3");
	});

	it("clones into an empty folder at the path", async () => {
		remote("acme", "app");
		mkdirSync(join(reposDir, "acme", "app"), { recursive: true });

		const cloned = await cloneRepository({ source: readCloneSource("acme/app"), reposDir });
		await cloned.history?.done;

		expect(cloned.reused).toBe(false);
		expect(existsSync(join(cloned.path, "README.md"))).toBe(true);
	});

	it("refuses a folder at the path that is not a clone of that repository, and leaves it as it was", async () => {
		remote("acme", "app");
		const path = join(reposDir, "acme", "app");
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "thesis.md"), "years of work\n");

		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			`${path} is already there and is not a clone of acme/app, so it is left as it is. Move it away, then clone again.`,
		);
		expect(readdirSync(path)).toEqual(["thesis.md"]);
		// Refused before anything was cloned.
		expect(existsSync(join(reposDir, PARTIAL_CLONES_DIR))).toBe(false);
	});

	it("refuses a clone of another repository at the path, naming it without its address", async () => {
		const path = join(reposDir, "acme", "app");
		mkdirSync(path, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", path]);
		configureGit(path);
		git(path, "remote", "add", "origin", "https://x-access-token:ghp_secret@github.com/other/thing.git");
		git(path, "commit", "-q", "--allow-empty", "-m", "theirs");

		const refusal = cloneRepository({ source: readCloneSource("acme/app"), reposDir });

		await expect(refusal).rejects.toBeInstanceOf(CloneRefused);
		await expect(refusal).rejects.toThrow(`${path} is already there and is a clone of other/thing, not acme/app`);
		await expect(refusal).rejects.not.toThrow("ghp_secret");
	});

	it("refuses a folder inside another repository, which is not a clone of its own", async () => {
		// The repos folder itself inside a git repository: git must not answer for the folder above.
		execFileSync("git", ["init", "-q", "-b", "main", root]);
		const path = join(reposDir, "acme", "app");
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "stray.txt"), "x\n");

		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			"is not a clone of acme/app",
		);
	});

	it("refuses a clone that never finished rather than working on it", async () => {
		const path = join(reposDir, "acme", "app");
		mkdirSync(path, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", path]);
		git(path, "remote", "add", "origin", "https://github.com/acme/app.git");

		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			"with no commit checked out, so it did not finish",
		);
	});

	it("refuses a symbolic link at the path or at its owner's folder, and writes nothing through it", async () => {
		remote("acme", "app");
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		mkdirSync(join(reposDir, "acme"), { recursive: true });
		symlinkSync(elsewhere, join(reposDir, "acme", "app"));

		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			"is a symbolic link, and Relay clones only into a real folder there",
		);

		rmSync(join(reposDir, "acme"), { recursive: true, force: true });
		symlinkSync(elsewhere, join(reposDir, "acme"));
		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			"is a symbolic link",
		);

		// Nor may the folder unfinished clones are made in lead elsewhere.
		rmSync(join(reposDir, "acme"), { force: true });
		symlinkSync(elsewhere, join(reposDir, PARTIAL_CLONES_DIR));
		await expect(cloneRepository({ source: readCloneSource("acme/app"), reposDir })).rejects.toThrow(
			`${join(reposDir, PARTIAL_CLONES_DIR)} is a symbolic link`,
		);
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	it("leaves nothing behind when the clone fails or is stopped, and sweeps what a killed one left", async () => {
		const partials = join(reposDir, PARTIAL_CLONES_DIR);
		mkdirSync(join(partials, "old-leftover"), { recursive: true });
		mkdirSync(join(partials, "recent-one"), { recursive: true });
		const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
		utimesSync(join(partials, "old-leftover"), twoDaysAgo, twoDaysAgo);

		await expect(cloneRepository({ source: readCloneSource("acme/missing"), reposDir })).rejects.toThrow(
			/^Could not clone acme\/missing: /u,
		);
		expect(existsSync(join(reposDir, "acme", "missing"))).toBe(false);
		// The one a clone killed a day ago left is gone; one that may still be being written is not.
		expect(readdirSync(partials)).toEqual(["recent-one"]);

		remote("acme", "app");
		const stop = new AbortController();
		stop.abort();
		await expect(
			cloneRepository({ source: readCloneSource("acme/app"), reposDir, signal: stop.signal }),
		).rejects.toThrow("Stopped cloning acme/app; nothing was left behind.");
		expect(existsSync(join(reposDir, "acme", "app"))).toBe(false);
		expect(readdirSync(partials)).toEqual(["recent-one"]);
	});

	it("says a repository GitHub will not give is missing or private, and otherwise gives git's last line", () => {
		const source = readCloneSource("acme/private");
		// GitHub answers a clone with no credentials of a private repository as it answers one that does not exist.
		const refusedByGitHub = Object.assign(new Error("Command failed"), {
			stderr:
				"Cloning into '/x'...\nfatal: could not read Username for 'https://github.com': terminal prompts disabled\n",
		});
		expect(cloneFailure(source, refusedByGitHub, undefined).message).toBe(
			"GitHub did not give acme/private: it does not exist, or it is private. Only public repositories can be cloned for now; clone a private one yourself, then use it from inside its folder.",
		);
		const offline = Object.assign(new Error("Command failed"), {
			stderr: "fatal: unable to access 'https://github.com/acme/private.git/': Could not resolve host: github.com\n",
		});
		expect(cloneFailure(source, offline, undefined).message).toBe(
			"Could not clone acme/private: fatal: unable to access 'https://github.com/acme/private.git/': Could not resolve host: github.com",
		);
	});
});
