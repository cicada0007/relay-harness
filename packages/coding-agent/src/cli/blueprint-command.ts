/**
 * `relay blueprint` (REPO-07): the repository's `.relay/blueprint.yaml`.
 *
 * - `relay blueprint` says where the file is, whether it is committed, what it holds, and what this machine has
 *   verified of it.
 * - `verify` runs every command in a clean checkout of the base branch, as the panel's Verify now does, and keeps the
 *   result in `setup.json` beside the queue.
 * - `edit` opens the file in $VISUAL or $EDITOR and says whether it still loads.
 * - `commit` commits the file alone on the current branch, after showing the change. It never pushes.
 *
 * The file is the main checkout's, the one `relay queue run` reads, even from inside one of its worktrees.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
	BLUEPRINT_PATH,
	type Blueprint,
	defaultBaseBranch,
	describeBlueprintContents,
	formatDeferred,
	parseBlueprintWithWarnings,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	readSetupRecord,
	resolveRepoIdentity,
	SETUP_FIELDS,
	type SetupRecord,
	setupRecordPath,
} from "@relay/supervisor";
import { APP_NAME } from "../config.js";
import { commitBlueprint, describeBlueprintInGit, planBlueprintCommit } from "../core/queue/blueprint-commit.js";
import { verifyBlueprint } from "../core/queue/blueprint-verify.js";
import { notYetVerifiedCommands, setupRecordFor } from "../core/queue/control.js";
import { supervisorHome } from "./queue-command.js";
import { askInTerminal } from "./terminal-question.js";

/** How many lines of a failing command's output the terminal shows under its line. */
const OUTPUT_LINES = 12;
/** As wide as the setup lines' field column, so these line up with them. */
const FIELD_WIDTH = "initialize".length;

export interface BlueprintCommandIO {
	out(line: string): void;
	err(line: string): void;
	/** A yes-or-no question. Undefined when nobody can answer, such as a terminal that is not interactive. */
	confirm(question: string): Promise<boolean | undefined>;
	/** The editor `edit` opens, from $VISUAL and then $EDITOR. */
	editor?: string;
}

export interface BlueprintCommandOptions {
	cwd?: string;
	/** Where the queues live: the agent directory's `supervisor` folder otherwise. */
	home?: string;
	io?: BlueprintCommandIO;
}

/** Runs `relay blueprint [verify|edit|commit]`. Returns the process exit code. */
export async function runBlueprintCommand(args: string[], options: BlueprintCommandOptions = {}): Promise<number> {
	const io = options.io ?? terminalIO();
	const [subcommand, ...rest] = args;
	const where = { cwd: options.cwd ?? process.cwd(), home: options.home ?? supervisorHome() };
	switch (subcommand) {
		case undefined:
			return show(where, io);
		case "verify":
			noArguments(rest, "verify");
			return verify(where, io);
		case "edit":
			noArguments(rest, "edit");
			return edit(where, io);
		case "commit":
			return commit(rest, where, io);
		default:
			throw new Error(`Unknown blueprint command: ${subcommand}`);
	}
}

/** The terminal: lines to stdout and stderr, and questions only when someone is there to answer. */
function terminalIO(): BlueprintCommandIO {
	const editor = process.env.VISUAL || process.env.EDITOR;
	return {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
		confirm: (question) => askInTerminal(question),
		...(editor ? { editor } : {}),
	};
}

interface Where {
	cwd: string;
	home: string;
}

interface Located {
	identity: RepoIdentity;
	queueDir: string;
	baseBranch: string;
	/** The blueprint's full path in the main checkout. */
	file: string;
}

/** The repository `cwd` is in, its queue's folder, and the branch its queue starts from; nothing is created. */
async function locate({ cwd, home }: Where): Promise<Located> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(cwd);
	} catch {
		throw new Error(`${APP_NAME} blueprint works on a git repository, and ${cwd} is not inside one.`);
	}
	const queueDir = queueDirFor(home, identity);
	const store = new QueueStore(queueDir);
	// A repository without a queue yet gets none from here: only `relay queue` and the panel open one.
	const baseBranch = (await store.exists()) ? (await store.read()).baseBranch : await defaultBaseBranch(identity.path);
	return { identity, queueDir, baseBranch, file: join(identity.path, BLUEPRINT_PATH) };
}

// relay blueprint

