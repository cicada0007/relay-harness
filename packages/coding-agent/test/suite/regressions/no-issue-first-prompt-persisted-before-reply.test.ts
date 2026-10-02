import { existsSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@relay/ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findMostRecentSessionForCwd, SessionManager } from "../../../src/core/session-manager.js";
import { createHarness, type Harness } from "../harness.js";

function sessionLines(file: string): Array<{ type: string; message?: { role: string; content: unknown } }> {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

describe("a session is written once there is a prompt, and only then", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("writes the first prompt to disk before the model answers, so a kill then loses nothing", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		let release: (message: AssistantMessage) => void = () => {};
		harness.setResponses([() => new Promise<AssistantMessage>((resolve) => (release = resolve))]);

		const sessionFile = harness.sessionManager.getSessionFile()!;
		expect(existsSync(sessionFile)).toBe(false);

		const run = harness.session.prompt("fix the login bug");
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(1));

		// The reply has not arrived: this is the moment a kill -9 used to lose the prompt and the session.
		expect(existsSync(sessionFile)).toBe(true);
		const lines = sessionLines(sessionFile);
		expect(lines[0]).toMatchObject({ type: "session" });
		expect(lines.filter((line) => line.type === "message").map((line) => line.message?.role)).toEqual(["user"]);
		expect(JSON.stringify(lines)).toContain("fix the login bug");

		// A resume reads it back.
		const reopened = SessionManager.open(sessionFile);
		expect(reopened.buildSessionContext().messages.map((message) => message.role)).toEqual(["user"]);

		release(fauxAssistantMessage("done"));
		await run;
		expect(sessionLines(sessionFile).filter((line) => line.type === "message")).toHaveLength(2);
	});

	it("leaves no file for a chat that was opened, marked active and closed without a prompt", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.sessionManager.appendSessionState({ status: "active" });
		harness.sessionManager.appendModelChange(harness.getModel().provider, harness.getModel().id);
		harness.sessionManager.appendSessionState({ status: "archived" });

		expect(existsSync(harness.sessionManager.getSessionFile()!)).toBe(false);
		const sessionDir = join(harness.tempDir, "sessions");
		expect(existsSync(sessionDir) ? readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl")) : []).toEqual(
			[],
		);
	});

	it("an update restart's checkpoint writes no file for a chat nobody used", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.sessionManager.appendSessionState({ status: "active" });

		await harness.session.waitForSessionInputCheckpoint();
		expect(existsSync(harness.sessionManager.getSessionFile()!)).toBe(false);

		harness.setResponses([fauxAssistantMessage("ok")]);
		await harness.session.prompt("now it is used");
		await harness.session.waitForSessionInputCheckpoint();
		expect(existsSync(harness.sessionManager.getSessionFile()!)).toBe(true);
	});

	it("continues the newest session that has messages, skipping a newer empty one", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const sessionDir = join(harness.tempDir, "sessions");
		const used = SessionManager.create(harness.tempDir, sessionDir);
		used.appendMessage({ role: "user", content: "real work", timestamp: 1 });
		// An empty session left by an older Relay: a header and a lifecycle entry, written after the real one.
		const empty = SessionManager.create(harness.tempDir, sessionDir);
		empty.appendSessionState({ status: "active" });
		empty.flushNow();
		const future = new Date(Date.now() + 60_000);
		utimesSync(empty.getSessionFile()!, future, future);

		expect(findMostRecentSessionForCwd(sessionDir, harness.tempDir)).toBe(used.getSessionFile());
	});
});
