/**
 * A TOOL THAT IS NOT ON THIS MACHINE, AND WHAT A TEST RUNNER PRINTED (TUI craft spec §2 rule 8, 25 Nov 2026): a missing
 * tool is never a failing test. Setup reads it so it asks no model to rewrite a command whose only problem is a runner
 * that is not installed, and the first-run screen and `relay queue run` say it as missing, with the one next step.
 */

/** Counts and failing names a test runner printed: vitest, jest, pytest, go test and mocha say them alike enough. */
export function readTestOutput(output: string): {
	passed?: number;
	failed?: number;
	skipped?: number;
	failing: string[];
} {
	const plain = output.replace(/\x1b\[[0-9;]*m/gu, "");
	const last = (pattern: RegExp) => {
		let found: number | undefined;
		for (const match of plain.matchAll(pattern)) found = Number(match[1]);
		return found;
	};
	// node --test says "ℹ pass 2" (or "# pass 2" in TAP).
	const passed =
		last(/(\d+)\s+(?:tests?\s+)?passed/giu) ?? last(/(\d+)\s+passing/giu) ?? last(/^[#ℹ]\s*pass\s+(\d+)/gmu);
	const failed =
		last(/(\d+)\s+(?:tests?\s+)?failed/giu) ?? last(/(\d+)\s+failing/giu) ?? last(/^[#ℹ]\s*fail\s+(\d+)/gmu);
	const skipped =
		last(/(\d+)\s+(?:tests?\s+)?skipped/giu) ?? last(/(\d+)\s+pending/giu) ?? last(/^[#ℹ]\s*skipped\s+(\d+)/gmu);
	const failing: string[] = [];
	for (const line of plain.split("\n")) {
		const match = /^\s*(?:FAIL|FAILED|✗|×|✕|--- FAIL:)\s+(.+?)\s*$/u.exec(line);
		const name = match?.[1]?.replace(/\s+\[.*\]$/u, "").trim();
		if (name && !failing.includes(name)) failing.push(name);
		if (failing.length >= 5) break;
	}
	return {
		...(passed !== undefined ? { passed } : {}),
		...(failed !== undefined ? { failed } : {}),
		...(skipped !== undefined ? { skipped } : {}),
		failing,
	};
}

/**
 * A tool the command needs that is not on this machine (25 Nov 2026, spec §2 rule 8: a missing tool is never a failing
 * test). `next` is the one obvious step, when there is one.
 */
export interface MissingTool {
	tool: string;
	next?: string;
}

const NODE_RUNNERS = new Set([
	"vitest",
	"jest",
	"mocha",
	"tsc",
	"eslint",
	"ava",
	"tap",
	"playwright",
	"tsx",
	"ts-node",
]);
const PYTHON_RUNNERS = new Set(["pytest", "ruff", "mypy", "nose2", "tox", "black", "flake8"]);

/** The obvious next step for a missing `tool`, from how `command` runs it. */
function nextStepFor(tool: string, command: string, python: boolean): string | undefined {
	const first = command.trim().split(/\s+/u)[0] ?? "";
	if (first === "uv") return "uv sync";
	if (first === "poetry") return "poetry install";
	if (python || PYTHON_RUNNERS.has(tool)) return `pip install ${tool}`;
	const manager = ["npm", "pnpm", "yarn", "bun"].includes(first) ? first : "npm";
	if (NODE_RUNNERS.has(tool) || first === "npx" || ["npm", "pnpm", "yarn", "bun"].includes(first)) {
		return tool === manager ? undefined : `${manager} install`;
	}
	return undefined;
}

/** The module a Python test command runs: "python3 -m pytest" → pytest, "pytest -q" → pytest, "uv run pytest" → pytest. */
function pythonRunnerOf(command: string): string | undefined {
	const words = command.trim().split(/\s+/u);
	const dashM = words.indexOf("-m");
	if (dashM >= 0) return words[dashM + 1];
	const runner = words.find((word) => !["uv", "run", "poetry", "pipenv", "python", "python3"].includes(word));
	return runner?.split("/").pop();
}

/**
 * The tool a failed command could not find, from how it ended: exit 127, "command not found", "No module named x",
 * "is not recognized as an internal or external command", or "Cannot find module" for a package. Undefined for a run
 * that ran and failed: once the runner counted tests, the tests ran, and what failed is the code.
 */
export function readMissingTool(
	command: string,
	run: { exitCode: number | null; timedOut?: boolean; output: string },
): MissingTool | undefined {
	if (run.exitCode === 0 || run.timedOut) return undefined;
	const plain = run.output.replace(/\x1b\[[0-9;]*m/gu, "");
	const counted = readTestOutput(plain);
	if (counted.passed !== undefined || (counted.failed ?? 0) > 0) return undefined;
	const tool = (name: string, python = false): MissingTool => {
		const next = nextStepFor(name, command, python);
		return { tool: name, ...(next ? { next } : {}) };
	};
	// "sh: pytest: command not found", "/bin/sh: 1: pnpm: not found", "zsh: command not found: pnpm".
	// Only a shell's own words: a test's output that ends in "user: not found" is not a missing tool.
	const notFound =
		/(?:^|\n)(?:[\w./-]*\/)?(?:ba|z|da|k)?sh(?:: \d+)?: (?:line \d+: )?([\w.@/+-]+): (?:command )?not found\s*(?:\n|$)/u.exec(
			plain,
		)?.[1] ?? /(?:^|\n)(?:ba|z)?sh: command not found: ([\w.@/+-]+)/u.exec(plain)?.[1];
	if (notFound) return tool(notFound.split("/").pop() as string);
	// make: "make: pytest: No such file or directory" then "make: *** [test] Error 127".
	const noSuchFile = /Error 127\b/u.test(plain)
		? /(?:^|\n)[^\n]*?([\w.@+-]+): No such file or directory/u.exec(plain)?.[1]
		: undefined;
	if (noSuchFile) return tool(noSuchFile);
	const windows = /'([^']+)' is not recognized as an internal or external command/u.exec(plain)?.[1];
	if (windows) return tool(windows);
	// Only the runner itself ("python3 -m pytest" with no pytest): a module the code or its tests import is the code's
	// failure to report, never a missing tool (a typo in an import must not read as "isn't installed").
	const module = /No module named ['"]?([\w.]+)['"]?/u.exec(plain)?.[1]?.split(".")[0];
	if (module && module === pythonRunnerOf(command)) return tool(module, true);
	const cannot = /Cannot find (?:module|package) ['"]([^'"]+)['"]/u.exec(plain)?.[1];
	if (cannot && !cannot.startsWith(".")) {
		// "/repo/node_modules/vitest/vitest.mjs" or "vitest/config": the package's own name.
		const inModules = /node_modules\/((?:@[^/]+\/)?[^/]+)/u.exec(cannot)?.[1];
		const name =
			inModules ??
			(cannot.startsWith("/")
				? undefined
				: cannot
						.split("/")
						.slice(0, cannot.startsWith("@") ? 2 : 1)
						.join("/"));
		if (name) {
			const first = command.trim().split(/\s+/u)[0] ?? "";
			const manager = ["npm", "pnpm", "yarn", "bun"].includes(first) ? first : "npm";
			return { tool: name, next: `${manager} install` };
		}
	}
	if (run.exitCode === 127) return tool(command.trim().split(/\s+/u)[0] ?? command);
	return undefined;
}

/** "pytest isn't installed here, so the tests can't run yet" (spec §2 rule 8). */
export function missingToolWords(missing: MissingTool): string {
	return `${missing.tool} isn't installed here, so the tests can't run yet`;
}

/** The words and the one next step: "pytest isn't installed here, so the tests can't run yet · → pip install pytest". */
export function missingToolLine(missing: MissingTool): string {
	return `${missingToolWords(missing)}${missing.next ? ` · → ${missing.next}` : ""}`;
}

/** A setup command that waits for `missing`, why, as the blueprint's note and the setup record say it. */
export function missingToolReason(missing: MissingTool): string {
	return `${missing.tool} isn't installed here${missing.next ? ` (${missing.next} installs it)` : ""}`;
}

/**
 * The tool a setup step that did not pass could not find, for a check (test, lint, build): an install command that
 * cannot run is the setup's own failure, and the model may still propose another one. Undefined for any other ending.
 */
export function stepMissingTool(step: {
	field: string;
	command: string;
	outcome: "passed" | "failed" | "timed out";
	exitCode: number | null;
	output?: string;
}): MissingTool | undefined {
	if (step.field === "initialize" || step.outcome !== "failed") return undefined;
	return readMissingTool(step.command, { exitCode: step.exitCode, output: step.output ?? "" });
}
