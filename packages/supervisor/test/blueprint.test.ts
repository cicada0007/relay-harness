import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	addTestGate,
	type Blueprint,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	gateCommands,
	loadBlueprint,
	loadBlueprintWithWarnings,
	parseBlueprint,
	parseBlueprintWithWarnings,
	renderBlueprint,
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
		"version: 2",
		"package_manager: pnpm",
		"browser_tests:",
		"  command: pnpm run test:browser",
		"  junit: .relay/junit/browser.xml",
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
			'.relay/blueprint.yaml: ignored the unknown fields "version", "package_manager", "browser_tests", "scope.owner". A newer relay may have written them; if not, check their spelling.',
		]);
		expect(parseBlueprint(newer.join("\n"))).toEqual(parsed.blueprint);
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
		// The fields D-64 names for a newer relay load with the warning, never as an error.
		for (const field of ["version: 2", "package_manager: pnpm", "browser_tests: pnpm e2e", "verified: yes"]) {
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
		initialize: ["make install"],
		maintenance: [],
		test: ["make test"],
		lint: [],
		build: ["make build"],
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
			"browser_tests:",
			"  command: pnpm run test:browser # its own gate",
			"scope:",
			'  allow: ["**"]',
			"  owner: platform-team",
			"",
		].join("\n");

		const updated = addTestGate(newer, "npm run test:browser", ".relay/junit/browser.xml");

		expect(updated).toContain("# written by a newer relay\nversion: 2\n");
		expect(updated).toContain("browser_tests:\n  command: pnpm run test:browser # its own gate\n");
		expect(updated).toContain("  owner: platform-team\n");
		const parsed = parseBlueprintWithWarnings(updated);
		expect(parsed.blueprint.test).toEqual(["npm test", "npm run test:browser"]);
		expect(parsed.warnings).toEqual(parseBlueprintWithWarnings(newer).warnings);
		expect(parsed.warnings[0]).toContain('"version", "browser_tests", "scope.owner"');
	});
});
