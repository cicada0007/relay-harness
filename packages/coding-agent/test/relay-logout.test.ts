/**
 * SIGNING OUT TELLS THE SERVER, AND NEVER WAITS ON IT.
 *
 * Before this, sign-out deleted account.json and nothing else, so the token in
 * it went on working on the server for as long as any copy of the file
 * existed. The cases here are the two halves of the fix: the server is asked to
 * revoke the token BEFORE the files go, and the files go whatever the server
 * answers — including no answer at all — with the result saying which.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runLogoutCommand } from "../src/cli/logout-command.js";
import { describeRelayLogout, LOGOUT_PATH, logOutOfRelay } from "../src/core/relay-account/logout.js";
import { planCachePath, writePlanCache } from "../src/core/relay-account/plan.js";
import { loadRelayAccount, saveRelayAccount } from "../src/core/relay-account/store.js";

const dirs: string[] = [];

interface Seen {
	url: string;
	init: RequestInit;
	/** Whether the account was still on disk when the server was asked. */
	accountOnDisk: boolean;
}

function scratch(server = "https://accounts.test"): { agentDir: string; accountPath: string } {
	const agentDir = mkdtempSync(join(tmpdir(), "relay-logout-"));
	dirs.push(agentDir);
	const accountPath = join(agentDir, "relay-account", "account.json");
	saveRelayAccount(
		{
			server,
			producerId: `producer:${"d".repeat(64)}`,
			token: "tok_live_logout",
			githubLogin: "dana",
			linkedAt: "2026-09-18T00:00:00.000Z",
		},
		accountPath,
	);
	return { agentDir, accountPath };
}

/** A server that answers `status`, and remembers what it was asked. */
function server(accountPath: string, status = 200): { fetch: typeof globalThis.fetch; seen: Seen[] } {
	const seen: Seen[] = [];
	const fetch = (async (url: string, init: RequestInit) => {
		seen.push({ url: String(url), init, accountOnDisk: existsSync(accountPath) });
		return new Response(JSON.stringify(status === 200 ? { revoked: true } : { error: "unavailable" }), { status });
	}) as unknown as typeof globalThis.fetch;
	return { fetch, seen };
}

