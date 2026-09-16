/**
 * `relay test browser init` and `verify` (D-51). A fake `playwright` binary stands in for the real one, so these tests
 * need no browser. Set RELAY_PLAYWRIGHT_MODULES to a node_modules folder holding `playwright` (with its Chromium
 * installed) to also run the profile for real.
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
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BROWSER_JUNIT_PATH,
	BROWSER_RESULTS_DIR,
	parseBlueprint,
	type TestRecord,
	type TestStatus,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { runTestCommand } from "../src/cli/test-command.js";
import {
	PLAYWRIGHT_CONFIG,
	PLAYWRIGHT_VERSION,
	PROFILE_MODULE,
	PROFILE_SPEC,
} from "../src/core/browser-profile/files.js";
import { initBrowserProfile, nodeManager, PROFILE_FILES } from "../src/core/browser-profile/init.js";
import { compareRuns, VERIFY_DIR } from "../src/core/browser-profile/verify.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function record(name: string, status: TestStatus): TestRecord {
	return { suite: "shop.spec.ts", name, status, durationMs: 1 };
}

const BLUEPRINT = [
	"# Hand-written, and kept.",
	"initialize: npm ci",
	"maintenance: []",
	"test:",
	"  - npm test",
	"lint: []",
	"build: []",
	"services: []",
	"secrets: []",
	"",
].join("\n");

describe("the browser profile's files", () => {
	it("send results and JUnit where the checks collect them, with no retries", () => {
		expect(PLAYWRIGHT_CONFIG).toContain(`outputDir: "${BROWSER_RESULTS_DIR}"`);
		expect(PLAYWRIGHT_CONFIG).toContain(`["junit", { outputFile: "${BROWSER_JUNIT_PATH}" }]`);
		expect(PLAYWRIGHT_CONFIG).toContain("retries: 0,");
		expect(PLAYWRIGHT_CONFIG).toContain('trace: "retain-on-failure"');
		expect(PROFILE_MODULE).toContain('timezoneId: "UTC"');
		expect(PROFILE_MODULE).toContain("context.clock.pauseAt(frozenAt)");
		expect(PROFILE_MODULE).toContain('writeFileSync(testInfo.outputPath("console.log")');
		expect(PROFILE_SPEC).toContain('from "./relay/profile"');
		expect(PLAYWRIGHT_VERSION).toMatch(/^\d+\.\d+\.\d+$/u);
	});

	it("keep every line within 100 columns, so a project's own lint accepts them", () => {
		const long = Object.entries(PROFILE_FILES).flatMap(([path, content]) =>
			content
				.split("\n")
				.map((line, index) => ({ at: `${path}:${index + 1}`, width: line.replace(/\t/gu, "    ").length }))
				.filter((line) => line.width > 100),
		);

		expect(long).toEqual([]);
	});
});

describe("initBrowserProfile", () => {
	let root: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-browser-init-")));
		execFileSync("git", ["init", "-q", "-b", "main", root]);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("adds the profile, pins Playwright, ignores the results and runs the suite in the blueprint", async () => {
		writeFileSync(
			join(root, "package.json"),
			'{\n\t"name": "shop",\n\t"scripts": {\n\t\t"test": "jest"\n\t},\n\t"devDependencies": {\n\t\t"zod": "4.0.0"\n\t}\n}\n',
		);
		writeFileSync(join(root, ".gitignore"), "node_modules");
		mkdirSync(join(root, ".relay"));
		writeFileSync(join(root, ".relay", "blueprint.yaml"), BLUEPRINT);

		const result = await initBrowserProfile({ dir: root, repoRoot: root });

		expect(result.written).toEqual([
			"playwright.config.ts",
			"e2e/relay/profile.ts",
			"e2e/relay-profile.spec.ts",
			"e2e/fixtures/README.md",
			"package.json",
			".gitignore",
			".relay/blueprint.yaml",
		]);
		for (const [path, content] of Object.entries(PROFILE_FILES)) {
			expect(readFileSync(join(root, path), "utf8")).toBe(content);
		}
		expect(readFileSync(join(root, "package.json"), "utf8")).toBe(
			`{\n\t"name": "shop",\n\t"scripts": {\n\t\t"test": "jest",\n\t\t"test:browser": "playwright test"\n\t},\n\t"devDependencies": {\n\t\t"@playwright/test": "${PLAYWRIGHT_VERSION}",\n\t\t"zod": "4.0.0"\n\t}\n}\n`,
		);
		expect(readFileSync(join(root, ".gitignore"), "utf8")).toBe(
			"node_modules\n# Relay browser results and JUnit output\n/.relay/browser/\n/.relay/junit/\n",
		);
		const blueprintText = readFileSync(join(root, ".relay", "blueprint.yaml"), "utf8");
		expect(blueprintText).toContain("# Hand-written, and kept.");
		expect(parseBlueprint(blueprintText)).toMatchObject({
			test: ["npm test", "npm run test:browser"],
			junit: { "npm run test:browser": ".relay/junit/browser.xml" },
		});
		expect(result).toMatchObject({ gate: "npm run test:browser", blueprint: { kind: "added" } });
		expect(git(root, "check-ignore", ".relay/browser/results/a/trace.zip")).toBe(
			".relay/browser/results/a/trace.zip",
		);
	});

	it("uses the project's package manager, and says when the blueprint cannot take the suite", async () => {
		const web = join(root, "web");
		mkdirSync(web);
		writeFileSync(join(web, "package.json"), JSON.stringify({ name: "web", devDependencies: {} }));
		writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");

		const noBlueprint = await initBrowserProfile({ dir: web, repoRoot: root });
		rmSync(join(web, "playwright.config.ts"));
		for (const path of Object.keys(PROFILE_FILES)) {
			rmSync(join(web, path), { force: true });
		}
		mkdirSync(join(root, ".relay"));
		writeFileSync(join(root, ".relay", "blueprint.yaml"), BLUEPRINT);
		const rootBlueprint = await initBrowserProfile({ dir: web, repoRoot: root });

		expect(noBlueprint).toMatchObject({
			gate: "pnpm run test:browser",
			manager: { name: "pnpm", exec: "pnpm exec" },
			blueprint: {
				kind: "skipped",
				reason: "there is no .relay/blueprint.yaml, and commands are detected only at the repository root",
			},
		});
		expect(rootBlueprint.blueprint).toEqual({
			kind: "skipped",
			reason: "its commands run in the repository root, not in `web`",
		});
		expect(readFileSync(join(root, ".relay", "blueprint.yaml"), "utf8")).toBe(BLUEPRINT);
		expect(JSON.parse(readFileSync(join(web, "package.json"), "utf8"))).toEqual({
			name: "web",
			devDependencies: { "@playwright/test": PLAYWRIGHT_VERSION },
			scripts: { "test:browser": "playwright test" },
		});
	});

	it("writes nothing when the project has its own Playwright set-up, or no package.json", async () => {
		await expect(initBrowserProfile({ dir: root, repoRoot: root })).rejects.toThrow("there is no package.json here");

		writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { "test:browser": "cypress run" } }));
		await expect(initBrowserProfile({ dir: root, repoRoot: root })).rejects.toThrow(
			'package.json already has a "test:browser" script: cypress run',
		);

		writeFileSync(join(root, "playwright.config.js"), "module.exports = {};\n");
		await expect(initBrowserProfile({ dir: root, repoRoot: root })).rejects.toThrow(
			"playwright.config.js already exists",
		);
		expect(existsSync(join(root, "e2e"))).toBe(false);
		expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8"))).toEqual({
			scripts: { "test:browser": "cypress run" },
		});
	});

	it("reads the package manager from the lockfile", () => {
		const managers = ["pnpm-lock.yaml", "bun.lockb", "yarn.lock", "package-lock.json"].map((lockfile) => {
			const dir = join(root, lockfile);
			mkdirSync(dir);
			writeFileSync(join(dir, lockfile), "");
			return nodeManager(dir).name;
		});

		expect(managers).toEqual(["pnpm", "bun", "yarn", "npm"]);
	});
});

describe("compareRuns", () => {
	it("agrees when every test ends the same way in every run, and names tests that always fail", () => {
		const run = [record("adds to cart", "pass"), record("pays", "fail"), record("coupon", "skipped")];

		expect(compareRuns([run, run, run])).toEqual({
			tests: 3,
			flaky: [],
			failing: ["shop.spec.ts › pays"],
			counts: { pass: 1, fail: 1, skipped: 1 },
		});
	});

	it("calls a test flaky when its result changes, or it is missing from a run", () => {
		const comparison = compareRuns([
			[record("pays", "pass"), record("pays", "pass"), record("refunds", "pass")],
			[record("pays", "fail"), record("pays", "pass"), record("refunds", "pass")],
			[record("pays", "pass"), record("pays", "pass")],
		]);

		expect(comparison.flaky).toEqual([
			{
				test: "shop.spec.ts › pays",
				outcomes: [
					{ outcome: "pass", runs: [1, 3] },
					{ outcome: "fail", runs: [2] },
				],
			},
			{
				test: "shop.spec.ts › refunds",
				outcomes: [
					{ outcome: "pass", runs: [1, 2] },
					{ outcome: "missing", runs: [3] },
				],
			},
		]);
		expect(comparison.counts).toEqual({ pass: 1 });
		expect(comparison.tests).toBe(3);
	});
});

describe("relay test browser verify", () => {
	let root: string;
	let logSpy: MockInstance<typeof console.log>;

	const printed = () => logSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

	/** A playwright binary that writes the JUnit file the script gives for its run number. */
	function fakePlaywright(outcomes: Array<Record<string, "pass" | "fail">>): void {
		const bin = join(root, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		outcomes.forEach((tests, index) => {
			const cases = Object.entries(tests)
				.map(([name, outcome]) =>
					outcome === "pass"
						? `<testcase name="${name}" classname="shop.spec.ts"/>`
						: `<testcase name="${name}" classname="shop.spec.ts"><failure message="boom"/></testcase>`,
				)
				.join("");
			writeFileSync(
				join(root, `junit-${index + 1}.xml`),
				`<testsuites><testsuite name="shop">${cases}</testsuite></testsuites>`,
			);
		});
		writeFileSync(
			join(bin, "playwright"),
			[
				"#!/bin/sh",
				'test "$1" = test || exit 64',
				'test "$CI" = 1 || exit 65',
				"count=$(($(cat .runs 2>/dev/null || echo 0) + 1))",
				"echo $count > .runs",
				"mkdir -p .relay/junit",
				"cp junit-$count.xml .relay/junit/browser.xml",
				"exit 0",
				"",
			].join("\n"),
		);
		chmodSync(join(bin, "playwright"), 0o755);
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-browser-verify-")));
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		rmSync(root, { recursive: true, force: true });
	});

	it("passes when every run agrees, and keeps each run's JUnit file", async () => {
		fakePlaywright([1, 2, 3].map(() => ({ "adds to cart": "pass", pays: "pass" })));

		expect(await runTestCommand(["browser", "verify", "--runs", "3"], root)).toBe(0);

		expect(printed()).toContain("Running the browser suite 3 times.");
		expect(printed()).toMatch(/ {2}run 3: 2 passed, 0 failed, 0 skipped in \d+\.\ds/u);
		expect(printed()).toContain("All 3 runs agree on 2 tests: 2 pass.");
		expect(readFileSync(join(root, ".runs"), "utf8").trim()).toBe("3");
		expect(existsSync(join(root, VERIFY_DIR, "run-3.xml"))).toBe(true);
	});

	it("fails and names the flaky test when the runs disagree", async () => {
		fakePlaywright([
			{ "adds to cart": "pass", pays: "pass" },
			{ "adds to cart": "pass", pays: "fail" },
			{ "adds to cart": "pass", pays: "pass" },
			{ "adds to cart": "pass", pays: "fail" },
			{ "adds to cart": "pass", pays: "pass" },
		]);

		expect(await runTestCommand(["browser", "verify"], root)).toBe(1);

		expect(printed()).toContain("  flaky  shop.spec.ts › pays: pass in runs 1, 3, 5; fail in runs 2, 4");
		expect(printed()).toContain(
			"1 of 2 tests are flaky: their results changed between runs. Each run's JUnit file is in .relay/browser/verify.",
		);
	});

	it("refuses a bad run count, and a project without Playwright", async () => {
		await expect(runTestCommand(["browser", "verify", "--runs", "1"], root)).rejects.toThrow(
			"--runs takes a whole number from 2 to 20.",
		);
		await expect(runTestCommand(["browser", "verify"], root)).rejects.toThrow(
			"Playwright is not installed here. Install the project's dependencies first",
		);
		await expect(runTestCommand(["browser", "init", "--no-install"], root)).rejects.toThrow(
			"There is no package.json here.",
		);
	});
});

