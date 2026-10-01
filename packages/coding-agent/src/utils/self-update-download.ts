import { createHash } from "crypto";
import { writeFileSync } from "fs";
import { getRelayUserAgent } from "./user-agent.js";
import type { SelfUpdateRelease } from "./version-check.js";

const CHECKSUMS_TIMEOUT_MS = 10_000;
const TARBALL_TIMEOUT_MS = 300_000;

async function download(url: string, currentVersion: string, timeoutMs: number): Promise<Buffer> {
	let response: Response;
	try {
		response = await fetch(url, {
			headers: { "User-Agent": getRelayUserAgent(currentVersion) },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error: unknown) {
		throw new Error(`could not download ${url} (${error instanceof Error ? error.message : String(error)})`);
	}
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

/**
 * Download the release tarball to `destinationPath` and verify it the way
 * install.sh does: fetch the release's SHA256SUMS, take the line for this file,
 * and compare the downloaded bytes against it. The checksum the manifest itself
 * publishes for the file must agree too. Nothing is written unless every check
 * passes, so npm only ever sees a verified local file.
 */
export async function downloadVerifiedReleaseTarball(
	release: SelfUpdateRelease,
	destinationPath: string,
	currentVersion: string,
): Promise<void> {
	const checksums = (await download(release.checksumsUrl, currentVersion, CHECKSUMS_TIMEOUT_MS)).toString("utf-8");
	const listedSha256 = findSha256SumsEntry(checksums, release.tarballFile);
	if (!listedSha256) {
		throw new Error(`checksum for ${release.tarballFile} was not found in ${release.checksumsUrl}`);
	}
	if (listedSha256 !== release.manifestSha256) {
		throw new Error(`SHA256SUMS and the release manifest disagree about ${release.tarballFile}`);
	}

	const tarball = await download(release.tarballUrl, currentVersion, TARBALL_TIMEOUT_MS);
	const actualSha256 = createHash("sha256").update(tarball).digest("hex");
	if (actualSha256 !== listedSha256) {
		throw new Error(
			`${release.tarballFile} failed SHA-256 verification (expected ${listedSha256}, got ${actualSha256})`,
		);
	}
	writeFileSync(destinationPath, tarball, { mode: 0o600 });
}
