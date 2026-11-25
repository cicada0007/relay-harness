// Runs install.sh end to end for the native build (I2, decision 8) against releases served by a local HTTP server, with
// no Node and no npm on the installer's PATH, no network, no sudo and nothing written outside a temp folder.
//   - a release that lists relay-<version>-<platform>.tar.gz for this machine installs it into ~/.relay/versions and
//     links ~/.relay/bin/relay to it; with no terminal it says so in plain lines and prints the PATH line (and the
//     $GITHUB_PATH one in CI); in a terminal (script(1)) it adds "# Relay native binary" to ~/.zshrc, the header says
//     "no sudo · nothing sent", and the last screen says how to start relay in this terminal (exec $SHELL);
//   - the next release moves the link and keeps the version it replaced; the one after removes the oldest;
//   - an archive that doesn't match SHA256SUMS stops at step 3 (O10 1) and installs nothing; a binary that doesn't
//     start stops at step 4 and leaves the relay that was there;
//   - release signatures are checked without Node (ssh-keygen), with the reasons and refusals the npm path has: with a
//     key pinned, a missing or bad signature refuses and leaves nothing on disk (never "installing it anyway");
//   - npm is the fallback for one release: a release with no native build for this machine, or
//     RELAY_INSTALL_METHOD=npm, installs with npm (Node on PATH); RELAY_INSTALL_METHOD=binary refuses instead.
// The binary is a shell script that answers --version, unless RELAY_CHECK_INSTALLER_BINARY_DIR names a folder
// scripts/build-binaries.sh extracted (packages/coding-agent/binaries/<platform>); then that real binary is installed
// and started too, and the run says how long the install took.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { syncInstaller, validateTrust } from "./lib/release-trust.mjs";

const platform =
	(process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : undefined) &&
	(process.arch === "arm64" || process.arch === "x64")
		? `${process.platform}-${process.arch}`
		: undefined;
if (!platform) {
	console.log(`Installer binary check skipped: no native build for ${process.platform}-${process.arch}.`);
	process.exit(0);
}
if (process.platform === "linux" && spawnSync("sh", ["-c", "ls /lib/ld-musl-* >/dev/null 2>&1"]).status === 0) {
	console.log("Installer binary check skipped: musl Linux installs with npm.");
	process.exit(0);
}

const installer = join(process.cwd(), "install.sh");
const shippedInstaller = readFileSync(installer, "utf-8");
const verifierSource = readFileSync("scripts/lib/release-signature.mjs", "utf-8");
const nodeBin = dirname(process.execPath);
const realBinaryDir = process.env.RELAY_CHECK_INSTALLER_BINARY_DIR;
const failures = [];
const root = mkdtempSync(join(tmpdir(), "relay-installer-binary-"));
const web = join(root, "web");
const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/gu;
const namespace = "release@relayevals.com";
const systemPath = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const noNode = spawnSync("sh", ["-c", "command -v node"], { env: { PATH: systemPath } }).status !== 0;

