import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	gateCommands,
	parseBlueprint,
	type RepoIdentity,
	readSetupRecord,
	recordBranchPass,
	updateSetupRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noGatesMessage } from "../src/cli/queue-command.js";
import { prepareBlueprint, type SetupProgress, trySetupCommands } from "../src/core/queue/control.js";

describe("prepareBlueprint with a blueprint a newer relay wrote (D-64)", () => {
	let repo: string;

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "queue-prepare-blueprint-"));
	});

	afterEach(() => {
		rmSync(repo, { recursive: true, force: true });
	});

	it("loads it, logs the warning once for the queue log, hands it back, and leaves the file as it was", async () => {
		const text = "version: 2\ntest: npm test\nnotifications:\n  channel: builds\n";
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), text);
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity: { owner: "local", name: "newer", path: repo },
			queueDir: join(repo, "queue"),
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		const warning =
			'.relay/blueprint.yaml is version 2, and this relay reads version 1: it loaded the fields it knows and ignored the unknown field "notifications". Update relay to read the file as it was written.';
		expect(prepared.blueprint.test).toEqual(["npm test"]);
		expect(prepared.written).toBeUndefined();
		expect(prepared.warnings).toEqual([warning]);
		// The queue log's warning loop: the queue run and the panel's add-repository job both log through here.
		expect(lines).toEqual([warning]);
		expect(readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8")).toBe(text);
	});

	it("logs a warning for each file it reads, and none for a blueprint this version knows whole", async () => {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test: npm test\n");
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity: { owner: "local", name: "known", path: repo },
			queueDir: join(repo, "queue"),
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		expect(prepared.warnings).toEqual([]);
		expect(lines).toEqual([]);
	});
});

