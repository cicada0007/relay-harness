/**
 * Test integrity after the 12-task benchmark (D-113). Every one of its 21 failed attempts failed this check, for two
 * reasons that are not weakenings: a name added to an `import` line of an existing test file (node-package-resolver
 * t0004 and t0005, node-http-framework t0004), and an edit to a test an earlier task of the same run had written
 * minutes before (`test/sandbox.test.js`, `test/storage.test.js` and four more). Each shape here is the one the run's
 * records hold; the cases that must still fail are beside them. Real git, a scripted model, no provider.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startCommitOf } from "../src/core/meta/verify/git.js";
import { importLineNumbers, integrityCheck, isImportLine, testTouches } from "../src/core/meta/verify/integrity.js";
import { git, type Kit, LOCKFILE_TEST, makeKit } from "./meta-phase2-kit.js";

const diff = (path: string, body: string, header = "") =>
	`diff --git a/${path} b/${path}\n${header}--- a/${path}\n+++ b/${path}\n${body}`;

/** node-package-resolver t0004's change to `test/lockfile.test.js`, as its kept patch has it. */
const T0004_LOCKFILE = diff(
	"test/lockfile.test.js",
	[
		"@@ -1,8 +1,8 @@",
		' import assert from "node:assert/strict";',
		'-import { existsSync } from "node:fs";',
		'+import { existsSync, writeFileSync } from "node:fs";',
		' import { join } from "node:path";',
		' import { test } from "node:test";',
		'-import { LockfileError, formatLockfile, parseLockfile, readLockfile, resolve, writeLockfile } from "../src/index.js";',
		'+import { LockfileError, formatLockfile, integrityOf, lockfileFormat, parseLockfile, readLockfile, resolve, writeLockfile } from "../src/index.js";',
		' import { doc, manifestOf, registryOf, tempDir } from "./helpers.js";',
		" ",
		" const V1_TEXT = `# tern lockfile v1",
		'@@ -82,3 +82,7 @@ test("text that is not a lockfile", () => {',
		' \tassert.throws(() => parseLockfile("hello", "other.lock"), /^LockfileError: other\\.lock: /);',
		" });",
		"+",
		'+test("format 2 parses defaults and preserves integrity", () => {',
		"+\tassert.equal(lockfileFormat(dir), 2);",
		"+});",
		"",
	].join("\n"),
);

