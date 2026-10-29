// Runs install.sh end to end against a local fake release, with no network,
// no sudo and nothing written outside a temp folder. The installer asks nothing
// (24 Oct 2026): one line per step with its time, npm's own output kept back,
// ending with "✓ Relay <version> installed · <n> s · <what to type>".
//   - a writable npm prefix with its bin folder on PATH installs and ends on
//     "run: relay";
//   - a writable prefix whose bin folder is not on PATH exits 0, adds the export
//     line to the shell profile itself and names the file;
//   - with RELAY_INSTALL_INTERACTIVE=1 the old installer comes back: with no
//     terminal it prints the export line instead of editing the profile;
//   - a prefix this account cannot write to never reaches npm; Relay goes into
//     ~/.relay/npm-global, the installer says so, and that folder goes on PATH;
//   - with the user folder already on PATH, that case ends in the welcome;
//   - the `relay` link the retired relayevals CLI left first on PATH is removed,
//     and the welcome says so (it used to start relayevals 0.6.70 after this
//     install, and the installer welcomed the person anyway);
//   - somebody else's `relay` first on PATH stays, and the installer names both
//     instead of welcoming the person to the wrong program.
// The anonymous count (D-72) goes to a local recorder in the first case and in a
// checksum failure, and every other run has DO_NOT_TRACK=1: nothing here ever
// reaches relayevals.com.
// Prompts are answered by nobody: the installer runs in its own session, so it
// has no /dev/tty, which is how `curl ... | sh` in CI and containers runs it.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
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
const COUNT_LINE = "Sent one anonymous count: installed, or the step that failed. DO_NOT_TRACK=1 skips it.";
/** The last line of every finished install, with its total time and what to type. */
const finalLine = (hint) => new RegExp(`\\n✓ Relay ${version.replaceAll(".", "\\.")} installed · \\d+ s · ${hint}\\n?$`, "u");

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
	const digest = createHash("sha256")
		.update(readFileSync(join(releaseDir, tarballName)))
		.digest("hex");
	writeFileSync(join(releaseDir, "SHA256SUMS"), `${digest}  ${tarballName}\n`);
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
		bodies: () => (existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []),
		stop: () => child.kill(),
	};
}

/** What Relay sends as the producer for the id the installer left in the agent dir. */
function producerFor(home) {
	const state = JSON.parse(readFileSync(join(home, ".relay", "agent", "telemetry.json"), "utf-8"));
	return createHash("sha256").update(state.installationId, "utf8").digest("hex");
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
	};
}

