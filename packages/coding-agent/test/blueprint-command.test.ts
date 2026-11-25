/**
 * `relay blueprint` (REPO-07) against real git repositories in a scratch folder: what it shows, that verify keeps its
 * result beside the queue, that edit says when the file is refused, and that commit commits the blueprint alone, on
 * the current branch, never pushing. Nothing here reads this machine's queues or config.
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueDirFor, readSetupRecord, resolveRepoIdentity, writeSetupRecord } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlueprintCommandIO, runBlueprintCommand } from "../src/cli/blueprint-command.js";
import { offerBlueprintCommit } from "../src/core/queue/blueprint-commit.js";
import { prepareBlueprint } from "../src/core/queue/control.js";

interface Captured {
	io: BlueprintCommandIO;
	out: string[];
	err: string[];
	questions: string[];
}

/** Lines captured, and questions answered as told: undefined is a terminal where nobody can answer. */
function capture(answer?: boolean, editor?: string): Captured {
	const out: string[] = [];
	const err: string[] = [];
	const questions: string[] = [];
	return {
		out,
		err,
		questions,
		io: {
			out: (line) => out.push(line),
			err: (line) => err.push(line),
			confirm: async (question) => {
				questions.push(question);
				return answer;
			},
			...(editor ? { editor } : {}),
		},
	};
}

/** The timed lines, without their times, which vary. */
function untimed(lines: readonly string[]): string[] {
	return lines.filter((line) => /^[✓✗·] /u.test(line)).map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""));
}

