import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkForNewPiVersion,
	comparePackageVersions,
	getLatestPiRelease,
	getLatestPiVersion,
	isNewerPackageVersion,
	resolveSelfUpdateRelease,
} from "../src/utils/version-check.js";
import { createFakeRelease, fakeReleaseFetch } from "./release-fixtures.js";

// A channel the test owns. There is deliberately no default in source any more:
// the upstream one was Prime Intellect's bucket, and a build now carries the
// channel it was published to. These tests configure one explicitly so they
// assert the manifest logic rather than whatever a build happens to be stamped with.
const testDownloadBaseUrl = "https://downloads.example.test/relay";
const originalSkipVersionCheck = process.env.PI_SKIP_VERSION_CHECK;
const originalOffline = process.env.PI_OFFLINE;
const originalRelaySkipVersionCheck = process.env.RELAY_SKIP_VERSION_CHECK;
const originalRelayOffline = process.env.RELAY_OFFLINE;
const originalRelayDownloadBaseUrl = process.env.RELAY_DOWNLOAD_BASE_URL;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
		return;
	}
	process.env[name] = value;
}

beforeEach(() => {
	process.env.RELAY_DOWNLOAD_BASE_URL = testDownloadBaseUrl;
});

afterEach(() => {
	vi.unstubAllGlobals();
	restoreEnv("PI_SKIP_VERSION_CHECK", originalSkipVersionCheck);
	restoreEnv("PI_OFFLINE", originalOffline);
	restoreEnv("RELAY_SKIP_VERSION_CHECK", originalRelaySkipVersionCheck);
	restoreEnv("RELAY_OFFLINE", originalRelayOffline);
	restoreEnv("RELAY_DOWNLOAD_BASE_URL", originalRelayDownloadBaseUrl);
});

