import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	addTestGate,
	type Blueprint,
	DEFAULT_SCOPE_ALLOW,
	DEFAULT_SCOPE_DENY,
	gateCommands,
	loadBlueprint,
	parseBlueprint,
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

	it("names every problem at once", () => {
		const parse = () => parseBlueprint("tests: npm test\nworking_directory: ../elsewhere\nlint: 3\n");

		expect(parse).toThrow('unknown field "tests"');
		expect(parse).toThrow('"working_directory" must be a path inside the repository');
		expect(parse).toThrow('"lint" must be a string or a list of strings');
		expect(() => parseBlueprint("- a\n- b\n")).toThrow("must be a mapping");
		expect(() => parseBlueprint("test: [")).toThrow("is not valid YAML");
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
		expect(() => addTestGate("test: [npm test]\nextra: 1\n", "x", "y")).toThrow();
	});
});
