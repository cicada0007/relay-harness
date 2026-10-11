import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	addTestGate,
	BLUEPRINT_VERSION,
	type Blueprint,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	defaultInstallCommand,
	gateCommands,
	loadBlueprint,
	loadBlueprintWithWarnings,
	noteBlueprintCommandLeftOut,
	PACKAGE_MANAGERS,
	parseBlueprint,
	parseBlueprintWithWarnings,
	renderBlueprint,
	setBlueprintCommand,
	writeBlueprint,
} from "../src/blueprint.js";
import { scratch } from "./helpers.js";

const DEFAULT_SCOPE = { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] };

describe("parseBlueprint", () => {
	it("reads every field, taking a command as a string or a list", () => {
		const blueprint = parseBlueprint(
			[
				"runtime: node 22",
				"initialize: npm ci",
				"maintenance: []",
				"test:",
				"  - npm test",
				"lint: npm run lint",
				"build: [npm run build]",
				"services: []",
				"secrets: [DATABASE_URL]",
				"working_directory: app",
			].join("\n"),
		);

		expect(blueprint).toEqual({
			runtime: "node 22",
			initialize: ["npm ci"],
			maintenance: [],
			test: ["npm test"],
			lint: ["npm run lint"],
			build: ["npm run build"],
			browserTests: [],
			services: [],
			secrets: ["DATABASE_URL"],
			workingDirectory: "app",
			scope: DEFAULT_SCOPE,
			junit: {},
		});
	});

	it("uses the default scope, and keeps a default for whichever half is not given", () => {
		expect(parseBlueprint("test: make test").scope).toEqual(DEFAULT_SCOPE);
		expect(parseBlueprint('scope:\n  allow: ["src/**"]').scope).toEqual({
			allow: ["src/**"],
			deny: [...DEFAULT_SCOPE_DENY],
		});
		expect(DEFAULT_SCOPE_DENY).toEqual([
			".git/**",
			".relay/blueprint.yaml",
			"**/.env",
			"**/.env.*",
			"**/*.pem",
			"**/*.key",
		]);
	});

	it("treats an empty file as a blueprint with nothing in it", () => {
		expect(parseBlueprint("")).toEqual({
			initialize: [],
			maintenance: [],
			test: [],
			lint: [],
			build: [],
			browserTests: [],
			services: [],
			secrets: [],
			scope: DEFAULT_SCOPE,
			junit: {},
		});
	});

	it("names every problem with a known field at once", () => {
		const parse = () => parseBlueprint("working_directory: ../elsewhere\nlint: 3\n");

		expect(parse).toThrow('"working_directory" must be a path inside the repository');
		expect(parse).toThrow('"lint" must be a string or a list of strings');
		expect(() => parseBlueprint("- a\n- b\n")).toThrow("must be a mapping");
		expect(() => parseBlueprint("test: [")).toThrow("is not valid YAML");
	});
});

