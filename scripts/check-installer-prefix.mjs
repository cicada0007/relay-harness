// Runs install.sh end to end against a local fake release, with no network, no sudo and nothing written outside a
// temp folder. The installer draws inline in a terminal and prints plain "relay-install:" lines anywhere else (O01,
// O10, 30 Oct 2026):
//   - a writable npm prefix with its bin folder on PATH installs, says PATH already finds relay, and changes no profile;
//   - a writable prefix whose bin folder is not on PATH, run with no terminal, leaves the profile alone and prints the
//     line to add; in CI with $GITHUB_PATH it prints the line that adds it there;
//   - the same in a terminal (a pseudo-terminal from script(1)) adds the line to ~/.zshrc, says so in the summary, and
//     a second install finds the line already there;
//   - with RELAY_INSTALL_INTERACTIVE=1 the old installer comes back: with no terminal it prints the export line;
//   - a prefix this account cannot write to never reaches npm; Relay goes into ~/.relay/npm-global and that folder
//     is the one named;
//   - the `relay` link the retired relayevals CLI left first on PATH is removed, and the summary says so;
//   - somebody else's `relay` first on PATH stays, and the installer names both.
// Nothing is sent during install (decision 6): a local recorder stands where relayevals.com/api/t would be and must
// receive nothing, while the one count the installer used to send is left in <agent dir>/install-counts.jsonl for
// Relay to send after its notice: relay.installed NEW, or relay.blocked INSTALL_CHECKSUM for a bad download. With
// DO_NOT_TRACK=1 not even that is written.
// Prompts are answered by nobody: the installer runs in its own session, so it has no /dev/tty, which is how
// `curl ... | sh` in CI and containers runs it.
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

if (process.platform === "win32") {
	console.log("Installer prefix check skipped on Windows.");
	process.exit(0);
}

const version = "9.9.9";
const installer = join(process.cwd(), "install.sh");
const nodeBin = dirname(process.execPath);
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const failures = [];
const root = mkdtempSync(join(tmpdir(), "relay-installer-prefix-"));
const readOnly = [];

const ansi = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/gu;

function check(condition, message) {
	if (!condition) failures.push(message);
}

function makeRelease() {
	const pkgDir = join(root, "pkg");
	mkdirSync(pkgDir);
	writeFileSync(
		join(pkgDir, "package.json"),
		JSON.stringify({ name: "relay-worker", version, bin: { relay: "cli.js" }, files: ["cli.js"] }),
	);
	writeFileSync(join(pkgDir, "cli.js"), `#!/usr/bin/env node\nconsole.log("${version}");\n`, { mode: 0o755 });
	const releaseDir = join(root, "release", "releases", `v${version}`);
	mkdirSync(releaseDir, { recursive: true });
	const pack = spawnSync("npm", ["pack", "--pack-destination", releaseDir, "--silent"], {
		cwd: pkgDir,
		env: baseEnv(join(root, "pack-home")),
		encoding: "utf-8",
	});
	if (pack.status !== 0) throw new Error(`npm pack failed: ${pack.stderr}`);
	const tarballName = `relay-worker-${version}.tgz`;
	const shasum = spawnSync("shasum", ["-a", "256", tarballName], { cwd: releaseDir, encoding: "utf-8" });
	const sums = shasum.status === 0 ? shasum.stdout : spawnSync("sha256sum", [tarballName], { cwd: releaseDir, encoding: "utf-8" }).stdout;
	writeFileSync(join(releaseDir, "SHA256SUMS"), sums);
	writeFileSync(join(root, "release", "stable"), `${version}\n`);
	// The same release with a checksum that does not match, for the count of a failed step.
	const badDir = join(root, "bad-release", "releases", `v${version}`);
	mkdirSync(badDir, { recursive: true });
	writeFileSync(join(badDir, tarballName), readFileSync(join(releaseDir, tarballName)));
	writeFileSync(join(badDir, "SHA256SUMS"), `${"0".repeat(64)}  ${tarballName}\n`);
	writeFileSync(join(root, "bad-release", "stable"), `${version}\n`);
	return `file://${join(root, "release")}`;
}