async function show(where: Where, io: BlueprintCommandIO): Promise<number> {
	const located = await locate(where);
	io.out(located.file);
	if (!existsSync(located.file)) {
		io.out(
			`  not there yet. The first \`${APP_NAME} queue run\`, or adding the repository in \`${APP_NAME} panel\`, detects one and tries each command; \`${APP_NAME} blueprint edit\` writes one by hand.`,
		);
		return 0;
	}
	io.out(`  ${await describeBlueprintInGit(located.identity.path)}`);
	let blueprint: Blueprint;
	try {
		const parsed = parseBlueprintWithWarnings(await readFile(located.file, "utf8"));
		blueprint = parsed.blueprint;
		for (const warning of parsed.warnings) io.out(`  ${warning}`);
	} catch (error) {
		io.err(`  refused: ${error instanceof Error ? error.message : String(error)}`);
		io.err(`  \`${APP_NAME} queue run\` does not start until it loads; \`${APP_NAME} blueprint edit\` opens it.`);
		return 1;
	}
	const version = blueprint.version === undefined ? "" : `version ${blueprint.version}; `;
	io.out(`  holds ${version}${describeBlueprintContents(blueprint)}`);
	io.out("");
	for (const line of await verifiedLines(located, blueprint)) io.out(line);
	return 0;
}

/** What this machine has verified of the blueprint, from `setup.json` beside the queue (D-25). */
async function verifiedLines(located: Located, blueprint: Blueprint): Promise<string[]> {
	const record = await readSetupRecord(located.queueDir);
	const path = setupRecordPath(located.queueDir);
	if (!record) {
		return existsSync(path)
			? [`${path} cannot be read, so no command counts as verified on this machine until it passes again.`]
			: [
					"Nothing is recorded on this machine yet: the next queue run takes the file as it is, and records what it tries from then on.",
				];
	}
	const lines = [`On this machine (${path}):`];
	const waiting = notYetVerifiedCommands(blueprint, record);
	for (const field of SETUP_FIELDS) {
		for (const command of blueprint[field]) {
			const verified = record.verified.find((entry) => entry.field === field && entry.command === command);
			if (verified) {
				const how = verified.how === "passed" ? `passed ${when(verified.at)}` : "taken as found in the file";
				lines.push(`  ✓ ${field.padEnd(FIELD_WIDTH)}   ${command}   ${how}`);
			}
		}
	}
	for (const entry of waiting) {
		lines.push(`  ${formatDeferred(entry)}: ${entry.reason}`);
	}
	lines.push(...lastVerification(record));
	return lines;
}

function lastVerification(record: SetupRecord): string[] {
	const last = record.lastVerify;
	if (!last) return [`  Never verified as a whole here; \`${APP_NAME} blueprint verify\` runs every command now.`];
	const at = last.commit ? ` at ${last.commit.slice(0, 10)}` : "";
	return [
		`  Last verified ${when(last.finishedAt)} on ${last.base}${at}: ${last.passed ? "every command passed" : `did not pass: ${last.message ?? "a command failed"}`}`,
	];
}

/** `2026-09-19 09:30 UTC`: to the minute, in the zone the record keeps. */
function when(iso: string): string {
	return /^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(iso) ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : iso;
}

// relay blueprint verify

async function verify(where: Where, io: BlueprintCommandIO): Promise<number> {
	const located = await locate(where);
	if (!existsSync(located.file)) {
		io.err(`There is no ${BLUEPRINT_PATH} in ${located.identity.path} to verify.`);
		return 1;
	}
	io.out(`Verifying ${located.file}: each command in order, in a clean checkout of ${located.baseBranch}.`);
	// The first Ctrl+C stops the command running and removes the checkout; a second is the terminal's own.
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.once("SIGINT", stop);
	try {
		const result = await verifyBlueprint({
			repoPath: located.identity.path,
			baseBranch: located.baseBranch,
			queueDir: located.queueDir,
			signal: controller.signal,
			onWarnings: (warnings) => {
				for (const warning of warnings) io.out(warning);
			},
			onStep: (step, line) => {
				io.out(line);
				for (const text of (step.output ?? "").trimEnd().split("\n").slice(-OUTPUT_LINES)) {
					if (text) io.out(`    ${text}`);
				}
			},
			// REPO-08: the services started for the test commands and brought down after, or why they could not be.
			onLine: (line) => io.out(line),
		});
		if (result.passed) {
			const at = result.commit ? ` at ${result.commit.slice(0, 10)}` : "";
			io.out(`Every command passed on ${located.baseBranch}${at}.`);
		} else {
			io.err(result.message ?? "It did not pass.");
		}
		if (result.recordedIn) io.out(`Kept in ${result.recordedIn}.`);
		return result.passed ? 0 : 1;
	} finally {
		process.off("SIGINT", stop);
	}
}