describe("relay blueprint (REPO-07)", () => {
	let root: string;
	let repo: string;
	let home: string;
	let queueDir: string;

	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	const blueprintFile = () => join(repo, ".relay", "blueprint.yaml");
	const writeBlueprintFile = (text: string) => {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(blueprintFile(), text);
	};
	const run = (args: string[], captured: Captured) => runBlueprintCommand(args, { cwd: repo, home, io: captured.io });

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "blueprint-command-")));
		repo = join(root, "shop");
		home = join(root, "queues");
		mkdirSync(repo, { recursive: true });
		git("init", "-q", "-b", "main");
		git("config", "user.name", "Test");
		git("config", "user.email", "test@example.com");
		git("config", "commit.gpgsign", "false");
		writeFileSync(
			join(repo, "Makefile"),
			["install:", "\ttrue", "", "test:", "\ttrue", "", "lint:", "\t@echo lint is broken; false", ""].join("\n"),
		);
		git("add", "Makefile");
		git("commit", "-q", "-m", "base");
		queueDir = queueDirFor(home, await resolveRepoIdentity(repo));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	describe("alone", () => {
		it("says where the file would be when there is none, and how one is made", async () => {
			const shown = capture();

			expect(await run([], shown)).toBe(0);

			expect(shown.out[0]).toBe(blueprintFile());
			expect(shown.out[1]).toContain("not there yet");
			expect(shown.out[1]).toContain("`relay blueprint edit` writes one by hand");
		});

		it("says whether it is committed, what it holds, and what this machine has verified of it", async () => {
			writeBlueprintFile("version: 1\npackage_manager: npm\ninitialize: make install\ntest: make test\n");
			const before = capture();
			expect(await run([], before)).toBe(0);
			expect(before.out.slice(0, 3)).toEqual([
				blueprintFile(),
				"  not committed on main",
				"  holds version 1; package manager npm; initialize `make install`; test `make test`",
			]);
			expect(before.out.at(-1)).toContain("Nothing is recorded on this machine yet");

			expect(await run(["verify"], capture())).toBe(0);
			const after = capture();
			expect(await run([], after)).toBe(0);

			expect(after.out).toContain(`On this machine (${join(queueDir, "setup.json")}):`);
			expect(after.out.find((line) => line.includes("✓ test         make test   passed"))).toBeDefined();
			expect(after.out.at(-1)).toMatch(
				/^ {2}Last verified \d{4}-\d\d-\d\d \d\d:\d\d UTC on main at [0-9a-f]{10}: every command passed$/u,
			);
		});

		it("names a refused file and exits 1", async () => {
			writeBlueprintFile("tests: make test\n");
			const shown = capture();

			expect(await run([], shown)).toBe(1);

			expect(shown.err[0]).toContain('"tests" is not a field, and looks like a misspelling of "test"');
		});
	});

	describe("verify", () => {
		it("prints each timed line, keeps the result in setup.json, and records only the passes as verified", async () => {
			writeBlueprintFile("initialize: make install\ntest: make test\nlint: make lint\n");
			const checked = capture();

			expect(await run(["verify"], checked)).toBe(1);

			expect(checked.out[0]).toBe(
				`Verifying ${blueprintFile()}: each command in order, in a clean checkout of main.`,
			);
			expect(untimed(checked.out)).toEqual([
				"✓ initialize   make install   ok",
				"✓ test         make test   ok",
				"✗ lint         make lint   exit 2",
			]);
			expect(checked.out).toContain("    lint is broken");
			expect(checked.err).toEqual(["make lint failed on main."]);
			expect(checked.out.at(-1)).toBe(`Kept in ${join(queueDir, "setup.json")}.`);

			const record = await readSetupRecord(queueDir);
			expect(record?.lastVerify).toMatchObject({
				base: "main",
				passed: false,
				message: "make lint failed on main.",
				commit: git("rev-parse", "main"),
			});
			expect(record?.lastVerify?.steps.map((step) => [step.field, step.command, step.outcome])).toEqual([
				["initialize", "make install", "passed"],
				["test", "make test", "passed"],
				["lint", "make lint", "failed"],
			]);
			// Kept without output, as the record keeps every line.
			expect(record?.lastVerify?.steps.some((step) => step.output !== undefined)).toBe(false);
			// A failure here never takes a gate out quietly: the file's commands were found, and stay so.
			expect(record?.verified.map((entry) => `${entry.field} ${entry.command} ${entry.how}`)).toEqual([
				"lint make lint found",
				"initialize make install passed",
				"test make test passed",
			]);
			expect(record?.unverified).toEqual([]);
		});

		it("refuses a repository with no blueprint, and a folder that is no repository", async () => {
			const missing = capture();
			expect(await run(["verify"], missing)).toBe(1);
			expect(missing.err).toEqual([`There is no .relay/blueprint.yaml in ${repo} to verify.`]);

			await expect(runBlueprintCommand(["verify"], { cwd: root, home, io: capture().io })).rejects.toThrow(
				"relay blueprint works on a git repository",
			);
		});
	});

	describe("edit", () => {
		const editorWriting = (text: string): string => {
			const script = join(root, "editor.sh");
			writeFileSync(script, `#!/bin/sh\ncat > "$1" <<'EOF'\n${text}EOF\n`);
			chmodSync(script, 0o755);
			return script;
		};

		it("reports a file the editor left refused, and exits 1", async () => {
			writeBlueprintFile("test: make test\n");
			const edited = capture(undefined, editorWriting("tests: make test\nlint: make lint\n"));

			expect(await run(["edit"], edited)).toBe(1);

			expect(edited.err[0]).toBe(
				'Refused: .relay/blueprint.yaml: "tests" is not a field, and looks like a misspelling of "test".',
			);
			expect(edited.err[1]).toContain("`relay queue run` does not start while the file is refused");
		});

		it("says what loads, the fields passed over, and what is not a gate until it passes here", async () => {
			await prepareBlueprint({ identity: await resolveRepoIdentity(repo), queueDir, baseBranch: "main" });
			const edited = capture(
				undefined,
				editorWriting("version: 2\ninitialize: make install\ntest: make lint\nnotifications: slack\n"),
			);

			expect(await run(["edit"], edited)).toBe(0);

			expect(edited.out[0]).toContain("is version 2, and this relay reads version 1");
			expect(edited.out[0]).toContain('ignored the unknown field "notifications"');
			expect(edited.out[1]).toBe(".relay/blueprint.yaml loads: initialize `make install`; test `make lint`.");
			expect(edited.out[2]).toBe(
				"Not a check until it passes on this machine: test `make lint`. The next `relay queue run` tries it once before any task; `relay blueprint verify` runs every command now.",
			);
		});

		it("prints the path without an editor, and creates the file when the editor saves one", async () => {
			const bare = capture();
			expect(await run(["edit"], bare)).toBe(0);
			expect(bare.out).toEqual([
				blueprintFile(),
				"Set $VISUAL or $EDITOR to open it from here. Once it is saved, `relay blueprint` says whether it loads.",
			]);

			const created = capture(undefined, editorWriting("test: make test\n"));
			expect(await run(["edit"], created)).toBe(0);
			expect(created.out[0]).toBe("There is no .relay/blueprint.yaml yet; saving it in the editor creates it.");
			expect(readFileSync(blueprintFile(), "utf8")).toBe("test: make test\n");
		});
	});

	describe("commit", () => {
		it("shows the change, asks, and commits the blueprint alone on the current branch, never pushing", async () => {
			const origin = join(root, "origin.git");
			execFileSync("git", ["init", "-q", "--bare", origin]);
			git("remote", "add", "origin", origin);
			git("push", "-q", "-u", "origin", "main");
			const pushed = git("rev-parse", "main");
			writeBlueprintFile("test: make test\n");
			writeFileSync(join(repo, "staged.txt"), "staged\n");
			git("add", "staged.txt");
			writeFileSync(join(repo, "Makefile"), "test:\n\ttrue\n");
			const committed = capture(true);

			expect(await run(["commit"], committed)).toBe(0);

			expect(committed.out.slice(0, 2)).toEqual(["new file .relay/blueprint.yaml", "+test: make test"]);
			expect(committed.questions).toEqual([
				"Commit .relay/blueprint.yaml on main? Only that file is committed, and nothing is pushed.",
			]);
			const head = git("rev-parse", "HEAD");
			expect(committed.out.at(-1)).toBe(
				`Committed .relay/blueprint.yaml on main as ${head.slice(0, 10)}. Nothing was pushed.`,
			);
			expect(git("log", "-1", "--format=%s")).toBe("Add .relay/blueprint.yaml");
			expect(git("log", "-1", "--format=%b")).toBe(
				"The commands relay uses to install, test, lint and build this repository, committed so every checkout of it, a teammate's or CI's, uses the same ones.",
			);
			expect(git("show", "--name-only", "--format=", "HEAD")).toBe(".relay/blueprint.yaml");
			// What else was staged or changed is as it was, and the remote has not moved.
			expect(git("diff", "--cached", "--name-only")).toBe("staged.txt");
			expect(git("diff", "--name-only")).toBe("Makefile");
			expect(git("ls-remote", origin, "refs/heads/main").split("\t")[0]).toBe(pushed);
			expect(git("status", "--porcelain", "--branch").split("\n")[0]).toBe("## main...origin/main [ahead 1]");

			// A second change is an update, shown as git's diff.
			writeBlueprintFile("test: make test\nlint: make lint\n");
			const updated = capture(undefined);
			expect(await run(["commit", "--yes"], updated)).toBe(0);
			expect(updated.questions).toEqual([]);
			expect(updated.out).toContain("+lint: make lint");
			expect(git("log", "-1", "--format=%s")).toBe("Update .relay/blueprint.yaml");
		});

		it("refuses when there is nothing to commit, no blueprint, a detached HEAD, or an ignored file", async () => {
			const none = capture(true);
			expect(await run(["commit"], none)).toBe(1);
			expect(none.err).toEqual([`There is no .relay/blueprint.yaml in ${repo} to commit.`]);

			writeBlueprintFile("test: make test\n");
			expect(await run(["commit", "--yes"], capture())).toBe(0);
			const unchanged = capture(true);
			expect(await run(["commit"], unchanged)).toBe(1);
			expect(unchanged.err).toEqual([
				".relay/blueprint.yaml has no changes since the last commit on main, so there is nothing to commit.",
			]);
			expect(unchanged.questions).toEqual([]);

			writeBlueprintFile("test: make test\nlint: make lint\n");
			git("checkout", "-q", "--detach");
			const detached = capture(true);
			expect(await run(["commit"], detached)).toBe(1);
			expect(detached.err[0]).toMatch(
				/^HEAD is detached in .*, so there is no branch to commit \.relay\/blueprint\.yaml on\./u,
			);
			git("checkout", "-q", "main");

			git("rm", "-q", "--cached", ".relay/blueprint.yaml");
			git("commit", "-q", "-m", "stop tracking it");
			writeFileSync(join(repo, ".gitignore"), ".relay/\n");
			const ignored = capture(true);
			expect(await run(["commit"], ignored)).toBe(1);
			expect(ignored.err[0]).toContain(
				"git ignores .relay/blueprint.yaml in this repository, so it was not committed.",
			);
		});

		it("refuses a file that does not load, since every checkout would refuse it too", async () => {
			writeBlueprintFile("tests: make test\n");
			const refused = capture(true);
			expect(await run(["commit", "--yes"], refused)).toBe(1);
			expect(refused.err[0]).toContain("It was not committed, since every checkout would refuse it too.");
			expect(git("status", "--porcelain", "--", ".relay")).toBe("?? .relay/");
		});

		it("leaves what was staged when a hook refuses the commit, and says a staged new file is not committed", async () => {
			writeBlueprintFile("test: make test\n");
			expect(await run(["commit", "--yes"], capture())).toBe(0);
			writeBlueprintFile("test: make test\nlint: make lint\n");
			git("add", ".relay/blueprint.yaml");
			writeBlueprintFile("test: make test\nbuild: make build\n");
			const hook = join(repo, ".git", "hooks", "pre-commit");
			writeFileSync(hook, "#!/bin/sh\necho refused by the hook >&2\nexit 1\n");
			chmodSync(hook, 0o755);
			const before = git("rev-parse", "HEAD");
			await expect(run(["commit", "--yes"], capture())).rejects.toThrow(/refused by the hook/u);
			expect(git("rev-parse", "HEAD")).toBe(before);
			expect(git("show", ":.relay/blueprint.yaml")).toBe("test: make test\nlint: make lint");

			rmSync(hook);
			git("rm", "-q", "-f", "--cached", ".relay/blueprint.yaml");
			git("commit", "-q", "-m", "stop tracking it");
			git("add", ".relay/blueprint.yaml");
			const shown = capture();
			expect(await run([], shown)).toBe(0);
			expect(shown.out[1]).toBe("  not committed on main");
		});

		it("commits nothing when told no, or when nobody can answer and --yes was not given", async () => {
			writeBlueprintFile("test: make test\n");
			const before = git("rev-parse", "HEAD");

			const declined = capture(false);
			expect(await run(["commit"], declined)).toBe(0);
			expect(declined.out.at(-1)).toBe("Not committed.");

			const unanswered = capture(undefined);
			expect(await run(["commit"], unanswered)).toBe(1);
			expect(unanswered.err).toEqual([
				"Not committed: nobody here can answer, so pass --yes to commit without asking.",
			]);

			expect(git("rev-parse", "HEAD")).toBe(before);
			expect(git("status", "--porcelain", "--", ".relay")).toBe("?? .relay/");
		});
	});

	describe("the offer at the end of setup", () => {
		it("is made once: an answer is kept, and neither answer is asked for again", async () => {
			await prepareBlueprint({ identity: await resolveRepoIdentity(repo), queueDir, baseBranch: "main" });
			const questions: string[] = [];
			const lines: string[] = [];
			const offer = (reply: boolean | undefined) =>
				offerBlueprintCommit({
					repoPath: repo,
					queueDir,
					ask: async (question) => {
						questions.push(question);
						return reply;
					},
					log: (line) => lines.push(line),
				});

			// Nobody answered: nothing is kept, so it may be asked again.
			expect(await offer(undefined)).toBeUndefined();
			expect(lines.at(-1)).toBe(
				".relay/blueprint.yaml is not committed; `relay blueprint commit` commits it whenever you like",
			);
			expect((await readSetupRecord(queueDir))?.commitOffer).toBeUndefined();

			const answer = await offer(true);
			expect(answer).toMatchObject({ answer: "yes" });
			expect(git("log", "-1", "--format=%s")).toBe("Add .relay/blueprint.yaml");
			expect(lines.at(-1)).toBe(
				`committed .relay/blueprint.yaml on main as ${git("rev-parse", "HEAD").slice(0, 10)}; nothing was pushed`,
			);
			expect((await readSetupRecord(queueDir))?.commitOffer).toMatchObject({
				answer: "yes",
				commit: git("rev-parse", "HEAD"),
			});

			// Even with a change to commit, an answered offer is not made again.
			writeFileSync(blueprintFile(), `${readFileSync(blueprintFile(), "utf8")}# changed\n`);
			expect(await offer(true)).toBeUndefined();
			expect(questions).toHaveLength(2);
			expect(questions[0]).toBe(
				"Save the test setup to .relay/blueprint.yaml on main so your team and CI use it too? Commits only that file, pushes nothing.   y yes · n no",
			);
		});

		it("keeps a no, and is not made without a record of setup to keep the answer in", async () => {
			writeBlueprintFile("test: make test\n");
			const asked: string[] = [];
			const offer = () =>
				offerBlueprintCommit({
					repoPath: repo,
					queueDir,
					ask: async (question) => {
						asked.push(question);
						return false;
					},
					log: () => undefined,
				});

			expect(await offer()).toBeUndefined();
			expect(asked).toEqual([]);

			await writeSetupRecord(queueDir, {
				updatedAt: new Date().toISOString(),
				verified: [],
				notYetVerified: [],
				unverified: [],
				steps: [],
			});
			expect(await offer()).toMatchObject({ answer: "no" });
			expect(await offer()).toBeUndefined();
			expect(asked).toHaveLength(1);
			expect((await readSetupRecord(queueDir))?.commitOffer).toMatchObject({ answer: "no" });
			expect(existsSync(blueprintFile())).toBe(true);
			expect(git("status", "--porcelain", "--", ".relay")).toBe("?? .relay/");
		});
	});
});
