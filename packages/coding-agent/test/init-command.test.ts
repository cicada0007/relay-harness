/**
 * `relay init` and the terminal's repository step (REPO-04) against real git, with GitHub played by local bare
 * repositories: git's `insteadOf` rewrites `https://github.com/` to a scratch folder, and only the file protocol is
 * allowed, so nothing here can reach the network. Setup's model pass is stubbed, and nothing reads this machine's
 * queues or config.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	HISTORY_FETCH_LOG,
	parseBlueprint,
	QueueStore,
	queueDirFor,
	readSetupRecord,
	resolveRepoIdentity,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatCommandHelp } from "../src/cli/command-registry.js";
import { type InitCommandIO, runInitCommand } from "../src/cli/init-command.js";
import { runQueueCommand } from "../src/cli/queue-command.js";
import { chooseRepository } from "../src/cli/repository-step.js";
import { ENV_AGENT_DIR } from "../src/config.js";

const GIT_ENV = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_ALLOW_PROTOCOL", ENV_AGENT_DIR];

const MAKEFILE = ["install:", "\ttrue", "", "test:", "\ttrue", "", "lint:", "\ttrue", "", "build:", "\ttrue", ""].join(
	"\n",
);

interface Captured {
	io: InitCommandIO;
	out: string[];
	err: string[];
	questions: string[];
}

/** Lines captured; each question takes the next answer, and none is expected when `answers` is absent. */
function capture(answers?: Array<string | undefined>, confirmAnswer?: boolean): Captured {
	const out: string[] = [];
	const err: string[] = [];
	const questions: string[] = [];
	const queue = [...(answers ?? [])];
	return {
		out,
		err,
		questions,
		io: {
			out: (line) => out.push(line),
			err: (line) => err.push(line),
			...(answers
				? {
						ask: async (question: string) => {
							questions.push(question);
							return queue.shift();
						},
						confirm: async (question: string) => {
							questions.push(question);
							return confirmAnswer;
						},
					}
				: {}),
		},
	};
}

/** Waits for the background history fetch to write its last line, so the scratch folder can go. */
async function historyFetched(clone: string): Promise<string> {
	const log = join(clone, ".git", HISTORY_FETCH_LOG);
	for (let tries = 0; tries < 400; tries++) {
		const text = existsSync(log) ? readFileSync(log, "utf8") : "";
		if (/finished|stopped|could not start/u.test(text)) return text;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`the history fetch in ${clone} did not finish`);
}

