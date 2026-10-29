/**
 * A HARNESS THE PERSON DECLARED (D-98, amended 25 Oct 2026, round 3): any command-line coding agent of their own,
 * worked as an arm the way Claude Code and Codex are, from a small declaration instead of code.
 *
 * **Where it is declared.** The person's own settings, `meta.harnesses` in `~/.relay/agent/settings.json` (the global
 * settings only), and the file `<agentDir>/meta/harnesses.json` (`{ "harnesses": [ ... ] }`). Never a repository's
 * settings: a declaration is a command this machine runs, so a repository cannot add one. A name declared in both is
 * taken from the settings, and the other is reported.
 *
 * **What a declaration says** (`parseHarnessDeclaration`; docs/queue.md has an example):
 * - `name`: what the person calls it, lowercase (`aider`). The meta-harness names it `cli:aider` (`harness-ids.ts`).
 *   `label` is how it is written to a person ("Aider"), its name when left out.
 * - `command` and `args`: what is run, found on the PATH as Claude Code and Codex are, with no shell in between. In the
 *   arguments `{prompt}`, `{promptFile}`, `{cwd}` and `{budgetUsd}` are replaced; `modelArgs` are added, with
 *   `{model}` replaced, only when the arm names a model.
 * - `prompt`: how the prompt is passed: `argument` (where `{prompt}` is, else last), `stdin`, or `file` (a file of its
 *   own outside the arm's copy, where `{promptFile}` is, else last).
 * - `cwd`: where it runs, relative to the arm's copy (its root by default); never outside it.
 * - `output`: how its standard output is read into steps. `{ "format": "text", "callPrefix": "$ " }`: a line that
 *   starts with the prefix is a call, the lines after it its output; without a prefix there are no steps, since plain
 *   text is mostly what the harness says, and steps are actions, never words (D-98). `{ "format": "jsonl", "call":
 *   "item.command", "output": "item.output", "name": "item.type", "when": { "type": "item.completed" } }`: each JSON line
 *   that matches `when` and has a `call` is a step; the fields are dot paths into the line.
 * - `cost`: how its spend is read, when it says it: `field` (a dot path to a number in a JSON line) or `pattern` (a
 *   regular expression whose first group is the amount, on any line); each value is the total so far, or one call's
 *   cost with `adds: true`. Then the arm is stopped at its budget as Claude Code is. A harness that says nothing of its
 *   spend is held only by its time, and its cost is counted as its whole budget, since what it spent is never said.
 * - `versionArgs`: how its version is read (`--version` by default): the first `1.2.3` it prints.
 * - `signedIn`: how to ask whether the person is signed in: `args` run once, signed in when it exits 0 and its output
 *   does not match `notSignedIn`; `signIn` is the command the arm's words tell the person to run. Without it, installed
 *   is enough.
 * - `timeoutMinutes`: the most one round may take (30 by default, 600 at most). The arm is then stopped, `timed-out`.
 * - `env` (added 30 Oct 2026, E8): the names of the variables it needs from the person's environment, such as its own
 *   API key (`["OPENAI_API_KEY"]`), a name or a prefix ending in `*`. It runs with a clean environment (`sandbox.ts`):
 *   the allow-list every arm gets, these, the person's `meta.armEnv` and its own port, nothing else.
 *
 * The prompt and the model's arguments come after `args`, in that order, when the arguments do not say where.
 *
 * It always works on this machine, on the person's own install and login: Relay never installs it, signs in to it or
 * runs it in E2B. The router starts it only when it may (D-101): once it has won on Relay's exam (imported benchmark
 * results), or the person allowed it (`relay router allow aider`).
 */

import { readFileSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { usdText } from "../../sandbox/e2b-pricing.js";
import { DECLARED_NAME, declaredHarnessId, rememberHarnessLabel } from "../harness-ids.js";
import type { ArmStep, DeclaredHarnessId } from "../types.js";
import { findOnPath, runCliOnce, startCli } from "./cli-process.js";
import { harnessModel } from "./harnesses.js";
import type { ArmDriver, ArmRunInput, ArmRunOutput } from "./run-arms.js";
import { armEnvironment, armEnvNames } from "./sandbox.js";
import { isRecord, parseJsonLine, textOf } from "./steps.js";

/** How a declared harness's output becomes steps. */
export type DeclaredOutput =
	| { format: "text"; callPrefix?: string }
	| { format: "jsonl"; call: string; output?: string; name?: string; when?: Readonly<Record<string, string>> };

/** One harness the person declared, as the arm and the router use it. */
export interface DeclaredHarness {
	id: DeclaredHarnessId;
	name: string;
	label: string;
	command: string;
	args: readonly string[];
	modelArgs: readonly string[];
	prompt: "argument" | "stdin" | "file";
	/** Relative to the arm's copy. */
	cwd: string;
	output: DeclaredOutput;
	cost?: { field?: string; pattern?: RegExp; adds: boolean };
	versionArgs: readonly string[];
	signedIn?: { args: readonly string[]; notSignedIn?: RegExp; signIn?: string };
	timeoutMs: number;
	/** Added 30 Oct 2026 (E8). The names it may take from the person's environment, beside every arm's allow-list. */
	env?: readonly string[];
	/** Where it was declared, as a person reads it: "settings" or the file's path. */
	source: string;
}

export const DECLARED_HARNESSES_FILE = "harnesses.json";
const DEFAULT_TIMEOUT_MINUTES = 30;
const MAX_TIMEOUT_MINUTES = 600;
const CHECK_MS = 20_000;
const MAX_STEP_OUTPUT_CHARS = 4_000;
const STDERR_LINES = 5;
const PLACEHOLDERS = ["{prompt}", "{promptFile}", "{cwd}", "{budgetUsd}", "{model}"] as const;

/** `<agentDir>/meta/harnesses.json`. */
export function declaredHarnessesPath(agentDir: string): string {
	return join(agentDir, "meta", DECLARED_HARNESSES_FILE);
}

/** A declaration as its JSON says it, or why it cannot be used, in plain words. */
export function parseHarnessDeclaration(value: unknown, source: string): DeclaredHarness | string {
	if (!isRecord(value)) return "it is not a JSON object";
	const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string).trim() : undefined);
	const strings = (key: string): string[] | string | undefined => {
		const list = value[key];
		if (list === undefined) return undefined;
		if (!Array.isArray(list) || !list.every((each) => typeof each === "string"))
			return `${key} is not a list of words`;
		return list as string[];
	};
	const name = text("name");
	if (!name) return "name is missing";
	if (!DECLARED_NAME.test(name)) {
		return `name "${name}" is not a lowercase letter followed by lowercase letters, digits or dashes (40 at most)`;
	}
	const command = text("command");
	if (!command) return `${name}: command is missing`;
	const args = strings("args") ?? [];
	if (typeof args === "string") return `${name}: ${args}`;
	const modelArgs = strings("modelArgs") ?? [];
	if (typeof modelArgs === "string") return `${name}: ${modelArgs}`;
	const versionArgs = strings("versionArgs") ?? ["--version"];
	if (typeof versionArgs === "string") return `${name}: ${versionArgs}`;
	const prompt = value.prompt ?? "argument";
	if (prompt !== "argument" && prompt !== "stdin" && prompt !== "file") {
		return `${name}: prompt is not argument, stdin or file`;
	}
	for (const arg of [...args, ...modelArgs]) {
		const unknown = (arg.match(/\{[A-Za-z]+\}/gu) ?? []).find(
			(each) => !(PLACEHOLDERS as readonly string[]).includes(each),
		);
		if (unknown) return `${name}: ${unknown} in its arguments is not one of ${PLACEHOLDERS.join(", ")}`;
	}
	if (prompt !== "argument" && args.some((arg) => arg.includes("{prompt}"))) {
		return `${name}: {prompt} is in its arguments, but its prompt is passed by ${prompt}`;
	}
	if (prompt !== "file" && args.some((arg) => arg.includes("{promptFile}"))) {
		return `${name}: {promptFile} is in its arguments, but its prompt is passed by ${prompt}`;
	}
	if (args.some((arg) => arg.includes("{model}"))) return `${name}: {model} goes in modelArgs, not args`;
	const cwd = text("cwd") || ".";
	if (isAbsolute(cwd) || relative(".", cwd).startsWith("..")) {
		return `${name}: cwd must be a folder inside the arm's copy of the repository`;
	}
	const output = parseOutput(value.output);
	if (typeof output === "string") return `${name}: ${output}`;
	const cost = parseCost(value.cost);
	if (typeof cost === "string") return `${name}: ${cost}`;
	const signedIn = parseSignedIn(value.signedIn);
	if (typeof signedIn === "string") return `${name}: ${signedIn}`;
	const minutes = value.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
	if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TIMEOUT_MINUTES) {
		return `${name}: timeoutMinutes is not a number of minutes, more than 0 and at most ${MAX_TIMEOUT_MINUTES}`;
	}
	const envNames = value.env;
	if (envNames !== undefined && armEnvNames(envNames).length !== (Array.isArray(envNames) ? envNames.length : -1)) {
		return `${name}: env is not a list of variable names (a name, or a prefix ending in *)`;
	}
	const label = text("label") || name;
	// Its label is what a person reads of it from then on: in the plan, the report's table and the proof.
	rememberHarnessLabel(declaredHarnessId(name), label);
	return {
		id: declaredHarnessId(name),
		name,
		label,
		command,
		args,
		modelArgs,
		prompt,
		cwd,
		output,
		...(cost ? { cost } : {}),
		versionArgs,
		...(signedIn ? { signedIn } : {}),
		timeoutMs: Math.round(minutes * 60_000),
		...(envNames !== undefined ? { env: armEnvNames(envNames) } : {}),
		source,
	};
}

