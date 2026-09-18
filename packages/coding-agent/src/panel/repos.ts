/**
 * Adding a repository from `relay panel` (D-54): the same preparation `relay queue run` does on first use, run as a
 * job the page follows, because trying each detected command can take minutes.
 *
 * The page shows it as the F3 setup screen (LOGIN_PLAN §2, REPO-03): the repository and whether its working tree is
 * clean, then one timed line per command as it completes, then the save. A command can be edited and tried again on
 * its own, and its result replaces its line.
 */

import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	BLUEPRINT_PATH,
	type DeferredCommand,
	defaultBaseBranch,
	formatDeferred,
	formatSetupStep,
	gateCommands,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	resolveRepoIdentity,
	SETUP_FIELDS,
	type SetupAdvisor,
	type SetupField,
	type SetupStep,
} from "@relay/supervisor";
import {
	announceRepository,
	type PreparedBlueprint,
	prepareBlueprint,
	type SetupProgress,
	trySetupCommands,
} from "../core/queue/control.js";
import type { RepoJobView, SetupLineView } from "./api-types.js";

const MAX_JOB_LINES = 200;
/** A command typed into the panel is one line of shell, as a blueprint's commands are. */
const MAX_COMMAND_CHARS = 2000;

export function expandPath(input: string): string {
	const trimmed = input.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return isAbsolute(trimmed) ? resolve(trimmed) : resolve(homedir(), trimmed);
}

/** Opens (creating when new) the queue for the repository at `path`, as `relay queue` does. */
export async function openRepositoryQueue(
	home: string,
	path: string,
): Promise<{ identity: RepoIdentity; dir: string; store: QueueStore; baseBranch: string }> {
	let identity: RepoIdentity;
	try {
		identity = await resolveRepoIdentity(path);
	} catch {
		throw new Error(`${path} is not inside a git repository.`);
	}
	const dir = queueDirFor(home, identity);
	const baseBranch = await defaultBaseBranch(identity.path);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch });
	return { identity, dir, store, baseBranch };
}

/**
 * A command's result as the page shows it: the terminal's line, and the end of its output when it failed. A command the
 * model proposed (REPO-05) says why under its line, as the log does.
 */
export function setupLineView(step: SetupStep): SetupLineView {
	return {
		field: step.field,
		command: step.command,
		state: step.outcome,
		line: formatSetupStep(step),
		...(step.origin === "model" && step.because ? { reason: `proposed by the model: ${step.because}` } : {}),
		...(step.output ? { output: step.output } : {}),
	};
}

export function deferredLineView(command: DeferredCommand): SetupLineView {
	return {
		field: command.field,
		command: command.command,
		state: "not yet verified",
		line: formatDeferred(command),
		reason: command.reason,
	};
}

interface RepoJob {
	view: RepoJobView;
	abort: AbortController;
}

/** Setup's model pass for one job (REPO-05), logging to that job; absent, setup asks no model. */
export type SetupAdvisorFor = (log: (line: string) => void, signal: AbortSignal) => SetupAdvisor;

export class RepoJobs {
	private readonly jobs = new Map<string, RepoJob>();

	constructor(
		private readonly home: string,
		private readonly advisorFor?: SetupAdvisorFor,
	) {}

	start(input: string): RepoJobView {
		const path = expandPath(input);
		if (!input.trim()) {
			throw new Error("Enter the folder of a git repository.");
		}
		if (!existsSync(path) || !statSync(path).isDirectory()) {
			throw new Error(`${path} is not a folder on this machine.`);
		}
		for (const job of this.jobs.values()) {
			if (job.view.path === path && job.view.phase === "working") {
				return copy(job.view);
			}
		}
		const id = randomBytes(9).toString("base64url");
		const job: RepoJob = {
			view: { id, path, phase: "working", lines: [], setup: [], warnings: [] },
			abort: new AbortController(),
		};
		this.jobs.set(id, job);
		void (async () => {
			try {
				const opened = await openRepositoryQueue(this.home, path);
				job.view.queueKey = `${opened.identity.owner}/${opened.identity.name}`;
				job.view.baseBranch = opened.baseBranch;
				const setup = {
					identity: opened.identity,
					queueDir: opened.dir,
					baseBranch: opened.baseBranch,
					signal: job.abort.signal,
					log: (line: string) => this.log(job, line),
					onProgress: (progress: SetupProgress) => this.apply(job, progress),
				};
				// Adding a repository is the F2 step, so the confirmation is shown whether or not setup has to run.
				const workingTree = await announceRepository(setup);
				const advisor = this.advisorFor?.(setup.log, job.abort.signal);
				const prepared = await prepareBlueprint({ ...setup, workingTree, ...(advisor ? { advisor } : {}) });
				if (!prepared.written) {
					job.view.existing = true;
					if (prepared.steps.length === 0 && prepared.notYetVerified.length === 0) {
						this.log(job, "the repository already has a blueprint, and nothing in it is waiting to be verified");
					}
				}
				this.finish(job, prepared);
			} catch (error) {
				job.view.phase = "failed";
				job.view.running = undefined;
				job.view.message = error instanceof Error ? error.message : String(error);
			}
		})();
		return copy(job.view);
	}

