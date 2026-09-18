/**
 * What `/account` does with each of its verbs.
 *
 * The handler is called on a stand-in for the interactive mode, with the agent
 * directory redirected to a scratch folder, so sign-out and status act on a real
 * account file that is nowhere near this machine's config.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { loadRelayAccount, relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

type Mock = ReturnType<typeof vi.fn>;

interface AccountContext {
	showStatus: Mock;
	showError: Mock;
	echoLocalCommand: Mock;
	showRelaySignIn: Mock;
	printRelayAccountStatus: Mock;
	settingsManager: { setRelayUsageReporting: Mock; getRelayUsageReporting: () => boolean };
}

const prototype = InteractiveMode.prototype as unknown as {
	handleAccountCommand(this: AccountContext, text: string, args: string): Promise<void>;
};

let agentDir: string;
let previousAgentDir: string | undefined;

beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "relay-account-command-"));
	previousAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;
});

afterEach(() => {
	vi.unstubAllGlobals();
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(agentDir, { recursive: true, force: true });
});

function makeContext(reporting = true): AccountContext {
	return {
		showStatus: vi.fn(),
		showError: vi.fn(),
		echoLocalCommand: vi.fn(),
		showRelaySignIn: vi.fn(),
		printRelayAccountStatus: vi.fn(),
		settingsManager: { setRelayUsageReporting: vi.fn(), getRelayUsageReporting: () => reporting },
	};
}

function signIn(): void {
	saveRelayAccount(
		{
			server: "https://relayevals.com",
			producerId: `producer:${"c".repeat(64)}`,
			token: "tok_live_abc",
			githubLogin: "dana",
			linkedAt: "2026-09-15T00:00:00.000Z",
		},
		relayAccountPath(agentDir),
	);
}

describe("/account", () => {
	it("prints the status block when given no verb", async () => {
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account", "");

		expect(context.echoLocalCommand).toHaveBeenCalledWith("/account");
		expect(context.printRelayAccountStatus).toHaveBeenCalledOnce();
		expect(context.printRelayAccountStatus.mock.calls[0]?.[0]).toMatchObject({
			rows: [{ label: "Account", value: "not signed in" }],
		});
	});

	it("describes the signed-in account, with the reporting switch it was handed", async () => {
		signIn();
		const context = makeContext(false);

		await prototype.handleAccountCommand.call(context, "/account status", "status");

		const status = context.printRelayAccountStatus.mock.calls[0]?.[0] as { rows: unknown[]; notes: string[] };
		expect(status.rows[0]).toEqual({ label: "Signed in as", value: "dana" });
		expect(status.notes.join("\n")).toContain("does not report what its sessions cost");
	});

	it("opens the device sign-in screen for login", async () => {
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account login", "login");

		expect(context.showRelaySignIn).toHaveBeenCalledOnce();
	});

	it("revokes the token on the server, signs out, and says so plainly when there was nothing to sign out of", async () => {
		signIn();
		const asked: string[] = [];
		// Never the real server: a stand-in that revokes whatever it is handed.
		vi.stubGlobal("fetch", async (url: string) => {
			asked.push(String(url));
			return new Response(JSON.stringify({ revoked: true }), { status: 200 });
		});
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account logout", "logout");
		expect(asked).toEqual(["https://relayevals.com/api/cli/logout"]);
		expect(loadRelayAccount(relayAccountPath(agentDir))).toBeUndefined();
		expect(context.showStatus).toHaveBeenLastCalledWith(
			"Signed out of Relay. This machine runs as Free until it signs in again. Its token is revoked on the server as well.",
			"dim",
		);

		await prototype.handleAccountCommand.call(context, "/account logout", "logout");
		expect(asked).toHaveLength(1);
		expect(context.showStatus).toHaveBeenLastCalledWith("This machine is not signed in to Relay.", "dim");
	});

	it("signs out when the server cannot be reached, and warns that the token still works there", async () => {
		signIn();
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("fetch failed");
		});
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account logout", "logout");

		expect(loadRelayAccount(relayAccountPath(agentDir))).toBeUndefined();
		const [message, tone] = context.showStatus.mock.lastCall ?? [];
		expect(String(message)).toContain("Signed out of Relay");
		expect(String(message)).toContain("was not revoked");
		expect(tone).toBe("warning");
	});

	it("switches session cost reporting in both directions and says what it did", async () => {
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account reporting off", "Reporting   OFF");
		expect(context.settingsManager.setRelayUsageReporting).toHaveBeenLastCalledWith(false);
		expect(String(context.showStatus.mock.lastCall?.[0])).toContain("will not report what its sessions cost");

		await prototype.handleAccountCommand.call(context, "/account reporting on", "reporting on");
		expect(context.settingsManager.setRelayUsageReporting).toHaveBeenLastCalledWith(true);
		expect(String(context.showStatus.mock.lastCall?.[0])).toContain(
			"counts and money only, never your code, file names or prompts",
		);
	});

	it("names the verbs it takes when given one it does not", async () => {
		const context = makeContext();

		await prototype.handleAccountCommand.call(context, "/account refresh", "refresh");

		expect(context.showError).toHaveBeenCalledWith(
			"Usage: /account [status|login|logout|reporting on|reporting off]",
		);
		expect(context.printRelayAccountStatus).not.toHaveBeenCalled();
	});
});
