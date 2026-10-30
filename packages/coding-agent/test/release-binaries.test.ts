/**
 * The native builds in a release (I2, decision 8): scripts/publish-release-local.mjs uploads each
 * relay-<version>-<platform>.tar.gz beside the npm tarballs, immutable, lists it in the GitHub release, and lets the
 * first release that has them differ from the live one by exactly those files and the manifest's `binaries` field.
 * Nothing is published here; these read the release library and the scripts' own text.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	BINARY_PLATFORMS,
	compareManifestShape,
	compareRelease,
	isBinaryArchive,
	MANIFEST_ADDITIONS,
	objectMetadata,
	parseSha256Sums,
	RELEASE_ADDITIONS,
	releaseObjectNames,
	uploadPlan,
} from "../../../scripts/lib/local-release.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const binaries = (version: string) => BINARY_PLATFORMS.map((platform) => `relay-${version}-${platform}.tar.gz`);

describe("native builds in a release", () => {
	it("are the four unix platforms install.sh installs, named relay-<version>-<platform>.tar.gz", () => {
		expect(BINARY_PLATFORMS).toEqual(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"]);
		expect(isBinaryArchive("relay-0.6.123-darwin-arm64.tar.gz")).toBe(true);
		expect(isBinaryArchive("relay-0.6.123-beta.4.1.abcdef0-linux-x64.tar.gz")).toBe(true);
		expect(isBinaryArchive("relay-0.6.123-windows-x64.tar.gz")).toBe(false);
		expect(isBinaryArchive("relay-worker-0.6.123.tgz")).toBe(false);
		expect(isBinaryArchive("../relay-0.6.123-linux-x64.tar.gz")).toBe(false);
	});

	it("go up immutable, as application/gzip, with the tarballs and before any pointer", () => {
		expect(objectMetadata("relay-0.6.123-linux-arm64.tar.gz")).toEqual(objectMetadata("relay-worker-0.6.123.tgz"));
		const plan = uploadPlan({
			keyPrefix: "",
			production: {
				version: "0.6.123",
				dir: "/p",
				tarballs: ["relay-worker-0.6.123.tgz", ...binaries("0.6.123")],
			},
			installers: { stable: "/i/stable.sh", beta: "/i/beta.sh" },
		});
		const names = plan.map((entry) => entry.name);
		const firstPointer = plan.findIndex((entry) => entry.stage !== "immutable");
		for (const name of binaries("0.6.123")) {
			const at = names.indexOf(name);
			expect(at, name).toBeGreaterThan(-1);
			expect(at, name).toBeLessThan(firstPointer);
			expect(plan[at]?.key).toBe(`releases/v0.6.123/${name}`);
		}
	});

	it("are read back from SHA256SUMS as release objects", () => {
		const sums = parseSha256Sums(
			`${"a".repeat(64)}  relay-worker-0.6.123.tgz\n${"b".repeat(64)}  relay-0.6.123-darwin-arm64.tar.gz\n${"c".repeat(64)}  latest.json\n`,
		);
		expect(releaseObjectNames(sums)).toEqual(["relay-worker-0.6.123.tgz", "relay-0.6.123-darwin-arm64.tar.gz"]);
	});

	it("may appear in the first release that has them, and may not disappear after", () => {
		const live = { version: "0.6.122", names: ["relay-worker-0.6.122.tgz", "SHA256SUMS"] };
		const withBinaries = {
			version: "0.6.123",
			names: ["relay-worker-0.6.123.tgz", "SHA256SUMS", ...binaries("0.6.123")],
		};
		expect(compareRelease("r", live, withBinaries, { mayAdd: RELEASE_ADDITIONS })).toEqual([]);
		expect(compareRelease("r", live, withBinaries)).toHaveLength(4);
		const liveWith = { version: "0.6.123", names: withBinaries.names };
		expect(
			compareRelease(
				"r",
				liveWith,
				{ version: "0.6.124", names: ["relay-worker-0.6.124.tgz", "SHA256SUMS"] },
				{ mayAdd: RELEASE_ADDITIONS },
			),
		).toHaveLength(4);
	});

	it("add a `binaries` field to latest.json that the shape check allows", () => {
		expect(MANIFEST_ADDITIONS).toContain("binaries");
		const live = {
			version: "v0.6.122",
			package: "relay-worker",
			tarball: "releases/v0.6.122/relay-worker-0.6.122.tgz",
			tarballs: [],
			ceilings: {},
		};
		const ours = {
			...live,
			version: "v0.6.123",
			tarball: "releases/v0.6.123/relay-worker-0.6.123.tgz",
			binaries: [
				{ platform: "darwin-arm64", file: "relay-0.6.123-darwin-arm64.tar.gz", sha256: "a".repeat(64), bytes: 1 },
			],
		};
		expect(compareManifestShape("latest.json", live, ours, { mayAdd: MANIFEST_ADDITIONS })).toBeUndefined();
	});

	it("are built and packed by the release script, for both channels", () => {
		const publish = readFileSync(join(repoRoot, "scripts", "publish-release-local.mjs"), "utf8");
		expect(publish).toContain(
			'step("Build native binaries", "bash", ["scripts/build-binaries.sh", "--skip-install", "--skip-build"]);',
		);
		expect(publish.match(/"--binaries-dir",\s+binariesOut,/gu)).toHaveLength(2);
		expect(publish.indexOf('step("Build native binaries"')).toBeLessThan(
			publish.indexOf('"Pack production release"'),
		);
		const packer = readFileSync(join(repoRoot, "scripts", "pack-relay-release.mjs"), "utf8");
		expect(packer).toContain("...binaries.map((binary) => `$" + "{binary.sha256}  $" + "{binary.file}`),");
		const build = readFileSync(join(repoRoot, "scripts", "build-binaries.sh"), "utf8");
		expect(build).toContain("cp -r dist/relay-runtime binaries/$platform/dist/");
	});
});
