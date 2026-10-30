import { createHash } from "crypto";
import { DOWNLOAD_BASE_URL } from "../config.js";
import { getRelayUserAgent } from "./user-agent.js";

// There is no hardcoded default, so no startup fetches from infrastructure Relay
// does not own.
// The channel comes from the artifact instead — stamped into piConfig by the
// release packer — so an installed build checks the bucket it was published to
// and a source checkout, published nowhere, checks nothing.
const DEFAULT_RELAY_DOWNLOAD_BASE_URL = DOWNLOAD_BASE_URL;
const STABLE_VERSION_MANIFEST_PATH = "latest.json";
const BETA_VERSION_MANIFEST_PATH = "beta.json";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

export interface ReleaseTarball {
	package?: string;
	file: string;
	sha256: string;
}

/** One native build a release carries (I2): its platform, archive file under releases/v<version>/, and SHA-256. */
export interface ReleaseBinary {
	platform: string;
	file: string;
	sha256: string;
}

export interface LatestPiRelease {
	version: string;
	packageName?: string;
	/** Absolute URL of the CLI tarball named by the manifest's `tarball` field. */
	tarballUrl?: string;
	/** Per-file checksums from the manifest's `tarballs` list. */
	tarballs?: ReleaseTarball[];
	/** The native builds from the manifest's `binaries` list, when it has one. */
	binaries?: ReleaseBinary[];
}

interface ParsedVersion {
	major: number;
	minor: number;
	patch: number;
	prerelease?: string;
}

function comparePrereleaseIdentifiers(leftPrerelease: string, rightPrerelease: string): number {
	const leftIdentifiers = leftPrerelease.split(".");
	const rightIdentifiers = rightPrerelease.split(".");
	const length = Math.max(leftIdentifiers.length, rightIdentifiers.length);

	for (let index = 0; index < length; index += 1) {
		const left = leftIdentifiers[index];
		const right = rightIdentifiers[index];
		if (left === right) continue;
		if (left === undefined) return -1;
		if (right === undefined) return 1;

		const leftIsNumeric = /^\d+$/.test(left);
		const rightIsNumeric = /^\d+$/.test(right);
		if (leftIsNumeric && rightIsNumeric) {
			const leftNumber = left.replace(/^0+(?=\d)/, "");
			const rightNumber = right.replace(/^0+(?=\d)/, "");
			if (leftNumber.length !== rightNumber.length) return leftNumber.length - rightNumber.length;
			const comparison = leftNumber.localeCompare(rightNumber);
			if (comparison !== 0) return comparison;
			continue;
		}
		if (leftIsNumeric) return -1;
		if (rightIsNumeric) return 1;
		return left.localeCompare(right);
	}

	return 0;
}

function parsePackageVersion(version: string): ParsedVersion | undefined {
	const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/);
	if (!match) {
		return undefined;
	}
	return {
		major: Number.parseInt(match[1], 10),
		minor: Number.parseInt(match[2], 10),
		patch: Number.parseInt(match[3], 10),
		prerelease: match[4],
	};
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = parsePackageVersion(leftVersion);
	const right = parsePackageVersion(rightVersion);
	if (!left || !right) {
		return undefined;
	}

	if (left.major !== right.major) return left.major - right.major;
	if (left.minor !== right.minor) return left.minor - right.minor;
	if (left.patch !== right.patch) return left.patch - right.patch;
	if (left.prerelease === right.prerelease) return 0;
	if (!left.prerelease) return 1;
	if (!right.prerelease) return -1;
	return comparePrereleaseIdentifiers(left.prerelease, right.prerelease);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	if (comparison !== undefined) {
		return comparison > 0;
	}
	return candidateVersion.trim() !== currentVersion.trim();
}

export function getRelayDownloadBaseUrl(): string {
	return (process.env.RELAY_DOWNLOAD_BASE_URL?.trim() || DEFAULT_RELAY_DOWNLOAD_BASE_URL).replace(/\/+$/, "");
}

function normalizeReleaseVersion(version: string): string {
	return version.trim().replace(/^v/, "");
}

function getReleaseManifestPath(currentVersion: string): string {
	const prerelease = parsePackageVersion(currentVersion)?.prerelease;
	return prerelease?.match(/^beta(?:\.|$)/) ? BETA_VERSION_MANIFEST_PATH : STABLE_VERSION_MANIFEST_PATH;
}

function resolveReleaseUrl(baseUrl: string, pathOrUrl: string): string | undefined {
	const trimmed = pathOrUrl.trim();
	if (!trimmed) return undefined;
	try {
		return new URL(trimmed).toString();
	} catch {
		return `${baseUrl}/${trimmed.replace(/^\/+/, "")}`;
	}
}

function isVersionCheckDisabled(): boolean {
	return !!(process.env.RELAY_SKIP_VERSION_CHECK ?? process.env.PI_SKIP_VERSION_CHECK);
}

