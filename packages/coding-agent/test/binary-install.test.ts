/**
 * The native build in ~/.relay (I2, decision 8): how Relay knows it is one, how `relay update` swaps in the next version
 * (unpack beside the running one, check it starts, move the link, keep the one it replaced), which build a release
 * manifest offers this machine, and what `relay uninstall` removes. Archives are made here with tar around a shell
 * script that answers --version, in a scratch folder; nothing is downloaded.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describePlan, detectInstalledApp, planUninstall, runUninstall } from "../src/cli/uninstall-command.js";
import { BinaryInstallError, detectBinaryInstall, installBinaryArchive } from "../src/utils/binary-install.js";
import { downloadVerifiedReleaseTarball } from "../src/utils/self-update-download.js";
import { currentBinaryPlatform, resolveSelfUpdateRelease } from "../src/utils/version-check.js";
import { trustFor } from "./release-signature-keys.js";

let scratch: string;

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "relay-binary-"));
});

afterEach(() => {
	rmSync(scratch, { recursive: true, force: true });
	vi.unstubAllGlobals();
	delete process.env.RELAY_DOWNLOAD_BASE_URL;
});

/** relay-<version>-<platform>.tar.gz as the packer makes it: one relay/ folder, the binary inside. */
function makeArchive(version: string, options: { exitCode?: number; noBinary?: boolean } = {}): string {
	const stage = join(scratch, "stage", version);
	mkdirSync(join(stage, "relay", "theme"), { recursive: true });
	writeFileSync(join(stage, "relay", "package.json"), JSON.stringify({ version }));
	if (!options.noBinary) {
		const binary = join(stage, "relay", "relay");
		writeFileSync(binary, `#!/bin/sh\necho ${version}\nexit ${options.exitCode ?? 0}\n`);
		chmodSync(binary, 0o755);
	}
	const archive = join(scratch, `relay-${version}-darwin-arm64.tar.gz`);
	execFileSync("tar", ["-czf", archive, "-C", stage, "relay"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
	return archive;
}

function layout(root = join(scratch, "home", ".relay")) {
	return { root, versionsDir: join(root, "versions"), link: join(root, "bin", "relay") };
}

describe("installBinaryArchive", () => {
	it("unpacks a version, links bin/relay to it, and keeps the one it replaced", () => {
		const install = layout();
		expect(installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay")).toEqual({ removed: [] });
		expect(readlinkSync(install.link)).toBe(join("..", "versions", "1.0.0", "relay"));
		expect(execFileSync(install.link, ["--version"], { encoding: "utf8" }).trim()).toBe("1.0.0");

		expect(installBinaryArchive(makeArchive("1.0.1"), "1.0.1", install, "relay")).toEqual({
			previousVersion: "1.0.0",
			removed: [],
		});
		expect(execFileSync(install.link, ["--version"], { encoding: "utf8" }).trim()).toBe("1.0.1");
		expect(existsSync(join(install.versionsDir, "1.0.0", "relay"))).toBe(true);

		// A third version keeps the second, to go back to, and removes the first.
		expect(installBinaryArchive(makeArchive("1.0.2"), "1.0.2", install, "relay")).toEqual({
			previousVersion: "1.0.1",
			removed: ["1.0.0"],
		});
		expect(existsSync(join(install.versionsDir, "1.0.0"))).toBe(false);
		expect(existsSync(join(install.versionsDir, "1.0.1", "relay"))).toBe(true);
	});

	it("reinstalls the same version in place", () => {
		const install = layout();
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		expect(installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay")).toEqual({ removed: [] });
		expect(execFileSync(install.link, ["--version"], { encoding: "utf8" }).trim()).toBe("1.0.0");
	});

	it.each([
		["a binary that does not start", { exitCode: 3 }, "relay 2.0.0 did not start"],
		["an archive with no binary", { noBinary: true }, "the archive has no relay binary in it"],
	])("leaves the link as it was for %s", (_label, options, reason) => {
		const install = layout();
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		expect(() => installBinaryArchive(makeArchive("2.0.0", options), "2.0.0", install, "relay")).toThrow(reason);
		expect(readlinkSync(install.link)).toBe(join("..", "versions", "1.0.0", "relay"));
		expect(existsSync(join(install.versionsDir, "2.0.0"))).toBe(false);
	});

	it("refuses a file that is not an archive, and a version that is not one", () => {
		const install = layout();
		const notAnArchive = join(scratch, "garbage.tar.gz");
		writeFileSync(notAnArchive, "not gzip");
		expect(() => installBinaryArchive(notAnArchive, "1.0.0", install, "relay")).toThrow(BinaryInstallError);
		expect(() => installBinaryArchive(makeArchive("1.0.0"), "../x", install, "relay")).toThrow(
			"not a release version",
		);
		expect(existsSync(install.link)).toBe(false);
	});
});

describe("detectBinaryInstall", () => {
	it("knows a binary that bin/relay links to inside versions/", () => {
		const install = layout();
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		const real = join(install.versionsDir, "1.0.0", "relay");
		// It answers with real paths, resolved as the binary's own path is: the same folders when the home or temp folder
		// is reached through a link (macOS's /tmp is /private/tmp).
		const root = realpathSync(install.root);
		expect(detectBinaryInstall(real, "relay")).toEqual({
			root,
			binDir: join(root, "bin"),
			versionsDir: join(root, "versions"),
			link: join(root, "bin", "relay"),
			currentVersion: "1.0.0",
		});
		// Started through the link, it is the same install.
		expect(detectBinaryInstall(install.link, "relay")?.currentVersion).toBe("1.0.0");
	});

	it("is not one for a version bin/relay does not point at, or a binary somewhere else", () => {
		const install = layout();
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		installBinaryArchive(makeArchive("1.0.1"), "1.0.1", install, "relay");
		expect(detectBinaryInstall(join(install.versionsDir, "1.0.0", "relay"), "relay")).toBeUndefined();

		const loose = join(scratch, "Downloads", "relay");
		mkdirSync(join(scratch, "Downloads"));
		writeFileSync(loose, "#!/bin/sh\n");
		expect(detectBinaryInstall(loose, "relay")).toBeUndefined();
		expect(detectBinaryInstall(join(scratch, "missing"), "relay")).toBeUndefined();
	});

	it("is not one when bin/relay is a copy rather than the link", () => {
		const install = layout();
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		rmSync(install.link);
		writeFileSync(install.link, readFileSync(join(install.versionsDir, "1.0.0", "relay")));
		expect(detectBinaryInstall(join(install.versionsDir, "1.0.0", "relay"), "relay")).toBeUndefined();
	});
});

const baseUrl = "https://downloads.example.test/relay";
/** No release key pinned, as the shipped trust file is today: the checksum is what is checked. */
const noKeys = trustFor([], 2);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** A channel whose 1.2.4 carries the npm tarball and two native builds, served from memory. */
function binaryChannel(archive: Buffer, options: { file?: string } = {}) {
	const tarballFile = "relay-worker-1.2.4.tgz";
	const tarball = Buffer.from("fake tarball");
	const file = options.file ?? "relay-1.2.4-darwin-arm64.tar.gz";
	const manifest = `${JSON.stringify({
		version: "v1.2.4",
		package: "relay-worker",
		tarball: `releases/v1.2.4/${tarballFile}`,
		tarballs: [{ package: "relay-worker", file: tarballFile, sha256: sha(tarball) }],
		binaries: [
			{ platform: "darwin-arm64", file, sha256: sha(archive), bytes: archive.length },
			{ platform: "linux-x64", file: "relay-1.2.4-linux-x64.tar.gz", sha256: "b".repeat(64), bytes: 1 },
		],
	})}\n`;
	const checksums = `${sha(tarball)}  ${tarballFile}\n${sha(archive)}  ${file}\n${sha(manifest)}  latest.json\n`;
	const routes = new Map<string, string | Buffer>([
		[`${baseUrl}/latest.json`, manifest],
		[`${baseUrl}/releases/v1.2.4/SHA256SUMS`, checksums],
		[`${baseUrl}/releases/v1.2.4/${tarballFile}`, tarball],
		[`${baseUrl}/releases/v1.2.4/${file}`, archive],
	]);
	return vi.fn(async (input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		const body = routes.get(url);
		return body === undefined
			? new Response("not found", { status: 404 })
			: new Response(new Uint8Array(Buffer.from(body)));
	});
}

describe("a release's native builds", () => {
	it("names the build for this machine's platform", () => {
		expect(currentBinaryPlatform("darwin", "arm64")).toBe("darwin-arm64");
		expect(currentBinaryPlatform("darwin", "x64")).toBe("darwin-x64");
		expect(currentBinaryPlatform("linux", "x64")).toBe("linux-x64");
		expect(currentBinaryPlatform("linux", "arm64")).toBe("linux-arm64");
		expect(currentBinaryPlatform("win32", "x64")).toBeUndefined();
		expect(currentBinaryPlatform("linux", "ia32")).toBeUndefined();
	});

	it("offers the platform's archive beside the tarball, under the release's folder", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = baseUrl;
		const archive = readFileSync(makeArchive("1.2.4"));
		vi.stubGlobal("fetch", binaryChannel(archive));
		const result = await resolveSelfUpdateRelease("1.2.3", { binaryPlatform: "darwin-arm64" });
		expect(result.ok && result.release.binary).toEqual({
			platform: "darwin-arm64",
			url: `${baseUrl}/releases/v1.2.4/relay-1.2.4-darwin-arm64.tar.gz`,
			file: "relay-1.2.4-darwin-arm64.tar.gz",
			sha256: sha(archive),
		});
		const other = await resolveSelfUpdateRelease("1.2.3", { binaryPlatform: "darwin-x64" });
		expect(other.ok && other.release.binary).toBeUndefined();
		// The npm tarball is still what an npm install updates from.
		expect(other.ok && other.release.tarballFile).toBe("relay-worker-1.2.4.tgz");
	});

	it("ignores a build whose file name is not an archive's", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = baseUrl;
		vi.stubGlobal("fetch", binaryChannel(Buffer.from("x"), { file: "../../evil.sh" }));
		const result = await resolveSelfUpdateRelease("1.2.3", { binaryPlatform: "darwin-arm64" });
		expect(result.ok && result.release.binary).toBeUndefined();
	});

	it("downloads and checks the archive the way the tarball is checked, then installs it", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = baseUrl;
		const archive = readFileSync(makeArchive("1.2.4"));
		vi.stubGlobal("fetch", binaryChannel(archive));
		const result = await resolveSelfUpdateRelease("1.2.3", { binaryPlatform: "darwin-arm64" });
		if (!result.ok || !result.release.binary) throw new Error("expected a native build");
		const { binary } = result.release;
		const download = {
			...result.release,
			tarballUrl: binary.url,
			tarballFile: binary.file,
			manifestSha256: binary.sha256,
		};
		mkdirSync(join(scratch, "download"));
		const file = join(scratch, "download", binary.file);
		await downloadVerifiedReleaseTarball(download, file, "1.2.3", { trust: noKeys, env: {} });
		const install = layout();
		installBinaryArchive(file, "1.2.4", install, "relay");
		expect(execFileSync(install.link, ["--version"], { encoding: "utf8" }).trim()).toBe("1.2.4");
	});

	it("refuses an archive that does not match SHA256SUMS, and writes nothing", async () => {
		process.env.RELAY_DOWNLOAD_BASE_URL = baseUrl;
		const archive = readFileSync(makeArchive("1.2.4"));
		const fetchMock = binaryChannel(archive);
		vi.stubGlobal("fetch", fetchMock);
		const result = await resolveSelfUpdateRelease("1.2.3", { binaryPlatform: "darwin-arm64" });
		if (!result.ok || !result.release.binary) throw new Error("expected a native build");
		const { binary } = result.release;
		// The server now answers with different bytes for the archive.
		const swapped = vi.fn(async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			return url === binary.url ? new Response("tampered") : fetchMock(input);
		});
		vi.stubGlobal("fetch", swapped);
		mkdirSync(join(scratch, "download"));
		const file = join(scratch, "download", binary.file);
		await expect(
			downloadVerifiedReleaseTarball(
				{ ...result.release, tarballUrl: binary.url, tarballFile: binary.file, manifestSha256: binary.sha256 },
				file,
				"1.2.3",
				{ trust: noKeys, env: {} },
			),
		).rejects.toThrow("failed SHA-256 verification");
		expect(existsSync(file)).toBe(false);
	});
});