function parseOutput(value: unknown): DeclaredOutput | string {
	if (value === undefined) return { format: "text" };
	if (!isRecord(value)) return "output is not a JSON object";
	if (value.format === "text") {
		if (value.callPrefix !== undefined && (typeof value.callPrefix !== "string" || value.callPrefix === "")) {
			return "output.callPrefix is not a word";
		}
		return { format: "text", ...(typeof value.callPrefix === "string" ? { callPrefix: value.callPrefix } : {}) };
	}
	if (value.format !== "jsonl") return "output.format is not text or jsonl";
	const path = (key: string) =>
		typeof value[key] === "string" && value[key] !== "" ? (value[key] as string) : undefined;
	const call = path("call");
	if (!call) return "output.call is missing: which field of a JSON line is the call";
	for (const key of ["output", "name"]) {
		if (value[key] !== undefined && !path(key)) return `output.${key} is not a field's path`;
	}
	let when: Record<string, string> | undefined;
	if (value.when !== undefined) {
		if (!isRecord(value.when) || !Object.values(value.when).every((each) => typeof each === "string")) {
			return "output.when is not a JSON object of fields and the words they must hold";
		}
		when = value.when as Record<string, string>;
	}
	const output = path("output");
	const name = path("name");
	return {
		format: "jsonl",
		call,
		...(output ? { output } : {}),
		...(name ? { name } : {}),
		...(when ? { when } : {}),
	};
}