describe("relay init (REPO-04)", () => {
	let root: string;
	let remotes: string;
	let reposDir: string;
	let home: string;
	let elsewhere: string;
	const saved: Record<string, string | undefined> = {};
	const noModel = () => ({ proposeCommands: async () => [], proposeFix: async () => undefined });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

	/** A bare repository standing in for github.com/acme/shop: a Makefile whose four commands pass, in three commits. */
	const remote = (owner = "acme", name = "shop"): void => {
		const work = join(root, "work", owner, name);
		mkdirSync(work, { recursive: true });
		git(work, "init", "-q", "-b", "main");
		git(work, "config", "user.name", "Test");
		git(work, "config", "user.email", "test@example.com");
		git(work, "config", "commit.gpgsign", "false");
		writeFileSync(join(work, "README.md"), "shop\n");
		git(work, "add", "README.md");
		git(work, "commit", "-q", "-m", "readme");
		writeFileSync(join(work, "Makefile"), MAKEFILE);
		git(work, "add", "Makefile");
		git(work, "commit", "-q", "-m", "makefile");
		writeFileSync(join(work, "README.md"), "shop, with make\n");
		git(work, "commit", "-q", "-am", "readme again");
		mkdirSync(join(remotes, owner), { recursive: true });
		execFileSync("git", ["clone", "-q", "--bare", work, join(remotes, owner, `${name}.git`)]);
	};

	const init = (args: string[], captured: Captured, cwd = elsewhere) =>
		runInitCommand(args, { cwd, home, reposDir, io: captured.io, advisor: noModel });

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "init-command-")));
		remotes = join(root, "remotes");
		reposDir = join(root, "agent", "repos");
		home = join(root, "agent", "supervisor");
		elsewhere = join(root, "not-a-repo");
		mkdirSync(remotes, { recursive: true });
		mkdirSync(elsewhere, { recursive: true });
		for (const name of GIT_ENV) saved[name] = process.env[name];
		process.env.GIT_CONFIG_COUNT = "1";
		process.env.GIT_CONFIG_KEY_0 = `url.file://${remotes}/.insteadOf`;
		process.env.GIT_CONFIG_VALUE_0 = "https://github.com/";
		process.env.GIT_ALLOW_PROTOCOL = "file";
		process.env[ENV_AGENT_DIR] = join(root, "agent");
	});

	afterEach(() => {
		for (const name of GIT_ENV) {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		}
		rmSync(root, { recursive: true, force: true });
	});

	it("--repo --blueprint --yes clones, connects and sets the repository up without a question", async () => {
		remote();
		const shown = capture();

		expect(await init(["--repo", "https://github.com/acme/shop", "--blueprint", "--yes"], shown)).toBe(0);

		const clone = join(reposDir, "acme", "shop");
		expect(shown.questions).toEqual([]);
		expect(shown.err).toEqual([]);
		expect(shown.out).toContain(`cloned acme/shop into ${clone}`);
		// The clone's origin is GitHub's address, so on a real machine its queue is acme/shop's (D-05). Here the
		// insteadOf that stands in for GitHub shows through `git remote get-url`, and the queue is keyed as a local one.
		expect(git(clone, "config", "remote.origin.url")).toBe("https://github.com/acme/shop.git");
		const identity = await resolveRepoIdentity(clone);
		expect(shown.out).toContain(`repository: ${identity.github ?? clone} (origin/main, clean)`);
		const untimed = shown.out
			.filter((line) => /^[✓✗·] /u.test(line))
			.map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""));
		expect(untimed).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✓ lint         make lint   ok",
			"✓ build        make build   ok",
		]);
		// The blueprint is written in the clone, uncommitted, and --yes commits nothing.
		expect(parseBlueprint(readFileSync(join(clone, ".relay", "blueprint.yaml"), "utf8")).test).toEqual(["make test"]);
		expect(git(clone, "status", "--porcelain")).toBe("?? .relay/");
		expect(shown.out).toContain(
			".relay/blueprint.yaml is not committed; `relay blueprint commit` commits it whenever you like.",
		);
		expect(shown.out.at(-1)).toBe(
			`Next: cd ${clone}, then \`relay queue run\` suggests a first task and runs it, or \`relay queue add "..."\` adds your own.`,
		);
		// Connected: the queue is open beside the others (D-25), and setup's record is beside it.
		const queueDir = queueDirFor(home, identity);
		expect((await new QueueStore(queueDir).read()).repo).toMatchObject({ path: clone });
		expect((await readSetupRecord(queueDir))?.verified.map((entry) => entry.command)).toEqual([
			"make install",
			"make test",
			"make lint",
			"make build",
		]);
		// The history arrived in the background, and its log says so.
		const log = await historyFetched(clone);
		expect(log).toContain("git fetch --unshallow origin: finished, the whole history is here");
		expect(git(clone, "rev-list", "--count", "HEAD")).toBe("3");
		expect(
			shown.out.find((line) => line.startsWith("fetching the rest of its history in the background")),
		).toBeDefined();
	});

	it("uses the clone already there the second time, and refuses a folder that is not that repository", async () => {
		remote();
		expect(await init(["--repo", "acme/shop", "--yes"], capture())).toBe(0);
		await historyFetched(join(reposDir, "acme", "shop"));

		const again = capture();
		expect(await init(["--repo", "git@github.com:acme/shop.git", "--yes"], again)).toBe(0);
		expect(again.out[0]).toBe(`acme/shop is already cloned in ${join(reposDir, "acme", "shop")}: using it as it is`);

		const foreign = join(reposDir, "acme", "other");
		mkdirSync(foreign, { recursive: true });
		writeFileSync(join(foreign, "keep.txt"), "mine\n");
		const refused = capture();
		expect(await init(["--repo", "acme/other", "--yes"], refused)).toBe(1);
		expect(refused.err[0]).toBe(
			`${foreign} is already there and is not a clone of acme/other, so it is left as it is. Move it away, then clone again.`,
		);
		expect(readFileSync(join(foreign, "keep.txt"), "utf8")).toBe("mine\n");
	});

	it("refuses an address that is not a public GitHub repository's before git runs, repeating no token", async () => {
		for (const [repo, words] of [
			["-oProxyCommand=touch pwned", 'cannot start with "-"'],
			["--upload-pack=touch pwned", 'cannot start with "-"'],
			["https://user:ghp_secret123@github.com/acme/shop.git", "user name or a token"],
			["https://gitlab.com/acme/shop", "Only repositories on github.com"],
			["file:///srv/shop.git", "file:// address"],
			[join(root, "work", "acme", "shop"), "folder on this machine"],
			["acme/..", "not a GitHub repository name"],
		] as const) {
			const shown = capture();
			expect(await init([`--repo=${repo}`, "--yes"], shown), repo).toBe(1);
			expect(shown.err[0], repo).toContain(words);
			expect(shown.err.join("\n"), repo).not.toContain("secret123");
		}
		expect(existsSync(reposDir)).toBe(false);
		expect(existsSync(join(root, "pwned"))).toBe(false);
	});

	it("--yes without --repo uses this directory's repository, and sets nothing up without --blueprint", async () => {
		const repo = join(root, "mine");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "Makefile"), MAKEFILE);
		git(repo, "add", "Makefile");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		const shown = capture();

		expect(await init(["--yes"], shown, repo)).toBe(0);

		expect(shown.out[0]).toBe(`repository: ${repo} (main, clean)`);
		expect(shown.out).toContain(
			"Not set up yet: `relay init --blueprint` sets it up, and so does the first `relay queue run`.",
		);
		expect(shown.out.at(-1)).toBe(
			'Next: `relay queue run` suggests a first task and runs it, or `relay queue add "..."` adds your own.',
		);
		expect(existsSync(join(repo, ".relay"))).toBe(false);
		expect(existsSync(reposDir)).toBe(false);
	});

	it("--yes outside a repository without --repo says how to clone one, and asks nothing", async () => {
		const shown = capture();

		expect(await init(["--yes"], shown)).toBe(1);

		expect(shown.err).toEqual([
			`${elsewhere} is not inside a git repository. Give --repo owner/name to clone one from GitHub, or run \`relay init\` inside a repository.`,
		]);
	});

	it("at a terminal inside a repository, offers this directory or a clone, then asks before setting up", async () => {
		remote();
		const repo = join(root, "mine");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		const shown = capture(["2", "acme/shop", "n"]);

		expect(await init([], shown, repo)).toBe(0);

		expect(shown.out.slice(0, 3)).toEqual([
			"Which repository should Relay work on?",
			`  1  Use this directory   ${repo}`,
			`  2  Clone from a URL     a public GitHub repository, into ${join(reposDir, "<owner>", "<name>")}`,
		]);
		expect(shown.questions).toEqual([
			"Which? [1] ",
			"Clone from GitHub: owner/name, https://github.com/owner/name or git@github.com:owner/name.git. Enter alone stops. ",
			"Set it up now? Relay works out how to install, test, lint and build it, and tries each command once on origin/main. [Y/n] ",
		]);
		expect(shown.out).toContain(`cloned acme/shop into ${join(reposDir, "acme", "shop")}`);
		expect(shown.out.find((line) => line.startsWith("repository: "))).toMatch(/ \(origin\/main, clean\)$/u);
		expect(shown.out).toContain(
			"Not set up yet: `relay init --blueprint` sets it up, and so does the first `relay queue run`.",
		);
		await historyFetched(join(reposDir, "acme", "shop"));
	});

	it("at a terminal, Enter takes this directory and then sets it up, and the commit offer is made once", async () => {
		const repo = join(root, "mine");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "Makefile"), MAKEFILE);
		git(repo, "add", "Makefile");
		git(repo, "commit", "-q", "-m", "base");
		const shown = capture(["", ""], false);

		expect(await init([], shown, repo)).toBe(0);

		expect(shown.questions[0]).toBe("Which? [1] ");
		expect(shown.questions[1]).toContain("Set it up now?");
		expect(shown.questions[2]).toBe(
			"Save the test setup to .relay/blueprint.yaml on main so your team and CI use it too? Commits only that file, pushes nothing.   y yes · n no",
		);
		expect(existsSync(join(repo, ".relay", "blueprint.yaml"))).toBe(true);
		expect(existsSync(reposDir)).toBe(false);
	});

	it("names the command in its help", () => {
		const help = formatCommandHelp(["init"]);
		expect(help).toContain("relay init [--repo <owner/name | url>] [--blueprint] [--yes]");
		expect(help).toContain("~/.relay/agent/repos/<owner>/<name>");
		expect(help).toContain("relay init --repo https://github.com/acme/api --blueprint --yes");
	});

	describe("the repository step where there is none", () => {
		it("asks for an address, says why one is refused, asks again, and clones the next", async () => {
			remote();
			const lines: string[] = [];
			const answers = ["https://gitlab.com/acme/shop", "acme/shop"];
			const asked: string[] = [];

			const path = await chooseRepository({
				cwd: elsewhere,
				reposDir,
				ask: async (question) => {
					asked.push(question);
					return answers.shift();
				},
				print: (line) => lines.push(line),
			});

			expect(path).toBe(join(reposDir, "acme", "shop"));
			expect(lines[0]).toBe(`${elsewhere} is not inside a git repository.`);
			expect(lines[1]).toContain("Only repositories on github.com can be cloned for now.");
			expect(asked).toHaveLength(2);
			await historyFetched(join(reposDir, "acme", "shop"));
		});

		it("stops on Enter, and a queue run nobody is at is refused with how to clone one", async () => {
			expect(
				await chooseRepository({ cwd: elsewhere, reposDir, ask: async () => "", print: () => undefined }),
			).toBeUndefined();

			await expect(runQueueCommand(["run"], elsewhere)).rejects.toThrow(
				`relay queue works on a git repository, and ${elsewhere} is not inside one. Run it inside one, or clone one from GitHub with \`relay init --repo owner/name\`.`,
			);
		});
	});
});
