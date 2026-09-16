/**
 * Test results from JUnit XML, the report format most test runners can write (D-45).
 *
 * Only what the run report shows is read: each test's suite, name, status, duration and failure message. Text that is
 * not JUnit reads as no tests.
 */

export type TestStatus = "pass" | "fail" | "error" | "skipped";

export interface TestRecord {
	/** The test's class name or file when the runner gives one, otherwise the name of its suite. */
	suite: string;
	name: string;
	status: TestStatus;
	durationMs: number;
	/** First line of the failure or error message. */
	message?: string;
}

export interface TestTotals {
	tests: number;
	/** Failures and errors. */
	failed: number;
	skipped: number;
}

// Attribute values may hold a bare ">", so a tag ends only at a ">" outside quotes.
const TAG = /<(\/?)(testsuite|testcase|failure|error|skipped)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/gu;
const ATTRIBUTE = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;

export function parseJUnit(xml: string): TestRecord[] {
	const records: TestRecord[] = [];
	const suites: string[] = [];
	let current: TestRecord | undefined;
	for (const [, closing, tag, rawAttributes = "", selfClosing] of xml.matchAll(TAG)) {
		const attributes = readAttributes(rawAttributes);
		if (tag === "testsuite") {
			if (closing) {
				suites.pop();
			} else if (!selfClosing) {
				suites.push(attributes.name ?? "");
			}
			continue;
		}
		if (tag === "testcase") {
			if (closing) {
				if (current) {
					records.push(current);
				}
				current = undefined;
				continue;
			}
			const record: TestRecord = {
				suite: attributes.classname || [...suites].reverse().find(Boolean) || "tests",
				name: attributes.name ?? "(unnamed)",
				status: "pass",
				durationMs: duration(attributes.time),
			};
			if (selfClosing) {
				records.push(record);
			} else {
				current = record;
			}
			continue;
		}
		if (!current || closing) {
			continue;
		}
		current.status = tag === "failure" ? "fail" : tag === "error" ? "error" : "skipped";
		const message = attributes.message?.split("\n", 1)[0]?.trim();
		if (message && tag !== "skipped") {
			current.message = message;
		}
	}
	if (current) {
		records.push(current);
	}
	return records;
}

export function totalsOf(records: readonly TestRecord[]): TestTotals {
	return {
		tests: records.length,
		failed: records.filter((record) => record.status === "fail" || record.status === "error").length,
		skipped: records.filter((record) => record.status === "skipped").length,
	};
}

function readAttributes(text: string): Record<string, string> {
	const attributes: Record<string, string> = {};
	for (const [, name, double, single] of text.matchAll(ATTRIBUTE)) {
		if (name) {
			attributes[name] = decodeEntities(double ?? single ?? "");
		}
	}
	return attributes;
}

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/giu, (entity, code: string) => {
		switch (code.toLowerCase()) {
			case "lt":
				return "<";
			case "gt":
				return ">";
			case "quot":
				return '"';
			case "apos":
				return "'";
			case "amp":
				return "&";
		}
		const value =
			code[1]?.toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
		return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
	});
}

function duration(time: string | undefined): number {
	const seconds = Number.parseFloat(time ?? "");
	return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0;
}
