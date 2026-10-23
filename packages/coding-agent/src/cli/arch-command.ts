/**
 * `relay arch` (D-91): Relay's architecture in plain words, from the relay.arch it was built with, and `relay arch diff
 * <a> <b>`: what changed between two of them. Only while the self model is on (`RELAY_SELF_MODEL`).
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { APP_NAME, VERSION } from "../config.js";
import { parseArch, RELAY_ARCH_FILE, relayArch } from "../core/arch/arch.js";
import type { RelayArch } from "../core/arch/schema.js";
import { describeArch, diffArch } from "../core/arch/words.js";

const run = promisify(execFile);

/** What `relay arch diff` takes for this Relay's own relay.arch. */
export const INSTALLED_ARCH = "installed";

export interface ArchCommandOptions {
	cwd?: string;
	print?: (line: string) => void;
}

export async function runArchCommand(args: string[], options: ArchCommandOptions = {}): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const cwd = options.cwd ?? process.cwd();
	const [command, ...rest] = args;
	if (command === undefined || command === "--json") {
		const arch = relayArch();
		if (command === "--json") {
			print(JSON.stringify(arch, null, 2));
			return 0;
		}
		for (const line of describeArch(arch, `${RELAY_ARCH_FILE}, compiled into Relay ${VERSION}`)) print(line);
		return 0;
	}
	if (command === "diff") {
		const [left, right, extra] = rest;
		if (left === undefined || right === undefined || extra !== undefined) {
			throw new Error(`Usage: ${APP_NAME} arch diff <a> <b>`);
		}
		const before = await readArch(left, cwd);
		const after = await readArch(right, cwd);
		const lines = diffArch(before.arch, after.arch);
		print(`${before.from} to ${after.from}:`);
		for (const line of lines.length > 0 ? lines : ["No difference."]) print(`  ${line}`);
		return 0;
	}
	throw new Error(`Unknown arch command "${command}". Usage: ${APP_NAME} arch [diff <a> <b>] [--json]`);
}

/**
 * A relay.arch to compare: `installed` for this Relay's own, a relay.arch.json file, or a git revision of the repository
 * at `cwd` that has one at its root.
 */
export async function readArch(spec: string, cwd: string): Promise<{ arch: RelayArch; from: string }> {
	if (spec === INSTALLED_ARCH) return { arch: relayArch(), from: `Relay ${VERSION}'s own` };
	const path = resolve(cwd, spec);
	if (existsSync(path)) return { arch: parseArch(await readFile(path, "utf8"), spec), from: spec };
	let text: string;
	try {
		text = (
			await run("git", ["show", `${spec}:${RELAY_ARCH_FILE}`], {
				cwd,
				maxBuffer: 16 * 1024 * 1024,
				env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
			})
		).stdout;
	} catch {
		throw new Error(
			`${spec} is not a relay.arch file, \`${INSTALLED_ARCH}\`, or a git revision here with ${RELAY_ARCH_FILE} at its root.`,
		);
	}
	return { arch: parseArch(text, `${RELAY_ARCH_FILE} at ${spec}`), from: spec };
}