function parseCost(value: unknown): DeclaredHarness["cost"] | string | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return "cost is not a JSON object";
	const field = typeof value.field === "string" && value.field !== "" ? value.field : undefined;
	let pattern: RegExp | undefined;
	if (value.pattern !== undefined) {
		if (typeof value.pattern !== "string") return "cost.pattern is not a regular expression";
		try {
			pattern = new RegExp(value.pattern, "u");
		} catch (error) {
			return `cost.pattern is not a regular expression: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	if (!field && !pattern) return "cost says neither a field nor a pattern to read the spend from";
	if (value.adds !== undefined && typeof value.adds !== "boolean") return "cost.adds is not true or false";
	return { ...(field ? { field } : {}), ...(pattern ? { pattern } : {}), adds: value.adds === true };
}

function parseSignedIn(value: unknown): DeclaredHarness["signedIn"] | string | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) return "signedIn is not a JSON object";
	const args = value.args;
	if (!Array.isArray(args) || args.length === 0 || !args.every((each) => typeof each === "string")) {
		return "signedIn.args is not a list of words: the arguments that ask whether you are signed in";
	}
	let notSignedIn: RegExp | undefined;
	if (value.notSignedIn !== undefined) {
		if (typeof value.notSignedIn !== "string") return "signedIn.notSignedIn is not a regular expression";
		try {
			notSignedIn = new RegExp(value.notSignedIn, "iu");
		} catch (error) {
			return `signedIn.notSignedIn is not a regular expression: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	if (value.signIn !== undefined && typeof value.signIn !== "string") return "signedIn.signIn is not a command";
	return {
		args: args as string[],
		...(notSignedIn ? { notSignedIn } : {}),
		...(typeof value.signIn === "string" && value.signIn.trim() ? { signIn: value.signIn.trim() } : {}),
	};
}

/** Every harness the person declared, and why each declaration that cannot be used is not. */
export interface DeclaredHarnesses {
	harnesses: DeclaredHarness[];
	problems: string[];
}

/**
 * The harnesses the person declared: their settings' `meta.harnesses` first, then `<agentDir>/meta/harnesses.json`.
 * A name Relay already has (`relay`, `claude-code`, `codex`) is its own declaration under `cli:`, never Relay's. The
 * labels are remembered for the words a person reads (`harnessLabel`).
 */
export function readDeclaredHarnesses(input: { agentDir: string; settings?: readonly unknown[] }): DeclaredHarnesses {
	const harnesses: DeclaredHarness[] = [];
	const problems: string[] = [];
	const add = (list: readonly unknown[], source: string, where: string) => {
		list.forEach((value, index) => {
			const parsed = parseHarnessDeclaration(value, source);
			if (typeof parsed === "string") {
				problems.push(`harness ${index + 1} in ${where}: ${parsed}`);
				return;
			}
			const before = harnesses.find((each) => each.id === parsed.id);
			if (before) {
				problems.push(
					`${parsed.name} is declared in ${where} and in ${before.source === "settings" ? "your settings" : before.source}; the first is used`,
				);
				return;
			}
			harnesses.push(parsed);
		});
	};
	add(input.settings ?? [], "settings", "your settings (meta.harnesses)");
	const file = declaredHarnessesPath(input.agentDir);
	let text: string | undefined;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		text = undefined;
	}
	if (text !== undefined) {
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			problems.push(`${file} is not JSON`);
		}
		const list = Array.isArray(value) ? value : isRecord(value) ? value.harnesses : undefined;
		if (value !== undefined && !Array.isArray(list)) problems.push(`${file} has no "harnesses" list`);
		else if (Array.isArray(list)) add(list, file, file);
	}
	// A name declared twice reads as its first declaration says.
	for (const harness of harnesses) rememberHarnessLabel(harness.id, harness.label);
	return { harnesses, problems };
}

// ── Asking the install ──

/** The version a command prints for these arguments: the first `1.2.3` in what it says. */
export async function commandVersion(
	path: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	cwd: string,
): Promise<string | undefined> {
	const run = await runCliOnce(path, [...args], { cwd, env, timeoutMs: CHECK_MS });
	return /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?/u.exec(`${run.stdout}\n${run.stderr}`)?.[0];
}