/** A repository whose Makefile has an install, a test and a build that pass, and a lint that fails on main. */
function makeRepo(root: string, targets: Record<string, string>): string {
	const repo = join(root, "shop");
	mkdirSync(repo, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	const makefile = Object.entries(targets).flatMap(([target, recipe]) => [`${target}:`, `\t${recipe}`, ""]);
	writeFileSync(join(repo, "Makefile"), makefile.join("\n"));
	git("add", "Makefile");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return repo;
}

const MAKEFILE = {
	install: "true",
	test: "true",
	lint: "@echo lint is broken on main; false",
	"lint-fixed": "true",
	build: "true",
};

/** The timed result lines of a log: `✓ …`, `✗ …` and `· …`, without their times, which vary. */
function results(lines: readonly string[]): string[] {
	return lines.filter((line) => /^[✓✗·] /u.test(line)).map((line) => line.replace(/ {3}\d+(\.\d)? s$/u, ""));
}

describe("setting a repository up (REPO-03)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let identity: RepoIdentity;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-setup-")));
		repo = makeRepo(root, MAKEFILE);
		queueDir = join(root, "queue");
		identity = { owner: "local", name: "shop", path: repo };
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("says which repository, its base and a clean tree first, then one timed line per command, then the save", async () => {
		const lines: string[] = [];
		const progress: SetupProgress[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log: (line) => lines.push(line),
			onProgress: (event) => progress.push(event),
		});

		expect(lines.slice(0, 2)).toEqual([
			`repository: ${repo} (main, clean)`,
			"tasks work on branches named relay/<task>, never on main",
		]);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✓ test         make test   ok",
			"✗ lint         make lint   exit 2",
			"✓ build        make build   ok",
		]);
		const path = join(repo, ".relay", "blueprint.yaml");
		expect(lines).toContain(
			`saved ${path}, not committed: initialize \`make install\`; test \`make test\`; build \`make build\``,
		);
		expect(lines.find((line) => line.startsWith("left out of lint: `make lint` exited 2"))).toBeDefined();
		expect(lines.find((line) => line.startsWith("to retry a command that was left out, put it, fixed,"))).toContain(
			"run `relay queue run` again",
		);
		// The panel is told the same things, in the same words, as they happen.
		expect(progress.map((event) => event.type)).toEqual([
			"repository",
			"detected",
			"running",
			"step",
			"running",
			"step",
			"running",
			"step",
			"running",
			"step",
			"saved",
		]);
		const stepLines = progress.flatMap((event) => (event.type === "step" ? [event.line] : []));
		expect(stepLines).toEqual(lines.filter((line) => /^[✓✗] /u.test(line)));
		expect(prepared.written).toBe(path);
		expect(gateCommands(prepared.blueprint)).toEqual(["make test", "make build"]);
		// D-64: the file says which schema it is written in, so a newer relay's changes can be told apart.
		expect(readFileSync(path, "utf8")).toContain("\nversion: 1\ninitialize:\n");
		expect(prepared.blueprint.version).toBe(1);

		const record = await readSetupRecord(queueDir);
		expect(record).toMatchObject({
			base: "main",
			workingTree: { clean: true, changes: 0 },
			commit: execFileSync("git", ["rev-parse", "main"], { cwd: repo, encoding: "utf8" }).trim(),
			notYetVerified: [],
		});
		expect(record?.verified.map((entry) => `${entry.field} ${entry.command} ${entry.how}`)).toEqual([
			"initialize make install passed",
			"test make test passed",
			"build make build passed",
		]);
		expect(record?.unverified).toEqual([
			expect.objectContaining({ field: "lint", command: "make lint", reason: "exit 2" }),
		]);
	});

	it("records a working tree with uncommitted changes, and says they are not part of setup or any task", async () => {
		writeFileSync(join(repo, "notes.txt"), "mine\n");
		const lines: string[] = [];

		await prepareBlueprint({ identity, queueDir, baseBranch: "main", log: (line) => lines.push(line) });

		expect(lines.slice(0, 3)).toEqual([
			`repository: ${repo} (main, 1 uncommitted change)`,
			"tasks work on branches named relay/<task>, never on main",
			"setup and every task start from the last commit on main, so the uncommitted change here is not part of them",
		]);
		expect((await readSetupRecord(queueDir))?.workingTree).toEqual({ clean: false, changes: 1 });
	});

	it("puts build off past the guard, never runs it as a gate, and tries it first on the next run", async () => {
		const built = join(root, "built");
		writeFileSync(
			join(repo, "Makefile"),
			readFileSync(join(repo, "Makefile"), "utf8").replace("build:\n\ttrue", `build:\n\ttouch ${built}`),
		);
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-am", "build leaves a mark"], { cwd: repo });
		const lines: string[] = [];

		const first = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			guardMs: 0,
			log: (line) => lines.push(line),
		});

		expect(first.blueprint.build).toEqual([]);
		expect(gateCommands(first.blueprint)).toEqual(["make test"]);
		expect(first.notYetVerified).toEqual([expect.objectContaining({ field: "build", command: "make build" })]);
		expect(existsSync(built)).toBe(false);
		expect(results(lines)).toContain("· build        make build   not yet verified");
		expect(lines).toContain(
			"not yet verified: build `make build`, put off by the ten-minute guard, so it is not a check yet. The next `relay queue run` tries it once before any task and adds it to the file if it passes; the repository's page in `relay panel` can try it now",
		);
		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(parseBlueprint(text).build).toEqual([]);
		expect(text).toContain("# Not yet verified: build `make build`: put off because setup had taken");
		expect((await readSetupRecord(queueDir))?.notYetVerified).toEqual([
			expect.objectContaining({ field: "build", command: "make build" }),
		]);

		const next: string[] = [];
		const second = await prepareBlueprint({ identity, queueDir, baseBranch: "main", log: (line) => next.push(line) });

		expect(next[0]).toBe(
			"1 command is new, changed or put off since setup (build `make build`): trying it once on main before any task, since only a command that passes is a check",
		);
		expect(results(next)).toEqual(["✓ initialize   make install   ok", "✓ build        make build   ok"]);
		expect(existsSync(built)).toBe(true);
		expect(second.blueprint.build).toEqual(["make build"]);
		expect(second.notYetVerified).toEqual([]);
		const saved = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(parseBlueprint(saved).build).toEqual(["make build"]);
		expect(saved).not.toContain("# Not yet verified");
		expect((await readSetupRecord(queueDir))?.notYetVerified).toEqual([]);
	});

	it("keeps a put-off command that fails out of the gates for good, and says so in the file", async () => {
		writeFileSync(
			join(repo, "Makefile"),
			readFileSync(join(repo, "Makefile"), "utf8").replace("build:\n\ttrue", "build:\n\tfalse"),
		);
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-am", "build is broken"], { cwd: repo });
		await prepareBlueprint({ identity, queueDir, baseBranch: "main", guardMs: 0 });
		const lines: string[] = [];

		const second = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		expect(results(lines)).toEqual(["✓ initialize   make install   ok", "✗ build        make build   exit 2"]);
		expect(second.blueprint.build).toEqual([]);
		expect(gateCommands(second.blueprint)).toEqual(["make test"]);
		expect(lines).toContain(
			"left out of build: `make build`, which did not pass on main. To try it again, put it, fixed, under build in .relay/blueprint.yaml and run `relay queue run` again",
		);
		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(text).toContain("# Left out of build: `make build` did not pass in a clean checkout of main (exit 2).");
		expect(text).not.toContain("# Not yet verified");

		// Nothing tries it again on its own: the third run starts at once.
		const third: string[] = [];
		const again = await prepareBlueprint({ identity, queueDir, baseBranch: "main", log: (line) => third.push(line) });
		expect(third).toEqual([]);
		expect(again.blueprint.build).toEqual([]);
	});

	it("leaves a queue whose only gates are not yet verified with none, and says what would verify them", async () => {
		const broken = makeRepo(join(root, "broken"), {
			install: "true",
			test: "false",
			lint: "false",
			build: "true",
		});

		const prepared = await prepareBlueprint({
			identity: { owner: "local", name: "broken", path: broken },
			queueDir: join(root, "broken-queue"),
			baseBranch: "main",
			guardMs: 0,
		});

		expect(gateCommands(prepared.blueprint)).toEqual([]);
		expect(prepared.notYetVerified.map((entry) => entry.command)).toEqual(["make build"]);
		expect(noGatesMessage(prepared)).toBe(
			".relay/blueprint.yaml has no test, lint or build command verified on this machine yet, so no task could be verified. Not yet verified: build `make build`. Fix what failed in the file and run `relay queue run` again; each is tried once on the base branch first.",
		);
		expect(noGatesMessage({ notYetVerified: [] })).toBe(
			".relay/blueprint.yaml has no test, lint or build command, so no task could be verified. Add one and run again.",
		);
	});

	it("tries a command changed in the file before it is a gate, and keeps it out while it fails", async () => {
		await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
		const path = join(repo, ".relay", "blueprint.yaml");
		writeFileSync(path, readFileSync(path, "utf8").replace("  - make test", "  - make lint"));
		const lines: string[] = [];

		const failing = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		expect(results(lines)).toEqual(["✓ initialize   make install   ok", "✗ test         make lint   exit 2"]);
		expect(failing.blueprint.test).toEqual([]);
		expect(gateCommands(failing.blueprint)).toEqual(["make build"]);
		expect(failing.notYetVerified).toEqual([
			{ field: "test", command: "make lint", reason: "failed when tried: exit 2" },
		]);
		expect(lines).toContain(
			"not a check until it passes: test `make lint`. Fix it in .relay/blueprint.yaml and run `relay queue run` again, which tries it first",
		);

		writeFileSync(path, readFileSync(path, "utf8").replace("  - make lint", "  - make lint-fixed"));
		const fixed = await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
		expect(fixed.blueprint.test).toEqual(["make lint-fixed"]);
		expect(fixed.notYetVerified).toEqual([]);
	});

	it("trusts nothing when the record is there but unreadable, so a command that failed here cannot become a gate", async () => {
		await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
		const path = join(repo, ".relay", "blueprint.yaml");
		writeFileSync(path, readFileSync(path, "utf8").replace("  - make test", "  - make lint"));
		await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
		writeFileSync(join(queueDir, "setup.json"), "{ cut off mid-write");
		const lines: string[] = [];

		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log: (line) => lines.push(line),
		});

		expect(lines[0]).toBe(
			"setup.json beside the queue could not be read, so no command counts as verified on this machine until it passes again",
		);
		expect(results(lines)).toEqual([
			"✓ initialize   make install   ok",
			"✗ test         make lint   exit 2",
			"✓ build        make build   ok",
		]);
		expect(gateCommands(prepared.blueprint)).toEqual(["make build"]);
		expect((await readSetupRecord(queueDir))?.verified.map((entry) => entry.command)).toEqual([
			"make install",
			"make build",
		]);
	});
});

