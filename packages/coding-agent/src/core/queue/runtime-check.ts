/**
 * A MISSING RUNTIME, BEFORE A RUN PREPARES ANYTHING (LOGIN_PLAN §8, REPO-10).
 *
 * The blueprint names the runtime the repository pins. When this machine does not run it in the repository, nothing
 * the run does would be what the repository expects: setup would record commands as failing that only need the right
 * runtime, and tasks would spend turns on the wrong one. So the run stops first, and says what to do:
 *
 * - A person at this terminal is offered the install through the version manager found here, shown as the exact
 *   command, and it runs only on a yes. The run then goes on if the runtime is there.
 * - With nobody to ask — an unattended run, a run the panel started — the queue is paused with the command in its
 *   reason, and its tasks stay queued. `relay queue resume` after running the command lets the next run start.
 *
 * Nothing here is a gate of its own: a runtime this cannot compare (`lts/iron`, `stable`), or none named, lets the run
 * go on as it always has.
 */

import { spawn } from "node:child_process";
import {
	BLUEPRINT_PATH,
	checkRuntime,
	describeMissingRuntime,
	describeWanted,
	type InstallCommand,
	type QueueStore,
	type RuntimeCheck,
	type RuntimeEnvironment,
} from "@relay/supervisor";
import { APP_NAME } from "../../config.js";

export interface RuntimeGateInput {
	/** The blueprint's `runtime` and `package_manager`, or detection's for a repository with no blueprint yet. */
	runtime?: string;
	packageManager?: string;
	/** Where the blueprint's commands run. */
	cwd: string;
	/** Whether the repository pins its tools in `.tool-versions`. */
	toolVersions?: boolean;
	environment: RuntimeEnvironment;
	/** Asks the person at this terminal; absent when nobody is there to answer. */
	ask?: (question: string) => Promise<boolean | undefined>;
	/** Runs an install, its output shown as it comes; resolves to whether it exited 0. */
	install?: (command: InstallCommand) => Promise<boolean>;
	store: QueueStore;
	log: (line: string) => void;
}

export type RuntimeGate =
	/** `machine` names the runtime as found here, for what the dependency cache keys by. */
	| { proceed: true; machine?: string }
	/** The run does not start. `paused` says whether the queue was paused (nobody to ask) or only this run stopped. */
	| { proceed: false; paused: boolean; message: string };

export async function ensureRuntime(input: RuntimeGateInput): Promise<RuntimeGate> {
	const check = await checkRuntime(input);
	if (check.state === "ok") {
		return { proceed: true, machine: `${check.wanted.tool} ${check.installed}` };
	}
	if (check.state === "unknown") {
		if (check.wanted) {
			input.log(`runtime not checked: ${check.reason}`);
		}
		return { proceed: true };
	}
	const missing = describeMissingRuntime(check);
	input.log(missing);
	if (input.ask && check.inactive) {
		// Installing again would change nothing: the shell has to use the version the manager already keeps.
		return stopped(input, `${missing}. ${installHint(check)}`);
	}
	if (input.ask && !(check.install && input.install)) {
		return stopped(input, `${missing}. ${installHint(check)}`);
	}
	if (input.ask && check.install && input.install) {
		const answer = await input.ask(
			`${missing}. Install it with ${check.install.manager}? This runs:\n  ${check.install.display}\n`,
		);
		if (answer === false) {
			return stopped(input, `${missing}. ${installHint(check)}`);
		}
		if (answer === true) {
			return installAndCheck(input, check, check.install, input.install, missing);
		}
		// No answer in time: nobody is there after all, so the queue waits as it would for an unattended run.
	}
	const message = `${missing}. ${installHint(check)}, then \`${APP_NAME} queue resume\` and \`${APP_NAME} queue run\``;
	await input.store.pause(message);
	input.log(`queue paused: ${message}`);
	return { proceed: false, paused: true, message };
}

/** Runs the install the person said yes to, then looks again: the run goes on only if the runtime is there now. */
async function installAndCheck(
	input: RuntimeGateInput,
	check: Extract<RuntimeCheck, { state: "missing" }>,
	command: InstallCommand,
	install: (command: InstallCommand) => Promise<boolean>,
	missing: string,
): Promise<RuntimeGate> {
	const { tool, version } = check.wanted;
	input.log(`running ${command.display}`);
	const succeeded = await install(command);
	const again = await checkRuntime(input);
	if (again.state === "ok") {
		input.log(`${tool} ${again.installed} is what this machine runs here now`);
		return { proceed: true, machine: `${tool} ${again.installed}` };
	}
	if (!succeeded) {
		return stopped(input, `${missing}. \`${command.display}\` failed; its output is above`);
	}
	const still =
		again.state === "missing" && again.installed !== undefined
			? `this machine still runs ${tool} ${again.installed} here`
			: `${tool} is still not found here`;
	return stopped(
		input,
		`${missing}. \`${command.display}\` finished, but ${still}: make ${tool} ${version} the one the shell that starts ${APP_NAME} uses (a new terminal, or the version manager's \`use\`), then run \`${APP_NAME} queue run\` again`,
	);
}

/** A person at this terminal said no, or nothing here can install it: this run stops, and the queue is not paused. */
function stopped(input: RuntimeGateInput, message: string): RuntimeGate {
	input.log(`the run did not start: ${message}`);
	return { proceed: false, paused: false, message };
}

/** The command to run, or what to install when no version manager here can. */
function installHint(check: Extract<RuntimeCheck, { state: "missing" }>): string {
	if (check.inactive) {
		return `Run \`${check.inactive.use}\` in the shell that starts ${APP_NAME}`;
	}
	if (check.install) {
		return `To install it, run \`${check.install.display}\``;
	}
	const how = check.wanted.pinned
		? "no version manager this knows, nvm, fnm, volta, pyenv, uv, asdf or mise, is on this machine to install it with"
		: "it is not a plain version, so no install command is offered";
	return `Install ${describeWanted(check.wanted)} yourself (${how}), or take \`runtime:\` out of ${BLUEPRINT_PATH} to run with what this machine has`;
}

/** Runs an install with its output on this terminal. The version is an argument, never part of a shell line. */
export function runInstall(command: InstallCommand): Promise<boolean> {
	return new Promise((resolve) => {
		const child = spawn(command.file, command.args, {
			stdio: ["ignore", "inherit", "inherit"],
			env: { ...process.env, ...command.env },
		});
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});
}
