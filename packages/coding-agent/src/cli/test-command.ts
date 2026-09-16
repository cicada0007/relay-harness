/**
 * `relay test browser init` and `relay test browser verify` (D-51): Relay's deterministic browser profile.
 */

import { execFile, spawn } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { APP_NAME } from "../config.js";
import { BrowserProfileError, initBrowserProfile, type NodeManager } from "../core/browser-profile/init.js";
import { compareRuns, runBrowserSuite, VERIFY_DIR } from "../core/browser-profile/verify.js";

const execFileAsync = promisify(execFile);
const DEFAULT_RUNS = 5;
const MAX_RUNS = 20;

export async function runTestCommand(args: string[], cwd = process.cwd()): Promise<number> {
	const [group, subcommand, ...rest] = args;
	if (group !== "browser") {
		throw new Error(group ? `Unknown test command: ${group}` : "Missing test command.");
	}
	try {
		switch (subcommand) {
			case "init":
				return await browserInit(rest, cwd);
			case "verify":
				return await browserVerify(rest, cwd);
			default:
				throw new Error(
					subcommand ? `Unknown test browser command: ${subcommand}` : "Missing test browser command.",
				);
		}
	} catch (error) {
		if (error instanceof BrowserProfileError) {
			throw new Error(sentence(error.message));
		}
		throw error;
	}
}

async function browserInit(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: { "no-install": { type: "boolean" } },
	});
	if (positionals.length > 0) {
		throw new Error(`Usage: ${APP_NAME} test browser init [--no-install]`);
	}
	const result = await initBrowserProfile({ dir: cwd, repoRoot: await gitRoot(cwd) });
	console.log("Added Relay's deterministic browser profile:");
	for (const path of result.written) {
		console.log(`  ${path}`);
	}
	if (result.replacedVersion) {
		console.log(`@playwright/test was ${result.replacedVersion}; it is now pinned to the profile's version.`);
	}
	switch (result.blueprint.kind) {
		case "added":
			console.log(`The blueprint now runs \`${result.gate}\` after the other tests.`);
			break;
		case "unchanged":
			console.log(`The blueprint already runs \`${result.gate}\`.`);
			break;
		case "missing":
			console.log(
				`There is no .relay/blueprint.yaml yet; the first \`${APP_NAME} queue run\` finds \`${result.gate}\` and tries it.`,
			);
			break;
		case "skipped":
			console.log(
				`The blueprint was left alone: ${result.blueprint.reason}. Add \`${result.gate}\` to its tests, with junit .relay/junit/browser.xml.`,
			);
			break;
	}
	if (!values["no-install"]) {
		const code = await install(result.manager, cwd);
		if (code !== 0) {
			console.error(
				`\`${result.manager.install.join(" ")}\` exited ${code}; run it again before the browser tests.`,
			);
			return code;
		}
	}
	console.log("");
	console.log("Next:");
	if (values["no-install"]) {
		console.log(`  ${result.manager.install.join(" ")}`);
	}
	console.log(`  ${result.manager.exec} playwright install chromium`);
	console.log(`  ${APP_NAME} test browser verify`);
	return 0;
}

async function browserVerify(args: string[], cwd: string): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		allowPositionals: true,
		strict: true,
		options: { runs: { type: "string" } },
	});
	const runs = values.runs === undefined ? DEFAULT_RUNS : Number(values.runs);
	if (positionals.length > 0 || !Number.isInteger(runs) || runs < 2 || runs > MAX_RUNS) {
		throw new Error(`--runs takes a whole number from 2 to ${MAX_RUNS}.`);
	}
	console.log(`Running the browser suite ${runs} times.`);
	const results = await runBrowserSuite({
		dir: cwd,
		runs,
		onRun: (run) => {
			const failed = run.tests.filter((test) => test.status === "fail" || test.status === "error").length;
			const skipped = run.tests.filter((test) => test.status === "skipped").length;
			console.log(
				`  run ${run.run}: ${run.tests.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped in ${(run.durationMs / 1000).toFixed(1)}s`,
			);
		},
	});
	const comparison = compareRuns(results.map((run) => run.tests));
	console.log("");
	if (comparison.tests === 0) {
		console.log("The suite ran no tests.");
		return 1;
	}
	for (const flaky of comparison.flaky) {
		const outcomes = flaky.outcomes.map(
			(entry) => `${entry.outcome} in run${entry.runs.length === 1 ? "" : "s"} ${entry.runs.join(", ")}`,
		);
		console.log(`  flaky  ${flaky.test}: ${outcomes.join("; ")}`);
	}
	for (const test of comparison.failing) {
		console.log(`  fails  ${test}: in every run`);
	}
	if (comparison.flaky.length > 0) {
		console.log(
			`${comparison.flaky.length} of ${comparison.tests} tests are flaky: their results changed between runs. Each run's JUnit file is in ${VERIFY_DIR}.`,
		);
		return 1;
	}
	const counts = Object.entries(comparison.counts).map(([status, count]) => `${count} ${status}`);
	console.log(`All ${runs} runs agree on ${comparison.tests} tests: ${counts.join(", ")}.`);
	return 0;
}

function install(manager: NodeManager, cwd: string): Promise<number> {
	const [command = "npm", ...rest] = manager.install;
	console.log("");
	console.log(`$ ${manager.install.join(" ")}`);
	return new Promise((resolve, reject) => {
		const child = spawn(command, rest, { cwd, stdio: "inherit", shell: process.platform === "win32" });
		child.on("error", reject);
		child.on("close", (code) => resolve(code ?? 1));
	});
}

async function gitRoot(cwd: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd });
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

function sentence(message: string): string {
	const text = message.charAt(0).toUpperCase() + message.slice(1);
	return /[.!?]$/u.test(text) ? text : `${text}.`;
}
