/**
 * Verifying a blueprint as it stands (REPO-07): every command, in order, in a clean checkout of the base branch.
 *
 * The panel's Verify now and `relay blueprint verify` both run this, so they run the same commands the same way and
 * print the same timed lines setup prints (REPO-03). Both leave the result in `setup.json` beside the queue (D-25),
 * where it outlives the panel, which holds a verification for an hour.
 */

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	addDetachedWorktree,
	applySetupSteps,
	BLUEPRINT_PATH,
	type Blueprint,
	DockerCheck,
	type DockerRunner,
	formatDeferred,
	formatSetupStep,
	headCommit,
	listedServicesLine,
	needsServicesReason,
	parseBlueprintWithWarnings,
	removeWorktree,
	runSetupStep,
	SETUP_FIELDS,
	type ServicesOutcome,
	type SetupStep,
	type VerificationRecord,
	withServices,
	writeSetupRecord,
} from "@relay/supervisor";
import { setupRecordFor } from "./control.js";

/** How long one command may run when a blueprint is verified. */
export const VERIFY_TIMEOUT_MS = 20 * 60 * 1000;

export interface VerifyBlueprintInput {
	/** The main checkout, whose working tree holds the blueprint under test. */
	repoPath: string;
	baseBranch: string;
	/** The queue's folder: the throwaway checkout goes under its worktrees, and the result into its `setup.json`. */
	queueDir: string;
	signal?: AbortSignal;
	/** Names the throwaway checkout, `worktrees/verify-<id>`; random when not given. */
	id?: string;
	timeoutMs?: number;
	/** Said once the file is read: the fields this version passed over (D-64). */
	onWarnings?: (warnings: string[]) => void;
	/** Said as each command completes, with the line setup prints for it. */
	onStep?: (step: SetupStep<string>, line: string) => void;
	/**
	 * The services' lines (REPO-08): each one started, ready, brought down, or why none could be, each test command not
	 * run for want of them, and, once, that services the file lists the old way are not started.
	 */
	onLine?: (line: string) => void;
	/** Checks for Docker and starts and stops the blueprint's services. Tests give a stub, so none runs Docker. */
	docker?: DockerRunner;
}

export interface BlueprintVerification {
	passed: boolean;
	/** Why it did not pass. */
	message?: string;
	warnings: string[];
	/** Each command's result, in the order they ran, with the end of a failing command's output. */
	steps: SetupStep<string>[];
	startedAt: number;
	finishedAt: number;
	/** The commit of the base the commands ran on, once a checkout was made. */
	commit?: string;
	/** Where the result was kept; absent when it was stopped, or the file could not be read. */
	recordedIn?: string;
	/** The services the test commands ran with, or why none could be up (REPO-08). */
	services?: ServicesOutcome;
}

/**
 * Runs the blueprint in the working tree, `initialize` then `maintenance`, `test`, `lint` and `build`, in a clean checkout
 * of the base branch, stopping at the first command that fails. It never throws: what went wrong is its message.
 *
 * WHAT IS RECORDED. The whole result is kept as the last verification. Of the commands, only passes change what counts
 * as verified: a command that fails here stays a gate, because taking it out would be a quiet change to what verifies
 * every task, and the result already says it failed. A verification that was stopped is not kept.
 */
