import { createHash } from "crypto";
import { writeFileSync } from "fs";
import {
	checkReleaseSignature,
	type ReleaseSignatureCheck,
	type ReleaseTrust,
	releaseTrust,
	signatureDecision,
	signatureRequired,
} from "./release-signature.js";
import { getRelayUserAgent } from "./user-agent.js";
import type { SelfUpdateRelease } from "./version-check.js";

const CHECKSUMS_TIMEOUT_MS = 10_000;
const TARBALL_TIMEOUT_MS = 300_000;

async function fetchRelease(url: string, currentVersion: string, timeoutMs: number): Promise<Response> {
	try {
		return await fetch(url, {
			headers: { "User-Agent": getRelayUserAgent(currentVersion) },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error: unknown) {
		throw new Error(`could not download ${url} (${error instanceof Error ? error.message : String(error)})`);
	}
}

async function download(url: string, currentVersion: string, timeoutMs: number): Promise<Buffer> {
	const response = await fetchRelease(url, currentVersion, timeoutMs);
	if (!response.ok) {
		throw new Error(`${url} answered HTTP ${response.status}`);
	}
	return Buffer.from(await response.arrayBuffer());
}

/** The SHA-256 SHA256SUMS lists for `file`, matched on the file column as install.sh's awk does. */
export function findSha256SumsEntry(checksums: string, file: string): string | undefined {
	for (const line of checksums.split(/\r?\n/)) {
		const [sha256, name] = line.trim().split(/\s+/);
		if (name === file && sha256) {
			return sha256.toLowerCase();
		}
	}
	return undefined;
}

/** The release's signature file, or undefined when the release has none (404). Any other failure is a failure. */
async function downloadSignature(url: string, currentVersion: string): Promise<string | undefined> {
	const response = await fetchRelease(url, currentVersion, CHECKSUMS_TIMEOUT_MS);
	if (response.status === 404) return undefined;
	if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
	return Buffer.from(await response.arrayBuffer()).toString("utf-8");
}

/** A release the signature switch refuses to install. Its message is the one line to show. */
export class ReleaseSignatureError extends Error {}

export interface ReleaseTarballVerification {
	signature: ReleaseSignatureCheck;
	/** The one line to show about the signature, if any: "✓ Verified: signed by Relay", or a warning. */
	line?: string;
	tone?: "verified" | "warning";
}

/**
 * Download the release tarball to `destinationPath` and verify it the way
 * install.sh does: fetch the release's SHA256SUMS, take the line for this file,
 * and compare the downloaded bytes against it. The checksum the manifest itself
 * publishes for the file must agree too. Nothing is written unless every check
 * passes, so npm only ever sees a verified local file.
 *
 * Once release keys are pinned (D-78), SHA256SUMS's signatures are checked as
 * well, and the manifest against the line SHA256SUMS keeps for it. Warn-only, the
 * default, installs what passed its checksum and returns a warning to show;
 * `RELAY_REQUIRE_SIGNATURE=1` throws ReleaseSignatureError before the tarball is
 * downloaded. With no key pinned nothing more is fetched or said.
 */
export async function downloadVerifiedReleaseTarball(
	release: SelfUpdateRelease,
	destinationPath: string,
	currentVersion: string,
	options: { trust?: ReleaseTrust; env?: NodeJS.ProcessEnv } = {},
): Promise<ReleaseTarballVerification> {
	const checksumsBytes = await download(release.checksumsUrl, currentVersion, CHECKSUMS_TIMEOUT_MS);
	const checksums = checksumsBytes.toString("utf-8");
	const listedSha256 = findSha256SumsEntry(checksums, release.tarballFile);
	if (!listedSha256) {
		throw new Error(`checksum for ${release.tarballFile} was not found in ${release.checksumsUrl}`);
	}
	if (listedSha256 !== release.manifestSha256) {
		throw new Error(`SHA256SUMS and the release manifest disagree about ${release.tarballFile}`);
	}

	const trust = options.trust ?? releaseTrust();
	const required = signatureRequired(trust, options.env ?? process.env);
	let signature: ReleaseSignatureCheck = { status: "dormant" };
	if (trust.allowedSigners.length > 0 || required) {
		let bundle: string | undefined;
		let unreadable: string | undefined;
		try {
			bundle = await downloadSignature(`${release.checksumsUrl}.sig`, currentVersion);
		} catch (error: unknown) {
			unreadable = error instanceof Error ? error.message : String(error);
		}
		signature =
			unreadable === undefined
				? checkReleaseSignature(checksumsBytes, bundle, trust)
				: { status: "failed", reason: `its signature could not be downloaded (${unreadable})` };
		const listedManifest = release.manifestFile ? findSha256SumsEntry(checksums, release.manifestFile) : undefined;
		if (signature.status === "verified" && listedManifest && listedManifest !== release.manifestBytesSha256) {
			signature = { status: "failed", reason: `${release.manifestFile} is not the one its signed SHA256SUMS lists` };
		}
	}
	const decision = signatureDecision(signature, release.version, required);
	if (!decision.proceed) {
		throw new ReleaseSignatureError(decision.line ?? `Relay v${release.version} is not signed`);
	}

	const tarball = await download(release.tarballUrl, currentVersion, TARBALL_TIMEOUT_MS);
	const actualSha256 = createHash("sha256").update(tarball).digest("hex");
	if (actualSha256 !== listedSha256) {
		throw new Error(
			`${release.tarballFile} failed SHA-256 verification (expected ${listedSha256}, got ${actualSha256})`,
		);
	}
	writeFileSync(destinationPath, tarball, { mode: 0o600 });
	const shown = decision.tone === "verified" || decision.tone === "warning" ? decision.tone : undefined;
	return { signature, ...(decision.line && shown ? { line: decision.line, tone: shown } : {}) };
}