describe("relay uninstall of a native build", () => {
	it("names the link and the versions, removes both, and the PATH line install.sh added", async () => {
		const home = join(scratch, "home");
		const install = layout(join(home, ".relay"));
		installBinaryArchive(makeArchive("1.0.0"), "1.0.0", install, "relay");
		installBinaryArchive(makeArchive("1.0.1"), "1.0.1", install, "relay");
		mkdirSync(join(home, ".relay", "agent"), { recursive: true });
		writeFileSync(join(home, ".relay", "agent", "settings.json"), "{}\n");
		writeFileSync(
			join(home, ".zshrc"),
			`export EDITOR=vim\n\n# Relay native binary\nexport PATH="${install.root}/bin:$PATH"\n`,
		);

		const app = detectInstalledApp(join(install.versionsDir, "1.0.1"), install);
		expect(app).toEqual({ kind: "binary", link: install.link, versionsDir: install.versionsDir });
		const context = {
			home,
			agentDir: join(home, ".relay", "agent"),
			app,
			env: { SHELL: "/bin/zsh" },
			stopBackgroundService: async () => ({ stopped: 0, failed: [] }),
			exportHistory: async () => "",
			removeApp: () => "npm must not run for a native build",
			ask: async () => true,
			isTTY: true,
			log: () => {},
		};
		const plan = planUninstall(context);
		expect(describePlan(plan, home).join("\n")).toContain(
			"the app (~/.relay/bin/relay and its versions in ~/.relay/versions)",
		);
		const { removed, failed } = await runUninstall(plan, { exportFirst: false, keepData: true }, context);
		expect(failed).toEqual([]);
		expect(removed).toContain("the app (~/.relay/bin/relay and ~/.relay/versions)");
		expect(existsSync(install.link)).toBe(false);
		expect(existsSync(install.versionsDir)).toBe(false);
		expect(existsSync(join(home, ".relay", "agent", "settings.json"))).toBe(true);
		expect(readFileSync(join(home, ".zshrc"), "utf8")).toBe("export EDITOR=vim\n");
	});

	it("leaves a symlinked binary that is not the install.sh layout alone", () => {
		const elsewhere = join(scratch, "bin");
		mkdirSync(elsewhere);
		symlinkSync(join(scratch, "nowhere"), join(elsewhere, "relay"));
		expect(detectInstalledApp(join(scratch, "src", "relay", "packages", "coding-agent"), undefined).kind).toBe(
			"elsewhere",
		);
	});
});