export async function verifyBlueprint(input: VerifyBlueprintInput): Promise<BlueprintVerification> {
	const startedAt = Date.now();
	const scratch = join(input.queueDir, "worktrees", `verify-${input.id ?? randomBytes(6).toString("hex")}`);
	const steps: SetupStep<string>[] = [];
	let warnings: string[] = [];
	let blueprint: Blueprint | undefined;
	let commit: string | undefined;
	let added = false;
	let failed = false;
	let message: string | undefined;
	let services: ServicesOutcome | undefined;
	try {
		// The blueprint under test is the working tree's, which may not be committed yet.
		const text = await readFile(join(input.repoPath, BLUEPRINT_PATH), "utf8");
		const parsed = parseBlueprintWithWarnings(text);
		blueprint = parsed.blueprint;
		warnings = parsed.warnings;
		input.onWarnings?.(warnings);
		// REPO-08: services the file lists the old way are not started; said once, before anything runs.
		const listed = listedServicesLine(blueprint);
		if (listed) input.onLine?.(listed);
		await mkdir(join(input.queueDir, "worktrees"), { recursive: true });
		await addDetachedWorktree(input.repoPath, scratch, input.baseBranch);
		added = true;
		commit = await headCommit(scratch);
		await mkdir(join(scratch, ".relay"), { recursive: true });
		await writeFile(join(scratch, BLUEPRINT_PATH), text);
		const cwd = blueprint.workingDirectory ? join(scratch, blueprint.workingDirectory) : scratch;
		const plan: Array<[string, string[]]> = [
			["initialize", blueprint.initialize],
			["maintenance", blueprint.maintenance],
			["test", blueprint.test],
			["lint", blueprint.lint],
			["build", blueprint.build],
		];
		/** Runs a field's commands in order; true when one did not pass. */
		const runField = async (field: string, commands: string[], env?: Record<string, string>): Promise<boolean> => {
			for (const command of commands) {
				if (input.signal?.aborted) throw new Error("stopped");
				const junitPath = blueprint?.junit[command];
				const { step } = await runSetupStep(field, command, cwd, {
					timeoutMs: input.timeoutMs ?? VERIFY_TIMEOUT_MS,
					...(input.signal ? { signal: input.signal } : {}),
					...(junitPath ? { junitPath } : {}),
					...(env ? { env } : {}),
				});
				steps.push(step);
				input.onStep?.(step, formatSetupStep(step));
				if (step.outcome !== "passed") return true;
			}
			return false;
		};
		/** Test commands not run because their services could not be up here, and why (REPO-08). */
		let notRun: { commands: string[]; reason: string } | undefined;
		for (const [field, commands] of plan) {
			if (field === "test" && commands.length > 0 && blueprint.services.length > 0) {
				// REPO-08: up for the test commands, from the checkout's root, and down after, however they end.
				const ran = await withServices(
					{
						services: blueprint.services,
						cwd: scratch,
						docker: new DockerCheck(input.docker, scratch),
						commands,
						...(input.signal ? { signal: input.signal } : {}),
						...(input.onLine ? { log: input.onLine } : {}),
					},
					(env) => runField(field, commands, env),
				);
				services = ran.outcome;
				if (ran.ran) {
					failed = ran.value;
				} else {
					notRun = { commands, reason: ran.reason };
					for (const command of commands) {
						const reason = needsServicesReason(blueprint.services, ran.reason);
						input.onLine?.(formatDeferred({ field: "test", command, reason, needsServices: true }));
					}
				}
			} else {
				failed = await runField(field, commands);
			}
			if (failed) break;
		}
		const gates = blueprint.test.length + blueprint.lint.length + blueprint.build.length;
		if (gates === 0) message = "The blueprint has no test, lint or build command.";
		else if (failed) message = `${steps.at(-1)?.command} failed on ${input.baseBranch}.`;
		else if (notRun) {
			// Every command that ran passed, but the file is not verified here while its tests could not run.
			const named = notRun.commands.map((command) => `\`${command}\``).join(", ");
			message = `${named} ${notRun.commands.length === 1 ? "needs" : "need"} the blueprint's services, and ${notRun.reason}, so ${notRun.commands.length === 1 ? "it was" : "they were"} not run and the blueprint is not verified here.`;
		}
		failed = failed || gates === 0 || notRun !== undefined;
	} catch (error) {
		failed = true;
		message = error instanceof Error ? error.message : String(error);
	} finally {
		if (added) {
			await removeWorktree(input.repoPath, scratch).catch(() => undefined);
		}
		await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
	}
	const finishedAt = Date.now();
	const result: BlueprintVerification = {
		passed: !failed,
		...(message ? { message } : {}),
		warnings,
		steps,
		startedAt,
		finishedAt,
		...(commit ? { commit } : {}),
		...(services ? { services } : {}),
	};
	if (blueprint && !input.signal?.aborted) {
		result.recordedIn = await recordVerification(input, blueprint, result);
	}
	return result;
}

/** Keeps the result beside the queue: the passes as verified, and the whole run as the last verification. */
async function recordVerification(
	input: VerifyBlueprintInput,
	blueprint: Blueprint,
	result: BlueprintVerification,
): Promise<string> {
	const at = new Date(result.finishedAt).toISOString();
	const passes: SetupStep[] = [];
	for (const step of result.steps) {
		const field = SETUP_FIELDS.find((candidate) => candidate === step.field);
		if (field && step.outcome === "passed") passes.push({ ...step, field });
	}
	// With no record yet, the file's commands are taken as found, as the queue takes them, so a pass here only adds to
	// what is verified; an unreadable record counts for nothing, as it does for the queue.
	const { record } = await setupRecordFor(input.queueDir, blueprint);
	const lastVerify: VerificationRecord = {
		startedAt: new Date(result.startedAt).toISOString(),
		finishedAt: at,
		base: input.baseBranch,
		...(result.commit ? { commit: result.commit } : {}),
		passed: result.passed,
		...(result.message ? { message: result.message } : {}),
		steps: result.steps.map(({ output: _output, ...step }) => step),
	};
	// The record's own time moves only when what counts as verified does, so a failing check never reads as a pass.
	const next = passes.length > 0 ? { ...applySetupSteps(record, passes, at), base: input.baseBranch } : record;
	return writeSetupRecord(input.queueDir, {
		...next,
		lastVerify,
		...(result.services ? { services: { ...result.services, at } } : {}),
	});
}