describe("the version, package_manager and browser_tests fields (D-64)", () => {
	it("reads all three, checked as strictly as the fields before them", () => {
		const blueprint = parseBlueprint(
			[
				"version: 1",
				"package_manager: pnpm",
				"initialize: pnpm install --frozen-lockfile",
				"test: pnpm test",
				"browser_tests:",
				"  - pnpm run e2e",
				"  - pnpm exec cypress run",
			].join("\n"),
		);

		expect(blueprint).toMatchObject({
			version: 1,
			packageManager: "pnpm",
			initialize: ["pnpm install --frozen-lockfile"],
			browserTests: ["pnpm run e2e", "pnpm exec cypress run"],
		});
		expect(blueprint.initializeFromPackageManager).toBeUndefined();
		// One command may be written without a list, as every command field may.
		expect(parseBlueprint("browser_tests: npx playwright test\n").browserTests).toEqual(["npx playwright test"]);
		expect(parseBlueprint("package_manager: Bundler\n").packageManager).toBe("bundler");
		expect(parseBlueprintWithWarnings("version: 1\npackage_manager: go\n").warnings).toEqual([]);

		expect(() => parseBlueprint("version: one\n")).toThrow('"version" must be a whole number, 1 or more');
		expect(() => parseBlueprint("version: 1.5\n")).toThrow('"version" must be a whole number, 1 or more');
		expect(() => parseBlueprint("version: 0\n")).toThrow('"version" must be a whole number, 1 or more');
		expect(() => parseBlueprint("package_manager: [npm]\n")).toThrow('"package_manager" must be a string');
		expect(() => parseBlueprint("browser_tests:\n  command: npx playwright test\n")).toThrow(
			'"browser_tests" must be a string or a list of strings',
		);
	});

	it("never makes a browser test a gate: only a command under test is one", () => {
		const blueprint = parseBlueprint("test: npm test\nbrowser_tests: [npm run e2e]\n");

		expect(gateCommands(blueprint)).toEqual(["npm test"]);
	});

	it("loads a file with a newer version, with one warning that names the version, and never refuses it for that", () => {
		const parsed = parseBlueprintWithWarnings("version: 3\ntest: npm test\n", "blueprint.yaml");

		expect(parsed.blueprint).toMatchObject({ version: 3, test: ["npm test"] });
		expect(parsed.warnings).toEqual([
			"blueprint.yaml is version 3, and this relay reads version 1: it loaded the fields it knows. Update relay to read the file as it was written.",
		]);
		expect(parseBlueprintWithWarnings(`version: ${BLUEPRINT_VERSION}\ntest: npm test\n`).warnings).toEqual([]);
	});

	it("passes over a package manager it does not know, since a newer relay may know it, and names it", () => {
		const parsed = parseBlueprintWithWarnings("package_manager: composer\ntest: vendor/bin/phpunit\n", "b.yaml");

		expect(parsed.blueprint.packageManager).toBeUndefined();
		expect(parsed.blueprint.initialize).toEqual([]);
		expect(parsed.warnings).toHaveLength(1);
		expect(parsed.warnings[0]).toMatch(
			/^b\.yaml: ignored "package_manager: composer", a package manager this relay/u,
		);
		expect(parsed.warnings[0]).toContain(PACKAGE_MANAGERS.join(", "));
	});

	it("falls back to the package manager's install only when the file has no initialize field at all", () => {
		const fallback = parseBlueprint("package_manager: uv\ntest: uv run pytest\n");
		expect(fallback.initialize).toEqual(["uv sync"]);
		expect(fallback.initializeFromPackageManager).toBe(true);
		expect(defaultInstallCommand("pnpm")).toBe("pnpm install");

		// `initialize: []` says there is nothing to install, and pip has no install of its own to fall back to.
		expect(parseBlueprint("package_manager: uv\ninitialize: []\n").initialize).toEqual([]);
		expect(parseBlueprint("package_manager: pip\ntest: pytest\n").initialize).toEqual([]);
	});

	it("still refuses a misspelling of any of them, and still passes over `verified`, which lives beside the queue", () => {
		expect(() => parseBlueprint("verison: 1\n")).toThrow('a misspelling of "version"');
		expect(() => parseBlueprint("packageManager: npm\n")).toThrow('a misspelling of "package_manager"');
		expect(() => parseBlueprint("browser_test: [npm run e2e]\n")).toThrow('a misspelling of "browser_tests"');
		expect(parseBlueprintWithWarnings("test: npm test\nverified: { at: 2026-09-18 }\n").warnings).toEqual([
			'.relay/blueprint.yaml: ignored the unknown field "verified". A newer relay may have written it; if not, check its spelling.',
		]);
	});
});

