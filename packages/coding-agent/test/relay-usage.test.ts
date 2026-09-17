/**
 * What the harness is willing to say about a session, and what it costs a user.
 *
 * TWO PROPERTIES, AND THEY PULL IN DIFFERENT DIRECTIONS. The report has to be
 * useful enough that an account can see what its agents spend, and cheap enough
 * that it can never slow a session down or leak what somebody was working on.
 * So the tests are about the SHAPE of the payload — counts and money, nothing
 * else — and about every failure mode resolving quietly instead of throwing.
 *
 * The server enforces the same closure independently, with a strict schema and
 * a CHECK constraint. Neither side is the only guard.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	reportSessionUsage,
	reportSessionUsageInBackground,
	toUsagePayload,
	type UsageReportPorts,
} from "../src/core/relay-account/usage.js";
import type { SessionUsage } from "../src/core/telemetry.js";

const USAGE: SessionUsage = {
	sessionId: "3f2504e0-4f89-11d3-9a0c-0305e82c3301",
	durationMs: 812_004,
	promptCount: 12,
	runCount: 9,
	toolCallCount: 143,
	modelCallCount: 27,
	inputTokens: 918_233,
	outputTokens: 40_112,
	cacheReadTokens: 3_400_000,
	cacheWriteTokens: 22_000,
	costUsd: 4.8125,
};

const CREDENTIAL = { server: "https://relayevals.com", token: "tok_live_abc" };
const ports = (fetchImpl: unknown): UsageReportPorts => ({
	fetch: fetchImpl as typeof globalThis.fetch,
});

describe("what a finished session reports", () => {
	it("rounds money to micro-dollars exactly once", () => {
		// $4.8125 is not representable in binary; sent as a float and summed over
		// thousands of rows it produces a total that depends on the row order.
		expect(toUsagePayload(USAGE).cost_micros).toBe(4_812_500);
	});

	it("carries the counts as they were", () => {
		const payload = toUsagePayload(USAGE);

		expect(payload.tool_call_count).toBe(143);
		expect(payload.input_tokens).toBe(918_233);
		expect(payload.session_id).toBe(USAGE.sessionId);
	});

	/* A cost that arrives as NaN is a bug upstream, and sending it would either
	   be rejected by the server's schema — losing the whole session — or, worse,
	   land as a null somebody later sums. Zero is the honest floor. */
	it("turns a nonsense number into zero rather than a rejected report", () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, -0.5]) {
			expect(toUsagePayload({ ...USAGE, costUsd: bad }).cost_micros).toBe(0);
			expect(toUsagePayload({ ...USAGE, runCount: bad }).run_count).toBe(0);
		}
	});

	/* The bounds mirror the server's schema and exist because exceeding them
	   costs the whole row. A session with a million tool calls has already gone
	   wrong; a clamped figure for it beats nothing at all. */
	it("clamps to what the server will accept instead of losing the session", () => {
		expect(toUsagePayload({ ...USAGE, toolCallCount: 5_000_000 }).tool_call_count).toBe(1_000_000);
		expect(toUsagePayload({ ...USAGE, costUsd: 9e12 }).cost_micros).toBe(1_000_000_000_000);
	});

	it("sends whole numbers, never fractions", () => {
		expect(toUsagePayload({ ...USAGE, promptCount: 3.7 }).prompt_count).toBe(3);
	});

	/* THE PRIVACY PROPERTY, ASSERTED ABOUT THE PAYLOAD RATHER THAN PROMISED.
	   Every value on the wire is a number except the session UUID; there is no
	   field a path, a prompt, a branch or a repository could travel in. */
	it("puts nothing on the wire but numbers and a UUID", () => {
		const payload: Record<string, unknown> = { ...toUsagePayload(USAGE) };

		for (const [key, value] of Object.entries(payload)) {
			if (key === "session_id") {
				expect(value).toMatch(/^[0-9a-f-]{36}$/iu);
				continue;
			}
			expect(typeof value, `${key} is not a number`).toBe("number");
		}
	});
});

