// Runs install.sh end to end against a local fake release, with no network,
// no sudo and nothing written outside a temp folder:
//   - a writable npm prefix with its bin folder on PATH installs and welcomes;
//   - a writable prefix whose bin folder is not on PATH exits 0 and prints the
//     exact export line (it used to exit 1 with no message);
//   - a prefix this account cannot write to never reaches npm; Relay goes into
//     ~/.relay/npm-global and the PATH line for that folder is printed;
//   - with the user folder already on PATH, that case ends in the welcome.
// Prompts are answered by nobody: the installer runs in its own session, so it
// has no /dev/tty, which is how `curl ... | sh` in CI and containers runs it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	return `file://${join(root, "release")}`;
}

function baseEnv(home, extraPath = []) {
	mkdirSync(home, { recursive: true });
	return {
		HOME: home,
		PATH: [...extraPath, nodeBin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
		TMPDIR: join(root, "tmp"),
		npm_config_cache: join(root, "npm-cache"),
		npm_config_update_notifier: "false",
	};
}

function runInstaller(name, { prefix, prefixOnPath, extraPath = [] }) {
	const home = join(root, name, "home");
	const env = {
		...baseEnv(home, [...(prefixOnPath ? [join(prefix, "bin")] : []), ...extraPath]),
		NPM_CONFIG_PREFIX: prefix,
		RELAY_DOWNLOAD_BASE_URL: baseUrl,
		RELAY_BOOTSTRAP_KERNEL_ON_INSTALL: "0",
	};
	const result = spawnSync("sh", [installer], {
		env,
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
		detached: true,
		timeout: 120_000,
	});
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
	return { home, status: result.status, output };
}

function relayVersion(binPath) {
	const result = spawnSync(binPath, ["--version"], {
		env: { PATH: [nodeBin, "/usr/bin", "/bin"].join(":") },
		encoding: "utf-8",
	});
	return result.status === 0 ? result.stdout.trim() : `exit ${result.status}: ${result.stderr}`;
}

function assertNoRawNpmAdvice(name, output) {
	check(!output.includes("npm bin -g"), `${name}: output still suggests the removed "npm bin -g"`);
	check(!/sudo\s+(npm|sh|-)|as root/i.test(output), `${name}: output suggests sudo or running as root`);
	check(!output.includes("EACCES"), `${name}: npm's EACCES error reached the user`);
}

mkdirSync(join(root, "tmp"));
const baseUrl = makeRelease();

try {
	{
		const name = "writable prefix on PATH";
		const prefix = join(root, "a", "prefix");
		const run = runInstaller("a", { prefix, prefixOnPath: true });
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(run.output.includes("Welcome to Relay"), `${name}: expected the welcome\n${run.output}`);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
		check(!existsSync(join(run.home, ".relay", "npm-global")), `${name}: installed into the user prefix needlessly`);
		assertNoRawNpmAdvice(name, run.output);
	}

	{
		const name = "writable prefix off PATH";
		const prefix = join(root, "b", "prefix");
		const run = runInstaller("b", { prefix, prefixOnPath: false });
		check(run.status === 0, `${name}: exit ${run.status}\n${run.output}`);
		check(
			run.output.includes(`export PATH="${join(prefix, "bin")}:$PATH"`),
			`${name}: expected the export line for ${join(prefix, "bin")}\n${run.output}`,
		);
		check(run.output.includes("not using that install yet"), `${name}: expected the PATH explanation\n${run.output}`);
		check(relayVersion(join(prefix, "bin", "relay")) === version, `${name}: relay --version did not print ${version}`);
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
				run.output.includes(`npm installs global packages into ${prefix}, which this account cannot write to.`),
				`${name}: expected the explanation before installing\n${run.output}`,
			);
			check(run.output.includes("Relay is installed in ~/.relay/npm-global"), `${name}: expected the closing note\n${run.output}`);
			check(
				run.output.includes(`export PATH="${userBin}:$PATH"`),
				`${name}: expected the export line for ${userBin}\n${run.output}`,
			);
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
			check(run.output.includes("Welcome to Relay"), `${name}: expected the welcome\n${run.output}`);
			check(!run.output.includes("export PATH="), `${name}: printed a PATH line the shell already has\n${run.output}`);
			assertNoRawNpmAdvice(name, run.output);
		}
	}
} finally {
	for (const dir of readOnly) chmodSync(dir, 0o755);
	rmSync(root, { recursive: true, force: true });
}

if (failures.length > 0) {
	console.error("Installer prefix check failed:");
	for (const failure of failures) console.error(`- ${failure}`);
	process.exit(1);
}
console.log("Installer prefix check passed.");
