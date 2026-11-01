/**
 * Home rows at a wide terminal (decision 19, founder screenshot 6): at 200 columns the titles were cut at 23
 * characters ("Add a CSV export featu…") while a 100-column gap separated them from "o open   d diff" at the right
 * edge. The title column now fits the titles and the keys sit three columns after the longest row.
 */
import { stripVTControlCharacters } from "node:util";
import { beforeAll, describe, expect, test } from "vitest";
import { boardLines } from "../src/modes/interactive/components/home-render.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { NOW, task } from "./golden/canvas/design-data.js";

const TITLES = [
	"Add a CSV export feature to the links page",
	"Add rate limiting to link creation",
	"Show creation time on each link",
	"Add a DELETE endpoint for links",
	"Add click counts to links",
];

const proven = TITLES.map((title, i) =>
	task({
		id: `t${9 - i}`,
		name: `#${9 - i}`,
		title,
		state: "proven",
		pullRequest: { number: 9 - i, url: `https://github.com/acme/linkly/pull/${9 - i}` },
	}),
);

function rows(width: number): string[] {
	return boardLines(proven, { now: NOW, width, motion: { tick: 0, live: true }, foldAfter: 14, hints: true })
		.map((line) => stripVTControlCharacters(line))
		.filter((line) => line.includes("PR #"));
}

beforeAll(() => initTheme("relay"));

describe("Home rows use the width", () => {
	test("at 200 columns every title is whole and the keys sit next to the content", () => {
		const lines = rows(200);
		expect(lines).toHaveLength(5);
		for (const [i, line] of lines.entries()) {
			expect(line).toContain(TITLES[i]);
			expect(line).not.toContain("…");
			expect(line.length).toBeLessThanOrEqual(200);
		}
		const keys = lines.map((line) => line.indexOf("o open"));
		expect(new Set(keys).size).toBe(1);
		const longestContent = Math.max(...lines.map((line) => line.slice(0, keys[0]).trimEnd().length));
		expect(keys[0] - longestContent).toBe(3);
	});

	test("at 137 columns the titles still fit and nothing passes the edge", () => {
		for (const line of rows(137)) {
			expect(line).not.toContain("…");
			expect(line.length).toBeLessThanOrEqual(137);
			expect(line).toContain("d diff");
		}
	});

	test("at 100 columns a long title is cut, never the keys", () => {
		for (const line of rows(100)) {
			expect(line.length).toBeLessThanOrEqual(100);
			expect(line).toContain("o open   d diff");
		}
	});
});
