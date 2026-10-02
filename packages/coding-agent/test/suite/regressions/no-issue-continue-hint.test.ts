import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.js";
import {
	CONTINUE_HINT_WINDOW_MS,
	findSessionToContinue,
	formatContinueHint,
} from "../../../src/modes/interactive/continue-hint.js";

describe("a new chat offers the folder's recent session", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});
	function setup(): { cwd: string; sessionDir: string } {
		const root = mkdtempSync(join(tmpdir(), "relay-continue-"));
		dirs.push(root);
		return { cwd: join(root, "project"), sessionDir: join(root, "sessions") };
	}

	it("names the last session with messages from the last 12 hours", async () => {
		const { cwd, sessionDir } = setup();
		const session = SessionManager.create(cwd, sessionDir);
		session.appendMessage({ role: "user", content: "Triage the open GitHub issues", timestamp: Date.now() });

		const info = await findSessionToContinue({ sessionDir, cwd });
		expect(info?.path).toBe(session.getSessionFile());
		expect(formatContinueHint(info!)).toBe("Continue “Triage the open GitHub issues” (←)");

		session.appendSessionInfo("Issue triage");
		expect(formatContinueHint((await findSessionToContinue({ sessionDir, cwd }))!)).toBe(
			"Continue “Issue triage” (←)",
		);
	});

	it("offers nothing for an old session, the chat being opened, another folder, an archived session or a subagent", async () => {
		const { cwd, sessionDir } = setup();
		const session = SessionManager.create(cwd, sessionDir);
		session.appendMessage({ role: "user", content: "old work", timestamp: Date.now() });

		expect(await findSessionToContinue({ sessionDir, cwd, now: Date.now() + CONTINUE_HINT_WINDOW_MS + 60_000 })).toBe(
			undefined,
		);
		expect(await findSessionToContinue({ sessionDir, cwd, currentSessionFile: session.getSessionFile() })).toBe(
			undefined,
		);
		expect(await findSessionToContinue({ sessionDir, cwd: join(cwd, "elsewhere") })).toBe(undefined);
		session.appendSessionState({ status: "archived" });
		expect(await findSessionToContinue({ sessionDir, cwd })).toBe(undefined);

		const child = SessionManager.create(join(cwd, "child"), sessionDir);
		child.newSession({ rlmDepth: 1 });
		child.appendMessage({ role: "user", content: "subagent task", timestamp: Date.now() });
		expect(await findSessionToContinue({ sessionDir, cwd: join(cwd, "child") })).toBe(undefined);
	});

	it("shortens a long first message to one line", () => {
		const hint = formatContinueHint({ firstMessage: `Look at\n\n${"very ".repeat(30)}long`, name: undefined });
		expect(hint.startsWith("Continue “Look at very very")).toBe(true);
		expect(hint).toContain("…” (←)");
		expect(hint).not.toContain("\n");
	});
});
