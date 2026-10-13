import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claimMessage, relayServerOrigin } from "../src/core/relay-account/constants.js";
import {
	awaitDeviceGrant,
	type DeviceLoginPorts,
	type DeviceStart,
	machineLabel,
	startDeviceLogin,
} from "../src/core/relay-account/device-login.js";
import { loadOrCreateProducerIdentity, loadProducerIdentity, signClaim } from "../src/core/relay-account/identity.js";

const dirs: string[] = [];
function scratchKey(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-account-"));
	dirs.push(dir);
	return join(dir, "relay-account", "producer.pem");
}

/** A wire that answers from a queue, so a whole poll runs in microseconds. */
function fakePorts(responses: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
	const calls: Array<{ url: string; body: unknown }> = [];
	let clock = 0;
	const ports: DeviceLoginPorts = {
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url: String(url), body: JSON.parse(String(init.body ?? "{}")) });
			const next = responses.shift() ?? { status: 500 };
			return {
				status: next.status,
				headers: { get: (k: string) => next.headers?.[k.toLowerCase()] ?? null },
				json: async () => next.body ?? {},
			};
		}) as unknown as typeof globalThis.fetch,
		// Time only moves when the client sleeps, so a 15-minute timeout is instant.
		sleep: async (ms: number) => {
			clock += ms;
		},
		now: () => clock,
		env: { RELAY_SERVER: "https://relay.test" },
		hostname: () => "Dana's MacBook Pro.local",
	};
	return { ports, calls };
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe("producer identity", () => {
	it("mints a key the server's own shape check accepts", () => {
		const identity = loadOrCreateProducerIdentity(scratchKey());
		expect(identity.producerId).toMatch(/^producer:[a-f0-9]{64}$/u);
		expect(identity.publicKeyPem).toContain("BEGIN PUBLIC KEY");
	});

	it("reuses the key it already has, so a machine keeps one identity", () => {
		const path = scratchKey();
		expect(loadOrCreateProducerIdentity(path).producerId).toBe(loadOrCreateProducerIdentity(path).producerId);
	});

	it("is not readable by anyone else", () => {
		const path = scratchKey();
		loadOrCreateProducerIdentity(path);
		expect(statSync(path).mode & 0o077).toBe(0);
	});

	it("mints nothing until a login is attempted", () => {
		expect(loadProducerIdentity(scratchKey())).toBeUndefined();
	});

	it("signs a claim the public half verifies — this is what the server checks", () => {
		const identity = loadOrCreateProducerIdentity(scratchKey());
		const message = claimMessage({
			origin: "https://relay.test",
			producerId: identity.producerId,
			nonce: "a-nonce-long-enough-to-pass",
		});
		const signature = Buffer.from(signClaim(identity, message), "base64");
		expect(verify(null, Buffer.from(message, "utf8"), createPublicKey(identity.publicKeyPem), signature)).toBe(true);
	});

	it("rejects a signature over a different origin", () => {
		const identity = loadOrCreateProducerIdentity(scratchKey());
		const signed = claimMessage({
			origin: "https://relay.test",
			producerId: identity.producerId,
			nonce: "n-nonce-value",
		});
		const other = claimMessage({
			origin: "https://evil.test",
			producerId: identity.producerId,
			nonce: "n-nonce-value",
		});
		const signature = Buffer.from(signClaim(identity, signed), "base64");
		expect(verify(null, Buffer.from(other, "utf8"), createPublicKey(identity.publicKeyPem), signature)).toBe(false);
	});
});

describe("relayServerOrigin", () => {
	it("defaults to the product's own origin", () => {
		expect(relayServerOrigin({})).toBe("https://relayevals.com");
	});

	it("honours an override and strips a trailing slash, so the signed origin matches the URL", () => {
		expect(relayServerOrigin({ RELAY_SERVER: "https://staging.test/" })).toBe("https://staging.test");
	});
});

