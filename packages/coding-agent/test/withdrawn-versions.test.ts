/**
 * The switch-off list (D-80): withdrawn, not withdrawn, an unsigned list ignored with a warning, a network failure
 * that does nothing, and the switch that keeps all of it off until the founders turn it on. Signatures come from keys
 * made in memory (release-signature-keys.ts); nothing reaches the network.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RELEASE_TRUST } from "../src/utils/release-trust.generated.js";
import {
	checkWithdrawnVersion,
	parseWithdrawnList,
	readWithdrawnList,
	refreshWithdrawnList,
	resolveWithdrawnListUrl,
	WITHDRAWN_REFRESH_INTERVAL_MS,
	type WithdrawnList,
	withdrawnCheckEnabled,
	withdrawnEntryFor,
	withdrawnNoticeText,
} from "../src/utils/withdrawn-versions.js";
import { hardwareEd25519Key, NAMESPACE, trustFor, WITHDRAWN_NAMESPACE } from "./release-signature-keys.js";

const url = "https://downloads.example.test/harness/withdrawn.json";
const arnav = hardwareEd25519Key("arnav@relayevals.com");
const cofounder = hardwareEd25519Key("cofounder@relayevals.com");
const stranger = hardwareEd25519Key("someone@example.com");
const trust = trustFor([arnav, cofounder], 2);
const on = { RELAY_WITHDRAWN_CHECK: "1" };

function listOf(issuedAt: string, withdrawn: WithdrawnList["withdrawn"]): Buffer {
	return Buffer.from(`${JSON.stringify({ version: 1, issuedAt, withdrawn }, null, 2)}\n`);
}

const bad = listOf("2026-11-02T10:00:00.000Z", [
	{ version: "0.6.130", reason: "It can delete files outside the project folder.", updateTo: "0.6.131" },
]);
const signedBy = (body: Buffer, keys = [arnav, cofounder], namespace = WITHDRAWN_NAMESPACE) =>
	keys.map((key) => key.sign(body, { namespace })).join("");

/** A fetch that serves the list and its signatures, or answers 404 for what is left out. */
function serve(body: Buffer | undefined, signature: string | undefined) {
	return vi.fn(async (input: string | URL | Request): Promise<Response> => {
		const address = String(input);
		if (address === url) return body ? new Response(new Uint8Array(body)) : new Response("nf", { status: 404 });
		if (address === `${url}.sig`) {
			return signature === undefined ? new Response("nf", { status: 404 }) : new Response(signature);
		}
		return new Response("nf", { status: 404 });
	});
}

let dir: string;
let cachePath: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "relay-withdrawn-"));
	cachePath = join(dir, "catalog", "withdrawn.json");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("the switch", () => {
	it("is off as shipped, and off without a pinned key whatever it says", () => {
		expect(RELEASE_TRUST.checkWithdrawnByDefault).toBe(false);
		expect(withdrawnCheckEnabled(RELEASE_TRUST, on)).toBe(false);
		expect(withdrawnCheckEnabled(trust, {})).toBe(false);
		expect(withdrawnCheckEnabled(trust, on)).toBe(true);
		expect(withdrawnCheckEnabled(trustFor([arnav, cofounder], 2, false, true), {})).toBe(true);
		expect(withdrawnCheckEnabled(trustFor([arnav, cofounder], 2, false, true), { RELAY_WITHDRAWN_CHECK: "0" })).toBe(
			false,
		);
	});

	it("fetches and says nothing while off", async () => {
		const fetchMock = serve(bad, signedBy(bad));
		await expect(refreshWithdrawnList({ cachePath, url, fetch: fetchMock, trust, env: {} })).resolves.toEqual({
			status: "off",
		});
		await expect(
			checkWithdrawnVersion("0.6.130", { cachePath, url, fetch: fetchMock, trust, env: {} }),
		).resolves.toEqual({});
		expect(fetchMock).not.toHaveBeenCalled();
		expect(existsSync(cachePath)).toBe(false);
	});

	it("reads relayevals.com beside the release files, or a test server on this machine", () => {
		expect(resolveWithdrawnListUrl({}, "https://relayevals.com/harness")).toBe(
			"https://relayevals.com/harness/withdrawn.json",
		);
		expect(resolveWithdrawnListUrl({}, "")).toBeUndefined();
		expect(resolveWithdrawnListUrl({ RELAY_WITHDRAWN_LIST_URL: "http://127.0.0.1:9/w.json" }, "")).toBe(
			"http://127.0.0.1:9/w.json",
		);
		expect(resolveWithdrawnListUrl({ RELAY_WITHDRAWN_LIST_URL: "http://example.com/w.json" }, "")).toBeUndefined();
	});
});