describe("a failing command a task fixed becomes a gate once the base passes it (REPO-06)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let identity: RepoIdentity;
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-promote-")));
		repo = makeRepo(root, MAKEFILE);
		queueDir = join(root, "queue");
		identity = { owner: "local", name: "shop", path: repo };
		// Setup: `make lint` fails on main, so it is left out of the file and is no gate.
		await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** What the run records once the task chosen to fix `make lint` is verified and the command passes on its branch. */
	async function passOnTheFixBranch(): Promise<string> {
		git("checkout", "-q", "-b", "relay/fix-lint");
		writeFileSync(
			join(repo, "Makefile"),
			readFileSync(join(repo, "Makefile"), "utf8").replace("@echo lint is broken on main; false", "true"),
		);
		git("commit", "-q", "-am", "Fix lint");
		const commit = git("rev-parse", "HEAD");
		git("checkout", "-q", "main");
		const pass = {
			task: "t0001",
			branch: "relay/fix-lint",
			commit,
			at: new Date().toISOString(),
			baseCommit: git("merge-base", "main", commit),
		};
		expect(
			await updateSetupRecord(queueDir, (record) =>
				recordBranchPass(record, { field: "lint", command: "make lint" }, pass),
			),
		).toBeDefined();
		return commit;
	}

	const prepare = async () => {
		const lines: string[] = [];
		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch: "main",
			log: (line) => lines.push(line),
		});
		return { lines, prepared };
	};

	it("keeps it out of the gates while the base fails it, and makes it a gate once the branch is merged", async () => {
		const fix = await passOnTheFixBranch();

		// A pass on the branch is not a pass on main: nothing is tried while main is where the branch left it.
		const unmoved = await prepare();
		expect(unmoved.lines).toEqual([]);
		expect(gateCommands(unmoved.prepared.blueprint)).toEqual(["make test", "make build"]);
		expect((await readSetupRecord(queueDir))?.verified.some((entry) => entry.command === "make lint")).toBe(false);

		// Main moves without the fix: tried once, still failing, still no gate.
		writeFileSync(join(repo, "notes.txt"), "unrelated\n");
		git("add", "notes.txt");
		git("commit", "-q", "-m", "Unrelated");
		const moved = await prepare();
		expect(moved.lines[0]).toBe(
			"lint `make lint` passed on relay/fix-lint: trying it once on main before any task, since it becomes a check once it passes there",
		);
		expect(results(moved.lines)).toEqual(["✓ initialize   make install   ok", "✗ lint         make lint   exit 2"]);
		expect(moved.lines).toContain(
			"lint `make lint` still fails on main, so it is not a check yet: it passes on relay/fix-lint, and becomes a check once that branch is merged",
		);
		expect(gateCommands(moved.prepared.blueprint)).toEqual(["make test", "make build"]);
		const waiting = (await readSetupRecord(queueDir))?.unverified.find((entry) => entry.command === "make lint");
		expect(waiting?.passedOn).toMatchObject({
			branch: "relay/fix-lint",
			commit: fix,
			baseCommit: git("rev-parse", "main"),
		});
		// Not again on the same main.
		expect((await prepare()).lines).toEqual([]);

		// The branch is merged: tried once more, it passes on main, and from now on it is a gate.
		git("merge", "-q", "--no-ff", "-m", "Merge relay/fix-lint", "relay/fix-lint");
		const merged = await prepare();
		expect(results(merged.lines)).toEqual(["✓ initialize   make install   ok", "✓ lint         make lint   ok"]);
		expect(merged.lines).toContain(
			"lint `make lint` passes on main now, so it is a check from this run on (it had passed on relay/fix-lint)",
		);
		expect(gateCommands(merged.prepared.blueprint)).toEqual(["make test", "make lint", "make build"]);
		const text = readFileSync(join(repo, ".relay", "blueprint.yaml"), "utf8");
		expect(parseBlueprint(text).lint).toEqual(["make lint"]);
		expect(text).not.toContain("# Left out of lint");
		const record = await readSetupRecord(queueDir);
		expect(record?.verified.some((entry) => entry.field === "lint" && entry.command === "make lint")).toBe(true);
		expect(record?.unverified).toEqual([]);
		// And it is a gate like any other: nothing waits to be tried.
		expect((await prepare()).lines).toEqual([]);
	});
});