function check(condition, message) {
	if (!condition) failures.push(message);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const archiveName = (version) => `relay-${version}-${platform}.tar.gz`;

/** relay-<version>-<platform>.tar.gz: one relay/ folder with the binary. A stand-in prints the version it is. */
function makeArchive(version, { broken = false } = {}) {
	const tag = broken === "killed" ? "-killed" : broken ? "-broken" : "";
	const stage = join(root, "stage", `${version}${tag}`);
	rmSync(stage, { recursive: true, force: true });
	if (realBinaryDir && !broken) {
		cpSync(realBinaryDir, join(stage, "relay"), { recursive: true });
		const pkg = JSON.parse(readFileSync(join(stage, "relay", "package.json"), "utf-8"));
		writeFileSync(join(stage, "relay", "package.json"), JSON.stringify({ ...pkg, version }));
	} else {
		mkdirSync(join(stage, "relay", "theme"), { recursive: true });
		writeFileSync(join(stage, "relay", "package.json"), JSON.stringify({ version }));
		writeFileSync(
			join(stage, "relay", "relay"),
			broken === "killed"
				? "#!/bin/sh\nkill -9 $$\n"
				: broken
					? "#!/bin/sh\necho 'Segmentation fault' >&2\nexit 139\n"
					: `#!/bin/sh\necho "${version}"\n`,
		);
		chmodSync(join(stage, "relay", "relay"), 0o755);
	}
	const out = join(root, "archives", `${version}${tag}.tar.gz`);
	mkdirSync(dirname(out), { recursive: true });
	execFileSync("tar", ["-czf", out, "-C", stage, "relay"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
	return readFileSync(out);
}

/** An npm tarball whose relay prints "<version> from npm", for the fallback; packed once per version. */
const tarballs = new Map();
function makeTarball(version) {
	if (!tarballs.has(version)) tarballs.set(version, packTarball(version));
	return tarballs.get(version);
}

function packTarball(version) {
	const pkgDir = join(root, "pkg", version);
	mkdirSync(pkgDir, { recursive: true });
	writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "relay-worker", version, bin: { relay: "cli.js" }, files: ["cli.js"] }));
	writeFileSync(join(pkgDir, "cli.js"), `#!/usr/bin/env node\nconsole.log("${version} from npm");\n`, { mode: 0o755 });
	const out = join(root, "packed", version);
	mkdirSync(out, { recursive: true });
	const pack = spawnSync("npm", ["pack", "--pack-destination", out, "--silent"], {
		cwd: pkgDir,
		env: { HOME: join(root, "pack-home"), PATH: `${nodeBin}:${systemPath}`, npm_config_cache: join(root, "npm-cache") },
		encoding: "utf-8",
	});
	if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
	return readFileSync(join(out, `relay-worker-${version}.tgz`));
}

let releases = 0;
/**
 * A release channel under web/<name>/: stable, and releases/v<version>/ with the npm tarball, the native build
 * (unless `binary` is false) and SHA256SUMS. `sumsFor` lets a case publish a checksum that does not match.
 */
function publish(version, { binary = true, broken = false, badChecksum = false, signers = [] } = {}) {
	releases += 1;
	const name = `r${releases}`;
	const dir = join(web, name, "releases", `v${version}`);
	mkdirSync(dir, { recursive: true });
	const tarball = makeTarball(version);
	writeFileSync(join(dir, `relay-worker-${version}.tgz`), tarball);
	let sums = `${sha256(tarball)}  relay-worker-${version}.tgz\n`;
	if (binary) {
		const archive = makeArchive(version, { broken });
		writeFileSync(join(dir, archiveName(version)), archive);
		sums += `${badChecksum ? "0".repeat(64) : sha256(archive)}  ${archiveName(version)}\n`;
	}
	writeFileSync(join(dir, "SHA256SUMS"), sums);
	if (signers.length > 0) {
		writeFileSync(join(dir, "SHA256SUMS.sig"), signers.map((key) => signatureOf(join(dir, "SHA256SUMS"), key)).join(""));
	}
	writeFileSync(join(web, name, "stable"), `${version}\n`);
	return `${server.url}/${name}`;
}

