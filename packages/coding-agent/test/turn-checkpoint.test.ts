import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	checkpointPathFor,
	describeWorktreeDrift,
	readTurnCheckpoint,
	readWorktreeState,
	type TurnCheckpoint,
	writeTurnCheckpoint,
} from "../src/core/turn-checkpoint.js";

describe("turn checkpoints (D-18)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "turn-checkpoint-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const checkpoint: TurnCheckpoint = {
		version: 1,
		writtenAt: 1,
		attempt: 2,
		turns: 7,
		costUsd: 0.31,
		elapsedMs: 42_000,
		sessionBytes: 900,
		worktree: { head: "a".repeat(40), changes: "digest" },
	};

	it("sits beside the session file and reads back the latest one written", () => {
		const sessionFile = join(root, "2026-09-15_session.jsonl");
		expect(checkpointPathFor(sessionFile)).toBe(join(root, "2026-09-15_session.checkpoint.json"));

		writeTurnCheckpoint(sessionFile, { ...checkpoint, turns: 6 });
		writeTurnCheckpoint(sessionFile, checkpoint);

		expect(readTurnCheckpoint(sessionFile)).toEqual(checkpoint);
	});

	it("reads nothing from a missing, torn or unrecognized file", () => {
		const sessionFile = join(root, "session.jsonl");
		expect(readTurnCheckpoint(sessionFile)).toBeUndefined();

		writeFileSync(checkpointPathFor(sessionFile), '{"version":1,"turns":');
		expect(readTurnCheckpoint(sessionFile)).toBeUndefined();

		writeFileSync(checkpointPathFor(sessionFile), JSON.stringify({ version: 2, turns: 1, costUsd: 0, elapsedMs: 0 }));
		expect(readTurnCheckpoint(sessionFile)).toBeUndefined();
	});

	it("tells whether the worktree moved on after the checkpoint", async () => {
		const repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
				{ cwd: repo },
			);
		writeFileSync(join(repo, "a.txt"), "one\n");
		git("add", "a.txt");
		git("commit", "-q", "-m", "one");

		const saved = await readWorktreeState(repo);
		expect(saved?.head).toMatch(/^[0-9a-f]{40}$/u);
		expect(describeWorktreeDrift(saved, await readWorktreeState(repo))).toBeUndefined();

		writeFileSync(join(repo, "b.txt"), "written by a tool that was still running\n");
		expect(describeWorktreeDrift(saved, await readWorktreeState(repo))).toBe(
			"Files in the worktree changed after the last completed turn, probably from a tool that was still running.",
		);

		git("add", "b.txt");
		git("commit", "-q", "-m", "two");
		const moved = await readWorktreeState(repo);
		expect(describeWorktreeDrift(saved, moved)).toBe(
			`HEAD moved from ${saved?.head.slice(0, 12)} to ${moved?.head.slice(0, 12)} after the last completed turn.`,
		);
		expect(await readWorktreeState(root)).toBeUndefined();
	});
});