function isOffline(): boolean {
	return !!(process.env.RELAY_OFFLINE ?? process.env.PI_OFFLINE);
}

function parseReleaseTarballs(value: unknown): ReleaseTarball[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const tarballs: ReleaseTarball[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const { file, sha256, package: packageName } = entry as { file?: unknown; sha256?: unknown; package?: unknown };
		if (typeof file !== "string" || !file.trim() || typeof sha256 !== "string" || !sha256.trim()) continue;
		const tarball: ReleaseTarball = { file: file.trim(), sha256: sha256.trim().toLowerCase() };
		if (typeof packageName === "string" && packageName.trim()) {
			tarball.package = packageName.trim();
		}
		tarballs.push(tarball);
	}
	return tarballs;
}

function parseReleaseBinaries(value: unknown): ReleaseBinary[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const binaries: ReleaseBinary[] = [];
	for (const entry of value) {
		if (!entry || typeof entry !== "object") continue;
		const { platform, file, sha256 } = entry as { platform?: unknown; file?: unknown; sha256?: unknown };
		if (typeof platform !== "string" || typeof file !== "string" || typeof sha256 !== "string") continue;
		if (!platform.trim() || !file.trim() || !sha256.trim()) continue;
		binaries.push({ platform: platform.trim(), file: file.trim(), sha256: sha256.trim().toLowerCase() });
	}
	return binaries;
}

/**
 * The native build this machine runs, as release manifests name it: darwin-arm64, darwin-x64, linux-x64 or
 * linux-arm64, the platforms install.sh installs into ~/.relay/bin. Undefined anywhere else.
 */
