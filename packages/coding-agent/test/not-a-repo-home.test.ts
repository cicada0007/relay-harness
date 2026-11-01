/** T01 in the home folder never offers `git init` (it would make the whole home a repository). */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, it } from "vitest";
import {
	NOT_A_REPO_KEYS,
	notARepoKey,
	type RecentRepo,
	renderNotARepo,
} from "../src/modes/interactive/components/not-a-repo.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

beforeAll(() => initTheme("dark"));

const repo: RecentRepo = {
	path: "/Users/x/code/scriptonia",
	branch: "main",
	counts: { needsAnswer: 0, stopped: 0, proven: 0, running: 0, waiting: 0, queued: 0 },
	usedAt: 1,
};

describe("T01 in the home folder", () => {
	it("says ~ is the home folder and shows no i key; i does nothing", () => {
		const data = {
			version: "0.6.126",
			where: "~",
			agents: [],
			repos: [repo],
			usage: [],
			home: "/Users/x",
			atHome: true,
		};
		const text = renderNotARepo(data, { selected: 0, leaving: false }, 120, 30)
			.map((line) => stripAnsi(line))
			.join("\n");
		expect(text).toContain("~ is your home folder, not a project.");
		expect(text).not.toContain("set up a repo here");
		expect(notARepoKey({ selected: 0, leaving: false }, "i", [repo], { atHome: true }).action).toBeUndefined();
	});

	it("elsewhere, i still sets one up", () => {
		expect(NOT_A_REPO_KEYS).toContain("i set up a repo here");
		expect(notARepoKey({ selected: 0, leaving: false }, "i", [repo]).action).toEqual({ kind: "init-here" });
	});
});
