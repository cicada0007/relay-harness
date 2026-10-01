import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { downloadVerifiedReleaseTarball, findSha256SumsEntry } from "../src/utils/self-update-download.js";
import type { SelfUpdateRelease } from "../src/utils/version-check.js";
import { createFakeRelease, type FakeRelease, fakeReleaseFetch } from "./release-fixtures.js";

const baseUrl = "https://downloads.example.test/relay";

function toSelfUpdateRelease(release: FakeRelease): SelfUpdateRelease {
	return {
		version: release.version,
		tarballUrl: release.tarballUrl,
		tarballFile: release.file,
		manifestSha256: release.sha256,
		checksumsUrl: release.checksumsUrl,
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
