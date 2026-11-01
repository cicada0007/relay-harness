/** Decision 21: a failure reads as one sentence with the command; raw git output goes to the client log. */

import { describe, expect, it } from "vitest";
import { chatSessionClosedMessage, plainFailure } from "../src/core/friendly-errors.js";

describe("plainFailure", () => {
	it("keeps a message already written for a person", () => {
		expect(plainFailure("I couldn't start it", new Error("Your plan has no unattended runs."))).toBe(
			"I couldn't start it: Your plan has no unattended runs.",
		);
	});

	it("turns git's raw failure (founder screenshot 1) into its one line and the command", () => {
		const error = new Error(
			"Command failed: git rev-parse --abbrev-ref HEAD\nfatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.\nUse '--' to separate paths from revisions, like this:",
		);
		const line = plainFailure("I couldn't start it", error);
		expect(line).toBe(
			`I couldn't start it: git said "ambiguous argument 'HEAD': unknown revision or path not in the working tree". Run relay doctor to check this machine; the full error is in the client log.`,
		);
		expect(line).not.toContain("Command failed");
	});

	it("never shows a stack or a path", () => {
		const error = new Error("ENOENT: no such file or directory, open '/Users/x/.relay/agent/supervisor/q.json'");
		const line = plainFailure("I couldn't queue it", error);
		expect(line).not.toContain("/Users/x");
		expect(line).toContain("relay doctor");
	});
});

describe("chatSessionClosedMessage", () => {
	it("is one line with the command that carries on, for every cause", () => {
		for (const cause of [
			"killed",
			"shutdown",
			"completed",
			"replaced",
			"update",
			"update-reconnect-failed",
			"connection-lost",
		] as const) {
			const line = chatSessionClosedMessage(cause);
			expect(line).not.toMatch(/\n|\/Users|\.jsonl|Session ID|Diagnostic log/u);
			expect(line).toContain("relay --continue");
		}
	});
});
