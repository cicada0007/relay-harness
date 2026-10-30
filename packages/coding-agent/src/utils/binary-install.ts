/**
 * The native build install.sh puts in ~/.relay (I2, decision 8), and how `relay update` replaces it.
 *
 * The layout: `<root>/versions/<version>/` holds one version's binary and the few files it reads beside itself
 * (package.json, themes, docs, the Python runtime's source), and `<root>/bin/relay` is a link to that version's
 * binary. PATH finds `<root>/bin`. An update unpacks the next version beside the running one, checks it starts, then
 * swaps the link with one rename, so the copy that is running is never written over and a shell that starts relay
 * mid-update finds one version or the other. The version it replaced stays, to go back to; older ones go.
 *
 * install.sh does the same in shell (relay_install_binary); scripts/check-installer-binary.mjs runs both.
 */

import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

export interface BinaryInstall {
	/** The folder holding bin/ and versions/: ~/.relay for what install.sh installed. */
	root: string;
	binDir: string;
	versionsDir: string;
	/** `<root>/bin/<command>`, the link PATH finds. */
	link: string;
	/** The version folder the link points at now. */
	currentVersion: string;
}

/**
 * Whether the executable at `execPath` is a native build installed the install.sh way: it lives at
 * `<root>/versions/<version>/<command>` and `<root>/bin/<command>` resolves to it. Anything else (a binary
 * unpacked by hand, a source checkout, npm) is not one, and `relay update` says how to update it instead.
 */
export function detectBinaryInstall(execPath: string, commandName: string): BinaryInstall | undefined {
	let real: string;
	try {
		real = realpathSync(execPath);
	} catch {
		return undefined;
	}
	if (basename(real) !== commandName) return undefined;
	const versionDir = dirname(real);
	const versionsDir = dirname(versionDir);
	if (basename(versionsDir) !== "versions") return undefined;
	const root = dirname(versionsDir);
	const binDir = join(root, "bin");
	const link = join(binDir, commandName);
	try {
		if (!lstatSync(link).isSymbolicLink() || realpathSync(link) !== real) return undefined;
	} catch {
		return undefined;
	}
	return { root, binDir, versionsDir, link, currentVersion: basename(versionDir) };
}

/** A native build that unpacked but cannot be installed. Its message is the reason, in words. */
export class BinaryInstallError extends Error {}

export interface BinaryInstallResult {
	/** The version folder the link pointed at before, kept to go back to. */
	previousVersion?: string;
	/** Version folders removed because they were older than both. */
	removed: string[];
}

/**
 * Installs a verified native-build archive (relay-<version>-<platform>.tar.gz, one `relay/` folder inside) over
 * `install`: unpack into versions/, check `<binary> --version` exits 0, then point the link at it. Throws
 * BinaryInstallError, with the link left as it was, when any step fails.
 */
export function installBinaryArchive(
	archivePath: string,
	version: string,
	install: Pick<BinaryInstall, "versionsDir" | "link">,
	commandName: string,
): BinaryInstallResult {
	if (!/^[0-9A-Za-z][0-9A-Za-z.-]*$/.test(version))
		throw new BinaryInstallError(`${version} is not a release version`);
	const stage = join(install.versionsDir, `.partial-${version}-${process.pid}`);
	const target = join(install.versionsDir, version);
	mkdirSync(install.versionsDir, { recursive: true });
	mkdirSync(dirname(install.link), { recursive: true });
	rmSync(stage, { recursive: true, force: true });
	mkdirSync(stage);
	try {
		const unpacked = spawnSync("tar", ["-xzf", archivePath, "-C", stage], { encoding: "utf8" });
		if (unpacked.status !== 0) {
			throw new BinaryInstallError(
				`the archive did not unpack (${(unpacked.stderr || unpacked.error?.message || "").trim()})`,
			);
		}
		const binary = join(stage, commandName, commandName);
		if (!existsSync(binary) || lstatSync(binary).isSymbolicLink() || !lstatSync(binary).isFile()) {
			throw new BinaryInstallError(`the archive has no ${commandName} binary in it`);
		}
		chmodSync(binary, 0o755);
		const smoke = spawnSync(binary, ["--version"], {
			encoding: "utf8",
			timeout: 60_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (smoke.status !== 0) {
			const said = `${smoke.stdout ?? ""}${smoke.stderr ?? ""}`.trim().split("\n").slice(-3).join(" ");
			throw new BinaryInstallError(
				`relay ${version} did not start (${said || smoke.error?.message || `exit ${smoke.status}`})`,
			);
		}

		let previousVersion: string | undefined;
		try {
			previousVersion = basename(dirname(readlinkSync(install.link)));
		} catch {
			previousVersion = undefined;
		}
		if (previousVersion === version) previousVersion = undefined;
		rmSync(target, { recursive: true, force: true });
		renameSync(join(stage, commandName), target);

		const next = join(dirname(install.link), `.${commandName}.${process.pid}`);
		rmSync(next, { force: true });
		symlinkSync(join("..", basename(install.versionsDir), version, commandName), next);
		try {
			renameSync(next, install.link);
		} catch (error) {
			rmSync(next, { force: true });
			throw new BinaryInstallError(
				`could not point ${install.link} at ${target} (${error instanceof Error ? error.message : String(error)})`,
			);
		}

		const removed: string[] = [];
		for (const entry of readdirSync(install.versionsDir)) {
			if (entry === version || entry === previousVersion || entry.startsWith(".")) continue;
			rmSync(join(install.versionsDir, entry), { recursive: true, force: true });
			removed.push(entry);
		}
		return { ...(previousVersion ? { previousVersion } : {}), removed };
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}