describe("startDeviceLogin", () => {
	it("spends the nonce immediately, in one round trip", async () => {
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{
				status: 200,
				body: {
					device_code: "dc",
					user_code: "RLAY-A1B2-C3D4",
					verification_uri: "https://relay.test/device",
					expires_in: 900,
					interval: 5,
				},
			},
		]);
		const identity = loadOrCreateProducerIdentity(scratchKey());
		const outcome = await startDeviceLogin(identity, ports, new AbortController().signal);
		expect(outcome.kind).toBe("started");
		expect(calls.map((c) => c.url)).toEqual([
			"https://relay.test/api/device/challenge",
			"https://relay.test/api/device/start",
		]);
	});

	it("reads the page with the code filled in, when the server sends one on its own origin", async () => {
		const { ports } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{
				status: 200,
				body: {
					device_code: "dc",
					user_code: "RLAY-A1B2-C3D4",
					verification_uri: "https://relay.test/device",
					verification_uri_complete: "https://relay.test/device?code=RLAY-A1B2-C3D4",
				},
			},
		]);
		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
		);

		expect(outcome).toMatchObject({
			kind: "started",
			start: {
				verificationUri: "https://relay.test/device",
				verificationUriComplete: "https://relay.test/device?code=RLAY-A1B2-C3D4",
			},
		});
	});

	it("ignores a prefilled page that is not on the server's origin, and keeps the short one", async () => {
		/* The prefilled page is opened without anyone reading it first. One somewhere else, one that only starts like
		   the origin, one hiding another host behind a user name, and one that is not a URL at all are all dropped; an
		   older server sends none, which is the same answer. */
		for (const foreign of [
			"https://evil.test/device?code=RLAY-A1B2-C3D4",
			"https://relay.test.evil.test/device?code=RLAY-A1B2-C3D4",
			"https://relay.test@evil.test/device?code=RLAY-A1B2-C3D4",
			"http://relay.test/device?code=RLAY-A1B2-C3D4",
			"-a Calculator",
			42,
			undefined,
		]) {
			const { ports } = fakePorts([
				{ status: 200, body: { nonce: "nonce-value-long-enough" } },
				{
					status: 200,
					body: {
						device_code: "dc",
						user_code: "RLAY-A1B2-C3D4",
						verification_uri: "https://relay.test/device",
						verification_uri_complete: foreign,
					},
				},
			]);
			const outcome = await startDeviceLogin(
				loadOrCreateProducerIdentity(scratchKey()),
				ports,
				new AbortController().signal,
			);

			expect(outcome.kind).toBe("started");
			if (outcome.kind !== "started") continue;
			expect(outcome.start.verificationUri).toBe("https://relay.test/device");
			expect(outcome.start).not.toHaveProperty("verificationUriComplete");
		}
	});

	it("sends only the fields the server's strict schema allows", async () => {
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 200, body: { device_code: "dc", user_code: "RLAY-A1B2-C3D4" } },
		]);
		await startDeviceLogin(loadOrCreateProducerIdentity(scratchKey()), ports, new AbortController().signal);
		const sent = Object.keys(calls[1]?.body as object).sort();
		expect(sent).toEqual(
			["machine_label", "nonce", "platform", "producer_id", "public_key_pem", "relay_version", "signature"].sort(),
		);
	});

	it("labels the machine with its hostname, for its owner's list of machines", async () => {
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 200, body: { device_code: "dc", user_code: "RLAY-A1B2-C3D4" } },
		]);
		await startDeviceLogin(loadOrCreateProducerIdentity(scratchKey()), ports, new AbortController().signal);

		expect((calls[1]?.body as Record<string, unknown>).machine_label).toBe("Dana's MacBook Pro.local");
		// The challenge carries nothing about the machine.
		expect(calls[0]?.body).toEqual({});
	});

	it("says why the sign-in started, and asks again without it, then without the label, of a stricter server (D-71)", async () => {
		/* Today's site refuses a field it does not know with a 400 that comes before the nonce is spent. The reason
		   goes first, so a site that knows the label but not the reason still gets the label. */
		for (const reason of ["spend-gate", "heads-up", "grace", "first-run", "login"] as const) {
			const { ports, calls } = fakePorts([
				{ status: 200, body: { nonce: "nonce-value-long-enough" } },
				{ status: 200, body: { device_code: "dc", user_code: "RLAY-A1B2-C3D4" } },
			]);
			await startDeviceLogin(
				loadOrCreateProducerIdentity(scratchKey()),
				ports,
				new AbortController().signal,
				reason,
			);
			expect((calls[1]?.body as Record<string, unknown>).reason).toBe(reason);
		}
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 400, body: { error: "invalid_request" } },
			{ status: 400, body: { error: "invalid_request" } },
			{ status: 200, body: { device_code: "dc", user_code: "RLAY-A1B2-C3D4" } },
		]);
		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
			"spend-gate",
		);
		expect(outcome.kind).toBe("started");
		expect(
			calls
				.slice(1)
				.map((call) => [
					(call.body as Record<string, unknown>).reason ?? null,
					(call.body as Record<string, unknown>).machine_label ?? null,
				]),
		).toEqual([
			["spend-gate", "Dana's MacBook Pro.local"],
			[null, "Dana's MacBook Pro.local"],
			[null, null],
		]);
		expect(new Set(calls.slice(1).map((call) => (call.body as Record<string, unknown>).nonce))).toEqual(
			new Set(["nonce-value-long-enough"]),
		);
	});

	it("asks again without the label when an older server refuses a field it does not know", async () => {
		/* The server's schema is strict, and one from before the label answers
		   400 — before it spends the nonce. The same request without the label is
		   the one it always accepted, so the sign-in goes on. */
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 400, body: { error: "invalid_request" } },
			{ status: 200, body: { device_code: "dc", user_code: "RLAY-A1B2-C3D4" } },
		]);
		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
		);

		expect(outcome.kind).toBe("started");
		expect(calls.map((c) => c.url)).toEqual([
			"https://relay.test/api/device/challenge",
			"https://relay.test/api/device/start",
			"https://relay.test/api/device/start",
		]);
		expect(calls[1]?.body).toHaveProperty("machine_label");
		expect(calls[2]?.body).not.toHaveProperty("machine_label");
		expect((calls[2]?.body as Record<string, unknown>).nonce).toBe("nonce-value-long-enough");
	});

	it("sends no label when the hostname has nothing printable in it, and asks only once", async () => {
		const { ports, calls } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 400, body: { error: "invalid_request" } },
		]);
		ports.hostname = () => "\u0000\u200b";

		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
		);

		expect(outcome.kind).toBe("unreachable");
		expect(calls).toHaveLength(2);
		expect(calls[1]?.body).not.toHaveProperty("machine_label");
	});
});