function runInstaller(name, { prefix, prefixOnPath, extraPath = [], countsUrl, releaseUrl = baseUrl, interactive = false }) {
	const home = join(root, name, "home");
	const env = {
		...baseEnv(home, [...(prefixOnPath ? [join(prefix, "bin")] : []), ...extraPath]),
		NPM_CONFIG_PREFIX: prefix,
		RELAY_DOWNLOAD_BASE_URL: releaseUrl,
		RELAY_BOOTSTRAP_KERNEL_ON_INSTALL: "0",
		...(interactive ? { RELAY_INSTALL_INTERACTIVE: "1" } : {}),
	};
	if (countsUrl !== undefined) {
		delete env.DO_NOT_TRACK;
		env.RELAY_COUNTS_URL = countsUrl;
	}
	const result = spawnSync("sh", [installer], {
		env,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		timeout: 120_000,
	});
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	if (countsUrl === undefined) check(!output.includes(COUNT_LINE), `${name}: DO_NOT_TRACK=1 still printed the count line`);
	return { home, status: result.status, output, stdout: result.stdout ?? "" };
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

/** npm's own lines ("added 1 package in 1s", notices) and the installer's old questions stay out of a quiet install. */
function assertQuiet(name, output) {
	check(!/added \d+ packages? in/u.test(output), `${name}: npm's summary reached the user\n${output}`);
	check(!/npm (notice|warn)/iu.test(output), `${name}: an npm notice reached the user\n${output}`);
	check(!/\[Y\/n\]|No terminal detected/u.test(output), `${name}: the installer asked a question\n${output}`);
	check(output.startsWith("Installing Relay\n"), `${name}: expected the one-line header\n${output}`);
	for (const step of ["✓ Node.js ", `✓ Downloaded Relay ${version} · `, "✓ Checked the download (SHA-256) · ", "✓ Installed the app"]) {
		check(output.includes(step), `${name}: expected the step line "${step}"\n${output}`);
	}
}

mkdirSync(join(root, "tmp"));
const baseUrl = makeRelease();
const recorder = startCountRecorder();

try {
	{
		const name = "writable prefix on PATH";
		const prefix = join(root, "a", "prefix");
		const run = runInstaller("a", { prefix, prefixOnPath: true, countsUrl: recorder.url });
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(finalLine("run: relay").test(run.stdout), `${name}: expected the last line to say run: relay\n${run.output}`);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
		check(!existsSync(join(run.home, ".relay", "npm-global")), `${name}: installed into the user prefix needlessly`);
		check(!existsSync(join(run.home, ".zshrc")), `${name}: edited a profile whose PATH already finds relay`);
		assertNoRawNpmAdvice(name, run.output);
		assertQuiet(name, run.output);
		// The one count: relay.installed, NEW, named by the hash of the id it left for Relay, said just before the last line.
		const lines = run.stdout.trimEnd().split("\n");
		check(lines.at(-2) === COUNT_LINE, `${name}: expected the count line just before the last\n${run.output}`);
		const telemetry = join(run.home, ".relay", "agent", "telemetry.json");
		check(existsSync(telemetry) && (statSync(telemetry).mode & 0o777) === 0o600, `${name}: telemetry.json is not 0600`);
		const bodies = recorder.bodies();
		const expected = {
			events: [
				{
					producer: existsSync(telemetry) ? producerFor(run.home) : "",
					name: "relay.installed",
					version,
					platform: process.platform === "darwin" ? "darwin" : "linux",
					code: "NEW",
				},
			],
		};
		check(
			bodies.length === 1 && JSON.stringify(bodies[0]) === JSON.stringify(expected),
			`${name}: expected one count ${JSON.stringify(expected)}, got ${JSON.stringify(bodies)}`,
		);
	}

	{
		const name = "checksum that does not match";
		const prefix = join(root, "e", "prefix");
		const before = recorder.bodies().length;
		const run = runInstaller("e", {
			prefix,
			prefixOnPath: true,
			countsUrl: recorder.url,
			releaseUrl: `file://${join(root, "bad-release")}`,
		});
		check(run.status !== 0, `${name}: expected a failing exit\n${run.output}`);
		check(run.stdout.trimEnd().endsWith(COUNT_LINE), `${name}: expected the count line last\n${run.output}`);
		check(run.output.includes("✗ Checking the download did not finish:"), `${name}: expected the failed step named\n${run.output}`);
		check(!run.output.includes("installed ·"), `${name}: claimed an install that failed\n${run.output}`);
		const sent = recorder.bodies().slice(before);
		check(
			sent.length === 1 && sent[0].events?.[0]?.name === "relay.blocked" && sent[0].events[0].code === "INSTALL_CHECKSUM",
			`${name}: expected one INSTALL_CHECKSUM count, got ${JSON.stringify(sent)}`,
		);
	}

	{
		const name = "writable prefix off PATH";
		const prefix = join(root, "b", "prefix");
		const run = runInstaller("b", { prefix, prefixOnPath: false });
		const profile = join(run.home, ".zshrc");
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(
			existsSync(profile) && readFileSync(profile, "utf-8").includes(`export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the export line for ${join(prefix, "bin")} in ~/.zshrc`,
		);
		check(run.output.includes("✓ Added Relay to your PATH in ~/.zshrc · "), `${name}: expected the file named\n${run.output}`);
		check(
			finalLine("open a new terminal, then run: relay").test(run.stdout),
			`${name}: expected the last line to say open a new terminal\n${run.output}`,
		);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
		assertNoRawNpmAdvice(name, run.output);
		assertQuiet(name, run.output);
		const again = runInstaller("b", { prefix, prefixOnPath: false });
		check(
			again.output.includes("✓ Your PATH line for Relay is already in ~/.zshrc · ") &&
				readFileSync(profile, "utf-8").split("export PATH=").length === 2,
			`${name}: a second install added the line again\n${again.output}`,
		);
	}

	{
		const name = "RELAY_INSTALL_INTERACTIVE=1, with no terminal";
		const prefix = join(root, "h", "prefix");
		const run = runInstaller("h", { prefix, prefixOnPath: false, interactive: true });
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(run.output.includes("No terminal detected; continuing without confirmation."), `${name}: expected the old installer\n${run.output}`);
		check(
			run.output.includes(`export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the export line for ${join(prefix, "bin")}\n${run.output}`,
		);
		check(run.output.includes("not using that install yet"), `${name}: expected the PATH explanation\n${run.output}`);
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
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(!linkExists(join(localBin, "relay")), `${name}: the retired relay alias is still there`);
		check(linkExists(join(localBin, "relayevals")) && existsSync(wrapper), `${name}: removed the relayevals command too`);
		check(firstRelayOnPath(path) === join(prefix, "bin", "relay"), `${name}: relay does not start this install`);
		const note = run.output.indexOf("Removed ~/.local/bin/relay. It started the retired relayevals CLI instead of this install.");
		check(note !== -1, `${name}: expected the removal note\n${run.output}`);
		check(run.output.includes("Open a new terminal window before you type relay."), `${name}: expected the new-window line\n${run.output}`);
		check(
			finalLine("open a new terminal, then run: relay").test(run.stdout),
			`${name}: expected the last line to say open a new terminal\n${run.output}`,
		);
		check(note < run.output.indexOf("installed ·"), `${name}: the removal note must come before the last line\n${run.output}`);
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
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(linkExists(join(otherBin, "relay")), `${name}: removed somebody else's relay`);
		check(
			run.output.includes(`Relay is installed at ${installed}, but typing relay starts a different program:\n  ${join(otherBin, "relay")}`),
			`${name}: expected both paths named\n${run.output}`,
		);
		check(!run.output.includes("· run: relay\n"), `${name}: sent the person to the wrong program\n${run.output}`);
		check(finalLine(`run: ${installed.replaceAll(".", "\\.")}`).test(run.stdout), `${name}: expected the full path last\n${run.output}`);
		check(!run.output.includes("Removed "), `${name}: claimed to remove something\n${run.output}`);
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
			check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
			check(
				run.output.includes("✓ Installed the app in ~/.relay/npm-global (npm's own folder needs sudo) · "),
				`${name}: expected the step to say where and why\n${run.output}`,
			);
			const profile = join(run.home, ".zshrc");
			check(
				existsSync(profile) && readFileSync(profile, "utf-8").includes(`export PATH="${userBin}:$PATH"`),
				`${name}: expected the export line for ${userBin} in ~/.zshrc`,
			);
			assertQuiet(name, run.output);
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
			check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
			check(finalLine("run: relay").test(run.stdout), `${name}: expected the last line to say run: relay\n${run.output}`);
			check(!run.output.includes("export PATH="), `${name}: printed a PATH line the shell already has\n${run.output}`);
			check(!run.output.includes("Added Relay to your PATH"), `${name}: edited a profile the shell already has\n${run.output}`);
			assertNoRawNpmAdvice(name, run.output);
		}
	}
	const counted = recorder.bodies().length;
	check(counted === 2, `with DO_NOT_TRACK=1 nothing is sent, but the recorder got ${counted} counts`);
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