/** Why the person is not signed in, in plain words, or undefined when they are (or there is nothing to ask). */
export async function declaredSignInProblem(
	harness: DeclaredHarness,
	path: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
): Promise<string | undefined> {
	const check = harness.signedIn;
	if (!check) return undefined;
	const run = await runCliOnce(path, [...check.args], { cwd, env, timeoutMs: CHECK_MS });
	const said = `${run.stdout}\n${run.stderr}`;
	if (run.code === 0 && !check.notSignedIn?.test(said)) return undefined;
	return `${harness.label} is installed but not signed in on this machine${check.signIn ? `: run \`${check.signIn}\`` : ""}`;
}

/** Whether a declared harness is installed and signed in here, and its version when asked: the router's probe. */
export async function probeDeclaredHarness(
	harness: DeclaredHarness,
	env: NodeJS.ProcessEnv,
	options: { version?: boolean } = {},
): Promise<{ installed: boolean; signedIn: boolean; version?: string }> {
	const path = findOnPath(harness.command, env);
	if (!path) return { installed: false, signedIn: false };
	const cwd = env.HOME?.trim() || homedir();
	const [problem, version] = await Promise.all([
		declaredSignInProblem(harness, path, env, cwd).catch(() => "its sign-in check failed"),
		options.version ? commandVersion(path, harness.versionArgs, env, cwd).catch(() => undefined) : undefined,
	]);
	return { installed: true, signedIn: problem === undefined, ...(version ? { version } : {}) };
}

// ── Reading its output ──

/** A field of a JSON line by its dot path: `item.command`. */
export function fieldAt(entry: Record<string, unknown>, path: string): unknown {
	let value: unknown = entry;
	for (const key of path.split(".")) {
		if (!isRecord(value)) return undefined;
		value = value[key];
	}
	return value;
}

function callText(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (Array.isArray(value) && value.every((part) => typeof part === "string"))
		return value.join(" ").trim() || undefined;
	if (value === undefined || value === null) return undefined;
	return JSON.stringify(value);
}

/** Reads a declared harness's standard output, line by line, into steps and its spend. */
export class DeclaredStream {
	readonly steps: ArmStep[] = [];
	private total = 0;
	private said = false;
	private current: ArmStep | undefined;

	constructor(private readonly harness: Pick<DeclaredHarness, "output" | "cost">) {}

	/** What it says it spent so far, when it says. */
	get costUsd(): number {
		return this.total;
	}

	/** Whether it has said anything of its spend. */
	get costKnown(): boolean {
		return this.said;
	}

	add(line: string): void {
		const { output, cost } = this.harness;
		const entry = output.format === "jsonl" || cost?.field ? parseJsonLine(line) : undefined;
		if (cost) this.readCost(line, entry);
		if (output.format === "text") {
			if (output.callPrefix && line.startsWith(output.callPrefix)) {
				const call = line.slice(output.callPrefix.length).trim();
				this.current = call ? { call } : undefined;
				if (this.current) this.steps.push(this.current);
			} else if (this.current) {
				const before = this.current.output;
				const next = before === undefined ? line : `${before}\n${line}`;
				this.current.output = next.slice(0, MAX_STEP_OUTPUT_CHARS);
			}
			return;
		}
		if (!entry) return;
		if (output.when && !Object.entries(output.when).every(([path, want]) => String(fieldAt(entry, path)) === want)) {
			return;
		}
		const call = callText(fieldAt(entry, output.call));
		if (!call) return;
		const name = output.name ? callText(fieldAt(entry, output.name)) : undefined;
		const said = output.output ? fieldAt(entry, output.output) : undefined;
		this.steps.push({
			call: name ? `${name}: ${call}` : call,
			...(said === undefined || said === null ? {} : { output: textOf(said).slice(0, MAX_STEP_OUTPUT_CHARS) }),
		});
	}

	private readCost(line: string, entry: Record<string, unknown> | undefined): void {
		const cost = this.harness.cost;
		if (!cost) return;
		let amount: number | undefined;
		if (cost.field && entry) {
			const value = fieldAt(entry, cost.field);
			if (typeof value === "number") amount = value;
		}
		if (amount === undefined && cost.pattern) {
			const found = cost.pattern.exec(line)?.[1];
			if (found !== undefined) amount = Number(found);
		}
		if (amount === undefined || !Number.isFinite(amount) || amount < 0) return;
		this.said = true;
		this.total = cost.adds ? this.total + amount : Math.max(this.total, amount);
	}
}

// ── The arm ──

export interface DeclaredArmOptions {
	harness: DeclaredHarness;
	/**
	 * The environment the person's harness is given its own from here: their PATH, HOME and login. Default: this
	 * process's. Amended 30 Oct 2026 (E8): only its allow-listed names reach it (`sandbox.ts`).
	 */
	env?: NodeJS.ProcessEnv;
	/** Added 30 Oct 2026 (E8). More names the person allowed in an arm's environment (`meta.armEnv`). */
	allowEnv?: readonly string[];
	log?: (line: string) => void;
}

/** A driver for one declared harness. Never throws for the arm's own failure: it ends `failed` with a reason. */
export function declaredArmDriver(options: DeclaredArmOptions): ArmDriver {
	return { run: (input) => runDeclared(options, input) };
}

/** Every declared harness's driver, by its id, for the arm runner. */
export function declaredArmDrivers(
	harnesses: readonly DeclaredHarness[],
	options: Omit<DeclaredArmOptions, "harness"> = {},
): Record<DeclaredHarnessId, ArmDriver> {
	const drivers: Record<DeclaredHarnessId, ArmDriver> = {};
	for (const harness of harnesses) drivers[harness.id] = declaredArmDriver({ ...options, harness });
	return drivers;
}

async function runDeclared(options: DeclaredArmOptions, input: ArmRunInput): Promise<ArmRunOutput> {
	const { harness } = options;
	// E8: its clean environment, with its own names, the person's and its port.
	const env = armEnvironment({
		from: options.env ?? process.env,
		...(harness.env ? { harness: harness.env } : {}),
		...(options.allowEnv ? { allowed: options.allowEnv } : {}),
		...(input.ports ? { ports: input.ports } : {}),
	});
	if (input.arm.where !== "local") {
		return failed(`${harness.label} works only on this machine, on your own install: it is not run in E2B`);
	}
	const path = findOnPath(harness.command, env);
	if (!path) {
		return failed(`${harness.label} is not installed on this machine: no \`${harness.command}\` command was found`);
	}
	const [problem, version] = await Promise.all([
		declaredSignInProblem(harness, path, env, input.worktree).catch(
			(error: unknown) => `${harness.label}'s sign-in check could not be run: ${messageOf(error)}`,
		),
		commandVersion(path, harness.versionArgs, env, input.worktree).catch(() => undefined),
	]);
	const withVersion = (output: ArmRunOutput): ArmRunOutput =>
		version ? { ...output, version: `${harness.id}@${version}` } : output;
	if (problem) return withVersion(failed(problem));
	const cwd = resolve(input.worktree, harness.cwd);
	if (!isFolder(cwd)) {
		return withVersion(
			failed(`${harness.label} runs in ${harness.cwd}, and this copy of the repository has no such folder`),
		);
	}
	const model = harnessModel(input.arm.model);
	const budget = input.arm.budgetUsd;
	let promptDir: string | undefined;
	let promptFile = "";
	if (harness.prompt === "file") {
		promptDir = await mkdtemp(join(tmpdir(), "relay-arm-prompt-"));
		promptFile = join(promptDir, "prompt.md");
		await writeFile(promptFile, input.prompt, { mode: 0o600 });
	}
	const fill = (arg: string) =>
		arg
			.replaceAll("{prompt}", input.prompt)
			.replaceAll("{promptFile}", promptFile)
			.replaceAll("{cwd}", cwd)
			.replaceAll("{budgetUsd}", Number.isFinite(budget) ? budget.toFixed(2) : "")
			.replaceAll("{model}", model ?? "");
	const args = [...harness.args.map(fill), ...(model ? harness.modelArgs.map(fill) : [])];
	// The prompt, or its file, goes last when the arguments do not say where.
	if (harness.prompt === "argument" && !harness.args.some((arg) => arg.includes("{prompt}"))) args.push(input.prompt);
	if (harness.prompt === "file" && !harness.args.some((arg) => arg.includes("{promptFile}"))) args.push(promptFile);
	const stream = new DeclaredStream(harness);
	let limit = input.control?.limitUsd(budget) ?? budget;
	let atBudget = false;
	let outOfTime = false;
	let stop: (() => void) | undefined;
	const atLimit = () => {
		if (atBudget) return;
		atBudget = true;
		stop?.();
	};
	const run = startCli({
		command: path,
		args,
		cwd,
		env,
		onLine: (line) => {
			stream.add(line);
			if (stream.costKnown && stream.costUsd >= limit) atLimit();
		},
		...(harness.prompt === "stdin" ? { stdin: input.prompt } : {}),
	});
	stop = run.stop;
	if (!harness.cost) {
		options.log?.(
			`${input.task.id} arm ${input.arm.id}: ${harness.label} does not say what it spends, so it is held only by its time limit (${timeText(harness.timeoutMs)}), and its cost is counted as its budget`,
		);
	}
	const timer = setTimeout(() => {
		outOfTime = true;
		run.stop();
	}, harness.timeoutMs);
	timer.unref?.();
	const unlisten = input.control?.onBudget(() => {
		limit = input.control?.limitUsd(budget) ?? budget;
		if (stream.costKnown && stream.costUsd >= limit) {
			options.log?.(
				`${input.task.id} arm ${input.arm.id} (${harness.label}) is stopped: a person set the task's budget to ${usdText(limit)}, and it has spent ${usdText(stream.costUsd)}`,
			);
			atLimit();
		}
	});
	const onAbort = () => run.stop();
	input.signal.addEventListener("abort", onAbort, { once: true });
	if (input.signal.aborted) run.stop();
	const exit = await run.done.finally(() => {
		clearTimeout(timer);
		input.signal.removeEventListener("abort", onAbort);
		unlisten?.();
	});
	if (promptDir) await rm(promptDir, { recursive: true, force: true }).catch(() => undefined);
	if (exit.error) {
		return withVersion({
			steps: stream.steps,
			costUsd: stream.costUsd,
			ending: "failed",
			error: `${harness.label} could not be started: ${exit.error}`,
		});
	}
	// What it spent, when it says; else its whole budget, since what it spent is never said.
	const costUsd = stream.costKnown
		? stream.costUsd
		: Number.isFinite(limit) && limit > 0
			? Math.min(budget, limit)
			: 0;
	const base = { steps: stream.steps, costUsd };
	if (input.signal.aborted) {
		return withVersion({ ...base, ending: "timed-out", error: "the task was stopped before this arm finished" });
	}
	if (outOfTime) {
		return withVersion({
			...base,
			ending: "timed-out",
			error: `${harness.label} was stopped at its time limit (${timeText(harness.timeoutMs)})`,
		});
	}
	if (atBudget) return withVersion({ ...base, ending: "stopped-at-budget" });
	if (exit.code !== 0) {
		const said = lastLines(exit.stderr);
		return withVersion({
			...base,
			ending: "failed",
			error: `${harness.label} exited with ${exit.code === null ? "a signal" : `code ${exit.code}`}${said ? `: ${said}` : ""}`,
		});
	}
	return withVersion({ ...base, ending: "finished" });
}

/** `30 min`, `45 s`. */
function timeText(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
}

function isFolder(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function failed(error: string): ArmRunOutput {
	return { steps: [], costUsd: 0, ending: "failed", error };
}

function lastLines(text: string): string {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.slice(-STDERR_LINES)
		.join(" / ")
		.slice(0, 1000);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