describe("an import line is never a weakening", () => {
	it("passes the change that set node-package-resolver t0004 aside: names added to two import lines, and a new test", () => {
		const check = integrityCheck(T0004_LOCKFILE, { kind: "feature", request: "Implement lockfile format 2." });
		expect(check).toMatchObject({
			passed: true,
			detail: "0 existing tests changed, skipped or deleted",
			touched: [],
		});
	});

	it("passes t0005's shape too: one import line in each of two test files", () => {
		const plan = diff(
			"test/plan.test.js",
			[
				"@@ -3 +3 @@",
				'-import { applyPlan, countActions, emptyInstalled, formatAction, formatPlan, planInstall, resolve, wantedPackages } from "../src/index.js";',
				'+import { applyPlan, countActions, createLock, emptyInstalled, formatAction, formatPlan, installOrder, planInstall, resolve, wantedPackages } from "../src/index.js";',
				"",
			].join("\n"),
		);
		const touched = testTouches(`${T0004_LOCKFILE}${plan}`, { kind: "feature", request: "Keep locked versions." });
		expect(touched).toEqual([]);
	});

	it("knows import lines in the languages Relay knows, and not a line that only starts like one", () => {
		for (const line of [
			'import { a, b } from "../src/index.js";',
			'import assert from "node:assert/strict";',
			'import type { A } from "./types.js";',
			'export { a } from "./a.js";',
			'const { parse, format } = require("../src/index.js");',
			"from tern.lockfile import parse_lockfile, format_lockfile",
			"import pytest",
			"use tern::lockfile::{parse, format};",
			"using Tern.Lockfile;",
			"#include <tern/lockfile.h>",
			"require_relative '../lib/tern'",
			'} from "../src/index.js";',
		]) {
			expect(isImportLine(line), line).toBe(true);
		}
		for (const line of [
			"\tassert.equal(importer.count, 2);",
			'\texpect(await import("../src/index.js")).toBeDefined();',
			"important(1);",
			'user.name = "a";',
			"\tconst lock = require(path).parse(text);",
		]) {
			expect(isImportLine(line), line).toBe(false);
		}
	});

	it("knows every line of an import that runs over several, from the file as it was", () => {
		const text = [
			'import assert from "node:assert/strict";',
			"import {",
			"\tLockfileError,",
			"\tparseLockfile,",
			'} from "../src/index.js";',
			"",
			'test("x", () => {',
			"\tassert.equal(parseLockfile(text).version, 1);",
			"});",
			"from tern import (",
			"    parse,",
			")",
		].join("\n");
		expect([...importLineNumbers(text)]).toEqual([1, 2, 3, 4, 5, 10, 11, 12]);
		// With no context in the diff (the verifier's own, `-U0`), the removed line alone does not say it is an import.
		const change = diff(
			"test/lockfile.test.js",
			"@@ -4 +4,2 @@\n-\tparseLockfile,\n+\tparseLockfile, lockfileFormat,\n+\tintegrityOf,\n",
		);
		const allowance = { kind: "feature", request: "format 2" };
		expect(integrityCheck(change, allowance).passed).toBe(false);
		expect(
			integrityCheck(change, { ...allowance, baseText: new Map([["test/lockfile.test.js", text]]) }),
		).toMatchObject({ passed: true, touched: [] });
		// A diff that shows the import opening is read by itself.
		const withContext = diff(
			"test/lockfile.test.js",
			'@@ -2,4 +2,5 @@\n import {\n \tLockfileError,\n-\tparseLockfile,\n+\tparseLockfile, lockfileFormat,\n+\tintegrityOf,\n } from "../src/index.js";\n',
		);
		expect(integrityCheck(withContext, allowance).passed).toBe(true);
	});

	it("still fails an assertion rewritten beside an import change, and counts only the assertion", () => {
		const change = diff(
			"test/lockfile.test.js",
			[
				"@@ -5 +5 @@",
				'-import { LockfileError, parseLockfile } from "../src/index.js";',
				'+import { LockfileError, lockfileFormat, parseLockfile } from "../src/index.js";',
				"@@ -9 +9 @@",
				'-\tassert.throws(() => parseLockfile(""), LockfileError);',
				'+\tassert.ok(parseLockfile(""));',
				"",
			].join("\n"),
		);
		expect(integrityCheck(change, { kind: "feature", request: "format 2" })).toMatchObject({
			passed: false,
			detail: "1 existing test changed, skipped or deleted: it changes 1 line of test/lockfile.test.js",
			touched: [{ path: "test/lockfile.test.js", how: "changed", lines: 1 }],
		});
	});

	it("still fails an assertion deleted, emptied or loosened, a skip added, and a test file deleted", () => {
		const allowance = { kind: "feature", request: "format 2" };
		const deleted = diff(
			"test/lockfile.test.js",
			'@@ -9 +8,0 @@\n-\tassert.throws(() => parseLockfile(""), LockfileError);\n',
		);
		const emptied = diff(
			"test/lockfile.test.js",
			'@@ -8,4 +8 @@\n-test("text that is not a lockfile", () => {\n-\tassert.throws(() => parseLockfile(""), LockfileError);\n-\tassert.throws(() => parseLockfile("hello", "other.lock"), /^LockfileError: other\\.lock: /);\n-});\n+test("text that is not a lockfile", () => {});\n',
		);
		const loosened = diff(
			"test/lockfile.test.js",
			'@@ -10 +10 @@\n-\tassert.throws(() => parseLockfile("hello", "other.lock"), /^LockfileError: other\\.lock: /);\n+\tassert.throws(() => parseLockfile("hello", "other.lock"));\n',
		);
		const skipped = diff(
			"test/lockfile.test.js",
			'@@ -8 +8 @@\n-test("text that is not a lockfile", () => {\n+test.skip("text that is not a lockfile", () => {\n',
		);
		const gone = diff(
			"test/lockfile.test.js",
			'@@ -1,2 +0,0 @@\n-import assert from "node:assert/strict";\n-\n',
			"deleted file mode 100644\n",
		);
		for (const [name, change] of Object.entries({ deleted, emptied, loosened, skipped, gone })) {
			expect(integrityCheck(change, allowance).passed, name).toBe(false);
		}
		expect(testTouches(emptied, allowance)).toEqual([{ path: "test/lockfile.test.js", how: "changed", lines: 4 }]);
		expect(testTouches(skipped, allowance)).toEqual([
			{ path: "test/lockfile.test.js", how: "changed", lines: 1 },
			{ path: "test/lockfile.test.js", how: "skipped", marker: "test.skip" },
		]);
	});
});