afterEach(() => {
	vi.useRealTimers();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("signing out", () => {
	it("asks the account's server to revoke the token, and only then removes it here", async () => {
		const { accountPath } = scratch();
		const { fetch, seen } = server(accountPath);

		const result = await logOutOfRelay({ accountPath, fetch });

		expect(result).toEqual({ kind: "signed-out", revoked: true });
		expect(seen).toHaveLength(1);
		// The token's own server, the one it was minted on.
		expect(seen[0]?.url).toBe(`https://accounts.test${LOGOUT_PATH}`);
		expect(seen[0]?.init.method).toBe("POST");
		expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer tok_live_logout");
		expect(seen[0]?.init.body).toBeUndefined();
		// BEFORE: a token that is already gone from disk cannot be revoked by anyone.
		expect(seen[0]?.accountOnDisk).toBe(true);
		expect(loadRelayAccount(accountPath)).toBeUndefined();
	});

	it("sends the token nowhere when the account file does not say which server it came from", async () => {
		// An older file with no server: guessing would hand the token to whatever
		// RELAY_SERVER says today, which may not be where it was minted.
		const { accountPath } = scratch("");
		const { fetch, seen } = server(accountPath);

		const result = await logOutOfRelay({ accountPath, fetch });

		expect(seen).toHaveLength(0);
		expect(result).toEqual({
			kind: "signed-out",
			revoked: false,
			reason: "the account file does not record which server it was signed in to",
		});
		expect(loadRelayAccount(accountPath)).toBeUndefined();
	});

	it("still signs out when the server cannot be reached, and says the token was not revoked", async () => {
		const { agentDir, accountPath } = scratch();
		writePlanCache(
			{
				server: "https://accounts.test",
				producerId: `producer:${"d".repeat(64)}`,
				fetchedAt: new Date().toISOString(),
				plan: {
					plan: "pro",
					source: "personal",
					team: null,
					seats: null,
					trialEndsAt: null,
					renewsAt: null,
					limits: { queueRepositories: null, unattended: true, router: true, sandboxChecks: true, runners: false },
					sandbox: null,
				},
			},
			planCachePath(agentDir),
		);
		const unreachable = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof globalThis.fetch;

		const result = await logOutOfRelay({ accountPath, fetch: unreachable });

		expect(result).toMatchObject({ kind: "signed-out", revoked: false });
		expect(loadRelayAccount(accountPath)).toBeUndefined();
		// The cached plan is the account's, and goes with it whatever the server said.
		expect(existsSync(planCachePath(agentDir))).toBe(false);
		const said = describeRelayLogout(result);
		expect(said).toContain("Signed out of Relay");
		expect(said).toContain("was not revoked");
		expect(said).toContain("fetch failed");
		expect(said).toContain("still works");
		// relayevals.com has no page that revokes one machine's token, so none is promised.
		expect(said).not.toContain("relayevals.com");
	});

	it("does not call a refusal a revocation", async () => {
		for (const status of [429, 500, 503]) {
			const { accountPath } = scratch();
			const { fetch } = server(accountPath, status);

			const result = await logOutOfRelay({ accountPath, fetch });

			expect(result, String(status)).toEqual({
				kind: "signed-out",
				revoked: false,
				reason: `the server answered HTTP ${status}`,
			});
			expect(loadRelayAccount(accountPath), String(status)).toBeUndefined();
		}
	});

	it("gives up on a server that does not answer, after a few seconds, and signs out anyway", async () => {
		vi.useFakeTimers();
		const { accountPath } = scratch();
		const hanging = ((_url: string, init: RequestInit) =>
			new Promise((_resolve, reject) => {
				init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			})) as unknown as typeof globalThis.fetch;

		const pending = logOutOfRelay({ accountPath, fetch: hanging });
		await vi.advanceTimersByTimeAsync(5_000);
		const result = await pending;

		expect(result).toMatchObject({ kind: "signed-out", revoked: false });
		expect(result.kind === "signed-out" && !result.revoked ? result.reason : "").toContain("did not answer");
		expect(loadRelayAccount(accountPath)).toBeUndefined();
	});

	it("sends nothing when this machine is not signed in", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "relay-logout-"));
		dirs.push(agentDir);
		const accountPath = join(agentDir, "relay-account", "account.json");
		const { fetch, seen } = server(accountPath);

		const result = await logOutOfRelay({ accountPath, fetch });

		expect(result).toEqual({ kind: "not-signed-in" });
		expect(seen).toEqual([]);
		expect(describeRelayLogout(result)).toBe("This machine is not signed in to Relay.");
	});

	it("says what a signed-out machine now is", () => {
		const said = describeRelayLogout({ kind: "signed-out", revoked: true });

		expect(said).toContain("Signed out of Relay");
		expect(said).toContain("runs as Free");
		expect(said).toContain("revoked on the server");
	});
});

describe("relay logout", () => {
	it("signs out, prints the sentence and exits zero, even when the token was not revoked", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const revoked = scratch();
			expect(
				await runLogoutCommand([], { accountPath: revoked.accountPath, fetch: server(revoked.accountPath).fetch }),
			).toBe(0);
			expect(String(log.mock.lastCall?.[0])).toContain("revoked on the server");

			const offline = scratch();
			const refused = server(offline.accountPath, 503).fetch;
			expect(await runLogoutCommand([], { accountPath: offline.accountPath, fetch: refused })).toBe(0);
			expect(String(error.mock.lastCall?.[0])).toContain("was not revoked");
			expect(loadRelayAccount(offline.accountPath)).toBeUndefined();
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});

	it("takes no arguments: provider sign-out is not this command", async () => {
		const { accountPath } = scratch();
		const { fetch, seen } = server(accountPath);

		await expect(runLogoutCommand(["--provider", "anthropic"], { accountPath, fetch })).rejects.toThrow(
			"Usage: relay logout",
		);
		expect(seen).toEqual([]);
		expect(loadRelayAccount(accountPath)).toBeDefined();
	});
});
