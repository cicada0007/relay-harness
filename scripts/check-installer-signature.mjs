// Runs install.sh end to end against local fake releases to check release signatures (D-78), with no network, no
// sudo and nothing written outside a temp folder. Keys are throwaway ed25519 keys ssh-keygen makes in that folder;
// the installer under test is install.sh with those keys pinned in its trust block, exactly as
// scripts/sync-release-trust.mjs would write it.
//   - install.sh as it ships (no key pinned) installs a signed release, and an unsigned one (today's releases), on its
//     SHA-256 checksum, and says nothing about signatures;
//   - a release both founders signed installs and says so: "sha256 … ok · signature ok" in the plain lines a run with
//     no terminal prints (O10), "installed and signed." in a terminal;
//   - with a key pinned there is no "installing it anyway" (product call, 25 Nov 2026): no signature, one founder's
//     signature, a stranger's, or a SHA256SUMS changed after it was signed (tarball and all) each refuse, in the O10
//     shape ("✗ stopped · …", what happened, one next step), whatever RELAY_REQUIRE_SIGNATURE says, and leave nothing
//     on disk: no relay, no PATH line, no download, and (DO_NOT_TRACK=1 here) no count;
//   - RELAY_REQUIRE_SIGNATURE=1 with no key pinned refuses too.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { syncInstaller, validateTrust } from "./lib/release-trust.mjs";

if (process.platform === "win32") {
	console.log("Installer signature check skipped on Windows.");
	process.exit(0);
}
if (spawnSync("ssh-keygen", ["-Y", "sign"], { encoding: "utf-8" }).error) {
	console.log("Installer signature check skipped: ssh-keygen is not installed, so no test key can sign.");
	process.exit(0);
}

const version = "9.9.8";
const namespace = "release@relayevals.com";
const shippedInstaller = readFileSync("install.sh", "utf-8");
const verifierSource = readFileSync("scripts/lib/release-signature.mjs", "utf-8");
const nodeBin = dirname(process.execPath);
const failures = [];
const root = mkdtempSync(join(tmpdir(), "relay-installer-signature-"));
const VERIFIED = "· signature ok";

function check(condition, message) {
	if (!condition) failures.push(message);
}

function baseEnv(home) {
	mkdirSync(home, { recursive: true });
	return {
		HOME: home,
		PATH: [nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
		TMPDIR: join(root, "tmp"),
		npm_config_cache: join(root, "npm-cache"),
		npm_config_update_notifier: "false",
		DO_NOT_TRACK: "1",
	};
}

function makeKey(name, principal) {
	const keyFile = join(root, "keys", name);
	mkdirSync(dirname(keyFile), { recursive: true });
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", principal, "-f", keyFile]);
	const [type, base64] = readFileSync(`${keyFile}.pub`, "utf-8").trim().split(/\s+/);
	return { keyFile, principal, key: `${type} ${base64}` };
}

function signatureOf(file, key) {
	const copy = join(root, "keys", `to-sign-${Date.now()}-${Math.random().toString(16).slice(2)}`);
	writeFileSync(copy, readFileSync(file));
	execFileSync("ssh-keygen", ["-Y", "sign", "-f", key.keyFile, "-n", namespace, copy], { stdio: "ignore" });
	return readFileSync(`${copy}.sig`, "utf-8");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * A release folder with the tarball, SHA256SUMS, and SHA256SUMS.sig signed by `signers` (none: no .sig at all).
 * `swapIn` replaces the tarball after signing and rewrites SHA256SUMS to match it, as someone who can change the
 * files on the server but holds no release key would.
 */
function makeRelease(name, tarballBytes, signers, { swapIn } = {}) {
	const base = join(root, "releases", name);
	const dir = join(base, "releases", `v${version}`);
	mkdirSync(dir, { recursive: true });
	const tarballName = `relay-worker-${version}.tgz`;
	writeFileSync(join(dir, tarballName), tarballBytes);
	writeFileSync(join(dir, "SHA256SUMS"), `${sha256(tarballBytes)}  ${tarballName}\n${"c".repeat(64)}  latest.json\n`);
	if (signers.length > 0) {
		writeFileSync(join(dir, "SHA256SUMS.sig"), signers.map((key) => signatureOf(join(dir, "SHA256SUMS"), key)).join(""));
	}
	if (swapIn) {
		writeFileSync(join(dir, tarballName), swapIn);
		writeFileSync(join(dir, "SHA256SUMS"), `${sha256(swapIn)}  ${tarballName}\n${"c".repeat(64)}  latest.json\n`);
	}
	writeFileSync(join(base, "stable"), `${version}\n`);
	return `file://${base}`;
}

function packTarball(name, prints) {
	const pkgDir = join(root, "pkg", name);
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "relay-worker", version, bin: { relay: "cli.js" }, files: ["cli.js"] }),
	);
	writeFileSync(join(pkgDir, "cli.js"), `#!/usr/bin/env node\nconsole.log("${prints}");\n`, { mode: 0o755 });
	const out = join(root, "packed", name);
	mkdirSync(out, { recursive: true });
	const pack = spawnSync("npm", ["pack", "--pack-destination", out, "--silent"], {
		cwd: pkgDir,
		env: baseEnv(join(root, "pack-home")),
		encoding: "utf-8",
	});
	if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
	return readFileSync(join(out, `relay-worker-${version}.tgz`));
}