describe("machineLabel", () => {
	it("keeps a hostname as it is", () => {
		expect(machineLabel("build-box-01")).toBe("build-box-01");
		expect(machineLabel("Dana’s MacBook Pro")).toBe("Dana’s MacBook Pro");
	});

	it("takes out what is not printable and makes whitespace one space", () => {
		expect(machineLabel("  studio\n\tbox\u0007 ")).toBe("studio box");
		// Bidirectional overrides and zero-width characters can make a name read as another.
		expect(machineLabel("lap\u202etop\u200b")).toBe("laptop");
		expect(machineLabel("\u0000\u0001")).toBeUndefined();
		expect(machineLabel("   ")).toBeUndefined();
	});

	it("cuts at 64 characters, never inside one", () => {
		expect(machineLabel("a".repeat(100))).toBe("a".repeat(64));
		const emoji = "😀".repeat(70);
		const label = machineLabel(emoji) ?? "";
		expect(Array.from(label)).toHaveLength(64);
		expect(label).toBe("😀".repeat(64));
	});

	it("reports a refused claim as refused, not as an outage", async () => {
		const { ports } = fakePorts([
			{ status: 200, body: { nonce: "nonce-value-long-enough" } },
			{ status: 401, body: { error: "invalid_claim" } },
		]);
		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
		);
		expect(outcome.kind).toBe("rejected");
	});

	it("never throws when the server is unreachable", async () => {
		const ports: DeviceLoginPorts = {
			fetch: (async () => {
				throw new Error("ENOTFOUND");
			}) as unknown as typeof globalThis.fetch,
			sleep: async () => {},
			now: () => 0,
			env: {},
		};
		const outcome = await startDeviceLogin(
			loadOrCreateProducerIdentity(scratchKey()),
			ports,
			new AbortController().signal,
		);
		expect(outcome.kind).toBe("unreachable");
	});
});

