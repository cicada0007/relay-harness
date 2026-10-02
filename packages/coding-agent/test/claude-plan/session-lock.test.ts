/**
 * A conversation releases its transcript lock without waiting (its "closed" listener), and a restart (a new system
 * prompt at the date rollover, new tools) resumes the same transcript in the same process at once. The release removes
 * the lock file asynchronously; a lock taken before that finished found the old file and was refused as if another
 * Relay process held the transcript. Under load that made conversation.test.ts's restart test fail now and then. Here
 * the removal is held back on purpose, so the race is decided the same way every run.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const slowRemoval = vi.hoisted(() => ({ ms: 0 }));
vi.mock("proper-lockfile", async (importOriginal) => {
	const actual = (await importOriginal<{ default: typeof import("proper-lockfile") }>()).default;
	return {
		default: {
			...actual,
			lock: async (...args: Parameters<typeof actual.lock>) => {
				const release = await actual.lock(...args);
				return async () => {
					await new Promise((resolve) => setTimeout(resolve, slowRemoval.ms));
					await release();
				};
			},
		},
	};
});

import { lockClaudePlanSession } from "../../src/core/claude-plan/session-lock.js";

const dirs: string[] = [];
afterEach(() => {
	slowRemoval.ms = 0;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lockDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "cp-session-lock-"));
	dirs.push(dir);
	return dir;
}

describe("the Claude plan transcript lock", () => {
	it("is taken again in the same process right after a release that has not finished removing its file", async () => {
		const dir = lockDir();
		slowRemoval.ms = 50;
		const release = await lockClaudePlanSession(dir, "transcript-1");
		void release();

		const again = await lockClaudePlanSession(dir, "transcript-1");
		await again();
	});

	it("still refuses a transcript this process holds", async () => {
		const dir = lockDir();
		const release = await lockClaudePlanSession(dir, "transcript-2");
		await expect(lockClaudePlanSession(dir, "transcript-2")).rejects.toMatchObject({
			name: "ClaudePlanSessionLockedError",
			inThisProcess: true,
		});
		await release();
		await (await lockClaudePlanSession(dir, "transcript-2"))();
	});
});