/** A local server, in its own process (the installer runs synchronously), that keeps every body POSTed to it. */
function startCountRecorder() {
	const log = join(root, "counts.jsonl");
	const portFile = join(root, "counts.port");
	const child = spawn(
		process.execPath,
		[
			"-e",
			`const http = require("node:http"); const fs = require("node:fs");
const server = http.createServer((req, res) => { let body = ""; req.on("data", (c) => { body += c; }); req.on("end", () => { fs.appendFileSync(process.argv[1], body + "\\n"); res.writeHead(202); res.end(); }); });
server.listen(0, "127.0.0.1", () => fs.writeFileSync(process.argv[2], String(server.address().port)));`,
			log,
			portFile,
		],
		{ stdio: "ignore" },
	);
	const deadline = Date.now() + 10_000;
	let port = "";
	while (!/^\d+$/.test(port)) {
		if (Date.now() > deadline) throw new Error("the count recorder did not start");
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
		port = existsSync(portFile) ? readFileSync(portFile, "utf-8").trim() : "";
	}
	return {
		url: `http://127.0.0.1:${port}/api/t`,
		bodies: () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean) : []),
		stop: () => child.kill(),
	};
}

/** The counts the installer left for Relay, one object per line. */
function leftCounts(home) {
	const file = join(home, ".relay", "agent", "install-counts.jsonl");
	return existsSync(file)
		? readFileSync(file, "utf-8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line))
		: [];
}

function baseEnv(home, extraPath = []) {
	mkdirSync(home, { recursive: true });
	return {
		HOME: home,
		PATH: [...extraPath, nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
		TMPDIR: join(root, "tmp"),
		npm_config_cache: join(root, "npm-cache"),
		npm_config_update_notifier: "false",
		DO_NOT_TRACK: "1",
		SHELL: "/bin/zsh",
		RELAY_INSTALL_RETRY_DELAY: "0",
		LANG: "en_US.UTF-8",
	};
}

/**
 * One install. `tty` runs it in a pseudo-terminal from script(1), as a person's terminal would, with "Set up now?"
 * answered "later" through RELAY_INSTALL_SETUP; otherwise it has no terminal at all.
 */
function runInstaller(name, { prefix, prefixOnPath, extraPath = [], countsUrl, releaseUrl = baseUrl, interactive = false, tty = false, env: extra = {} }) {
	const home = join(root, name, "home");
	const env = {
		...baseEnv(home, [...(prefixOnPath ? [join(prefix, "bin")] : []), ...extraPath]),
		NPM_CONFIG_PREFIX: prefix,
		RELAY_DOWNLOAD_BASE_URL: releaseUrl,
		RELAY_BOOTSTRAP_KERNEL_ON_INSTALL: "0",
		...(interactive ? { RELAY_INSTALL_INTERACTIVE: "1" } : {}),
		...extra,
	};
	if (countsUrl !== undefined) {
		delete env.DO_NOT_TRACK;
		env.RELAY_COUNTS_URL = countsUrl;
	}
	let result;
	if (tty) {
		env.TERM = "xterm-256color";
		env.RELAY_INSTALL_SETUP = "later";
		env.RELAY_MOTION = "reduced";
		const args = process.platform === "darwin" ? ["-q", "/dev/null", "sh", installer] : ["-qec", `sh ${installer}`, "/dev/null"];
		result = spawnSync("script", args, { env, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
	} else {
		result = spawnSync("sh", [installer], {
			env,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
			timeout: 120_000,
		});
	}
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.replace(ansi, "");
	check(!/Sent one anonymous count|curl -fs -m 3/u.test(output), `${name}: the installer still sends a count`);
	if (countsUrl === undefined) check(leftCounts(home).length === 0, `${name}: DO_NOT_TRACK=1 still left a count`);
	return { home, status: result.status, output, stdout: (result.stdout ?? "").replace(ansi, "") };
}

function relayVersion(binPath) {
	const result = spawnSync(binPath, ["--version"], {
		env: { PATH: [nodeBin, "/usr/bin", "/bin"].join(":") },
		encoding: "utf-8",
	});
	return result.status === 0 ? result.stdout.trim() : `exit ${result.status}: ${result.stderr}`;
}

/** The `relay` a shell with this PATH would start. */
function firstRelayOnPath(path) {
	const result = spawnSync("sh", ["-c", "command -v relay"], { env: { PATH: path }, encoding: "utf-8" });
	return result.stdout.trim();
}

/** Whether a link exists, even one whose target is gone. */
function linkExists(path) {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

function assertNoRawNpmAdvice(name, output) {
	check(!output.includes("npm bin -g"), `${name}: output still suggests the removed "npm bin -g"`);
	check(!/sudo\s+(npm|sh|-)|as root/i.test(output), `${name}: output suggests sudo or running as root`);
	check(!output.includes("EACCES"), `${name}: npm's EACCES error reached the user`);
}

/** npm's own lines and the old questions stay out; with no terminal every line is a plain "relay-install:" line (O10). */
function assertPlain(name, output) {
	check(!/added \d+ packages? in/u.test(output), `${name}: npm's summary reached the user
${output}`);
	check(!/npm (notice|warn)/iu.test(output), `${name}: an npm notice reached the user
${output}`);
	check(!/\[Y\/n\]|No terminal detected|Set up now/u.test(output), `${name}: the installer asked a question
${output}`);
	check(!/\x1b/u.test(output), `${name}: colour or cursor codes with no terminal
${output}`);
	const lines = output.trimEnd().split("\n");
	check(
		lines.every((line) => line.startsWith("relay-install: ")),
		`${name}: expected only relay-install: lines
${output}`,
	);
	check(lines[0] === "relay-install: not a terminal: plain lines, no colour, no prompts", `${name}: expected the plain header
${output}`);
	for (const step of [" · Node.js ", `downloading relay ${version}`, "sha256 ", " ok", "(no sudo)", "done in "]) {
		check(output.includes(step), `${name}: expected "${step}"
${output}`);
	}
	check(/relay-install: done in \d+\.\ds · exit 0$/mu.test(output), `${name}: expected the done line
${output}`);
}

mkdirSync(join(root, "tmp"));
const baseUrl = makeRelease();
const recorder = startCountRecorder();

try {
	{
		const name = "writable prefix on PATH";
		const prefix = join(root, "a", "prefix");
		const run = runInstaller("a", { prefix, prefixOnPath: true, countsUrl: recorder.url });
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(run.output.includes("relay-install: PATH already finds relay · nothing changed"), `${name}: expected the PATH line
${run.output}`);
		check(run.output.includes(`relay-install: installed ${join(prefix, "bin", "relay")} (no sudo)`), `${name}: expected where
${run.output}`);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
		check(!existsSync(join(run.home, ".relay", "npm-global")), `${name}: installed into the user prefix needlessly`);
		check(!existsSync(join(run.home, ".zshrc")), `${name}: edited a profile whose PATH already finds relay`);
		assertNoRawNpmAdvice(name, run.output);
		assertPlain(name, run.output);
		// Nothing sent; the one count left for Relay, with no id in it, and the plain lines say so.
		check(
			run.output.includes(
				"relay-install: nothing was sent during install · Relay counts installs anonymously, and tells you before sending any · DO_NOT_TRACK=1 turns that off",
			),
			`${name}: expected what is and is not sent
${run.output}`,
		);
		const left = leftCounts(run.home);
		check(
			left.length === 1 &&
				left[0].name === "relay.installed" &&
				left[0].code === "NEW" &&
				left[0].version === version &&
				left[0].platform === (process.platform === "darwin" ? "darwin" : "linux") &&
				Number.isInteger(left[0].at) &&
				Object.keys(left[0]).sort().join() === "at,code,name,platform,version",
			`${name}: expected one relay.installed NEW left for Relay, got ${JSON.stringify(left)}`,
		);
		check(!existsSync(join(run.home, ".relay", "agent", "telemetry.json")), `${name}: the installer made an install id`);
	}

	{
		const name = "checksum that does not match";
		const prefix = join(root, "e", "prefix");
		const run = runInstaller("e", {
			prefix,
			prefixOnPath: true,
			countsUrl: recorder.url,
			releaseUrl: `file://${join(root, "bad-release")}`,
		});
		check(run.status === 1, `${name}: expected exit 1
${run.output}`);
		for (const line of [
			"relay-install: ✗ Verify checksum stopped",
			"relay-install: ✗ stopped · the download didn't match its checksum",
			"relay-install:     expected  sha256 0000…0000",
			"relay-install:   nothing was installed · the download was deleted · ~/.zshrc untouched",
			"relay-install:   next: run the same command again",
		]) {
			check(run.output.includes(line), `${name}: expected "${line}"
${run.output}`);
		}
		check(!run.output.includes("done in"), `${name}: claimed an install that failed
${run.output}`);
		check(!existsSync(join(prefix, "bin", "relay")), `${name}: installed anyway`);
		const left = leftCounts(run.home);
		check(
			left.length === 1 && left[0].name === "relay.blocked" && left[0].code === "INSTALL_CHECKSUM",
			`${name}: expected one INSTALL_CHECKSUM left for Relay, got ${JSON.stringify(left)}`,
		);
	}

	{
		const name = "writable prefix off PATH, no terminal";
		const prefix = join(root, "b", "prefix");
		const run = runInstaller("b", { prefix, prefixOnPath: false });
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(!existsSync(join(run.home, ".zshrc")), `${name}: edited a profile with no terminal`);
		check(
			run.output.includes("relay-install: PATH not changed (non-interactive) · add it yourself:") &&
				run.output.includes(`relay-install:   export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the line to add
${run.output}`,
		);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
		assertNoRawNpmAdvice(name, run.output);
		assertPlain(name, run.output);
	}

	{
		const name = "CI with $GITHUB_PATH";
		const prefix = join(root, "i", "prefix");
		const run = runInstaller("i", { prefix, prefixOnPath: false, env: { CI: "true", GITHUB_PATH: join(root, "i", "github_path") } });
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(
			run.output.startsWith("relay-install: not a terminal (CI=true): plain lines, no colour, no prompts\n"),
			`${name}: expected the CI header
${run.output}`,
		);
		check(
			run.output.includes(`relay-install:   echo "${join(prefix, "bin")}" >> "$GITHUB_PATH"`),
			`${name}: expected the $GITHUB_PATH hint
${run.output}`,
		);
		check(run.output.includes("relay-install: nothing was sent during install, and nothing was counted"), `${name}: expected what was sent
${run.output}`);
		check(!existsSync(join(root, "i", "github_path")), `${name}: wrote $GITHUB_PATH itself`);
	}

	if (spawnSync("script", process.platform === "darwin" ? ["-q", "/dev/null", "true"] : ["-qec", "true", "/dev/null"], { stdio: "ignore" }).status === 0) {
		const name = "writable prefix off PATH, in a terminal";
		const prefix = join(root, "j", "prefix");
		const run = runInstaller("j", { prefix, prefixOnPath: false, tty: true });
		const profile = join(run.home, ".zshrc");
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(
			existsSync(profile) && readFileSync(profile, "utf-8").includes(`export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the export line for ${join(prefix, "bin")} in ~/.zshrc`,
		);
		for (const line of [
			"Relay  9.9.9 · installer",
			`✓ Relay ${version} is installed.`,
			"  PATH added to ~/.zshrc (1 line)\n",
			"  nothing was sent during install, and nothing was counted",
			"→ In this terminal, run exec $SHELL first, or open a new one. Then type relay.",
		]) {
			check(run.output.includes(line), `${name}: expected "${line}"
${run.output}`);
		}
		for (const gone of ["uninstall", "(no sudo)", "signed", "Found "]) {
			check(!run.output.includes(gone), `${name}: still says "${gone}"
${run.output}`);
		}
		check(!run.output.includes("relay-install:"), `${name}: plain lines in a terminal
${run.output}`);
		const again = runInstaller("j", { prefix, prefixOnPath: false, tty: true });
		check(
			again.output.includes("PATH line already in ~/.zshrc") && readFileSync(profile, "utf-8").split("export PATH=").length === 2,
			`${name}: a second install added the line again
${again.output}`,
		);
	} else {
		console.log("script(1) cannot make a terminal here: the terminal case was skipped.");
	}

	{
		const name = "RELAY_INSTALL_INTERACTIVE=1, with no terminal";
		const prefix = join(root, "h", "prefix");
		const run = runInstaller("h", { prefix, prefixOnPath: false, interactive: true });
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(run.output.includes("No terminal detected; continuing without confirmation."), `${name}: expected the old installer
${run.output}`);
		check(
			run.output.includes(`export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the export line for ${join(prefix, "bin")}
${run.output}`,
		);
		check(run.output.includes("not using that install yet"), `${name}: expected the PATH explanation
${run.output}`);
		check(!existsSync(join(run.home, ".zshrc")), `${name}: edited a profile without asking`);
		assertNoRawNpmAdvice(name, run.output);
	}

	{
		const name = "retired relayevals alias first on PATH";
		const prefix = join(root, "f", "prefix");
		const home = join(root, "f", "home");
		const localBin = join(home, ".local", "bin");
		// The exact shape the relayevals installer left: its wrapper, and two links to it in ~/.local/bin.
		const wrapper = join(home, ".relay", "bin", "relayevals");
		mkdirSync(dirname(wrapper), { recursive: true });
		mkdirSync(localBin, { recursive: true });
		writeFileSync(wrapper, "#!/bin/sh\necho 0.6.70\n", { mode: 0o755 });
		symlinkSync(wrapper, join(localBin, "relay"));
		symlinkSync(wrapper, join(localBin, "relayevals"));
		const path = [localBin, join(prefix, "bin"), nodeBin, "/usr/bin", "/bin"].join(":");
		check(firstRelayOnPath(path) === join(localBin, "relay"), `${name}: the fake alias is not first on PATH`);
		const run = runInstaller("f", { prefix, prefixOnPath: false, extraPath: [localBin, join(prefix, "bin")] });
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(!linkExists(join(localBin, "relay")), `${name}: the retired relay alias is still there`);
		check(linkExists(join(localBin, "relayevals")) && existsSync(wrapper), `${name}: removed the relayevals command too`);
		check(firstRelayOnPath(path) === join(prefix, "bin", "relay"), `${name}: relay does not start this install`);
		const note = run.output.indexOf(
			"relay-install: Removed ~/.local/bin/relay, an old relay command that started a different program. Open a new terminal before you type relay.",
		);
		check(note !== -1, `${name}: expected the removal note
${run.output}`);
		check(note < run.output.indexOf("done in"), `${name}: the removal note must come before the last lines
${run.output}`);
		assertNoRawNpmAdvice(name, run.output);
	}

	{
		const name = "another relay first on PATH";
		const prefix = join(root, "g", "prefix");
		const otherDir = join(root, "g", "other");
		const otherBin = join(root, "g", "home", ".local", "bin");
		mkdirSync(otherDir, { recursive: true });
		mkdirSync(otherBin, { recursive: true });
		writeFileSync(join(otherDir, "relay-other"), "#!/bin/sh\necho other\n", { mode: 0o755 });
		symlinkSync(join(otherDir, "relay-other"), join(otherBin, "relay"));
		const run = runInstaller("g", { prefix, prefixOnPath: false, extraPath: [otherBin, join(prefix, "bin")] });
		const installed = join(prefix, "bin", "relay");
		check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
		check(linkExists(join(otherBin, "relay")), `${name}: removed somebody else's relay`);
		check(
			run.output.includes(`relay-install: Typing relay starts a different program first on your PATH:
relay-install:   ${join(otherBin, "relay")}`) &&
				run.output.includes(`Until then, run ${installed}.`),
			`${name}: expected both paths named
${run.output}`,
		);
		check(!run.output.includes("Removed "), `${name}: claimed to remove something
${run.output}`);
		check(relayVersion(installed) === version, `${name}: relay --version did not print ${version}`);
		assertNoRawNpmAdvice(name, run.output);
	}

	if (isRoot) {
		console.log("Running as root: the unwritable-prefix cases do not apply and were skipped.");
	} else {
		{
			const name = "unwritable prefix";
			const prefix = join(root, "c", "prefix");
			mkdirSync(prefix, { recursive: true });
			chmodSync(prefix, 0o555);
			readOnly.push(prefix);
			const run = runInstaller("c", { prefix, prefixOnPath: true });
			const userBin = join(run.home, ".relay", "npm-global", "bin");
			check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
			check(
				run.output.includes(`relay-install: installed ${join(userBin, "relay")} (no sudo)`),
				`${name}: expected the user folder named
${run.output}`,
			);
			check(
				run.output.includes(`relay-install:   export PATH="${userBin}:$PATH"`),
				`${name}: expected the export line for ${userBin}
${run.output}`,
			);
			assertPlain(name, run.output);
			check(relayVersion(join(userBin, "relay")) === version, `${name}: relay --version from ${userBin} failed`);
			check(!existsSync(join(prefix, "lib")), `${name}: npm wrote into the unwritable prefix`);
			assertNoRawNpmAdvice(name, run.output);
		}

		{
			const name = "unwritable prefix, user folder already on PATH";
			const prefix = join(root, "d", "prefix");
			mkdirSync(prefix, { recursive: true });
			chmodSync(prefix, 0o555);
			readOnly.push(prefix);
			const userBin = join(root, "d", "home", ".relay", "npm-global", "bin");
			const run = runInstaller("d", { prefix, prefixOnPath: true, extraPath: [userBin] });
			check(run.status === 0, `${name}: exit ${run.status}
${run.output}`);
			check(run.output.includes("relay-install: PATH already finds relay · nothing changed"), `${name}: expected PATH already found
${run.output}`);
			check(!run.output.includes("export PATH="), `${name}: printed a PATH line the shell already has
${run.output}`);
			assertNoRawNpmAdvice(name, run.output);
		}
	}
	const sent = recorder.bodies().length;
	check(sent === 0, `nothing is sent during install, but the recorder got ${sent} requests`);
} finally {
	recorder.stop();
	for (const dir of readOnly) chmodSync(dir, 0o755);
	rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error("Installer prefix check failed:");
	for (const failure of failures) console.error(`- ${failure}`);
	process.exit(1);
}
console.log("Installer prefix check passed.");