function installerWith(name, trust) {
	const file = join(root, `install-${name}.sh`);
	writeFileSync(file, syncInstaller(shippedInstaller, validateTrust(trust, { allowSoftwareKeys: true }), verifierSource));
	return file;
}

let runs = 0;
function runInstaller(installer, releaseUrl, extraEnv = {}) {
	runs += 1;
	const home = join(root, `run-${runs}`, "home");
	const prefix = join(root, `run-${runs}`, "prefix");
	const env = {
		...baseEnv(home),
		PATH: [join(prefix, "bin"), nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
		NPM_CONFIG_PREFIX: prefix,
		RELAY_DOWNLOAD_BASE_URL: releaseUrl,
		RELAY_BOOTSTRAP_KERNEL_ON_INSTALL: "0",
		...extraEnv,
	};
	const result = spawnSync("sh", [installer], {
		env,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		timeout: 120_000,
	});
	const tmp = join(root, "tmp");
	return {
		status: result.status,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
		installed: existsSync(join(prefix, "bin", "relay")),
		// What the run left on disk: anything in its HOME or npm prefix, and any download left in TMPDIR.
		left: [
			...readdirSync(home, { recursive: true }).map((file) => join("~", String(file))),
			...(existsSync(prefix) ? [prefix] : []),
			...readdirSync(tmp).filter((file) => file.startsWith("relay-install.")),
		],
	};
}

mkdirSync(join(root, "tmp"));
try {
	const arnav = makeKey("arnav", "arnav@relayevals.com");
	const cofounder = makeKey("cofounder", "cofounder@relayevals.com");
	const stranger = makeKey("stranger", "someone@example.com");
	const tarball = packTarball("relay", version);
	const swapped = packTarball("swapped", "not relay");
	const signers = [arnav, cofounder].map(({ principal, key }) => ({ principal, key }));
	const base = { namespace, withdrawnNamespace: "withdrawn@relayevals.com", checkWithdrawnByDefault: false, signers };
	const pinned = installerWith("pinned", { ...base, required: 2, requireSignatureByDefault: false });
	const flipped = installerWith("required", { ...base, required: 2, requireSignatureByDefault: true });

	const releases = {
		signed: makeRelease("signed", tarball, [arnav, cofounder]),
		unsigned: makeRelease("unsigned", tarball, []),
		oneFounder: makeRelease("one-founder", tarball, [arnav]),
		stranger: makeRelease("stranger", tarball, [stranger, stranger]),
		tampered: makeRelease("tampered", tarball, [arnav, cofounder], { swapIn: swapped }),
	};

	for (const [label, releaseUrl] of [
		["a signed release", releases.signed],
		["an unsigned release", releases.unsigned],
	]) {
		const name = `as shipped, no key pinned, ${label}`;
		const run = runInstaller("install.sh", releaseUrl);
		check(run.status === 0 && run.installed, `${name}: expected an install\n${run.output}`);
		check(
			!/release signature|signature ok|signed|release keys/u.test(run.output.replaceAll(root, "")),
			`${name}: said something about signatures\n${run.output}`,
		);
	}

	{
		const name = "signed by both founders";
		const run = runInstaller(pinned, releases.signed);
		check(run.status === 0 && run.installed, `${name}: expected an install\n${run.output}`);
		check(run.output.includes(VERIFIED), `${name}: expected "${VERIFIED}"\n${run.output}`);
		check(!run.output.includes("Warning:"), `${name}: warned\n${run.output}`);
	}

	{
		const name = "signed by both founders, required";
		const run = runInstaller(pinned, releases.signed, { RELAY_REQUIRE_SIGNATURE: "1" });
		check(run.status === 0 && run.installed && run.output.includes(VERIFIED), `${name}: expected an install\n${run.output}`);
	}

	const problems = [
		["no signature", releases.unsigned, `relay ${version} has no release signature`],
		["one founder's signature", releases.oneFounder, "signed by 1 of the 2 people who must sign (arnav@relayevals.com)"],
		["a stranger's signatures", releases.stranger, "not one of Relay's release keys"],
		["SHA256SUMS changed after signing", releases.tampered, "the signature does not match the file"],
	];
	for (const [label, releaseUrl, expected] of problems) {
		for (const [how, env] of [
			["a key pinned", {}],
			["RELAY_REQUIRE_SIGNATURE=1", { RELAY_REQUIRE_SIGNATURE: "1" }],
			["RELAY_REQUIRE_SIGNATURE=0", { RELAY_REQUIRE_SIGNATURE: "0" }],
		]) {
			const name = `${label}, ${how}`;
			const refused = runInstaller(pinned, releaseUrl, env);
			check(refused.status === 1, `${name}: expected exit 1, got ${refused.status}\n${refused.output}`);
			check(!refused.installed, `${name}: installed anyway`);
			check(refused.left.length === 0, `${name}: left ${refused.left.join(", ")} on disk\n${refused.output}`);
			check(
				refused.output.includes("relay-install: ✗ stopped · ") &&
					refused.output.includes(expected) &&
					refused.output.includes("relay-install:   nothing was installed · the download was deleted · ~/.zshrc untouched") &&
					refused.output.includes("relay-install:   next: run the same command again in a few minutes"),
				`${name}: expected the refusal naming "${expected}", and one next step\n${refused.output}`,
			);
			check(!/anyway|Warning|not your machine|not Relay/u.test(refused.output), `${name}: expected a calm refusal\n${refused.output}`);
			check(!refused.output.includes(VERIFIED), `${name}: claimed it was verified\n${refused.output}`);
		}
	}

	{
		const name = "requireSignatureByDefault flipped";
		const refused = runInstaller(flipped, releases.unsigned);
		check(refused.status !== 0 && !refused.installed, `${name}: an unsigned release installed\n${refused.output}`);
		check(!refused.output.includes("RELAY_REQUIRE_SIGNATURE=0"), `${name}: offered a way to install anyway\n${refused.output}`);
		const overridden = runInstaller(flipped, releases.unsigned, { RELAY_REQUIRE_SIGNATURE: "0" });
		check(overridden.status !== 0 && !overridden.installed, `${name}, =0: installed anyway\n${overridden.output}`);
		const signed = runInstaller(flipped, releases.signed);
		check(signed.status === 0 && signed.output.includes(VERIFIED), `${name}: a signed release did not install\n${signed.output}`);
	}

	{
		const name = "required with no key pinned";
		const run = runInstaller("install.sh", releases.signed, { RELAY_REQUIRE_SIGNATURE: "1" });
		check(run.status !== 0 && !run.installed && run.left.length === 0, `${name}: expected a refusal that leaves nothing\n${run.output}`);
		check(run.output.includes("has no release keys"), `${name}: expected the reason\n${run.output}`);
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error("Installer signature check failed:");
	for (const failure of failures) console.error(`- ${failure}`);
	process.exit(1);
}
console.log(`Installer signature check passed (${runs} installs).`);