describe("a signed list", () => {
	it("tells a withdrawn version in one sentence, and offers the update", async () => {
		const result = await checkWithdrawnVersion("0.6.130", {
			cachePath,
			url,
			fetch: serve(bad, signedBy(bad)),
			trust,
			env: on,
		});
		expect(result).toEqual({
			entry: { version: "0.6.130", reason: "It can delete files outside the project folder.", updateTo: "0.6.131" },
		});
		expect(withdrawnNoticeText("0.6.130", result.entry!, "/update")).toBe(
			"Relay v0.6.130 has been withdrawn: It can delete files outside the project folder. Run /update to get v0.6.131.",
		);
		expect(withdrawnNoticeText("v0.6.130", { version: "0.6.130", reason: "it crashes on start" })).toBe(
			"Relay v0.6.130 has been withdrawn: it crashes on start. Run relay update to get the current version.",
		);
	});

	it("says nothing to a version that is not on it", async () => {
		const result = await checkWithdrawnVersion("0.6.131", {
			cachePath,
			url,
			fetch: serve(bad, signedBy(bad)),
			trust,
			env: on,
		});
		expect(result).toEqual({});
		expect(withdrawnEntryFor("0.6.130", readWithdrawnList(cachePath))?.updateTo).toBe("0.6.131");
	});

	it("is asked at most hourly, and the last good list stands in between", async () => {
		let now = Date.parse("2026-11-02T12:00:00Z");
		const fetchMock = serve(bad, signedBy(bad));
		const options = { cachePath, url, fetch: fetchMock, trust, env: on, now: () => now };
		await expect(refreshWithdrawnList(options)).resolves.toEqual({ status: "updated" });
		now += WITHDRAWN_REFRESH_INTERVAL_MS - 1;
		await expect(refreshWithdrawnList(options)).resolves.toEqual({ status: "throttled" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		now += 1;
		await expect(refreshWithdrawnList(options)).resolves.toEqual({ status: "unchanged" });
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});

	it("is not believed when it is older than the one this machine has", async () => {
		await refreshWithdrawnList({ cachePath, url, fetch: serve(bad, signedBy(bad)), trust, env: on });
		const older = listOf("2026-10-01T00:00:00.000Z", []);
		await expect(
			refreshWithdrawnList({ cachePath, url, fetch: serve(older, signedBy(older)), trust, env: on, force: true }),
		).resolves.toEqual({ status: "stale" });
		expect(withdrawnEntryFor("0.6.130", readWithdrawnList(cachePath))).toBeDefined();
	});
});

describe("a list that cannot be trusted", () => {
	it.each([
		["unsigned", undefined, "it is not signed"],
		["signed by one founder", signedBy(bad, [arnav]), "1 of the 2 people"],
		["signed by a stranger", signedBy(bad, [stranger, stranger]), "not one of Relay's release keys"],
		["signed as a release", signedBy(bad, [arnav, cofounder], NAMESPACE), "something other than a Relay release"],
		[
			"changed after it was signed",
			signedBy(listOf("2026-11-02T10:00:00.000Z", [])),
			"the signature does not match the file",
		],
	])("is ignored with a warning when %s", async (_name, signature, expected) => {
		const result = await checkWithdrawnVersion("0.6.130", {
			cachePath,
			url,
			fetch: serve(bad, signature),
			trust,
			env: on,
		});
		expect(result.entry).toBeUndefined();
		expect(result.warning).toContain("Relay ignored the list of withdrawn versions on relayevals.com");
		expect(result.warning).toContain(expected);
	});

	it("leaves the last good list in place", async () => {
		await refreshWithdrawnList({ cachePath, url, fetch: serve(bad, signedBy(bad)), trust, env: on });
		const cleared = listOf("2026-11-03T00:00:00.000Z", []);
		const result = await refreshWithdrawnList({
			cachePath,
			url,
			fetch: serve(cleared, undefined),
			trust,
			env: on,
			force: true,
		});
		expect(result.status).toBe("unsigned");
		expect(withdrawnEntryFor("0.6.130", readWithdrawnList(cachePath))).toBeDefined();
	});

	it("refuses one that is not a list", () => {
		expect(() => parseWithdrawnList({ version: 1, issuedAt: "x", withdrawn: [] })).toThrow();
		expect(() =>
			parseWithdrawnList({ version: 1, issuedAt: "2026-11-02T00:00:00Z", withdrawn: [{ version: "0.6.130" }] }),
		).toThrow();
		expect(() =>
			parseWithdrawnList({
				version: 1,
				issuedAt: "2026-11-02T00:00:00Z",
				withdrawn: [{ version: "../../etc", reason: "x" }],
			}),
		).toThrow();
	});
});

describe("when relayevals.com cannot be reached", () => {
	it("does nothing and says nothing", async () => {
		await refreshWithdrawnList({ cachePath, url, fetch: serve(bad, signedBy(bad)), trust, env: on });
		const before = readFileSync(cachePath, "utf-8");
		const failing = vi.fn(async () => {
			throw new TypeError("fetch failed");
		});
		const result = await checkWithdrawnVersion("0.6.130", {
			cachePath,
			url,
			fetch: failing,
			trust,
			env: on,
			now: () => Date.now() + 2 * WITHDRAWN_REFRESH_INTERVAL_MS,
		});
		expect(result).toEqual({
			entry: { version: "0.6.130", reason: "It can delete files outside the project folder.", updateTo: "0.6.131" },
		});
		expect(JSON.parse(readFileSync(cachePath, "utf-8")).list).toEqual(JSON.parse(before).list);
	});

	it("treats a list that is not published, or a 503, as nothing to say", async () => {
		await expect(
			refreshWithdrawnList({ cachePath, url, fetch: serve(undefined, undefined), trust, env: on }),
		).resolves.toEqual({
			status: "absent",
		});
		const busy = vi.fn(async () => new Response("busy", { status: 503 }));
		await expect(refreshWithdrawnList({ cachePath, url, fetch: busy, trust, env: on, force: true })).resolves.toEqual(
			{ status: "failed" },
		);
		await expect(
			refreshWithdrawnList({
				cachePath,
				url,
				fetch: serve(bad, signedBy(bad)),
				trust,
				env: { ...on, RELAY_OFFLINE: "1" },
			}),
		).resolves.toEqual({ status: "offline" });
	});
});