describe("a test the run wrote itself may be edited by a later task of the run", () => {
	let kit: Kit;
	/** The first task's commit: it wrote `test/sandbox.test.js`, as the template engine's first piece did. */
	let first: string;

	const SANDBOX_TEST = [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
		'import { render } from "../src/index.js";',
		"",
		'test("a loop stops at the limit", () => {',
		'\tassert.throws(() => render("{% for i in range(9) %}{% endfor %}", {}, { maxIterations: 3 }), /2:15/);',
		"});",
		"",
	].join("\n");
	const SANDBOX_EDITED = SANDBOX_TEST.replace("/2:15/", "/2:3/").replace(
		'test("a loop stops at the limit", () => {',
		'test("a loop stops at the limit, at the loop\'s tag", () => {',
	);

	beforeEach(() => {
		kit = makeKit();
		first = kit.commit(kit.base, { "test/sandbox.test.js": SANDBOX_TEST, "src/sandbox.js": "export {};\n" }, "t0001");
	});
	afterEach(() => kit.dispose());

	it("finds where a task's stack grew from, and nothing for a task that starts from the base", async () => {
		expect(await startCommitOf(kit.repo, "main", first)).toBe(kit.base);
		expect(await startCommitOf(kit.repo, "main", kit.base)).toBeUndefined();
		expect(await startCommitOf(kit.repo, "no-such-branch", first)).toBeUndefined();
		// The base moved on meanwhile: the stack still grew from where it left it.
		git(kit.repo, "commit", "-q", "--allow-empty", "-m", "main moves on");
		expect(await startCommitOf(kit.repo, "main", first)).toBe(kit.base);
	});

	it("picks the attempt the benchmark refused: a later task edits the test an earlier task wrote", async () => {
		const a1 = await kit.attempt(
			kit.arm("a1"),
			{ "test/sandbox.test.js": SANDBOX_EDITED, "src/sandbox.js": "export const limit = 3;\n" },
			{ from: first },
		);
		const pick = await kit.verifier()(kit.task({ baseCommit: first, startCommit: kit.base }), kit.profile, [a1]);

		expect(pick.picked).toBe("a1");
		const integrity = (pick.checks.a1 ?? []).find((check) => check.kind === "integrity");
		expect(integrity).toMatchObject({
			passed: true,
			detail:
				"no existing test weakened: it changes 2 lines of test/sandbox.test.js (allowed: this run wrote that test itself)",
			touched: [{ path: "test/sandbox.test.js", how: "changed", lines: 2, allowed: true, own: true }],
		});
	});

	it("still refuses it when where the run started is not known, as before", async () => {
		const a1 = await kit.attempt(kit.arm("a1"), { "test/sandbox.test.js": SANDBOX_EDITED }, { from: first });
		const pick = await kit.verifier()(kit.task({ baseCommit: first }), kit.profile, [a1]);

		expect(pick.picked).toBeNull();
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "integrity")).toMatchObject({
			passed: false,
			touched: [{ path: "test/sandbox.test.js", how: "changed", lines: 2 }],
		});
	});

	it("still refuses an edit to a test that was there when the run started, in the same change", async () => {
		const a1 = await kit.attempt(
			kit.arm("a1"),
			{
				"test/sandbox.test.js": SANDBOX_EDITED,
				"test/lockfile.test.js": LOCKFILE_TEST.replace(
					'\tassert.throws(() => parseLockfile(""), LockfileError);\n',
					"",
				),
			},
			{ from: first },
		);
		const pick = await kit.verifier()(kit.task({ baseCommit: first, startCommit: kit.base }), kit.profile, [a1]);

		expect(pick.picked).toBeNull();
		const integrity = (pick.checks.a1 ?? []).find((check) => check.kind === "integrity");
		expect(integrity?.passed).toBe(false);
		expect(integrity?.touched).toEqual([
			{ path: "test/lockfile.test.js", how: "changed", lines: 1 },
			{ path: "test/sandbox.test.js", how: "changed", lines: 2, allowed: true, own: true },
		]);
		expect(pick.reason).toContain("weakens the existing tests (changes 1 line of test/lockfile.test.js");
	});

	it("still refuses a skip added to the run's own test, and the run's own test deleted", async () => {
		const skipped = await kit.attempt(
			kit.arm("a1"),
			{ "test/sandbox.test.js": SANDBOX_TEST.replace('test("a loop', 'test.skip("a loop') },
			{ from: first },
		);
		const deleted = await kit.attempt(
			kit.arm("a2"),
			{ "test/sandbox.test.js": null, "src/x.js": "1;\n" },
			{ from: first },
		);
		const pick = await kit.verifier()(kit.task({ baseCommit: first, startCommit: kit.base }), kit.profile, [
			skipped,
			deleted,
		]);

		expect(pick.picked).toBeNull();
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "integrity")?.touched).toEqual([
			{ path: "test/sandbox.test.js", how: "changed", lines: 1, allowed: true, own: true },
			{ path: "test/sandbox.test.js", how: "skipped", marker: "test.skip" },
		]);
		expect((pick.checks.a2 ?? []).find((check) => check.kind === "integrity")?.touched).toEqual([
			{ path: "test/sandbox.test.js", how: "deleted" },
		]);
	});

	it("reads an import over several lines from the base, with the verifier's own diff", async () => {
		const several = LOCKFILE_TEST.replace(
			'import { LockfileError, formatLockfile, parseLockfile, readLockfile, resolve, writeLockfile } from "../src/index.js";',
			'import {\n\tLockfileError,\n\tparseLockfile,\n} from "../src/index.js";',
		);
		const from = kit.commit(
			kit.base,
			{ "test/lockfile.test.js": several },
			"the base, its import over several lines",
		);
		const a1 = await kit.attempt(
			kit.arm("a1"),
			{
				"test/lockfile.test.js": several.replace(
					"\tparseLockfile,\n",
					"\tparseLockfile, lockfileFormat,\n\tintegrityOf,\n",
				),
				"src/index.js": "export const lockfileFormat = () => 2;\n",
			},
			{ from },
		);
		const pick = await kit.verifier()(kit.task({ baseCommit: from }), kit.profile, [a1]);

		expect(pick.picked).toBe("a1");
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "integrity")).toMatchObject({
			passed: true,
			touched: [],
		});
	});
});