/** A static file server in its own process, since the installer runs synchronously. */
function startServer() {
	const portFile = join(root, "server.port");
	const child = spawn(
		process.execPath,
		[
			"-e",
			`const http = require("node:http"); const fs = require("node:fs"); const path = require("node:path");
const base = process.argv[1];
const server = http.createServer((req, res) => {
	const file = path.join(base, decodeURIComponent(new URL(req.url, "http://x").pathname));
	if (!file.startsWith(base) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end("not found"); return; }
	const body = fs.readFileSync(file);
	res.writeHead(200, { "content-length": body.length }); res.end(body);
});
server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[2], String(server.address().port)));`,
			web,
			portFile,
		],
		{ stdio: "ignore" },
	);
	const deadline = Date.now() + 10_000;
	let port = "";
	while (!/^\d+$/.test(port)) {
		if (Date.now() > deadline) throw new Error("the release server did not start");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		port = existsSync(portFile) ? readFileSync(portFile, "utf-8").trim() : "";
	}
	return { url: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

function makeKey(name, principal) {
	const keyFile = join(root, "keys", name);
	mkdirSync(dirname(keyFile), { recursive: true });
	execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", principal, "-f", keyFile], { stdio: "ignore" });
	const [type, base64] = readFileSync(`${keyFile}.pub`, "utf-8").trim().split(/\s+/);
	return { keyFile, principal, key: `${type} ${base64}` };
}

let signed = 0;
function signatureOf(file, key) {
	signed += 1;
	const copy = join(root, "keys", `to-sign-${signed}`);
	writeFileSync(copy, readFileSync(file));
	execFileSync("ssh-keygen", ["-Y", "sign", "-f", key.keyFile, "-n", namespace, copy], { stdio: ["ignore", "ignore", "ignore"] });
	return readFileSync(`${copy}.sig`, "utf-8");
}

function installerWith(name, trust) {
	const file = join(root, `install-${name}.sh`);
	writeFileSync(file, syncInstaller(shippedInstaller, validateTrust(trust, { allowSoftwareKeys: true }), verifierSource));
	return file;
}

/** spawn, as a promise of { status, stdout, stderr }, so independent installs run side by side. */
function runAsync(command, args, options) {
	return new Promise((resolve) => {
		const child = spawn(command, args, options);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
		child.on("close", (status) => {
			clearTimeout(timer);
			resolve({ status, stdout, stderr });
		});
	});
}

let runs = 0;
/** One install into `home` (a fresh one unless given). No Node on PATH unless `node`; a terminal when `tty`. */
async function install(releaseUrl, { home, node = false, tty = false, script = installer, env: extra = {} } = {}) {
	runs += 1;
	const runHome = home ?? join(root, `run-${runs}`, "home");
	mkdirSync(runHome, { recursive: true });
	const prefix = join(root, `run-${runs}`, "prefix");
	const env = {
		HOME: runHome,
		PATH: node ? [join(prefix, "bin"), nodeBin, systemPath].join(":") : systemPath,
		TMPDIR: join(root, "tmp"),
		SHELL: "/bin/zsh",
		LANG: "en_US.UTF-8",
		DO_NOT_TRACK: "1",
		RELAY_DOWNLOAD_BASE_URL: releaseUrl,
		RELAY_INSTALL_RETRY_DELAY: "0",
		RELAY_BOOTSTRAP_KERNEL_ON_INSTALL: "0",
		...(node ? { NPM_CONFIG_PREFIX: prefix, npm_config_cache: join(root, "npm-cache") } : {}),
		...extra,
	};
	const started = Date.now();
	let result;
	if (tty) {
		env.TERM = "xterm-256color";
		env.RELAY_INSTALL_SETUP = "later";
		env.RELAY_MOTION = "reduced";
		const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", script] : ["-qec", `sh ${script}`, "/dev/null"];
		result = await runAsync("script", args, { env, stdio: ["ignore", "pipe", "pipe"] });
	} else {
		result = await runAsync("sh", [script], { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
	}
	if (process.env.RELAY_CHECK_TIMINGS) console.log(`  install ${runs}: ${Date.now() - started} ms`);
	return {
		home: runHome,
		prefix,
		status: result.status,
		ms: Date.now() - started,
		output: `${result.stdout ?? ""}${result.stderr ?? ""}`.replace(ansi, ""),
	};
}

const link = (home) => join(home, ".relay", "bin", "relay");
function linkTarget(home) {
	try {
		return readlinkSync(link(home));
	} catch {
		return "";
	}
}
function started(path) {
	const result = spawnSync(path, ["--version"], { env: { PATH: systemPath, HOME: join(root, "version-home") }, encoding: "utf-8" });
	return result.status === 0 ? result.stdout.trim().split("\n").at(-1) : `exit ${result.status}`;
}

mkdirSync(join(root, "tmp"), { recursive: true });
mkdirSync(join(root, "version-home"), { recursive: true });
const server = startServer();
try {
const cases = [];
		check(noNode, `the system PATH (${systemPath}) has node on it, so "no Node" is not what these runs prove`);

	cases.push(async () => {
		const name = "native build, no terminal";
		const run = await install(publish("9.9.9"));
		check(run.status === 0, `${name}: expected exit 0, got ${run.status}\n${run.output}`);
		check(linkTarget(run.home) === "../versions/9.9.9/relay", `${name}: ~/.relay/bin/relay -> ${linkTarget(run.home)}\n${run.output}`);
		check(started(link(run.home)) === "9.9.9", `${name}: ~/.relay/bin/relay --version said ${started(link(run.home))}`);
		for (const line of [
			"relay-install: downloading relay 9.9.9",
			"relay-install: sha256 ",
			`relay-install: installed ${link(run.home)} (no sudo)`,
			`relay-install:   export PATH="${join(run.home, ".relay", "bin")}:$PATH"`,
			"relay-install: next: relay --version\n",
		]) {
			check(run.output.includes(line), `${name}: expected "${line}"\n${run.output}`);
		}
		check(!/Node\.js|npm/u.test(run.output), `${name}: mentioned Node or npm\n${run.output}`);
		check(!existsSync(join(run.home, ".zshrc")), `${name}: changed ~/.zshrc with no terminal`);
		if (realBinaryDir) console.log(`  real binary: installed in ${(run.ms / 1000).toFixed(1)}s, ${started(link(run.home))}`);
	});

	cases.push(async () => {
		const name = "native build in CI";
		const run = await install(publish("9.9.9"), { env: { CI: "true", GITHUB_PATH: join(root, "github-path") } });
		check(run.status === 0, `${name}: expected exit 0\n${run.output}`);
		check(run.output.includes("relay-install: not a terminal (CI=true)"), `${name}: expected the CI line\n${run.output}`);
		check(
			run.output.includes(`relay-install:   echo "$HOME/.relay/bin" >> "$GITHUB_PATH"`),
			`${name}: expected the $GITHUB_PATH line\n${run.output}`,
		);
	});

	cases.push(async () => {
		const name = "native build in a terminal";
		const run = await install(publish("9.9.9"), { tty: true });
		check(run.status === 0, `${name}: expected exit 0\n${run.output}`);
		check(run.output.includes("no sudo · nothing sent"), `${name}: expected the header\n${run.output}`);
		check(!run.output.includes("native binary ·"), `${name}: the header still says "one native binary"\n${run.output}`);
		check(run.output.includes("✓ Relay 9.9.9 is installed."), `${name}: expected the summary\n${run.output}`);
		check(run.output.includes("~/.relay/bin/relay · sha256 "), `${name}: expected the path and checksum\n${run.output}`);
		check(run.output.includes("PATH added to ~/.zshrc (1 line)"), `${name}: expected the PATH line\n${run.output}`);
		check(
			run.output.includes("→ In this terminal, run exec $SHELL first, or open a new one. Then type relay."),
			`${name}: expected how to start relay in this terminal\n${run.output}`,
		);
		check(!/uninstall|\(no sudo\)/u.test(run.output), `${name}: expected sudo said once, and no uninstall line\n${run.output}`);
		const profile = existsSync(join(run.home, ".zshrc")) ? readFileSync(join(run.home, ".zshrc"), "utf-8") : "";
		check(
			profile === `\n# Relay native binary\nexport PATH="${join(run.home, ".relay", "bin")}:$PATH"\n`,
			`${name}: ~/.zshrc is\n${profile}`,
		);
		const again = await install(publish("9.9.9"), { home: run.home, tty: true });
		check(again.output.includes("PATH line already in ~/.zshrc"), `${name}, again: expected the line found\n${again.output}`);
	});

	cases.push(async () => {
		const name = "next releases";
		const first = await install(publish("9.9.9"));
		const second = await install(publish("9.9.10"), { home: first.home });
		check(second.status === 0 && linkTarget(first.home) === "../versions/9.9.10/relay", `${name}: 9.9.10 not linked\n${second.output}`);
		check(existsSync(join(first.home, ".relay", "versions", "9.9.9", "relay")), `${name}: 9.9.9 was not kept`);
		const third = await install(publish("9.9.11"), { home: first.home });
		check(third.status === 0 && started(link(first.home)) === "9.9.11", `${name}: 9.9.11 does not start\n${third.output}`);
		check(!existsSync(join(first.home, ".relay", "versions", "9.9.9")), `${name}: 9.9.9 was not removed`);
		check(existsSync(join(first.home, ".relay", "versions", "9.9.10", "relay")), `${name}: 9.9.10 was not kept`);
	});

	cases.push(async () => {
		const name = "checksum mismatch";
		const run = await install(publish("9.9.9", { badChecksum: true }));
		check(run.status === 1, `${name}: expected exit 1, got ${run.status}\n${run.output}`);
		for (const line of [
			"relay-install: ✗ stopped · the download didn't match its checksum",
			"relay-install:   nothing was installed · the download was deleted · ~/.zshrc untouched",
			"relay-install:         relayevals.com/security",
		]) {
			check(run.output.includes(line), `${name}: expected "${line}"\n${run.output}`);
		}
		check(!existsSync(join(run.home, ".relay")), `${name}: wrote ~/.relay`);
	});

	cases.push(async () => {
		const name = "a binary that doesn't start";
		const good = await install(publish("9.9.9"));
		const run = await install(publish("9.9.10", { broken: true }), { home: good.home });
		check(run.status === 1, `${name}: expected exit 1, got ${run.status}\n${run.output}`);
		check(
			run.output.includes("relay-install: ✗ stopped · relay 9.9.10 was downloaded and verified, but didn't install") &&
				run.output.includes("Segmentation fault") &&
				run.output.includes("RELAY_INSTALL_METHOD=npm"),
			`${name}: expected the step 4 stop\n${run.output}`,
		);
		check(linkTarget(good.home) === "../versions/9.9.9/relay", `${name}: the link moved to ${linkTarget(good.home)}`);
		check(!existsSync(join(good.home, ".relay", "versions", "9.9.10")), `${name}: left 9.9.10 behind`);
	});

	cases.push(async () => {
		/* 0.6.132 on macOS 27: the kernel killed the build over its signature, so it printed nothing (19 Nov 2026). */
		const name = "a binary killed before it prints";
		const run = await install(publish("9.9.12", { broken: "killed" }));
		const why =
			process.platform === "darwin"
				? "macOS stopped it before it started: it did not accept the build's signature"
				: "it stopped (exit 137) before printing anything";
		check(run.status === 1, `${name}: expected exit 1, got ${run.status}\n${run.output}`);
		check(
			run.output.includes("relay-install: ✗ stopped · relay 9.9.12 was downloaded and verified, but didn't install") &&
				run.output.includes(why),
			`${name}: expected "${why}"\n${run.output}`,
		);
		check(!existsSync(join(run.home, ".relay", "versions", "9.9.12")), `${name}: left 9.9.12 behind`);
	});

	cases.push(async () => {
		const name = "no native build for this machine";
		const run = await install(publish("9.9.9", { binary: false }), { node: true });
		check(run.status === 0, `${name}: expected the npm fallback to install\n${run.output}`);
		check(
			run.output.includes(`relay 9.9.9 has no native build for ${platform}, so npm installed it.`),
			`${name}: expected the fallback note\n${run.output}`,
		);
		check(!existsSync(link(run.home)), `${name}: made ~/.relay/bin/relay`);

		const refused = await install(publish("9.9.9", { binary: false }), { node: true, env: { RELAY_INSTALL_METHOD: "binary" } });
		check(
			refused.status === 1 && refused.output.includes(`✗ stopped · relay 9.9.9 has no native build for ${platform}`),
			`${name}, RELAY_INSTALL_METHOD=binary: expected a stop\n${refused.output}`,
		);
	});

	cases.push(async () => {
		const name = "RELAY_INSTALL_METHOD=npm";
		const run = await install(publish("9.9.9"), { node: true, env: { RELAY_INSTALL_METHOD: "npm" } });
		check(run.status === 0, `${name}: expected an npm install\n${run.output}`);
		check(run.output.includes(`installed ${join(run.prefix, "bin", "relay")}`), `${name}: expected the npm prefix\n${run.output}`);
		check(!existsSync(link(run.home)), `${name}: made ~/.relay/bin/relay`);
		const odd = await install(publish("9.9.9"), { env: { RELAY_INSTALL_METHOD: "brew" } });
		check(odd.status === 1 && odd.output.includes("RELAY_INSTALL_METHOD is brew"), `${name}: expected brew refused\n${odd.output}`);
	});

	cases.push(async () => {
		if (spawnSync("ssh-keygen", ["-Y", "sign"], { encoding: "utf-8" }).error) {
		console.log("  signatures skipped: ssh-keygen is not installed.");
	} else {
		const arnav = makeKey("arnav", "arnav@relayevals.com");
		const cofounder = makeKey("cofounder", "cofounder@relayevals.com");
		const stranger = makeKey("stranger", "someone@example.com");
		const trust = {
			namespace,
			withdrawnNamespace: "withdrawn@relayevals.com",
			checkWithdrawnByDefault: false,
			required: 2,
			requireSignatureByDefault: false,
			signers: [arnav, cofounder].map(({ principal, key }) => ({ principal, key })),
		};
		const pinned = installerWith("pinned", trust);
		const both = await install(publish("9.9.9", { signers: [arnav, cofounder] }), { script: pinned });
		check(both.status === 0 && both.output.includes("· signature ok"), `signed by both, no Node: expected "signature ok"\n${both.output}`);
		const bothTty = await install(publish("9.9.9", { signers: [arnav, cofounder] }), { script: pinned, tty: true });
		check(
			bothTty.output.includes("✓ Relay 9.9.9 is installed and signed."),
			`signed by both, terminal: expected "installed and signed."\n${bothTty.output}`,
		);
		for (const [label, signers, expected] of [
			["no signature", [], "relay 9.9.9 has no release signature"],
			["one founder", [arnav], "signed by 1 of the 2 people who must sign (arnav@relayevals.com)"],
			["a stranger", [stranger, stranger], "not one of Relay's release keys"],
		]) {
			for (const [how, options] of [
				["a key pinned", { script: pinned }],
				["RELAY_REQUIRE_SIGNATURE=0", { script: pinned, env: { RELAY_REQUIRE_SIGNATURE: "0" } }],
				["a key pinned, terminal", { script: pinned, tty: true }],
			]) {
				const refused = await install(publish("9.9.9", { signers }), options);
				check(
					refused.status === 1 &&
						refused.output.includes("✗ stopped · ") &&
						refused.output.includes(expected) &&
						refused.output.includes("nothing was installed · the download was deleted · ~/.zshrc untouched") &&
						refused.output.includes("next: run the same command again in a few minutes"),
					`${label}, no Node, ${how}: expected a refusal naming "${expected}"\n${refused.output}`,
				);
				check(!/anyway|Warning/u.test(refused.output), `${label}, no Node, ${how}: expected a calm refusal\n${refused.output}`);
				check(
					!existsSync(join(refused.home, ".relay")) && !existsSync(join(refused.home, ".zshrc")),
					`${label}, no Node, ${how}: left something in HOME`,
				);
			}
		}
		{
			// SHA256SUMS changed after it was signed: re-signed bytes no longer match.
			const url = publish("9.9.9", { signers: [arnav, cofounder] });
			const dir = join(web, `r${releases}`, "releases", "v9.9.9");
			writeFileSync(join(dir, "SHA256SUMS"), `${readFileSync(join(dir, "SHA256SUMS"), "utf-8")}${"d".repeat(64)}  extra\n`);
			const refused = await install(url, { script: pinned });
			check(
				refused.status !== 0 && refused.output.includes("the signature does not match the file"),
				`SHA256SUMS changed after signing, no Node: expected a refusal\n${refused.output}`,
			);
			check(!existsSync(join(refused.home, ".relay")), "SHA256SUMS changed after signing, no Node: left ~/.relay behind");
		}
	}
	});
	await Promise.all(cases.map((run) => run()));
} finally {
	server.stop();
	rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error("Installer binary check failed:");
	for (const failure of failures) console.error(`- ${failure}`);
	process.exit(1);
}
console.log(`Installer binary check passed (${runs} installs${realBinaryDir ? ", with the real binary" : ""}).`);
