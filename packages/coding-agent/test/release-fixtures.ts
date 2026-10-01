import { createHash } from "node:crypto";
import { vi } from "vitest";

/**
 * A release channel served from memory, laid out the way pack-relay-release.mjs
 * publishes one: `latest.json` (or `beta.json`) naming the CLI tarball and every
 * tarball's SHA-256, plus `releases/v<version>/SHA256SUMS` and the tarball.
 */
export interface FakeRelease {
	baseUrl: string;
	version: string;
	file: string;
	tarball: Buffer;
	sha256: string;
	tarballUrl: string;
	checksumsUrl: string;
	manifest: Record<string, unknown>;
	checksums: string;
}

export function createFakeRelease(options: {
	baseUrl: string;
	version: string;
	packageName?: string;
	file?: string;
}): FakeRelease {
	const packageName = options.packageName ?? "relay-worker";
	const file = options.file ?? `${packageName}-${options.version}.tgz`;
	const tarball = Buffer.from(`fake ${packageName} ${options.version} tarball`);
	const sha256 = createHash("sha256").update(tarball).digest("hex");
	const coreFile = `relay-core-${options.version}.tgz`;
	const coreSha256 = createHash("sha256").update(coreFile).digest("hex");
	return {
		baseUrl: options.baseUrl,
		version: options.version,
		file,
		tarball,
		sha256,
		tarballUrl: `${options.baseUrl}/releases/v${options.version}/${file}`,
		checksumsUrl: `${options.baseUrl}/releases/v${options.version}/SHA256SUMS`,
		manifest: {
			version: `v${options.version}`,
			package: packageName,
			tarball: `releases/v${options.version}/${file}`,
			tarballs: [
				{ package: "relay-core", file: coreFile, sha256: coreSha256 },
				{ package: packageName, file, sha256 },
			],
		},
		checksums: `${coreSha256}  ${coreFile}\n${sha256}  ${file}\n`,
	};
}

export type FakeReleaseRoute = "manifest" | "checksums" | "tarball";

/**
 * A fetch stub that answers for `release`. `overrides` replaces one route's
 * answer; any other URL gets a 404, so a request for something the release did
 * not publish shows up as a failure rather than passing silently.
 */
export function fakeReleaseFetch(
	release: FakeRelease,
	overrides: Partial<Record<FakeReleaseRoute, () => Response | Promise<Response>>> = {},
) {
	return vi.fn(async (input: string | URL | Request): Promise<Response> => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		let route: FakeReleaseRoute | undefined;
		if (url === `${release.baseUrl}/latest.json` || url === `${release.baseUrl}/beta.json`) {
			route = "manifest";
		} else if (url === release.checksumsUrl) {
			route = "checksums";
		} else if (url === release.tarballUrl) {
			route = "tarball";
		}
		const override = route ? overrides[route] : undefined;
		if (override) {
			return override();
		}
		switch (route) {
			case "manifest":
				return Response.json(release.manifest);
			case "checksums":
				return new Response(release.checksums);
			case "tarball":
				return new Response(new Uint8Array(release.tarball));
			default:
				return new Response("not found", { status: 404 });
		}
	});
}