describe("a field this version does not know (D-64)", () => {
	const known = [
		"test: npm test",
		"lint: npm run lint",
		"scope:",
		'  allow: ["src/**"]',
		"junit:",
		"  npm test: .relay/junit/test.xml",
	];
	const newer = [
		"notifications:",
		"  channel: builds",
		"owners: [platform-team]",
		"test: npm test",
		"lint: npm run lint",
		"scope:",
		'  allow: ["src/**"]',
		"  owner: platform-team",
		"junit:",
		"  npm test: .relay/junit/test.xml",
	];

	it("is passed over, and one warning names every field passed over", () => {
		const parsed = parseBlueprintWithWarnings(newer.join("\n"));

		expect(parsed.blueprint).toEqual(parseBlueprint(known.join("\n")));
		expect(parsed.warnings).toEqual([
			'.relay/blueprint.yaml: ignored the unknown fields "notifications", "owners", "scope.owner". A newer relay may have written them; if not, check their spelling.',
		]);
		expect(parseBlueprint(newer.join("\n"))).toEqual(parsed.blueprint);
	});

	it("names the version and the fields passed over in the same warning when the file is newer", () => {
		const parsed = parseBlueprintWithWarnings(["version: 2", ...newer, "package_manager: gradle"].join("\n"));

		expect(parsed.blueprint).toEqual({ ...parseBlueprint(known.join("\n")), version: 2 });
		expect(parsed.warnings).toEqual([
			'.relay/blueprint.yaml is version 2, and this relay reads version 1: it loaded the fields it knows and ignored the unknown fields "notifications", "owners", "scope.owner". Update relay to read the file as it was written. ' +
				`It also ignored "package_manager: gradle", a package manager this relay does not know; it knows ${PACKAGE_MANAGERS.join(", ")}.`,
		]);
	});

	it("REFUSES a misspelling of a known field, because passing it over would drop a gate without a word", () => {
		/* `tests:` beside a real `lint:` used to stop the run. Passed over, the queue would verify every task on lint
		   alone, and the only sign would be one warning line in an unattended log. */
		expect(() => parseBlueprintWithWarnings("tests: npm test\nlint: npm run lint\n", "blueprint.yaml")).toThrow(
			/^blueprint\.yaml: "tests" is not a field, and looks like a misspelling of "test"\.$/u,
		);
		expect(() => parseBlueprint("Test: npm test\n")).toThrow('a misspelling of "test"');
		expect(() => parseBlueprint("lnit: npm run lint\n")).toThrow('a misspelling of "lint"');
		expect(() => parseBlueprint("workingDirectory: app\n")).toThrow('a misspelling of "working_directory"');
		expect(() => parseBlueprint("test: npm test\nscope:\n  alow: [src]\n")).toThrow('a misspelling of "scope.allow"');
		expect(parseBlueprintWithWarnings(known.join("\n")).warnings).toEqual([]);
		expect(parseBlueprintWithWarnings("").warnings).toEqual([]);
	});

	it("passes over a field that resembles none it knows, and never takes a newer relay's field for a misspelling", () => {
		const unknown = parseBlueprintWithWarnings("test: npm test\nnotifications: slack\n", "blueprint.yaml");

		expect(unknown.blueprint.test).toEqual(["npm test"]);
		expect(unknown.warnings).toEqual([
			'blueprint.yaml: ignored the unknown field "notifications". A newer relay may have written it; if not, check its spelling.',
		]);
		// A newer version, and the spec's `verified`, load with the warning, never as an error.
		for (const field of ["version: 2", "verified: yes"]) {
			expect(parseBlueprintWithWarnings(`test: npm test\n${field}\n`).warnings).toHaveLength(1);
		}
	});

	it("does not loosen a known field: the wrong type fails with the same message as before", () => {
		expect(() => parseBlueprint("version: 2\ntest: 3\n")).toThrow(
			/^\.relay\/blueprint\.yaml: "test" must be a string or a list of strings\.$/u,
		);
		expect(() => parseBlueprint("version: 2\nruntime: [node]\n")).toThrow(
			/^\.relay\/blueprint\.yaml: "runtime" must be a string\.$/u,
		);
		expect(() => parseBlueprint("version: 2\nscope: [src]\n")).toThrow(
			/^\.relay\/blueprint\.yaml: "scope" must be a mapping with "allow" and "deny" lists\.$/u,
		);
		expect(() => parseBlueprint("scope:\n  allow: 3\n  owner: platform-team\n")).toThrow(
			/^\.relay\/blueprint\.yaml: "scope\.allow" must be a string or a list of strings\.$/u,
		);
		// A "junit" key is a gate command, not a field, so one that is not a gate is still refused.
		expect(() => parseBlueprint("version: 2\ntest: npm test\njunit:\n  npm run e2e: out.xml\n")).toThrow(
			"`npm run e2e`, which is not a test, lint or build command",
		);
	});

	it("is passed over when the file is loaded from the repository", async () => {
		const dir = scratch("blueprint-newer-");
		try {
			mkdirSync(join(dir, ".relay"), { recursive: true });
			writeFileSync(join(dir, ".relay", "blueprint.yaml"), newer.join("\n"));

			const loaded = await loadBlueprintWithWarnings(dir);

			expect(loaded?.blueprint.test).toEqual(["npm test"]);
			expect(loaded?.warnings).toHaveLength(1);
			expect(await loadBlueprint(dir)).toEqual(loaded?.blueprint);
			expect(await loadBlueprintWithWarnings(join(dir, "elsewhere"))).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the runner field (D-69)", () => {
	it("reads an ssh runner, its workdir and timeout, and a command runner", () => {
		const ssh = parseBlueprintWithWarnings(
			"test: npm test\nrunner:\n  ssh: devbox\n  workdir: ~/relay-checks\n  timeout: 30m\n",
		);
		const command = parseBlueprintWithWarnings("test: npm test\nrunner:\n  command: modal run ci/relay_checks.py\n");

		expect(ssh.blueprint.runner).toEqual({
			kind: "ssh",
			host: "devbox",
			workdir: "~/relay-checks",
			timeoutMs: 1_800_000,
		});
		expect(ssh.warnings).toEqual([]);
		expect(command.blueprint.runner).toEqual({ kind: "command", command: "modal run ci/relay_checks.py" });
		expect(command.warnings).toEqual([]);
		expect(parseBlueprint("runner: {ssh: dev@10.0.0.4, timeout: 90s}\n").runner).toEqual({
			kind: "ssh",
			host: "dev@10.0.0.4",
			timeoutMs: 90_000,
		});
		expect(parseBlueprint("test: npm test\n").runner).toBeUndefined();
	});

	it("reads a GitHub Actions runner by its workflow file, with or without the folder (D-70)", () => {
		const parsed = parseBlueprintWithWarnings("runner:\n  github_actions: relay-checks.yml\n  timeout: 45m\n");
		expect(parsed.blueprint.runner).toEqual({
			kind: "github_actions",
			workflow: "relay-checks.yml",
			timeoutMs: 2_700_000,
		});
		expect(parsed.warnings).toEqual([]);
		expect(parseBlueprint("runner: {github_actions: .github/workflows/ci.yaml}\n").runner).toEqual({
			kind: "github_actions",
			workflow: "ci.yaml",
		});
	});

	it("NEVER STOPS A RUN: a block it cannot use is passed over with one warning, and the rest of the file loads", () => {
		const cases: [string, string][] = [
			["runner: devbox", '"runner" must be a mapping with one of "ssh", "command" or "github_actions"'],
			["runner: {}", '"runner" needs one of "ssh", "command" or "github_actions"'],
			["runner: {ssh: devbox, command: make check}", '"runner" names "ssh" and "command", and takes exactly one'],
			["runner: {ssh: -oProxyCommand=evil}", '"runner.ssh" must be one host as ssh takes it'],
			["runner: {ssh: two hosts}", '"runner.ssh" must be one host as ssh takes it'],
			["runner: {ssh: [devbox]}", '"runner.ssh" must be one host as ssh takes it'],
			["runner: {command: ''}", '"runner.command" must be the command that runs the checks'],
			["runner:\n  github_actions:", '"runner.github_actions" must name a workflow file in .github/workflows/'],
			["runner: {github_actions: {workflow: ci.yml}}", '"runner.github_actions" must name a workflow file'],
			["runner: {github_actions: ../evil.yml}", '"runner.github_actions" must name a workflow file'],
			["runner: {github_actions: ci.sh}", '"runner.github_actions" must name a workflow file'],
		];
		for (const [block, warning] of cases) {
			const parsed = parseBlueprintWithWarnings(`test: npm test\n${block}\n`, "blueprint.yaml");
			expect(parsed.blueprint.test, block).toEqual(["npm test"]);
			expect(parsed.blueprint.runner, block).toBeUndefined();
			expect(parsed.warnings, block).toHaveLength(1);
			expect(parsed.warnings[0], block).toContain(`blueprint.yaml: ${warning}`);
			expect(parsed.warnings[0], block).toMatch(/, so the checks run as if there were no runner\.$/u);
		}
	});

	it("names its unknown keys with the file's other passed-over fields, and a value it can do without", () => {
		const parsed = parseBlueprintWithWarnings(
			"test: npm test\nrunner:\n  command: make check\n  shell: bash\n  workdir: /srv\n  timeout: soon\n",
			"blueprint.yaml",
		);

		expect(parsed.blueprint.runner).toEqual({ kind: "command", command: "make check" });
		expect(parsed.warnings).toEqual([
			'blueprint.yaml: ignored the unknown field "runner.shell". A newer relay may have written it; if not, check its spelling.',
			'blueprint.yaml: "runner.timeout" must be a duration such as 90s, 30m or 2h, and the usual check timeout applies; "runner.workdir" is for "ssh" only, and is ignored.',
		]);
		// A misspelt runner is passed over, not refused: the checks still run, on this machine.
		const misspelt = parseBlueprintWithWarnings("test: npm test\nrunner:\n  shh: devbox\n", "blueprint.yaml");
		expect(misspelt.blueprint.runner).toBeUndefined();
		expect(misspelt.warnings).toHaveLength(2);
	});

	it("is read from the main checkout's file, as every other field is", async () => {
		const dir = scratch("blueprint-runner-");
		try {
			mkdirSync(join(dir, ".relay"), { recursive: true });
			writeFileSync(join(dir, ".relay", "blueprint.yaml"), "test: npm test\nrunner:\n  ssh: devbox\n");
			expect((await loadBlueprint(dir))?.runner).toEqual({ kind: "ssh", host: "devbox" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the gates", () => {
	it("run test, then lint, then build", () => {
		const blueprint = parseBlueprint("build: make build\nlint: [make lint, make typecheck]\ntest: make test\n");

		expect(gateCommands(blueprint)).toEqual(["make test", "make lint", "make typecheck", "make build"]);
	});
});

describe("the file relay writes", () => {
	let dir: string;

	beforeEach(() => {
		dir = scratch("blueprint-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	const blueprint: Blueprint = {
		version: 1,
		initialize: ["make install"],
		maintenance: [],
		test: ["make test"],
		lint: [],
		build: ["make build"],
		browserTests: [],
		services: [],
		secrets: ["DATABASE_URL"],
		scope: DEFAULT_SCOPE,
		junit: {},
	};

	it("says where it came from and why a command was left out, and reads back as written", () => {
		const text = renderBlueprint(blueprint, {
			detectedOn: "2026-09-15",
			sources: ["Makefile"],
			omitted: [{ field: "lint", command: "make lint", reason: "exited 2 in a clean checkout of main." }],
		});

		expect(text.startsWith("# How relay prepares and verifies this repository.")).toBe(true);
		expect(text).toContain("# Detected on 2026-09-15 from Makefile.");
		expect(text).toContain("# Left out of lint: `make lint` exited 2 in a clean checkout of main.");
		expect(parseBlueprint(text)).toEqual(blueprint);
	});

	it("writes version 1, the package manager and the browser tests, and says browser tests were not run (D-64)", () => {
		const text = renderBlueprint(
			{ ...blueprint, packageManager: "npm", browserTests: ["npm run e2e"] },
			{ detectedOn: "2026-09-19", sources: ["Makefile"] },
		);

		expect(text).toContain(
			"# Detected on 2026-09-19 from Makefile. Each command below except browser_tests ran once and exited 0.",
		);
		expect(text).toContain(
			"# browser_tests are recorded, not run: a browser suite is a gate only when it is also listed under test.",
		);
		expect(text).toContain("\nversion: 1\npackage_manager: npm\ninitialize:\n");
		expect(text).toContain("\nbrowser_tests:\n  - npm run e2e\n");
		expect(parseBlueprint(text)).toEqual({ ...blueprint, packageManager: "npm", browserTests: ["npm run e2e"] });
		// Without browser tests there is no field for them, and no note.
		expect(renderBlueprint(blueprint)).not.toContain("browser_tests");
	});

	it("names a command the ten-minute guard put off, which is not in the file until it passes (REPO-03)", () => {
		const text = renderBlueprint(
			{ ...blueprint, build: [] },
			{
				detectedOn: "2026-09-18",
				deferred: [{ field: "build", command: "make build", reason: "put off because setup ran long" }],
			},
		);

		expect(text).toContain(
			"# Not yet verified: build `make build`: put off because setup ran long. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.",
		);
		expect(parseBlueprint(text).build).toEqual([]);
	});

	it("is found at .relay/blueprint.yaml, and is absent until written", async () => {
		expect(await loadBlueprint(dir)).toBeUndefined();

		const path = await writeBlueprint(dir, renderBlueprint(blueprint));

		expect(path.endsWith(".relay/blueprint.yaml")).toBe(true);
		expect(await loadBlueprint(dir)).toEqual(blueprint);
	});
});

describe("addTestGate (D-51)", () => {
	const text = [
		"# How relay prepares and verifies this repository.",
		"initialize:",
		"  - npm ci # dependencies",
		"maintenance: []",
		"test:",
		"  - npm test",
		"lint: npm run lint",
		"build: []",
		"services: []",
		"secrets: []",
		"junit:",
		"  npm test: .relay/junit/test.xml",
		"",
	].join("\n");

	it("adds the command after the other tests and names its JUnit file, keeping the rest of the file", () => {
		const updated = addTestGate(text, "npm run test:browser", ".relay/junit/browser.xml");

		expect(updated).toContain("# How relay prepares and verifies this repository.");
		expect(updated).toContain("  - npm ci # dependencies");
		const blueprint = parseBlueprint(updated);
		expect(blueprint.test).toEqual(["npm test", "npm run test:browser"]);
		expect(blueprint.junit).toEqual({
			"npm test": ".relay/junit/test.xml",
			"npm run test:browser": ".relay/junit/browser.xml",
		});
		expect(blueprint.lint).toEqual(["npm run lint"]);
	});

	it("turns a single test command into a list, and adds a junit map when there is none", () => {
		const updated = addTestGate(
			"test: npm test\nlint: []\nbuild: []\n",
			"npm run test:browser",
			".relay/junit/browser.xml",
		);

		expect(parseBlueprint(updated)).toMatchObject({
			test: ["npm test", "npm run test:browser"],
			junit: { "npm run test:browser": ".relay/junit/browser.xml" },
		});
	});

	it("leaves a blueprint that already runs the command as it was, and refuses one it cannot read", () => {
		const once = addTestGate(text, "npm run test:browser", ".relay/junit/browser.xml");

		expect(addTestGate(once, "npm run test:browser", ".relay/junit/browser.xml")).toBe(once);
		expect(() => addTestGate("test: [npm test]\nlint: 3\n", "x", "y")).toThrow('"lint" must be a string');
	});

	it("keeps the fields this version does not know, where they were (D-64)", () => {
		const newer = [
			"# written by a newer relay",
			"version: 2",
			"test:",
			"  - npm test",
			"notifications:",
			"  channel: builds # its own channel",
			"scope:",
			'  allow: ["**"]',
			"  owner: platform-team",
			"",
		].join("\n");

		const updated = addTestGate(newer, "npm run test:browser", ".relay/junit/browser.xml");

		expect(updated).toContain("# written by a newer relay\nversion: 2\n");
		expect(updated).toContain("notifications:\n  channel: builds # its own channel\n");
		expect(updated).toContain("  owner: platform-team\n");
		const parsed = parseBlueprintWithWarnings(updated);
		expect(parsed.blueprint.test).toEqual(["npm test", "npm run test:browser"]);
		expect(parsed.warnings).toEqual(parseBlueprintWithWarnings(newer).warnings);
		expect(parsed.warnings[0]).toContain("is version 2, and this relay reads version 1");
		expect(parsed.warnings[0]).toContain('"notifications", "scope.owner"');
	});
});

describe("setBlueprintCommand (REPO-03)", () => {
	const text = [
		"# How relay prepares and verifies this repository.",
		"# Detected on 2026-09-18 from Makefile. Each command below ran once and exited 0.",
		"# Left out of lint: `make lint` exited 2 in a clean checkout of main (lint is broken).",
		"# Not yet verified: build `make build`: put off because setup ran long. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.",
		"version: 2",
		"initialize:",
		"  - make install # dependencies",
		"test:",
		"  - make test",
		"lint: []",
		"build: []",
		"junit:",
		"  make test: .relay/junit/test.xml",
		"",
	].join("\n");

	it("puts an edited command in place of the one that failed, and drops the note that it was left out", () => {
		const updated = setBlueprintCommand(text, "lint", "make lint-fixed", { previous: "make lint" });

		expect(parseBlueprint(updated).lint).toEqual(["make lint-fixed"]);
		expect(updated).not.toContain("# Left out of lint");
		expect(updated).toContain("# Not yet verified: build `make build`");
		expect(updated).toContain("  - make install # dependencies");
		expect(updated).toContain("version: 2");
	});

	it("adds a command the guard put off once it passes, and drops its note", () => {
		const updated = setBlueprintCommand(text, "build", "make build");

		expect(parseBlueprint(updated).build).toEqual(["make build"]);
		// The field was written empty as `[]`, and now reads as a list like the others.
		expect(updated).toContain("build:\n  - make build\n");
		expect(updated).not.toContain("# Not yet verified");
		expect(updated).toContain("# Left out of lint");
	});

	it("replaces a command in its list, and moves the JUnit output only when the new command wrote some", () => {
		const moved = setBlueprintCommand(text, "test", "make check", {
			previous: "make test",
			junitPath: ".relay/junit/test.xml",
		});
		expect(parseBlueprint(moved)).toMatchObject({
			test: ["make check"],
			junit: { "make check": ".relay/junit/test.xml" },
		});
		expect(parseBlueprint(moved).junit["make test"]).toBeUndefined();

		const dropped = setBlueprintCommand(text, "test", "make check", { previous: "make test" });
		expect(parseBlueprint(dropped)).toMatchObject({ test: ["make check"], junit: {} });
	});

	it("leaves a command the field already has where it is, and removes the one it replaces", () => {
		const both = setBlueprintCommand("test:\n  - make test\n  - make check\n", "test", "make check", {
			previous: "make test",
		});
		expect(parseBlueprint(both).test).toEqual(["make check"]);
		// Nothing to change: the text comes back as it was, not rendered again.
		const same = "test:   'make test'\n";
		expect(setBlueprintCommand(same, "test", "make test")).toBe(same);
	});

	it("turns a single command into a list, and replaces a command written in a form the list cannot find", () => {
		expect(parseBlueprint(setBlueprintCommand("test: make test\n", "lint", "make lint")).lint).toEqual(["make lint"]);
		const replaced = setBlueprintCommand("test: make test\n", "test", "make check", { previous: "make test" });
		expect(parseBlueprint(replaced).test).toEqual(["make check"]);
		// An alias is no plain entry to find, so the list is set whole rather than keeping the command it replaces.
		const aliased = "lint:\n  - &shared make test\ntest:\n  - *shared\n  - make e2e\n";
		const edited = setBlueprintCommand(aliased, "test", "make check", { previous: "make test" });
		expect(parseBlueprint(edited)).toMatchObject({ lint: ["make test"], test: ["make check", "make e2e"] });
	});
});

describe("noteBlueprintCommandLeftOut (REPO-03)", () => {
	const text = [
		"# Not yet verified: build `make build`: put off because setup ran long. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.",
		"# Not yet verified: build `make dist`: put off because setup ran long. The next relay queue run tries it first and adds it below if it passes; until then it is not a gate.",
		"test: make test",
		"",
	].join("\n");

	it("says a put-off command that failed was left out, since no run will try it again on its own", () => {
		const updated = noteBlueprintCommandLeftOut(text, "build", "make build", "exited 2 in a clean checkout of main.");

		expect(updated.split("\n")[0]).toBe("# Left out of build: `make build` exited 2 in a clean checkout of main.");
		expect(updated).toContain("# Not yet verified: build `make dist`");
		expect(parseBlueprint(updated).test).toEqual(["make test"]);
		expect(noteBlueprintCommandLeftOut(text, "lint", "make build", "no")).toBe(text);
	});
});
