import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	downloadVerifiedReleaseTarball,
	findSha256SumsEntry,
	ReleaseSignatureError,
} from "../src/utils/self-update-download.js";
import type { SelfUpdateRelease } from "../src/utils/version-check.js";
import { createFakeRelease, type FakeRelease, fakeReleaseFetch } from "./release-fixtures.js";
import { hardwareEd25519Key, trustFor } from "./release-signature-keys.js";

const baseUrl = "https://downloads.example.test/relay";

function toSelfUpdateRelease(release: FakeRelease): SelfUpdateRelease {
	return {
		version: release.version,
		tarballUrl: release.tarballUrl,
		tarballFile: release.file,
		manifestSha256: release.sha256,
		checksumsUrl: release.checksumsUrl,
		manifestFile: "latest.json",
		manifestBytesSha256: release.manifestSha256,
	};
}

describe("downloadVerifiedReleaseTarball", () => {
	let tempDir: string;
	let destination: string;
	let release: FakeRelease;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "relay-update-download-"));
		release = createFakeRelease({ baseUrl, version: "1.2.4" });
		destination = join(tempDir, release.file);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("writes the tarball once it matches SHA256SUMS and the manifest", async () => {
		const fetchMock = fakeReleaseFetch(release);
		vi.stubGlobal("fetch", fetchMock);

		await downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3");

		expect(readFileSync(destination)).toEqual(release.tarball);
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([release.checksumsUrl, release.tarballUrl]);
	});

	it("refuses a tarball whose bytes do not match the published SHA-256", async () => {
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { tarball: () => new Response("tampered tarball") }));

		await expect(downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3")).rejects.toThrow(
			"failed SHA-256 verification",
		);
		expect(existsSync(destination)).toBe(false);
	});

	it("refuses when SHA256SUMS does not list the tarball", async () => {
		vi.stubGlobal(
			"fetch",
			fakeReleaseFetch(release, { checksums: () => new Response(`${"0".repeat(64)}  other.tgz\n`) }),
		);

		await expect(downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3")).rejects.toThrow(
			"was not found in",
		);
		expect(existsSync(destination)).toBe(false);
	});

	it("refuses when SHA256SUMS and the manifest disagree", async () => {
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(
			downloadVerifiedReleaseTarball(
				{ ...toSelfUpdateRelease(release), manifestSha256: "f".repeat(64) },
				destination,
				"1.2.3",
			),
		).rejects.toThrow("disagree");
		expect(existsSync(destination)).toBe(false);
	});

	it.each([
		["checksums", "SHA256SUMS"],
		["tarball", ".tgz"],
	] as const)("refuses when the %s download fails", async (route, expected) => {
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { [route]: () => new Response("gone", { status: 404 }) }));

		await expect(downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3")).rejects.toThrow(
			expected,
		);
		expect(existsSync(destination)).toBe(false);
	});

	it("matches SHA256SUMS entries on the file column only", () => {
		const checksums = `${"a".repeat(64)}  relay-worker-1.2.4.tgz.sig\n${"B".repeat(64)}  relay-worker-1.2.4.tgz\n`;
		expect(findSha256SumsEntry(checksums, "relay-worker-1.2.4.tgz")).toBe("b".repeat(64));
		expect(findSha256SumsEntry(checksums, "relay-worker")).toBeUndefined();
	});
});