describe("awaitDeviceGrant", () => {
	const start: DeviceStart = {
		deviceCode: "dc",
		userCode: "RLAY-A1B2-C3D4",
		verificationUri: "https://relay.test/device",
		expiresInSeconds: 900,
		intervalSeconds: 5,
	};

	it("waits through pending polls and returns the grant", async () => {
		const { ports, calls } = fakePorts([
			{ status: 400, body: { error: "authorization_pending" } },
			{ status: 400, body: { error: "authorization_pending" } },
			{ status: 200, body: { access_token: "tok", producer_id: "producer:abc", github_login: "octocat" } },
		]);
		const outcome = await awaitDeviceGrant(start, ports, new AbortController().signal);
		expect(outcome).toEqual({ kind: "granted", token: "tok", producerId: "producer:abc", githubLogin: "octocat" });
		expect(calls).toHaveLength(3);
	});

	it("treats a missing github login as signed in, not as a failure", async () => {
		const { ports } = fakePorts([{ status: 200, body: { access_token: "tok", producer_id: "producer:abc" } }]);
		const outcome = await awaitDeviceGrant(start, ports, new AbortController().signal);
		expect(outcome).toMatchObject({ kind: "granted", githubLogin: null });
	});

	it("backs off when told to slow down", async () => {
		const { ports } = fakePorts([
			{ status: 400, body: { error: "slow_down" } },
			{ status: 200, body: { access_token: "tok", producer_id: "producer:abc" } },
		]);
		expect((await awaitDeviceGrant(start, ports, new AbortController().signal)).kind).toBe("granted");
	});

	it("gives up when the code expires rather than polling a dead code forever", async () => {
		const { ports } = fakePorts(
			Array.from({ length: 500 }, () => ({ status: 400, body: { error: "authorization_pending" } })),
		);
		expect((await awaitDeviceGrant(start, ports, new AbortController().signal)).kind).toBe("expired");
	});

	it("explains a machine that is already somebody else's, rather than echoing the error name", async () => {
		const { ports } = fakePorts([{ status: 409, body: { error: "producer_already_claimed" } }]);
		const outcome = await awaitDeviceGrant(start, ports, new AbortController().signal);
		expect(outcome).toEqual({
			kind: "error",
			detail: "this machine is already linked to another Relay account — sign in as that GitHub user",
			// D-72: counted as SIGNIN_DENIED, not as a site out of reach.
			cause: "already-claimed",
		});
	});

	it("reads a declined code as its own outcome, so a new code is one key away (PROV-06)", async () => {
		const { ports } = fakePorts([{ status: 400, body: { error: "access_denied" } }]);
		expect(await awaitDeviceGrant(start, ports, new AbortController().signal)).toEqual({ kind: "denied" });
	});

	it("reads the server's expired_token as expired", async () => {
		const { ports } = fakePorts([{ status: 400, body: { error: "expired_token" } }]);
		expect((await awaitDeviceGrant(start, ports, new AbortController().signal)).kind).toBe("expired");
	});

	it("stops the moment the user cancels", async () => {
		const controller = new AbortController();
		const { ports } = fakePorts([{ status: 400, body: { error: "authorization_pending" } }]);
		controller.abort();
		expect((await awaitDeviceGrant(start, ports, controller.signal)).kind).toBe("cancelled");
	});

	it("rides out a transient network failure instead of abandoning the login", async () => {
		let call = 0;
		let clock = 0;
		const ports: DeviceLoginPorts = {
			fetch: (async () => {
				call += 1;
				if (call <= 2) throw new Error("ECONNRESET");
				return {
					status: 200,
					headers: { get: () => null },
					json: async () => ({ access_token: "tok", producer_id: "producer:abc" }),
				};
			}) as unknown as typeof globalThis.fetch,
			sleep: async (ms: number) => {
				clock += ms;
			},
			now: () => clock,
			env: {},
		};
		expect((await awaitDeviceGrant(start, ports, new AbortController().signal)).kind).toBe("granted");
	});
});