describe("what reporting a session costs the user", () => {
	it("posts to the account server with the bearer token", async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });

		const outcome = await reportSessionUsage(ports(fetchMock), CREDENTIAL, USAGE);

		expect(outcome).toEqual({ kind: "sent" });
		const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
		expect(url).toBe("https://relayevals.com/api/usage");
		expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok_live_abc");
		expect((init.headers as Record<string, string>)["x-relay-version"]).toMatch(/^\d+\.\d+\.\d+/u);
		expect(JSON.parse(String(init.body)).cost_micros).toBe(4_812_500);
	});

	/* Every one of these is a normal Tuesday: offline, on a plane, behind a
	   proxy, signed out, rate limited, our own outage. None of them may reach
	   the user, and none of them may be retried — a queue would make this
	   capable of delaying a session, which is the one thing it may not do. */
	it("swallows a refusal", async () => {
		const outcome = await reportSessionUsage(
			ports(vi.fn().mockResolvedValue({ ok: false, status: 401 })),
			CREDENTIAL,
			USAGE,
		);

		expect(outcome).toEqual({ kind: "refused", status: 401 });
	});

	it("swallows an unreachable server without throwing", async () => {
		const outcome = await reportSessionUsage(
			ports(vi.fn().mockRejectedValue(new Error("getaddrinfo ENOTFOUND"))),
			CREDENTIAL,
			USAGE,
		);

		expect(outcome).toEqual({ kind: "unreachable" });
	});

	it("REGRESSION GUARD: never rejects, whatever fetch does", async () => {
		for (const impl of [
			() => {
				throw new Error("synchronous explosion");
			},
			vi.fn().mockRejectedValue("not even an Error"),
			vi.fn().mockResolvedValue(null),
		]) {
			await expect(reportSessionUsage(ports(impl), CREDENTIAL, USAGE)).resolves.toBeDefined();
		}
	});
});

/**
 * The two ways this sends nothing, and the one way it sends something.
 *
 * Both silences matter. Signed out is the supported way to use the harness —
 * offline and unaccounted for — and it must stay completely quiet. Opted out is
 * somebody having said no, which is the end of the matter and not a thing to
 * ask again about.
 */
describe("when a session is reported at all", () => {
	const account = {
		server: "https://relayevals.com",
		producerId: "producer:abc",
		token: "tok_live_abc",
		githubLogin: "dana",
		linkedAt: "2026-09-01T00:00:00.000Z",
	};

	function agentDir(withAccount: boolean): string {
		const dir = mkdtempSync(join(tmpdir(), "relay-usage-"));
		if (withAccount) {
			mkdirSync(join(dir, "relay-account"), { recursive: true });
			writeFileSync(join(dir, "relay-account", "account.json"), JSON.stringify(account));
		}
		return dir;
	}

	const settings = (enabled: boolean) => ({ getRelayUsageReporting: () => enabled });

	it("reports when signed in and not opted out", async () => {
		const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });

		reportSessionUsageInBackground({
			agentDir: agentDir(true),
			settingsManager: settings(true),
			usage: USAGE,
			ports: ports(fetchMock),
		});
		await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

		expect(fetchMock.mock.calls[0]?.[0]).toBe("https://relayevals.com/api/usage");
	});

	it("sends nothing when the machine is signed out", async () => {
		const fetchMock = vi.fn();

		reportSessionUsageInBackground({
			agentDir: agentDir(false),
			settingsManager: settings(true),
			usage: USAGE,
			ports: ports(fetchMock),
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends nothing when somebody opted out", async () => {
		const fetchMock = vi.fn();

		reportSessionUsageInBackground({
			agentDir: agentDir(true),
			settingsManager: settings(false),
			usage: USAGE,
			ports: ports(fetchMock),
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(fetchMock).not.toHaveBeenCalled();
	});

	/* Returns void so that no caller can await it even by accident. A session is
	   ending; what it cost is never worth holding that up. */
	it("REGRESSION GUARD: returns nothing to await", () => {
		const returned = reportSessionUsageInBackground({
			agentDir: agentDir(true),
			settingsManager: settings(true),
			usage: USAGE,
			ports: ports(vi.fn().mockResolvedValue({ ok: true, status: 204 })),
		});

		expect(returned).toBeUndefined();
	});

	it("REGRESSION GUARD: survives a settings store that throws", () => {
		expect(() =>
			reportSessionUsageInBackground({
				agentDir: agentDir(true),
				settingsManager: {
					getRelayUsageReporting: () => {
						throw new Error("unreadable home directory");
					},
				},
				usage: USAGE,
				ports: ports(vi.fn()),
			}),
		).not.toThrow();
	});
});