describe("downloadVerifiedReleaseTarball with release signatures (D-78)", () => {
	const arnav = hardwareEd25519Key("arnav@relayevals.com");
	const cofounder = hardwareEd25519Key("cofounder@relayevals.com");
	const stranger = hardwareEd25519Key("someone@example.com");
	const trust = trustFor([arnav, cofounder], 2);
	let tempDir: string;
	let destination: string;
	let release: FakeRelease;
	const signed = (keys = [arnav, cofounder]) => keys.map((key) => key.sign(Buffer.from(release.checksums))).join("");

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "relay-update-signature-"));
		release = createFakeRelease({ baseUrl, version: "1.2.4" });
		destination = join(tempDir, release.file);
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		rmSync(tempDir, { recursive: true, force: true });
	});

	const fetchSignature = (fetchMock: ReturnType<typeof fakeReleaseFetch>) =>
		fetchMock.mock.calls.some(([url]) => String(url).endsWith("SHA256SUMS.sig"));

	it("fetches and says nothing more while no release key is pinned", async () => {
		const fetchMock = fakeReleaseFetch(release);
		vi.stubGlobal("fetch", fetchMock);

		const result = await downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3", {
			trust: trustFor([], 2),
			env: {},
		});

		expect(result).toEqual({ signature: { status: "dormant" } });
		expect(fetchSignature(fetchMock)).toBe(false);
		expect(readFileSync(destination)).toEqual(release.tarball);
	});

	it("says it is signed by Relay when both founders signed", async () => {
		release.signature = signed();
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		const result = await downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3", {
			trust,
			env: {},
		});

		expect(result.line).toBe("✓ Verified: signed by Relay");
		expect(result.tone).toBe("verified");
		expect(readFileSync(destination)).toEqual(release.tarball);
	});

	it.each([
		["no signature", undefined, "has no release signature"],
		["one founder's signature", "one", "1 of the 2 people"],
		["a stranger's signature", "stranger", "not one of Relay's release keys"],
	] as const)("refuses %s with a key pinned, RELAY_REQUIRE_SIGNATURE unset or 0", async (_name, which, expected) => {
		release.signature = which === undefined ? undefined : which === "one" ? signed([arnav]) : signed([stranger]);
		for (const env of [{}, { RELAY_REQUIRE_SIGNATURE: "0" }]) {
			const fetchMock = fakeReleaseFetch(release);
			vi.stubGlobal("fetch", fetchMock);

			const attempt = downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3", {
				trust,
				env,
			});

			await expect(attempt).rejects.toThrow(ReleaseSignatureError);
			await expect(attempt).rejects.toThrow(expected);
			await expect(attempt).rejects.toThrow("Nothing was installed. Try the update again in a few minutes");
			await expect(attempt).rejects.not.toThrow(/anyway/u);
			expect(fetchMock.mock.calls.some(([url]) => String(url) === release.tarballUrl)).toBe(false);
			expect(existsSync(destination)).toBe(false);
		}
	});

	it.each([
		["no signature", undefined, "has no release signature"],
		["one founder's signature", "one", "1 of the 2 people"],
		["a stranger's signature", "stranger", "not one of Relay's release keys"],
	] as const)(
		"refuses %s when RELAY_REQUIRE_SIGNATURE=1, before the tarball is fetched",
		async (_n, which, expected) => {
			release.signature = which === undefined ? undefined : which === "one" ? signed([arnav]) : signed([stranger]);
			const fetchMock = fakeReleaseFetch(release);
			vi.stubGlobal("fetch", fetchMock);

			const attempt = downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3", {
				trust,
				env: { RELAY_REQUIRE_SIGNATURE: "1" },
			});

			await expect(attempt).rejects.toThrow(ReleaseSignatureError);
			await expect(attempt).rejects.toThrow(expected);
			expect(fetchMock.mock.calls.some(([url]) => String(url) === release.tarballUrl)).toBe(false);
			expect(existsSync(destination)).toBe(false);
		},
	);

	it("refuses a SHA256SUMS changed after it was signed, tarball and all", async () => {
		release.signature = signed();
		const tampered = Buffer.from("tampered tarball");
		const sha = createHash("sha256").update(tampered).digest("hex");
		const forged = release.checksums.replace(release.sha256, sha);
		vi.stubGlobal(
			"fetch",
			fakeReleaseFetch(release, {
				checksums: () => new Response(forged),
				tarball: () => new Response(new Uint8Array(tampered)),
			}),
		);
		const forgedRelease = { ...toSelfUpdateRelease(release), manifestSha256: sha };

		await expect(
			downloadVerifiedReleaseTarball(forgedRelease, destination, "1.2.3", {
				trust,
				env: { RELAY_REQUIRE_SIGNATURE: "1" },
			}),
		).rejects.toThrow("the signature does not match the file");
		expect(existsSync(destination)).toBe(false);

		// Not required: still refused, never installed anyway.
		await expect(
			downloadVerifiedReleaseTarball(forgedRelease, destination, "1.2.3", { trust, env: {} }),
		).rejects.toThrow("the signature does not match the file");
		expect(existsSync(destination)).toBe(false);
	});

	it("refuses a manifest that is not the one the signed SHA256SUMS lists", async () => {
		release.signature = signed();
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(
			downloadVerifiedReleaseTarball(
				{ ...toSelfUpdateRelease(release), manifestBytesSha256: "0".repeat(64) },
				destination,
				"1.2.3",
				{ trust, env: { RELAY_REQUIRE_SIGNATURE: "1" } },
			),
		).rejects.toThrow("latest.json is not the one its signed SHA256SUMS lists");
	});

	it("treats a signature that cannot be downloaded as one that does not verify", async () => {
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { signature: () => new Response("busy", { status: 503 }) }));

		await expect(
			downloadVerifiedReleaseTarball(toSelfUpdateRelease(release), destination, "1.2.3", { trust, env: {} }),
		).rejects.toThrow("its signature could not be downloaded");
		expect(existsSync(destination)).toBe(false);
	});
});
