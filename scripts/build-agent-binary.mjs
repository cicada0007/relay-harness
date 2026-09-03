#!/usr/bin/env node
/**
 * Compile the coding agent into a single-file executable named after the
 * command the product actually ships.
 *
 * The filename is what a user downloads and types, so it is taken from the one
 * place that declares the command — packages/coding-agent/package.json's
 * `piConfig.name`, the same field src/config.ts turns into APP_NAME — instead
 * of being repeated as a literal at each build site. The naming lives here
 * rather than inline in the npm script because npm >= 7 stopped exporting
 * nested package.json fields as npm_package_* variables, and shell command
 * substitution in a package script would not survive Windows.
 *
 * Usage:
 *   node scripts/build-agent-binary.mjs              compile dist/<command>
 *   node scripts/build-agent-binary.mjs --print-name print the command name
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = join(root, "packages", "coding-agent");
const packageJsonPath = join(packageDir, "package.json");

function agentCommandName() {
	const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"));
	const name = pkg.piConfig?.name;
	if (typeof name !== "string" || name.trim() === "") {
		throw new Error(`piConfig.name is missing from ${packageJsonPath}; the released binary has no name to take.`);
	}
	return name.trim();
}

function main() {
	const commandName = agentCommandName();

	if (process.argv.includes("--print-name")) {
		process.stdout.write(`${commandName}\n`);
		return 0;
	}

	const outfile = join("dist", commandName);
	const result = spawnSync("bun", ["build", "--compile", "./dist/bun/cli.js", "--outfile", outfile], {
		cwd: packageDir,
		stdio: "inherit",
	});

	if (result.error) {
		const reason = result.error.code === "ENOENT" ? "bun is not installed or not on PATH" : result.error.message;
		console.error(`Could not run bun build: ${reason}`);
		return 1;
	}

	return result.status ?? 1;
}

try {
	process.exit(main());
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
