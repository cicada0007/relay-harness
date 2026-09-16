/**
 * `relay test browser verify` (D-51): runs the project's browser suite several times on the same files and checks that
 * every test ends the same way every time. A test whose result changes between runs is flaky, and the profile's zero
 * retries mean it fails a check.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { BROWSER_JUNIT_PATH, parseJUnit, type TestRecord, type TestStatus } from "@relay/supervisor";
import { BrowserProfileError } from "./init.js";

/** Where each run's JUnit file is kept, relative to the project. */
export const VERIFY_DIR = ".relay/browser/verify";
const RUN_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_TAIL_CHARS = 4000;

export type RunOutcome = TestStatus | "missing";

export interface BrowserRun {
	run: number;
	exitCode: number | null;
	durationMs: number;
	tests: TestRecord[];
}

export interface Disagreement {
	test: string;
	/** Each outcome the test had, with the runs it had it in. */
	outcomes: Array<{ outcome: RunOutcome; runs: number[] }>;
}

export interface RunComparison {
	tests: number;
	/** Tests whose outcome differs between runs. */
	flaky: Disagreement[];
	/** Tests that failed in every run. */
	failing: string[];
	/** How many tests had each outcome, when every run agrees. */
	counts: Partial<Record<TestStatus, number>>;
}

/** Compares the runs' results test by test. A test named twice in a run is told apart by its position. */
export function compareRuns(runs: readonly (readonly TestRecord[])[]): RunComparison {
	const outcomes = new Map<string, Map<number, RunOutcome>>();
	runs.forEach((tests, index) => {
		const seen = new Map<string, number>();
		for (const test of tests) {
			const base = `${test.suite} › ${test.name}`;
			const count = (seen.get(base) ?? 0) + 1;
			seen.set(base, count);
			const key = count === 1 ? base : `${base} #${count}`;
			const byRun = outcomes.get(key) ?? new Map<number, RunOutcome>();
			byRun.set(index + 1, test.status);
			outcomes.set(key, byRun);
		}
	});
	const flaky: Disagreement[] = [];
	const failing: string[] = [];
	const counts: Partial<Record<TestStatus, number>> = {};
	for (const [test, byRun] of outcomes) {
		const grouped = new Map<RunOutcome, number[]>();
		for (let run = 1; run <= runs.length; run++) {
			const outcome = byRun.get(run) ?? "missing";
			grouped.set(outcome, [...(grouped.get(outcome) ?? []), run]);
		}
		if (grouped.size > 1) {
			flaky.push({ test, outcomes: [...grouped].map(([outcome, runList]) => ({ outcome, runs: runList })) });
			continue;
		}
		const [only] = grouped.keys();
		if (only && only !== "missing") {
			counts[only] = (counts[only] ?? 0) + 1;
			if (only === "fail" || only === "error") {
				failing.push(test);
			}
		}
	}
	return { tests: outcomes.size, flaky, failing, counts };
}

/** Runs the suite `runs` times with the project's own Playwright, and keeps each run's JUnit file. */
export async function runBrowserSuite(options: {
	dir: string;
	runs: number;
	signal?: AbortSignal;
	onRun?: (run: BrowserRun) => void;
}): Promise<BrowserRun[]> {
	const { dir } = options;
	const binary = join(dir, "node_modules", ".bin", process.platform === "win32" ? "playwright.cmd" : "playwright");
	if (!existsSync(binary)) {
		throw new BrowserProfileError(
			"Playwright is not installed here. Install the project's dependencies first, then its browser with `npx playwright install chromium`",
		);
	}
	const junit = join(dir, BROWSER_JUNIT_PATH);
	await mkdir(join(dir, VERIFY_DIR), { recursive: true });
	const results: BrowserRun[] = [];
	for (let run = 1; run <= options.runs; run++) {
		options.signal?.throwIfAborted();
		await rm(junit, { force: true });
		const startedAt = Date.now();
		const { exitCode, output } = await runOnce(binary, dir, options.signal);
		if (!existsSync(junit)) {
			throw new BrowserProfileError(
				`run ${run} wrote no JUnit file at ${BROWSER_JUNIT_PATH}; is the reporter in playwright.config.ts still the profile's?\n${output.trim()}`,
			);
		}
		await copyFile(junit, join(dir, VERIFY_DIR, `run-${run}.xml`));
		const result = {
			run,
			exitCode,
			durationMs: Date.now() - startedAt,
			tests: parseJUnit(await readFile(junit, "utf8")),
		};
		results.push(result);
		options.onRun?.(result);
	}
	return results;
}

function runOnce(
	binary: string,
	dir: string,
	signal: AbortSignal | undefined,
): Promise<{ exitCode: number | null; output: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(binary, ["test"], {
			cwd: dir,
			env: { ...process.env, CI: "1" },
			stdio: ["ignore", "pipe", "pipe"],
			...(signal ? { signal } : {}),
		});
		let output = "";
		const keep = (chunk: Buffer) => {
			output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS);
		};
		child.stdout.on("data", keep);
		child.stderr.on("data", keep);
		const timer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS);
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ exitCode: code, output });
		});
	});
}