const PLAYWRIGHT_MODULES = process.env.RELAY_PLAYWRIGHT_MODULES;

describe.skipIf(!PLAYWRIGHT_MODULES)("the profile with a real Playwright", () => {
	let root: string;
	let logSpy: MockInstance<typeof console.log>;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-browser-real-")));
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		rmSync(root, { recursive: true, force: true });
	});

	it("gives the same results in five runs", async () => {
		const modules = PLAYWRIGHT_MODULES ?? "";
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "real", private: true }));
		expect(await runTestCommand(["browser", "init", "--no-install"], root)).toBe(0);
		// The installed Playwright stands in for `npm install`.
		const shim = join(root, "node_modules", "@playwright", "test");
		mkdirSync(shim, { recursive: true });
		writeFileSync(join(shim, "package.json"), JSON.stringify({ name: "@playwright/test", main: "index.js" }));
		writeFileSync(join(shim, "index.js"), "module.exports = require('playwright/test');\n");
		symlinkSync(join(modules, "playwright"), join(root, "node_modules", "playwright"));
		symlinkSync(join(modules, "playwright-core"), join(root, "node_modules", "playwright-core"));
		mkdirSync(join(root, "node_modules", ".bin"));
		symlinkSync("../playwright/cli.js", join(root, "node_modules", ".bin", "playwright"));

		expect(await runTestCommand(["browser", "verify"], root)).toBe(0);
		expect(logSpy.mock.calls.map((call) => String(call[0])).join("\n")).toContain(
			"All 5 runs agree on 4 tests: 4 pass.",
		);
	}, 300_000);
});