	/**
	 * Tries one command again, as typed, in a clean checkout of the base branch: the edit-and-retry of the setup screen
	 * (REPO-03). `previous` is the command whose line it replaces, the command itself when it was not edited. The
	 * blueprint takes the command only if it passes, and its result replaces that line.
	 *
	 * WHAT THE PAGE MAY RUN. The command is text typed into the page and run by a shell, so it is held to what setup
	 * itself runs: one line of shell, as one of the blueprint's own command fields, in place of a line this setup showed
	 * that has not passed. A command that passed is changed in the blueprint's editor on the repository's page and then
	 * verified. The panel answers only on loopback and only to its token (D-54), and that editor with Verify now can
	 * already put any command in the file and run it in the same checkout, so this opens nothing new. It is audited
	 * with the command it ran.
	 */
	retry(id: string, input: { field: string; command: string; previous?: string }): RepoJobView {
		const job = this.jobs.get(id);
		if (!job) {
			throw new Error("That setup is no longer on this panel. Add the repository again.");
		}
		if (job.view.phase === "working") {
			throw new Error("Setup is still running. Wait for it to finish, then try the command again.");
		}
		if (!job.view.queueKey) {
			throw new Error("Setup did not get as far as the repository, so there is no command to try again.");
		}
		for (const other of this.jobs.values()) {
			if (other !== job && other.view.path === job.view.path && other.view.phase === "working") {
				// Both would write the blueprint and the record beside the queue.
				throw new Error("Another setup of this repository is running. Wait for it to finish.");
			}
		}
		const field = SETUP_FIELDS.find((candidate) => candidate === input.field);
		if (!field) {
			throw new Error(`A setup command belongs to ${SETUP_FIELDS.join(", ")}.`);
		}
		const command = input.command.trim();
		if (!command || /[\n\r\0]/u.test(command) || command.length > MAX_COMMAND_CHARS) {
			throw new Error("Give the command as one line of shell.");
		}
		const previous = input.previous?.trim() || command;
		const line = job.view.setup.find((entry) => entry.field === field && entry.command === previous);
		if (!line) {
			throw new Error(
				`This setup showed no ${field} command \`${previous}\` to try again. Change other commands in ${BLUEPRINT_PATH} from the repository's page.`,
			);
		}
		if (line.state === "passed") {
			throw new Error(
				`\`${previous}\` passed already. Change a command that passes in ${BLUEPRINT_PATH} from the repository's page, then verify it there.`,
			);
		}
		job.view.phase = "working";
		job.view.message = undefined;
		this.log(job, `trying ${field} again: ${command}${previous !== command ? ` (was ${previous})` : ""}`);
		void (async () => {
			try {
				const opened = await openRepositoryQueue(this.home, job.view.path);
				const tried = await trySetupCommands({
					identity: opened.identity,
					queueDir: opened.dir,
					baseBranch: opened.baseBranch,
					signal: job.abort.signal,
					commands: [{ field, command, ...(previous !== command ? { previous } : {}) }],
					log: (text) => this.log(job, text),
					onProgress: (progress) => this.apply(job, progress, { field, previous }),
				});
				this.finish(job, { ...tried, omitted: [], warnings: job.view.warnings });
			} catch (error) {
				job.view.phase = "failed";
				job.view.running = undefined;
				job.view.message = error instanceof Error ? error.message : String(error);
			}
		})();
		return copy(job.view);
	}

	current(id: string): RepoJobView | undefined {
		const job = this.jobs.get(id);
		return job ? copy(job.view) : undefined;
	}

	dispose(): void {
		for (const job of this.jobs.values()) {
			job.abort.abort();
		}
	}

	private log(job: RepoJob, line: string): void {
		job.view.lines.push(line);
		if (job.view.lines.length > MAX_JOB_LINES) job.view.lines.shift();
	}

	/**
	 * Puts what setup said into the view. A result replaces the line of the same command, or of the one it replaces when
	 * a person edited it, so the screen keeps one line per command.
	 */
	private apply(job: RepoJob, progress: SetupProgress, replacing?: { field: SetupField; previous: string }): void {
		const view = job.view;
		switch (progress.type) {
			case "repository":
				view.repository = {
					line: progress.line,
					branches: progress.branches,
					...(progress.note ? { note: progress.note } : {}),
					...progress.workingTree,
				};
				return;
			case "detected":
				view.detected = progress.text;
				return;
			case "running":
				view.running = { field: progress.field, command: progress.command, startedAt: Date.now() };
				return;
			case "deferred":
				view.setup.push(deferredLineView(progress.command));
				return;
			case "saved":
				view.saved = progress.line;
				view.blueprintWritten = progress.path;
				return;
			case "step": {
				view.running = undefined;
				const line = setupLineView(progress.step);
				const same = (entry: SetupLineView) =>
					entry.field === line.field &&
					(entry.command === line.command ||
						(replacing?.field === line.field && entry.command === replacing.previous));
				const at = view.setup.findIndex(same);
				if (at >= 0) {
					view.setup[at] = line;
				} else {
					view.setup.push(line);
				}
				return;
			}
		}
	}

	private finish(job: RepoJob, prepared: PreparedBlueprint): void {
		const view = job.view;
		view.running = undefined;
		view.warnings = prepared.warnings;
		// Commands still waiting keep a line of their own, with why, so the screen says what is not a gate yet.
		for (const waiting of prepared.notYetVerified) {
			const line = deferredLineView(waiting);
			const at = view.setup.findIndex((entry) => entry.field === waiting.field && entry.command === waiting.command);
			if (at < 0) {
				view.setup.push(line);
			} else if (view.setup[at]?.state === "not yet verified") {
				view.setup[at] = line;
			}
		}
		if (gateCommands(prepared.blueprint).length === 0) {
			view.phase = "failed";
			view.message =
				prepared.notYetVerified.length > 0
					? "No test, lint or build command is verified yet, so no task could be verified. Edit a command below and try it again."
					: "No test, lint or build command passed, so no task could be verified. Edit a command below and try it again, or add one to .relay/blueprint.yaml.";
			return;
		}
		view.phase = "done";
	}
}

function copy(view: RepoJobView): RepoJobView {
	return structuredClone(view);
}
