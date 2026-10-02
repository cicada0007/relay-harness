/**
 * A Relay sign-in relayevals.com stopped accepting (HTTP 401).
 *
 * Before: plan.json was cleared and nothing else. account.json kept the dead token, `/account status` still said
 * "Signed in as @dana", every turn asked the server again with it, and nothing told the person why paid features
 * stopped. These pin the truthful version: the token goes, the handle stays for the message, the session screen says
 * so once, and `relay login` simply signs in again.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runLoginCommand } from "../src/cli/login-command.js";
import type { TerminalSignInOutcome } from "../src/cli/relay-sign-in-terminal.js";
import { APP_NAME, ENV_AGENT_DIR } from "../src/config.js";
import { FREE_PLAN, planCachePath, readPlanCache, relayPlan } from "../src/core/relay-account/plan.js";
import { signOutOfRelay } from "../src/core/relay-account/sign-out.js";
import { resolveRelayAccountStatus } from "../src/core/relay-account/status.js";
import {
	loadExpiredRelaySignIn,
	loadRelayAccount,
	markRelaySignInExpired,
	type RelayAccount,
	relayAccountPath,
	saveRelayAccount,
	takeRelaySignInExpiryNotice,
} from "../src/core/relay-account/store.js";
import { RELAY_SIGN_IN_EXPIRED_NOTICE } from "../src/core/relay-account/summary.js";
import { teamPolicy } from "../src/core/relay-account/team-policy.js";

const dirs: string[] = [];

const DANA: RelayAccount = {
	server: "https://relayevals.com",
	producerId: `producer:${"a".repeat(64)}`,
	token: "tok_live_abc",
	githubLogin: "dana",
	linkedAt: "2026-09-01T00:00:00.000Z",
};

function signedInAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-expired-"));
	dirs.push(dir);
	saveRelayAccount(DANA, relayAccountPath(dir));
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function answering(body: unknown, status = 200): { fetch: typeof globalThis.fetch; calls: () => number } {
	let calls = 0;
	const fetch = (async () => {
		calls += 1;
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}) as unknown as typeof globalThis.fetch;
	return { fetch, calls: () => calls };
}

const PRO_ANSWER = {
	plan: "pro",
	source: "personal",
	team: null,
	trial_ends_at: null,
	renews_at: "2026-11-01T00:00:00.000Z",
	limits: { queue_repositories: null, unattended: true, router: true, sandbox_checks: true },
	sandbox: null,
};

describe("a 401 from the plan service", () => {
	it("records the sign-in as expired, drops the dead token and keeps who it was", async () => {
		const agentDir = signedInAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering(PRO_ANSWER).fetch } });
		expect(readPlanCache(planCachePath(agentDir))).toBeDefined();

		const state = await relayPlan({ agentDir, ports: { fetch: answering({}, 401).fetch }, refresh: true });

		expect(state.plan).toEqual(FREE_PLAN);
		expect(state.freshness).toBe("signed-out");
		expect(state.note).toContain(`\`${APP_NAME} login\``);
		expect(readPlanCache(planCachePath(agentDir))).toBeUndefined();

		const accountPath = relayAccountPath(agentDir);
		expect(loadRelayAccount(accountPath)).toBeUndefined();
		expect(readFileSync(accountPath, "utf8")).not.toContain(DANA.token);
		expect(loadExpiredRelaySignIn(accountPath)).toMatchObject({
			server: DANA.server,
			githubLogin: "dana",
			noticeShown: false,
		});
	});

	it("stops asking the server with the dead token, and still says why", async () => {
		const agentDir = signedInAgentDir();
		await relayPlan({ agentDir, ports: { fetch: answering({}, 401).fetch }, refresh: true });

		const later = answering(PRO_ANSWER);
		const state = await relayPlan({ agentDir, ports: { fetch: later.fetch }, refresh: true });

		expect(later.calls()).toBe(0);
		expect(state.plan).toEqual(FREE_PLAN);
		expect(state.note).toContain("expired");
	});

	it("does not sign out a newer sign-in when a request for the old token comes back late", () => {
		const agentDir = signedInAgentDir();
		const accountPath = relayAccountPath(agentDir);
		saveRelayAccount({ ...DANA, token: "tok_live_new" }, accountPath);

		expect(markRelaySignInExpired(DANA.token, accountPath)).toBe(false);
		expect(loadRelayAccount(accountPath)?.token).toBe("tok_live_new");
		expect(loadExpiredRelaySignIn(accountPath)).toBeUndefined();
	});

	it("is recorded from the team policy service as well", async () => {
		const agentDir = signedInAgentDir();

		await teamPolicy({ agentDir, ports: { fetch: answering({}, 401).fetch }, refresh: true });

		expect(loadRelayAccount(relayAccountPath(agentDir))).toBeUndefined();
		expect(loadExpiredRelaySignIn(relayAccountPath(agentDir))?.githubLogin).toBe("dana");
	});
});

describe("what an expired sign-in looks like", () => {
	it("is what /account status says, instead of naming the account as signed in", () => {
		const agentDir = signedInAgentDir();
		const accountPath = relayAccountPath(agentDir);
		markRelaySignInExpired(DANA.token, accountPath);

		const status = resolveRelayAccountStatus({ accountPath });
		const text = [...status.rows.map((row) => `${row.label} ${row.value}`), ...status.notes].join("\n");

		expect(status.rows).toEqual([{ label: "Account", value: "sign-in expired (@dana)" }]);
		expect(text).not.toContain("Signed in as");
		expect(text).toContain("Your work is unaffected.");
		expect(text).toContain(`\`${APP_NAME} login\``);
	});

	it("is said on the session screen once, not on every turn", () => {
		const agentDir = signedInAgentDir();
		const accountPath = relayAccountPath(agentDir);
		expect(takeRelaySignInExpiryNotice(accountPath)).toBeUndefined();

		markRelaySignInExpired(DANA.token, accountPath);

		expect(takeRelaySignInExpiryNotice(accountPath)?.githubLogin).toBe("dana");
		expect(takeRelaySignInExpiryNotice(accountPath)).toBeUndefined();
		expect(loadExpiredRelaySignIn(accountPath)?.noticeShown).toBe(true);
		expect(RELAY_SIGN_IN_EXPIRED_NOTICE).toBe(
			`Your Relay account sign-in expired. Run \`${APP_NAME} login\` to sign in again — your work is unaffected.`,
		);
	});

	it("is replaced by the next sign-in", () => {
		const agentDir = signedInAgentDir();
		const accountPath = relayAccountPath(agentDir);
		markRelaySignInExpired(DANA.token, accountPath);

		saveRelayAccount({ ...DANA, token: "tok_live_new" }, accountPath);

		expect(loadRelayAccount(accountPath)?.token).toBe("tok_live_new");
		expect(loadExpiredRelaySignIn(accountPath)).toBeUndefined();
		expect(takeRelaySignInExpiryNotice(accountPath)).toBeUndefined();
	});

	it("is forgotten by signing out", () => {
		const agentDir = signedInAgentDir();
		const accountPath = relayAccountPath(agentDir);
		markRelaySignInExpired(DANA.token, accountPath);

		expect(signOutOfRelay(accountPath)).toEqual({ kind: "not-signed-in" });
		expect(existsSync(accountPath)).toBe(false);
	});
});

describe(`${APP_NAME} login after the sign-in expired`, () => {
	let previousAgentDir: string | undefined;
	beforeEach(() => {
		previousAgentDir = process.env[ENV_AGENT_DIR];
	});
	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
	});

	it("says it expired and signs in again, rather than claiming the machine is signed in", async () => {
		const agentDir = signedInAgentDir();
		process.env[ENV_AGENT_DIR] = agentDir;
		markRelaySignInExpired(DANA.token, relayAccountPath(agentDir));
		const out: string[] = [];
		let signIns = 0;

		const code = await runLoginCommand([], {
			env: {},
			interactive: true,
			log: (line) => out.push(line),
			error: (line) => out.push(line),
			signIn: async (): Promise<TerminalSignInOutcome> => {
				signIns += 1;
				return { kind: "linked", account: "dana" };
			},
		});

		expect(code).toBe(0);
		expect(signIns).toBe(1);
		expect(out[0]).toBe(
			"Your Relay sign-in as @dana expired: relayevals.com no longer accepts it. Signing in again replaces it.",
		);
		expect(out).not.toContain("Signed in to Relay as @dana.");
	});
});