describe("version checks", () => {
	it("compares package versions", () => {
		expect(comparePackageVersions("0.70.6", "0.70.5")).toBeGreaterThan(0);
		expect(comparePackageVersions("0.70.5", "0.70.5")).toBe(0);
		expect(comparePackageVersions("0.70.4", "0.70.5")).toBeLessThan(0);
		expect(comparePackageVersions("0.70.5-beta.10.1.abcdef0", "0.70.5-beta.9.1.1234567")).toBeGreaterThan(0);
		expect(isNewerPackageVersion("0.70.5", "0.70.5")).toBe(false);
		expect(isNewerPackageVersion("0.70.6", "0.70.5")).toBe(true);
	});

	it("returns only newer versions", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "v1.2.3" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForNewPiVersion("1.2.3")).resolves.toBeUndefined();
		await expect(checkForNewPiVersion("1.2.2")).resolves.toBe("1.2.3");
	});

	it("uses the Relay release manifest with a Relay user agent", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "v1.2.4" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiVersion("1.2.3")).resolves.toBe("1.2.4");
		expect(fetchMock).toHaveBeenCalledWith(
			`${testDownloadBaseUrl}/latest.json`,
			expect.objectContaining({
				headers: expect.objectContaining({
					"User-Agent": expect.stringMatching(/^relay\/1\.2\.3 /),
					accept: "application/json",
				}),
			}),
		);
	});

	it("keeps beta installations on the beta release manifest", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "v1.2.4-beta.124.1.abcdef0" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiVersion("1.2.4-beta.123.1.1234567")).resolves.toBe("1.2.4-beta.124.1.abcdef0");
		expect(fetchMock).toHaveBeenCalledWith(`${testDownloadBaseUrl}/beta.json`, expect.any(Object));
	});

	it("returns the active package, tarball URL and checksums from the release manifest", async () => {
		const release = createFakeRelease({ baseUrl: testDownloadBaseUrl, version: "1.2.4", packageName: "relay" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(getLatestPiRelease("1.2.3")).resolves.toEqual({
			tarballUrl: `${testDownloadBaseUrl}/releases/v1.2.4/relay-1.2.4.tgz`,
			tarballs: [
				expect.objectContaining({ package: "relay-core", file: "relay-core-1.2.4.tgz" }),
				{ package: "relay", file: "relay-1.2.4.tgz", sha256: release.sha256 },
			],
			packageName: "relay",
			version: "1.2.4",
		});
	});

	it("reports no release when the manifest cannot be read", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => {
				throw new TypeError("fetch failed");
			}),
		);
		await expect(getLatestPiRelease("1.2.3")).resolves.toBeUndefined();
		await expect(checkForNewPiVersion("1.2.3")).resolves.toBeUndefined();
	});

	it("contacts nothing when the build carries no release channel", async () => {
		// A source checkout was published nowhere, so there is no manifest to read.
		// This is the guard against reintroducing a hardcoded default: any bucket
		// baked into source would make this fetch fire.
		delete process.env.RELAY_DOWNLOAD_BASE_URL;
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiRelease("1.2.3")).resolves.toBeUndefined();
		await expect(getLatestPiVersion("1.2.3")).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("skips api calls when version checks are disabled", async () => {
		process.env.PI_SKIP_VERSION_CHECK = "1";
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiVersion("1.2.3")).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("self-update release resolution", () => {
	it("resolves the CLI tarball, its manifest checksum and the release SHA256SUMS", async () => {
		const release = createFakeRelease({ baseUrl: testDownloadBaseUrl, version: "1.2.4" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toEqual({
			ok: true,
			release: {
				version: "1.2.4",
				packageName: "relay-worker",
				tarballUrl: release.tarballUrl,
				tarballFile: "relay-worker-1.2.4.tgz",
				manifestSha256: release.sha256,
				checksumsUrl: `${testDownloadBaseUrl}/releases/v1.2.4/SHA256SUMS`,
				manifestFile: "latest.json",
				manifestBytesSha256: release.manifestSha256,
			},
		});
	});

	it.each([
		[
			"a network error",
			async () => {
				throw new TypeError("fetch failed");
			},
		],
		[
			"a timeout",
			async () => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
		],
		["a 503", async () => new Response("unavailable", { status: 503 })],
		["a 404", async () => new Response("not found", { status: 404 })],
		[
			"an HTML page with status 200",
			async () => new Response("<!doctype html><html><body>Not found</body></html>", { status: 200 }),
		],
		["a JSON body that is not a manifest", async () => Response.json({ hello: "world" })],
	])("reports the manifest unreachable on %s", async (_name, answer) => {
		const release = createFakeRelease({ baseUrl: testDownloadBaseUrl, version: "1.2.4" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { manifest: answer }));

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({ ok: false, reason: "unreachable" });
	});

	it.each([
		["RELAY_OFFLINE", "offline"],
		["PI_OFFLINE", "offline"],
		["RELAY_SKIP_VERSION_CHECK", "version-check-disabled"],
		["PI_SKIP_VERSION_CHECK", "version-check-disabled"],
	])("refuses without contacting anything when %s is set", async (name, reason) => {
		process.env[name] = "1";
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({ ok: false, reason });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("refuses when the build carries no release channel", async () => {
		delete process.env.RELAY_DOWNLOAD_BASE_URL;
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({ ok: false, reason: "no-channel" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["names no tarball", (manifest: Record<string, unknown>) => ({ ...manifest, tarball: undefined })],
		["publishes no tarballs list", (manifest: Record<string, unknown>) => ({ ...manifest, tarballs: undefined })],
		[
			"lists no checksum for the CLI tarball",
			(manifest: Record<string, unknown>) => ({
				...manifest,
				tarballs: (manifest.tarballs as Array<{ package: string }>).filter(
					(entry) => entry.package !== "relay-worker",
				),
			}),
		],
		[
			"lists a malformed checksum",
			(manifest: Record<string, unknown>) => ({
				...manifest,
				tarballs: [{ package: "relay-worker", file: "relay-worker-1.2.4.tgz", sha256: "not-a-digest" }],
			}),
		],
		[
			"points the tarball at another host",
			(manifest: Record<string, unknown>) => ({
				...manifest,
				tarball: "https://elsewhere.example.test/releases/v1.2.4/relay-worker-1.2.4.tgz",
			}),
		],
		["names an unsafe version", (manifest: Record<string, unknown>) => ({ ...manifest, version: "v../../x" })],
	])("refuses a manifest that %s", async (_name, mutate) => {
		const release = createFakeRelease({ baseUrl: testDownloadBaseUrl, version: "1.2.4" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release, { manifest: () => Response.json(mutate(release.manifest)) }));

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({ ok: false, reason: "invalid" });
	});

	it("refuses a tarball that is not served over HTTPS", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = "http://downloads.example.test/relay";
		const release = createFakeRelease({ baseUrl: "http://downloads.example.test/relay", version: "1.2.4" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({
			ok: false,
			reason: "invalid",
			detail: expect.stringContaining("HTTPS"),
		});
	});

	it("allows plain HTTP only from a loopback channel", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = "http://127.0.0.1:8787";
		const release = createFakeRelease({ baseUrl: "http://127.0.0.1:8787", version: "1.2.4" });
		vi.stubGlobal("fetch", fakeReleaseFetch(release));

		await expect(resolveSelfUpdateRelease("1.2.3")).resolves.toMatchObject({ ok: true });
	});
});