describe("trying one setup command again (REPO-03)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let identity: RepoIdentity;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "queue-retry-")));
		repo = makeRepo(root, MAKEFILE);
		queueDir = join(root, "queue");
		identity = { owner: "local", name: "shop", path: repo };
		await prepareBlueprint({ identity, queueDir, baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("puts an edited command that passes in place of the one left out, and says what it saved", async () => {
		const lines: string[] = [];

		const tried = await trySetupCommands({
			identity,
			queueDir,
			baseBranch: "main",
			commands: [{ field: "lint", command: "make lint-fixed", previous: "make lint" }],
			log: (line) => lines.push(line),
		});

		expect(results(lines)).toEqual(["✓ initialize   make install   ok", "✓ lint         make lint-fixed   ok"]);
		expect(tried.steps.map((step) => `${step.field} ${step.command} ${step.outcome}`)).toEqual([
			"lint make lint-fixed passed",
		]);
		expect(tried.blueprint.lint).toEqual(["make lint-fixed"]);
		const path = join(repo, ".relay", "blueprint.yaml");
		const text = readFileSync(path, "utf8");
		expect(parseBlueprint(text).lint).toEqual(["make lint-fixed"]);
		expect(text).not.toContain("# Left out of lint");
		expect(lines).toContain(
			`saved ${path}, not committed: initialize \`make install\`; test \`make test\`; lint \`make lint-fixed\`; build \`make build\``,
		);
		const record = await readSetupRecord(queueDir);
		expect(record?.verified.some((entry) => entry.field === "lint" && entry.command === "make lint-fixed")).toBe(
			true,
		);
		// The edited command's line stands in place of the one it replaced, as it does on the setup screen.
		expect(record?.steps.filter((step) => step.field === "lint").map((step) => step.command)).toEqual([
			"make lint-fixed",
		]);
		expect(record?.unverified).toEqual([]);
	});

	it("leaves the file as it was when the command fails again, and says how to try it from the terminal", async () => {
		const path = join(repo, ".relay", "blueprint.yaml");
		const before = readFileSync(path, "utf8");
		const lines: string[] = [];

		const tried = await trySetupCommands({
			identity,
			queueDir,
			baseBranch: "main",
			commands: [{ field: "lint", command: "make lint" }],
			log: (line) => lines.push(line),
		});

		expect(tried.steps[0]).toMatchObject({ outcome: "failed", exitCode: 2 });
		expect(tried.steps[0]?.output).toContain("lint is broken on main");
		expect(tried.blueprint.lint).toEqual([]);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(lines.at(-1)).toBe(
			"left out of lint: `make lint`, which did not pass on main. To try it again, put it, fixed, under lint in .relay/blueprint.yaml and run `relay queue run` again",
		);
	});
});
