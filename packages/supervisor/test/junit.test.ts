import { describe, expect, it } from "vitest";
import { parseJUnit, totalsOf } from "../src/report/junit.js";

describe("parseJUnit (D-45)", () => {
	it("reads what Node's test runner writes: test cases directly under testsuites", () => {
		const xml = [
			'<?xml version="1.0" encoding="utf-8"?>',
			"<testsuites>",
			'\t<testcase name="sum adds a list, and an empty list is 0" time="0.000653" classname="test"/>',
			'\t<testcase name="clamp keeps a value in range" time="0.000312" classname="test"/>',
			"</testsuites>",
		].join("\n");

		expect(parseJUnit(xml)).toEqual([
			{ suite: "test", name: "sum adds a list, and an empty list is 0", status: "pass", durationMs: 1 },
			{ suite: "test", name: "clamp keeps a value in range", status: "pass", durationMs: 0 },
		]);
	});

	it("reads failures, errors and skipped tests in nested suites, with messages and entities decoded", () => {
		const xml = [
			'<testsuites><testsuite name="billing">',
			'<testcase classname="src/invoice.test.ts" name="rounds &quot;up&quot; cents" time="1.5">',
			'<failure message="expected 3 &lt; 2 &amp; a > b&#10;at line 4">stack</failure></testcase>',
			'<testcase name="currency fallback" time="0.02"><error message="TypeError: x is undefined"/></testcase>',
			'<testcase name="later" time="0"><skipped/></testcase>',
			"</testsuite></testsuites>",
		].join("");

		expect(parseJUnit(xml)).toEqual([
			{
				suite: "src/invoice.test.ts",
				name: 'rounds "up" cents',
				status: "fail",
				durationMs: 1500,
				message: "expected 3 < 2 & a > b",
			},
			{
				suite: "billing",
				name: "currency fallback",
				status: "error",
				durationMs: 20,
				message: "TypeError: x is undefined",
			},
			{ suite: "billing", name: "later", status: "skipped", durationMs: 0 },
		]);
		expect(totalsOf(parseJUnit(xml))).toEqual({ tests: 3, failed: 2, skipped: 1 });
	});

	it("reads nothing from text that is not JUnit", () => {
		expect(parseJUnit("not xml at all")).toEqual([]);
		expect(totalsOf([])).toEqual({ tests: 0, failed: 0, skipped: 0 });
	});
});
