/**
 * T01 · Launched outside a repo, against the canvas: the design's own sample data at 137×40, row for row and colour
 * by role, and the keys its hint names.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	type NotARepoData,
	notARepoKey,
	type RecentRepo,
	readRecentRepos,
	renderNotARepo,
} from "../../../src/modes/interactive/components/not-a-repo.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { block, designRows, goldenBlock, plain, roleMismatches } from "./canvas-golden.js";

const HOME = "/Users/relayevals";
const counts = (over: Partial<RecentRepo["counts"]>): RecentRepo["counts"] => ({
	needsAnswer: 0,
	stopped: 0,
	proven: 0,
	running: 0,
	waiting: 0,
	queued: 0,
	...over,
});

/** The canvas's sample: three recent repos, the busy one selected. */
const T01_DATA: NotARepoData = {
	version: "0.7.0",
	where: "~",
	home: HOME,
	agents: [
		{ name: "claude", installed: true, signedIn: true, plan: "Claude Max" },
		{ name: "codex", installed: true, signedIn: true, plan: "ChatGPT Pro" },
	],
	repos: [
		{
			path: `${HOME}/code/scriptonia`,
			branch: "main",
			counts: counts({ needsAnswer: 1, proven: 1, running: 1 }),
			usedAt: 3,
		},
		{ path: `${HOME}/code/relay-bench`, branch: "main", counts: counts({}), usedAt: 2 },
		{
			path: `${HOME}/code/marketing-site`,
			branch: "redesign",
			counts: counts({ waiting: 1 }),
			waitingFor: { provider: "claude", resumesAt: 0 },
			snapshotStale: true,
			usedAt: 1,
		},
	],
	usage: [
		{ provider: "claude", fiveHourPct: 34, weekPct: 52 },
		{ provider: "codex", fiveHourPct: 18, weekPct: 30 },
	],
	clock: () => "21:00",
};

beforeAll(() => {
	// Bold and inverse come from chalk, which a test's pipe would leave at level 0.
	chalk.level = 3;
	initTheme("relay");
});

describe("T01 · launched outside a repo (canvas)", () => {
	const screen = () => ["~ $ relay", ...renderNotARepo(T01_DATA, { selected: 0, leaving: false }, 137, 40)];

	it("draws the design's rows exactly at 137×40", () => {
		expect(block(screen())).toEqual(goldenBlock("T01"));
	});

	it("colours every run in its role", () => {
		const rendered = screen();
		const first = rendered.findIndex((row) => plain(row).trim() !== "");
		// Row 0 is the shell's own prompt line, not Relay's.
		expect(roleMismatches(designRows("T01"), rendered.slice(first), { skipRows: [0] })).toEqual([]);
	});

	it("fits 80 columns without a row wider than the screen", () => {
		const rows = renderNotARepo(T01_DATA, { selected: 0, leaving: false }, 80, 24);
		expect(rows).toHaveLength(22);
		for (const row of rows) expect(plain(row).length).toBeLessThanOrEqual(80);
		expect(plain(rows.at(-1) ?? "")).toMatch(/^~ · not a repo/);
	});
});

describe("T01 keys", () => {
	const repos = T01_DATA.repos;
	it("↑↓ choose, wrapping round", () => {
		let state = { selected: 0, leaving: false };
		state = notARepoKey(state, "\u001b[B", repos).state;
		expect(state.selected).toBe(1);
		state = notARepoKey(state, "\u001b[A", repos).state;
		state = notARepoKey(state, "\u001b[A", repos).state;
		expect(state.selected).toBe(2);
	});
	it("↵ opens the selected repo, i sets one up here", () => {
		expect(notARepoKey({ selected: 1, leaving: false }, "\r", repos).action).toEqual({
			kind: "open",
			path: `${HOME}/code/relay-bench`,
		});
		expect(notARepoKey({ selected: 0, leaving: false }, "i", repos).action).toEqual({ kind: "init-here" });
	});
	it("^C^C exits; one ^C then another key stays", () => {
		const once = notARepoKey({ selected: 0, leaving: false }, "\u0003", repos);
		expect(once.action).toBeUndefined();
		expect(once.state.leaving).toBe(true);
		expect(notARepoKey(once.state, "\u0003", repos).action).toEqual({ kind: "exit" });
		expect(notARepoKey(once.state, "j", repos).state.leaving).toBe(false);
	});
});

describe("T01 recent repos from the queues on this machine", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
	});
	it("reads each queue's tasks into the row's counts, most recently used first", () => {
		const root = mkdtempSync(join(tmpdir(), "rt01-"));
		dirs.push(root);
		const repo = join(root, "code", "scriptonia");
		mkdirSync(repo, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		const home = join(root, "supervisor");
		mkdirSync(join(home, "local", "scriptonia-1"), { recursive: true });
		const task = (id: string, status: string, extra: object = {}) => ({ id, status, ...extra });
		writeFileSync(
			join(home, "local", "scriptonia-1", "queue.json"),
			JSON.stringify({
				version: 2,
				repo: { owner: "local", name: "scriptonia-1", path: repo },
				baseBranch: "main",
				nextSeq: 5,
				tasks: [
					task("t1", "running", { question: { text: "UTC?" } }),
					task("t2", "verified"),
					task("t3", "running"),
					task("t4", "queued", { waiting: { since: 1, resumesAt: 2, provider: "claude", reason: "limit" } }),
					task("t5", "removed"),
				],
			}),
		);
		// A queue whose checkout is gone is not offered.
		mkdirSync(join(home, "local", "gone-2"), { recursive: true });
		writeFileSync(
			join(home, "local", "gone-2", "queue.json"),
			JSON.stringify({ version: 2, repo: { path: join(root, "gone") }, tasks: [] }),
		);
		const repos = readRecentRepos(home, () => "main");
		expect(repos).toHaveLength(1);
		expect(repos[0]?.counts).toEqual({ needsAnswer: 1, stopped: 0, proven: 1, running: 1, waiting: 1, queued: 0 });
		expect(repos[0]?.waitingFor).toEqual({ provider: "claude", resumesAt: 2 });
	});
});
