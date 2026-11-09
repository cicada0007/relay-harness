import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { type PastChat, resumeRows } from "../src/modes/interactive/components/command-set.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const chat = (id: string, minutesAgo: number, elsewhere?: string): PastChat => ({
	path: `/s/${id}.jsonl`,
	id,
	modified: new Date(Date.UTC(2026, 10, 6, 12) - minutesAgo * 60_000),
	messageCount: 3,
	firstMessage: `chat ${id}`,
	...(elsewhere ? { elsewhere } : {}),
});

describe("/resume lists every chat (6 Nov 2026)", () => {
	test("this folder's first, then the others with the folder they belong to; the open one is left out", () => {
		const now = Date.UTC(2026, 10, 6, 12);
		const rows = resumeRows(
			[chat("a", 5), chat("open", 1), chat("b", 2, homedir()), chat("c", 60, join(homedir(), "linkly"))],
			now,
			"/s/open.jsonl",
		);
		expect(rows.map((row) => row.id)).toEqual(["/s/a.jsonl", "/s/b.jsonl", "/s/c.jsonl"]);
		expect(rows[0]?.line).not.toContain("·");
		expect(rows[1]?.line).toMatch(/chat b {2}· ~$/u);
		expect(rows[2]?.line).toMatch(/chat c {2}· ~\/linkly$/u);
	});
});