export function currentBinaryPlatform(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | undefined {
	const os = platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : undefined;
	const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined;
	return os && cpu ? `${os}-${cpu}` : undefined;
}

/**
 * Fetch and parse the channel's release manifest. Throws with a short reason on
 * any failure: no answer, a non-2xx status, or a body that is not a manifest.
 */
async function fetchReleaseManifest(
	baseUrl: string,
	currentVersion: string,
	timeoutMs: number,
): Promise<{ manifestUrl: string; manifestFile: string; manifestBytesSha256: string; release: LatestPiRelease }> {
	const manifestFile = getReleaseManifestPath(currentVersion);
	const manifestUrl = `${baseUrl}/${manifestFile}`;
	const response = await fetch(manifestUrl, {
		headers: {
			"User-Agent": getRelayUserAgent(currentVersion),
			accept: "application/json",
		},
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) {
		throw new Error(`${manifestUrl} answered HTTP ${response.status}`);
	}

	let data: {
		package?: unknown;
		packageName?: unknown;
		tarball?: unknown;
		tarballs?: unknown;
		binaries?: unknown;
		version?: unknown;
	};
	let bytes: Buffer;
	try {
		bytes = Buffer.from(await response.arrayBuffer());
		data = JSON.parse(bytes.toString("utf-8")) as typeof data;
	} catch {
		throw new Error(`${manifestUrl} did not return a release manifest`);
	}
	if (!data || typeof data !== "object" || typeof data.version !== "string" || !data.version.trim()) {
		throw new Error(`${manifestUrl} did not return a release manifest`);
	}
	const packageName =
		typeof data.package === "string" && data.package.trim()
			? data.package.trim()
			: typeof data.packageName === "string" && data.packageName.trim()
				? data.packageName.trim()
				: undefined;
	const tarballUrl = typeof data.tarball === "string" ? resolveReleaseUrl(baseUrl, data.tarball) : undefined;
	const tarballs = parseReleaseTarballs(data.tarballs);
	const release: LatestPiRelease = { version: normalizeReleaseVersion(data.version) };
	if (packageName) {
		release.packageName = packageName;
	}
	if (tarballUrl) {
		release.tarballUrl = tarballUrl;
	}
	if (tarballs) {
		release.tarballs = tarballs;
	}
	const binaries = parseReleaseBinaries(data.binaries);
	if (binaries) {
		release.binaries = binaries;
	}
	const manifestBytesSha256 = createHash("sha256").update(bytes).digest("hex");
	return { manifestUrl, manifestFile, manifestBytesSha256, release };
}

export async function getLatestPiRelease(
	currentVersion: string,
	options: { timeoutMs?: number } = {},
): Promise<LatestPiRelease | undefined> {
	if (isVersionCheckDisabled() || isOffline()) return undefined;
	const baseUrl = getRelayDownloadBaseUrl();
	if (baseUrl === "") return undefined;
	try {
		return (
			await fetchReleaseManifest(baseUrl, currentVersion, options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS)
		).release;
	} catch {
		return undefined;
	}
}

/**
 * Everything `relay update` needs to download and verify one release, the way
 * install.sh does: the CLI tarball, the release's SHA256SUMS, and the checksum
 * the manifest itself publishes for that file.
 */
export interface SelfUpdateRelease {
	version: string;
	packageName?: string;
	tarballUrl: string;
	tarballFile: string;
	manifestSha256: string;
	checksumsUrl: string;
	/** The channel manifest's file name and the SHA-256 of its bytes, which a signed SHA256SUMS lists (D-78). */
	manifestFile?: string;
	manifestBytesSha256?: string;
	/**
	 * This machine's native build in the release, when the manifest lists one (I2): what `relay update` installs over
	 * a binary install, verified exactly as the tarball is.
	 */
	binary?: { platform: string; url: string; file: string; sha256: string };
}

export type SelfUpdateReleaseResult =
	| { ok: true; release: SelfUpdateRelease }
	| {
			ok: false;
			reason: "no-channel" | "offline" | "version-check-disabled" | "unreachable" | "invalid";
			detail: string;
	  };

const SAFE_TARBALL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tgz$/;
const SAFE_BINARY_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SAFE_RELEASE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.-]*$/;

function isLoopbackHost(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Resolve the release `relay update` should install. Never returns a registry
 * package name: a release is a tarball on this build's channel with a published
 * checksum, or the update does not happen.
 */
export async function resolveSelfUpdateRelease(
	currentVersion: string,
	options: { timeoutMs?: number; binaryPlatform?: string } = {},
): Promise<SelfUpdateReleaseResult> {
	const baseUrl = getRelayDownloadBaseUrl();
	if (baseUrl === "") {
		return { ok: false, reason: "no-channel", detail: "this build was not installed from a release channel" };
	}
	if (isOffline()) {
		return { ok: false, reason: "offline", detail: "RELAY_OFFLINE is set" };
	}
	if (isVersionCheckDisabled()) {
		return { ok: false, reason: "version-check-disabled", detail: "RELAY_SKIP_VERSION_CHECK is set" };
	}

	let manifestUrl: string;
	let manifestFile: string;
	let manifestBytesSha256: string;
	let release: LatestPiRelease;
	try {
		({ manifestUrl, manifestFile, manifestBytesSha256, release } = await fetchReleaseManifest(
			baseUrl,
			currentVersion,
			options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		));
	} catch (error: unknown) {
		return { ok: false, reason: "unreachable", detail: error instanceof Error ? error.message : String(error) };
	}

	if (!SAFE_RELEASE_VERSION.test(release.version)) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} names an invalid version` };
	}
	if (!release.tarballUrl) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} does not name a release tarball` };
	}
	let tarballUrl: URL;
	try {
		tarballUrl = new URL(release.tarballUrl);
	} catch {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} names an invalid tarball URL` };
	}
	if (!release.tarballUrl.startsWith(`${baseUrl}/`)) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} names a tarball outside ${baseUrl}` };
	}
	if (tarballUrl.protocol !== "https:" && !(tarballUrl.protocol === "http:" && isLoopbackHost(tarballUrl.hostname))) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} names a tarball that is not served over HTTPS` };
	}
	const tarballFile = decodeURIComponent(tarballUrl.pathname.split("/").at(-1) ?? "");
	if (!SAFE_TARBALL_FILE.test(tarballFile)) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} names an unexpected tarball file` };
	}
	const manifestSha256 = release.tarballs?.find((tarball) => tarball.file === tarballFile)?.sha256;
	if (!manifestSha256 || !SHA256_HEX.test(manifestSha256)) {
		return { ok: false, reason: "invalid", detail: `${manifestUrl} publishes no SHA-256 for ${tarballFile}` };
	}

	const selfUpdateRelease: SelfUpdateRelease = {
		version: release.version,
		tarballUrl: tarballUrl.toString(),
		tarballFile,
		manifestSha256,
		checksumsUrl: `${baseUrl}/releases/v${release.version}/SHA256SUMS`,
		manifestFile,
		manifestBytesSha256,
	};
	if (release.packageName) {
		selfUpdateRelease.packageName = release.packageName;
	}
	const binaryPlatform = options.binaryPlatform ?? currentBinaryPlatform();
	const binary = binaryPlatform ? release.binaries?.find((entry) => entry.platform === binaryPlatform) : undefined;
	if (binary && SAFE_BINARY_FILE.test(binary.file) && SHA256_HEX.test(binary.sha256)) {
		selfUpdateRelease.binary = {
			platform: binary.platform,
			url: `${baseUrl}/releases/v${release.version}/${binary.file}`,
			file: binary.file,
			sha256: binary.sha256,
		};
	}
	return { ok: true, release: selfUpdateRelease };
}

export async function getLatestPiVersion(
	currentVersion: string,
	options: { timeoutMs?: number } = {},
): Promise<string | undefined> {
	return (await getLatestPiRelease(currentVersion, options))?.version;
}

export async function checkForNewPiVersion(currentVersion: string): Promise<string | undefined> {
	try {
		const latestVersion = await getLatestPiVersion(currentVersion);
		if (latestVersion && isNewerPackageVersion(latestVersion, currentVersion)) {
			return latestVersion;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