// relay blueprint edit

async function edit(where: Where, io: BlueprintCommandIO): Promise<number> {
	const located = await locate(where);
	if (!io.editor) {
		io.out(located.file);
		io.out(
			`Set $VISUAL or $EDITOR to open it from here. Once it is saved, \`${APP_NAME} blueprint\` says whether it loads.`,
		);
		return existsSync(located.file) ? report(located, io) : 0;
	}
	if (!existsSync(located.file)) {
		await mkdir(dirname(located.file), { recursive: true });
		io.out(`There is no ${BLUEPRINT_PATH} yet; saving it in the editor creates it.`);
	}
	const code = await openEditor(io.editor, located.file);
	if (code !== 0) {
		io.err(`The editor exited ${code ?? "without a code"}.`);
	}
	if (!existsSync(located.file)) {
		io.out(`No ${BLUEPRINT_PATH} was saved.`);
		return 0;
	}
	return report(located, io);
}

/** Opens `file` in the editor, as the agent's own external editor does: the command, its arguments, then the file. */
function openEditor(command: string, file: string): Promise<number | null> {
	const [program = command, ...args] = command.split(" ").filter(Boolean);
	return new Promise((resolve, reject) => {
		const child = spawn(program, [...args, file], { stdio: "inherit", shell: process.platform === "win32" });
		child.on("error", reject);
		child.on("close", (code) => resolve(code));
	});
}

/** Whether the file loads as it is now, what it holds, and what in it is not a gate here yet. */
async function report(located: Located, io: BlueprintCommandIO): Promise<number> {
	let blueprint: Blueprint;
	try {
		const parsed = parseBlueprintWithWarnings(await readFile(located.file, "utf8"));
		blueprint = parsed.blueprint;
		for (const warning of parsed.warnings) io.out(warning);
	} catch (error) {
		io.err(`Refused: ${error instanceof Error ? error.message : String(error)}`);
		io.err(
			`\`${APP_NAME} queue run\` does not start while the file is refused. Run \`${APP_NAME} blueprint edit\` again to fix it.`,
		);
		return 1;
	}
	io.out(`${BLUEPRINT_PATH} loads: ${describeBlueprintContents(blueprint)}.`);
	const { record } = await setupRecordFor(located.queueDir, blueprint);
	const waiting = notYetVerifiedCommands(blueprint, record);
	if (waiting.length > 0) {
		const named = waiting.map((entry) => `${entry.field} \`${entry.command}\``).join(", ");
		io.out(
			`Not a check until it passes on this machine: ${named}. The next \`${APP_NAME} queue run\` tries ${waiting.length === 1 ? "it" : "each"} once before any task; \`${APP_NAME} blueprint verify\` runs every command now.`,
		);
	}
	return 0;
}

// relay blueprint commit

async function commit(args: string[], where: Where, io: BlueprintCommandIO): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { yes: { type: "boolean", short: "y" } },
	});
	if (positionals.length > 0) {
		throw new Error(`Usage: ${APP_NAME} blueprint commit [--yes]`);
	}
	const located = await locate(where);
	const check = await planBlueprintCommit(located.identity.path);
	if (!check.ok) {
		io.err(check.reason);
		return 1;
	}
	const { plan } = check;
	for (const line of plan.diff.split("\n")) io.out(line);
	io.out("");
	const agreed =
		values.yes === true ||
		(await io.confirm(
			`Commit ${BLUEPRINT_PATH} on ${plan.branch}? Only that file is committed, and nothing is pushed.`,
		));
	if (agreed === undefined) {
		io.err("Not committed: nobody here can answer, so pass --yes to commit without asking.");
		return 1;
	}
	if (!agreed) {
		io.out("Not committed.");
		return 0;
	}
	const sha = await commitBlueprint(plan);
	io.out(`Committed ${BLUEPRINT_PATH} on ${plan.branch} as ${sha.slice(0, 10)}. Nothing was pushed.`);
	return 0;
}

function noArguments(args: string[], command: string): void {
	if (args.length > 0) {
		throw new Error(`Usage: ${APP_NAME} blueprint ${command}`);
	}
}
