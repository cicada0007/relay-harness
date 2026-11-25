/**
 * Queue controls shared by `relay queue` and `relay panel` (D-54).
 *
 * Each is a locked store transition or a signal to the run working the queue, so the panel can do nothing the CLI
 * cannot, and nothing the engine does not enforce.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type AwaitingMerge,
	addDetachedWorktree,
	applySetupSteps,
	BLUEPRINT_PATH,
	type Blueprint,
	baseCommit,
	branchPassOf,
	commandsAwaitingMerge,
	type DeferredCommand,
	DOCKER_MISSING,
	DockerCheck,
	type DockerRunner,
	describeBlueprintContents,
	describeOutcome,
	detectBlueprint,
	dockerMissingLine,
	emptySetupRecord,
	failedTestsOnBase,
	failingOnBaseGates,
	failsOnBase,
	failsOnBaseOf,
	formatDeferred,
	formatSetupStep,
	headCommit,
	isVerified,
	keepBlueprintCommandFailing,
	leftOutForMissingTool,
	listedServicesLine,
	loadBlueprintWithWarnings,
	type MissingTool,
	missingToolReason,
	needsServicesReason,
	noteBlueprintCommandLeftOut,
	noteBlueprintCommandWaiting,
	type OmittedCommand,
	parseBlueprint,
	pendingSetupCommands,
	QueueStore,
	type RepoIdentity,
	readSetupRecord,
	recordFoundBlueprint,
	removeWorktree,
	renderBlueprint,
	runningSupervisorPid,
	runSetupStep,
	SETUP_FIELDS,
	SETUP_RECORD_FILE,
	type ServicesOutcome,
	type SetupAdvisor,
	type SetupField,
	type SetupRecord,
	type SetupStep,
	setBlueprintCommand,
	setupRecordPath,
	stepMissingTool,
	verifiedBlueprint,
	type WorkingTreeState,
	withServices,
	workingTreeChanges,
	writeBlueprint,
	writeSetupRecord,
} from "@relay/supervisor";
import { createCliSubprocessLaunchSpec } from "../../cli/subprocess-launch.js";
import { APP_NAME, isBunBinary, VERSION } from "../../config.js";

/** How long blueprint detection may spend trying each command. */
export const DETECT_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * What setup says as it goes, for a view that follows it live (REPO-03): the panel's add-repository screen. Each event
 * is also a line in `log`, word for word where it has a line, so the queue log, the terminal and the panel read alike.
 */
export type SetupProgress =
	| { type: "repository"; line: string; branches: string; note?: string; workingTree: WorkingTreeState }
	| { type: "detected"; text: string }
	| { type: "running"; field: SetupField; command: string }
	| { type: "step"; step: SetupStep; line: string }
	| { type: "deferred"; command: DeferredCommand; line: string }
	| { type: "saved"; path: string; line: string };

export interface PreparedBlueprint {
	/** What a run may use: only the commands verified on this machine, so a gate that never passed never runs (D-09). */
	blueprint: Blueprint;
	/** Where a detected blueprint was written; absent when the repository already had one. */
	written?: string;
	omitted: OmittedCommand[];
	/** Names the fields of the existing blueprint that this version passed over (D-64). Already logged. */
	warnings: string[];
	/** Not gates on this machine yet: put off by the ten-minute guard, or new or changed and failing when tried. */
	notYetVerified: DeferredCommand[];
	/** Each command setup tried this time, with its result; install commands run only to prepare are not among them. */
	steps: SetupStep[];
	/**
	 * D-121: the test commands that run on the base and fail tests there, which are in `blueprint` as every task's check
	 * because no other command passes on the base. A task is proven only when they pass after its change.
	 */
	failingOnBase?: string[];
}

interface SetupInput {
	identity: RepoIdentity;
	queueDir: string;
	baseBranch: string;
	signal?: AbortSignal;
	log?: (line: string) => void;
	onProgress?: (progress: SetupProgress) => void;
	/** Checks for Docker and starts and stops the blueprint's services (REPO-08). Tests give a stub: none runs Docker. */
	docker?: DockerRunner;
	/**
	 * Whether Docker is here, asked once for the whole of one setup, which may try commands more than once: so it is
	 * asked, and said missing, once. Made from `docker` when not given.
	 */
	dockerCheck?: DockerCheck;
}

/** The setup's one Docker check (REPO-08). */
function dockerCheckOf(input: SetupInput): DockerCheck {
	return input.dockerCheck ?? new DockerCheck(input.docker, input.identity.path);
}

/** A command to try, and the one it replaces when a person edited it (REPO-03). */
export interface SetupCommand {
	field: SetupField;
	command: string;
	previous?: string;
}

/**
 * Loads the repository's blueprint, or detects one: tries each command on the base branch in a scratch worktree and
 * writes the ones that pass, uncommitted (D-09). Each command's result is logged as one timed line as it completes.
 *
 * A blueprint that is already there is checked against what this machine has verified, which is kept beside the queue
 * (D-25): a command that is new or changed since setup, or that the ten-minute guard put off, is tried once before it
 * becomes a gate. That is how a command is retried from the terminal: fix it in the file and run the queue again.
 */
export async function prepareBlueprint(
	input: SetupInput & {
		/** What the caller already said about the working tree, so it is not said twice. */
		workingTree?: WorkingTreeState;
		/** How long setup may take before build is put off. Tests shorten it. */
		guardMs?: number;
		/**
		 * The model pass (REPO-05): asked, when a blueprint is detected, for the commands the repository's files do not
		 * name and for one fix to a command that fails. A blueprint that is already there is never offered to it.
		 */
		advisor?: SetupAdvisor;
	},
): Promise<PreparedBlueprint> {
	const log = input.log ?? (() => undefined);
	const docker = dockerCheckOf(input);
	const existing = await loadBlueprintWithWarnings(input.identity.path);
	if (existing) {
		for (const warning of existing.warnings) {
			log(warning);
		}
		// REPO-08: services the file lists the old way are not started, and its tests run as they always did.
		const listed = listedServicesLine(existing.blueprint);
		if (listed) {
			log(listed);
		}
		const verified = await verifyChangedCommands({ ...input, dockerCheck: docker }, existing.blueprint);
		return {
			...(await withoutUnreachableServices(input, docker, verified)),
			omitted: [],
			warnings: existing.warnings,
		};
	}
	// LOGIN_BUILD §4.1: said, and kept, before setup changes the working tree by writing the blueprint into it.
	const workingTree = input.workingTree ?? (await announceRepository(input));
	log(
		`no ${BLUEPRINT_PATH} yet: detecting how to prepare and verify the repository, trying each command on ${input.baseBranch}`,
	);
	const progress = input.onProgress;
	const detected = await detectBlueprint({
		repo: input.identity.path,
		baseBranch: input.baseBranch,
		scratchDir: join(input.queueDir, "worktrees"),
		timeoutMs: DETECT_TIMEOUT_MS,
		...(input.signal ? { signal: input.signal } : {}),
		...(input.guardMs === undefined ? {} : { guardMs: input.guardMs }),
		...(input.advisor ? { advisor: input.advisor } : {}),
		docker,
		log,
		onDetected: (text) => progress?.({ type: "detected", text }),
		onRunning: (field, command) => progress?.({ type: "running", field, command }),
		onStep: (step) => progress?.({ type: "step", step, line: formatSetupStep(step) }),
		onDeferred: (command) => progress?.({ type: "deferred", command, line: formatDeferred(command) }),
	});
	const text = renderBlueprint(detected.blueprint, {
		detectedOn: new Date().toISOString().slice(0, 10),
		sources: detected.sources,
		omitted: detected.omitted,
		deferred: detected.deferred,
		proposed: detected.proposed,
		failingOnBase: detected.failingOnBase,
	});
	const written = await writeBlueprint(input.identity.path, text);
	announceSaved(input, written, detected.blueprint);
	for (const omitted of detected.omitted) {
		log(`left out of ${omitted.field}: \`${omitted.command}\` ${omitted.reason}`);
	}
	for (const failing of detected.failingOnBase) {
		log(failingOnBaseLine(failing.field, failing.command, failing.reason));
	}
	if (detected.omitted.length > 0) {
		log(retryHint(input.baseBranch));
	}
	for (const deferred of detected.deferred) {
		log(deferred.needsServices ? servicesHint(deferred) : deferredHint(deferred));
	}
	// Written after the blueprint, so a blueprint a person changes later is newer than the record.
	const at = new Date().toISOString();
	await writeSetupRecord(input.queueDir, {
		...applySetupSteps(emptySetupRecord(at), detected.steps, at, detected.commit),
		base: input.baseBranch,
		commit: detected.commit,
		relay: VERSION,
		workingTree,
		notYetVerified: detected.deferred,
		...(detected.services ? { services: { ...detected.services, at } } : {}),
	});
	return {
		blueprint: detected.blueprint,
		written,
		omitted: detected.omitted,
		warnings: [],
		notYetVerified: detected.deferred,
		steps: detected.steps,
		failingOnBase: detected.failingOnBase.map((entry) => entry.command),
	};
}

/**
 * What setup says of a test command it keeps though the tests fail on the base (D-121), so nobody reads the red as a
 * command that does not work, or is told to add a command the file already has.
 */
export function failingOnBaseLine(field: SetupField, command: string, reason: string): string {
	return `${field} \`${command}\` runs, and its tests fail already: ${reason.replace(/\.$/u, "")}. It stays in ${BLUEPRINT_PATH} as the check: while no other command passes, every task is held to it, and a task is proven only when it passes after the change`;
}

/**
 * A RUN WITHOUT DOCKER (REPO-08). The test commands verified here earlier stay verified in setup.json, since they passed
 * with their services up, but this run cannot bring the services up, so they are left out of its gates, and said to be
 * not verified here, once. Lint and build are gates as before. A blueprint with no services, or a machine with Docker,
 * is returned as it is; the gates start the services themselves.
 */
async function withoutUnreachableServices<
	Prepared extends { blueprint: Blueprint; notYetVerified: DeferredCommand[]; failingOnBase?: string[] },
>(input: SetupInput, docker: DockerCheck, prepared: Prepared): Promise<Prepared> {
	const { blueprint } = prepared;
	if (blueprint.services.length === 0 || blueprint.test.length === 0 || (await docker.available(input.signal))) {
		return prepared;
	}
	input.signal?.throwIfAborted();
	input.log?.(
		docker.tellOnce()
			? dockerMissingLine(blueprint.services, blueprint.test)
			: `the test ${blueprint.test.length === 1 ? "command verified here before is not a check" : "commands verified here before are not checks"} for this run either, since the services cannot be up: ${blueprint.test.map((command) => `\`${command}\``).join(", ")}`,
	);
	const waiting: DeferredCommand[] = blueprint.test.map((command) => ({
		field: "test",
		command,
		reason: needsServicesReason(blueprint.services, DOCKER_MISSING),
		needsServices: true,
	}));
	const tests = new Set(blueprint.test);
	return {
		...prepared,
		blueprint: {
			...blueprint,
			test: [],
			services: [],
			junit: Object.fromEntries(Object.entries(blueprint.junit).filter(([command]) => !tests.has(command))),
		},
		notYetVerified: [
			...prepared.notYetVerified.filter((entry) => !(entry.field === "test" && tests.has(entry.command))),
			...waiting,
		],
		...(prepared.failingOnBase ? { failingOnBase: [] } : {}),
	};
}

/**
 * The F2 confirmation (LOGIN_PLAN §2): which repository, the branch setup and tasks start from, and whether the
 * checkout has uncommitted changes, which neither will see. Logged, reported, and returned for the setup record.
 */
export async function announceRepository(input: SetupInput): Promise<WorkingTreeState> {
	const changes = await workingTreeChanges(input.identity.path);
	const workingTree: WorkingTreeState = { clean: changes === 0, changes };
	const state = workingTree.clean ? "clean" : `${changes} uncommitted ${changes === 1 ? "change" : "changes"}`;
	const line = `repository: ${input.identity.github ?? input.identity.path} (${input.baseBranch}, ${state})`;
	const branches = `tasks work on branches named relay/<task>, never on ${input.baseBranch.replace(/^origin\//u, "")}`;
	const note = workingTree.clean
		? undefined
		: `setup and every task start from the last commit on ${input.baseBranch}, so the uncommitted ${changes === 1 ? "change here is" : "changes here are"} not part of them`;
	input.log?.(line);
	input.log?.(branches);
	if (note) {
		input.log?.(note);
	}
	input.onProgress?.({ type: "repository", line, branches, workingTree, ...(note ? { note } : {}) });
	return workingTree;
}

/**
 * Tries commands once, in a clean checkout of the base branch, after the install commands this machine has verified
 * (REPO-03): a command a person edited, one new or changed since setup, or one the guard put off. A command that passes
 * goes into the blueprint, in place of the one it replaces, and is verified; one that fails stays out of the gates and
 * the file keeps what it had (D-09). The record beside the queue says which is which (D-25).
 */
export async function trySetupCommands(
	input: SetupInput & { commands: readonly SetupCommand[] },
): Promise<{ blueprint: Blueprint; steps: SetupStep[]; notYetVerified: DeferredCommand[]; failingOnBase: string[] }> {
	const log = input.log ?? (() => undefined);
	const repo = input.identity.path;
	const current = parseBlueprint(await readBlueprintText(repo));
	let { record } = await setupRecordFor(input.queueDir, current);
	const targets = SETUP_FIELDS.flatMap((field) => input.commands.filter((target) => target.field === field));
	const isTarget = (field: SetupField, command: string) =>
		targets.some((target) => target.field === field && (target.command === command || target.previous === command));
	// What the targets need first. An install command that is itself being tried is not also run to prepare.
	const prepare = current.initialize.filter(
		(command) => isVerified(record, "initialize", command) && !isTarget("initialize", command),
	);
	const scratch = join(input.queueDir, "worktrees", `setup-${randomBytes(3).toString("hex")}`);
	await mkdir(join(input.queueDir, "worktrees"), { recursive: true });
	await addDetachedWorktree(repo, scratch, input.baseBranch);
	const results: SetupStep[] = [];
	const junitWritten = new Map<string, string>();
	/** Test commands not tried because their services could not be up (REPO-08): not verified here, and not failed. */
	const waiting: DeferredCommand[] = [];
	let services: ServicesOutcome | undefined;
	let commit: string | undefined;
	try {
		commit = await headCommit(scratch);
		const cwd = current.workingDirectory ? join(scratch, current.workingDirectory) : scratch;
		const run = async (field: SetupField, command: string, junitPath?: string, env?: Record<string, string>) => {
			input.signal?.throwIfAborted();
			input.onProgress?.({ type: "running", field, command });
			const tried = await runSetupStep(field, command, cwd, {
				timeoutMs: DETECT_TIMEOUT_MS,
				...(input.signal ? { signal: input.signal } : {}),
				...(junitPath ? { junitPath } : {}),
				...(env ? { env } : {}),
				root: scratch,
			});
			const line = formatSetupStep(tried.step);
			log(line);
			input.onProgress?.({ type: "step", step: tried.step, line });
			return tried;
		};
		const tryTarget = async (target: SetupCommand, env?: Record<string, string>) => {
			const junitPath =
				current.junit[target.command] ??
				(target.previous === undefined ? undefined : current.junit[target.previous]);
			const tried = await run(target.field, target.command, junitPath, env);
			results.push(tried.step);
			if (tried.step.outcome === "passed" && junitPath && tried.junitWritten) {
				junitWritten.set(target.command, junitPath);
			}
		};
		let prepared = true;
		for (const command of prepare) {
			// Preparation is shown but not recorded: an install that fails once, on a network blip, is still the install
			// every task runs, and taking it out of the blueprint's use would fail every task that follows.
			if ((await run("initialize", command)).step.outcome !== "passed") {
				log(`\`${command}\` did not pass on ${input.baseBranch} this time, so nothing after it could be tried`);
				prepared = false;
				break;
			}
		}
		const tests = targets.filter((target) => target.field === "test");
		for (const target of prepared ? targets.filter((entry) => entry.field === "initialize") : []) {
			await tryTarget(target);
		}
		if (prepared && tests.length > 0 && current.services.length > 0) {
			// REPO-08: the services up for the test commands, from the checkout's root, and down after, however they end.
			const ran = await withServices(
				{
					services: current.services,
					cwd: scratch,
					docker: dockerCheckOf(input),
					commands: tests.map((target) => target.command),
					...(input.signal ? { signal: input.signal } : {}),
					log,
				},
				async (env) => {
					for (const target of tests) await tryTarget(target, env);
				},
			);
			services = ran.outcome;
			if (!ran.ran) {
				for (const target of tests) {
					const put: DeferredCommand = {
						field: "test",
						command: target.command,
						reason: needsServicesReason(current.services, ran.reason),
						needsServices: true,
					};
					waiting.push(put);
					const line = formatDeferred(put);
					log(line);
					input.onProgress?.({ type: "deferred", command: put, line });
				}
			}
		} else if (prepared) {
			for (const target of tests) await tryTarget(target);
		}
		for (const target of prepared
			? targets.filter((entry) => entry.field === "lint" || entry.field === "build")
			: []) {
			await tryTarget(target);
		}
	} finally {
		await removeWorktree(repo, scratch).catch(() => undefined);
		await rm(scratch, { recursive: true, force: true });
	}
	// Applied to the file as it is now, not as it was read: a person may have saved it while the commands ran.
	const before = await readBlueprintText(repo);
	let text = before;
	for (const step of results) {
		const target = targets.find((entry) => entry.field === step.field && entry.command === step.command);
		if (!target) {
			continue;
		}
		if (step.outcome !== "passed" && failedTestsOnBase(step)) {
			// D-121: it ran, and the tests failed. A note that it was left out, or put off, no longer holds, and one tried
			// from outside the file (it waited for its tool) goes in it, as the check.
			text = keepBlueprintCommandFailing(
				text,
				target.field,
				target.command,
				`ran in a clean checkout of ${input.baseBranch} and its tests failed (${describeOutcome(step)}).`,
			);
			continue;
		}
		if (step.outcome !== "passed" && stepMissingTool(step)) {
			// Spec §2 rule 8: its tool is not here. It waits for it, not left out, so the run after the install tries it.
			continue;
		}
		if (step.outcome !== "passed") {
			// A command the guard put off said the next run would try it. It has now failed, and nothing tries it again on
			// its own, so its note says it was left out, as a command detection left out says.
			text = noteBlueprintCommandLeftOut(
				text,
				target.field,
				target.command,
				`did not pass in a clean checkout of ${input.baseBranch} (${describeOutcome(step)}).`,
			);
			continue;
		}
		const junitPath = junitWritten.get(target.command);
		text = setBlueprintCommand(text, target.field, target.command, {
			...(target.previous === undefined ? {} : { previous: target.previous }),
			...(junitPath ? { junitPath } : {}),
		});
	}
	const final = parseBlueprint(text);
	if (text !== before) {
		announceSaved(input, await writeBlueprint(repo, text), final);
	}
	// REPO-06: which targets had passed on a task's branch, read before the steps replace their entries.
	const passes = new Map(
		targets.flatMap((target) => {
			const pass = branchPassOf(
				record.unverified.find((entry) => entry.field === target.field && entry.command === target.command),
			);
			return pass ? [[`${target.field} ${target.command}`, pass] as const] : [];
		}),
	);
	const at = new Date().toISOString();
	record = {
		...forgetReplaced(applySetupSteps(record, results, at, commit), targets, final),
		base: input.baseBranch,
		...(commit ? { commit } : {}),
		relay: VERSION,
		...(services ? { services: { ...services, at } } : {}),
	};
	// Spec §2 rule 8: a check whose tool is not here waits for the tool, as one waits for its services.
	for (const step of results) {
		const missing = stepMissingTool(step);
		if (missing)
			waiting.push({ field: step.field, command: step.command, reason: missingToolReason(missing), missing });
	}
	// Waiting, not failed: each is tried again by the next run, first, and is a gate once it passes with its services. A
	// command verified here already stays verified: it passed with its services up before.
	const waits = waiting.filter((put) => !isVerified(record, put.field, put.command));
	if (waits.length > 0) {
		const same = (entry: DeferredCommand) => (other: DeferredCommand) =>
			other.field === entry.field && other.command === entry.command;
		record = {
			...record,
			notYetVerified: [...record.notYetVerified.filter((entry) => !waits.some((put) => same(put)(entry))), ...waits],
		};
	}
	await writeSetupRecord(input.queueDir, record);
	const failingOnBase = failingOnBaseGates(final, record);
	for (const target of targets) {
		const step = results.find((entry) => entry.field === target.field && entry.command === target.command);
		const pass = passes.get(`${target.field} ${target.command}`);
		if (step && pass) {
			// REPO-06: the base now has what the branch had, or it has not yet.
			log(
				step.outcome === "passed"
					? `${target.field} \`${target.command}\` passes on ${input.baseBranch} now, so it is a check from this run on (it had passed on ${pass.branch})`
					: `${target.field} \`${target.command}\` still fails on ${input.baseBranch}, so it is not a check yet: it passes on ${pass.branch}, and becomes a check once that branch is merged`,
			);
		} else if (step && stepMissingTool(step)) {
			const missing = stepMissingTool(step) as MissingTool;
			log(
				`${target.field} \`${target.command}\` waits for ${missing.tool}, which isn't installed here: the next \`${APP_NAME} queue run\` tries it first`,
			);
		} else if (step && step.outcome !== "passed" && failingOnBase.includes(target.command)) {
			log(failingOnBaseLine(target.field, target.command, describeOutcome(step)));
		} else if (step && step.outcome !== "passed") {
			log(
				final[target.field].includes(target.command)
					? `not a check until it passes: ${target.field} \`${target.command}\`. Fix it in ${BLUEPRINT_PATH} and run \`${APP_NAME} queue run\` again, which tries it first`
					: `left out of ${target.field}: \`${target.command}\`, which did not pass on ${input.baseBranch}. To try it again, put it, fixed, under ${target.field} in ${BLUEPRINT_PATH} and run \`${APP_NAME} queue run\` again`,
			);
		}
	}
	return {
		blueprint: verifiedBlueprint(final, record),
		steps: results,
		notYetVerified: notYetVerifiedCommands(final, record).filter(
			(entry) => !(entry.field === "test" && failingOnBase.includes(entry.command)),
		),
		failingOnBase,
	};
}

/**
 * The record without what it kept about a command a person edited into another, once the file no longer has it: the
 * edited command's own line stands in its place, on the page as on the setup screen.
 */
function forgetReplaced(record: SetupRecord, targets: readonly SetupCommand[], final: Blueprint): SetupRecord {
	const replaced = targets.filter(
		(target) =>
			target.previous !== undefined &&
			target.previous !== target.command &&
			!final[target.field].includes(target.previous),
	);
	const kept = (entry: { field: SetupField; command: string }) =>
		!replaced.some((target) => target.field === entry.field && target.previous === entry.command);
	return {
		...record,
		verified: record.verified.filter(kept),
		unverified: record.unverified.filter(kept),
		steps: record.steps.filter(kept),
	};
}

async function readBlueprintText(repo: string): Promise<string> {
	try {
		return await readFile(join(repo, BLUEPRINT_PATH), "utf8");
	} catch {
		throw new Error(`${BLUEPRINT_PATH} is missing, so there is nothing to try the command in.`);
	}
}

/**
 * Checks a blueprint that is already there against the record beside the queue. With no record, the file was written
 * before this machine kept one, by hand, by a teammate or by an earlier relay, and its commands are taken as they are,
 * as they always were (D-09). Otherwise whatever is new, changed or put off is tried before it can be a gate.
 *
 * REPO-06: so is a failing command that passed on the branch of a task chosen to fix it, once the base has moved past
 * the last commit it failed on. A pass on the branch never made it a gate; a pass here, once the branch is merged, does.
 */
async function verifyChangedCommands(
	input: SetupInput,
	blueprint: Blueprint,
): Promise<{ blueprint: Blueprint; notYetVerified: DeferredCommand[]; steps: SetupStep[]; failingOnBase: string[] }> {
	const found = await setupRecordFor(input.queueDir, blueprint);
	const { state } = found;
	if (state === "missing") {
		await writeSetupRecord(input.queueDir, found.record);
		return { blueprint, notYetVerified: [], steps: [], failingOnBase: [] };
	}
	if (state === "unreadable") {
		input.log?.(
			`${SETUP_RECORD_FILE} beside the queue could not be read, so no command counts as verified on this machine until it passes again`,
		);
		await writeSetupRecord(input.queueDir, found.record);
	}
	const record = await waitingForTheirTools(input, blueprint, found.record);
	// D-121: a test command that failed tests on the base is tried there again only once the base has moved.
	const { pending, failingAgain } = await withoutFailingOnSameBase(
		input,
		record,
		pendingSetupCommands(blueprint, record),
	);
	const awaiting = (await commandsToTryAfterMerge(input, record)).filter(
		(entry) =>
			![...pending, ...failingAgain].some((other) => other.field === entry.field && other.command === entry.command),
	);
	if (pending.length === 0 && failingAgain.length === 0 && awaiting.length === 0) {
		const failingOnBase = failingOnBaseGates(blueprint, record);
		return {
			blueprint: verifiedBlueprint(blueprint, record),
			notYetVerified: notYetVerifiedCommands(blueprint, record).filter(
				(entry) => !(entry.field === "test" && failingOnBase.includes(entry.command)),
			),
			steps: [],
			failingOnBase,
		};
	}
	for (const entry of failingAgain) {
		input.log?.(
			`${entry.field} \`${entry.command}\` failed its tests on ${input.baseBranch} before, and ${input.baseBranch} has moved since: trying it there once more before any task`,
		);
	}
	if (pending.length > 0) {
		const named = pending.map((entry) => `${entry.field} \`${entry.command}\``).join(", ");
		input.log?.(
			`${pending.length === 1 ? "1 command is" : `${pending.length} commands are`} new, changed or put off since setup (${named}): trying ${pending.length === 1 ? "it" : "each"} once on ${input.baseBranch} before any task, since only a command that passes is a check`,
		);
	}
	for (const entry of awaiting) {
		input.log?.(
			`${entry.field} \`${entry.command}\` passed on ${entry.pass.branch}: trying it once on ${input.baseBranch} before any task, since it becomes a check once it passes there`,
		);
	}
	return trySetupCommands({
		...input,
		commands: [...pending, ...failingAgain, ...awaiting.map(({ field, command }) => ({ field, command }))],
	});
}

/**
 * FOR A PERSON UPGRADING (25 Nov 2026). A command an earlier Relay left out of the file only because its tool was not
 * installed ("# Left out of test: `python3 -m pytest` exited 1 … No module named pytest") waits for its tool now, as a
 * newly saved one does: it goes in the record's commands to try first, so this run tries it before any task, and it is
 * added to the file once it passes. The file's note says it waits, in place of the one that told the person to edit
 * the file. Returns the record as it now is; one with nothing of the kind comes back as it was.
 */
async function waitingForTheirTools(
	input: SetupInput,
	blueprint: Blueprint,
	record: SetupRecord,
): Promise<SetupRecord> {
	const text = await readFile(join(input.identity.path, BLUEPRINT_PATH), "utf8").catch(() => "");
	const same = (entry: { field: SetupField; command: string }) => (other: { field: SetupField; command: string }) =>
		other.field === entry.field && other.command === entry.command;
	const waits = leftOutForMissingTool(text).filter(
		(entry) =>
			!blueprint[entry.field].includes(entry.command) &&
			!isVerified(record, entry.field, entry.command) &&
			!record.notYetVerified.some(same(entry)),
	);
	if (waits.length === 0) return record;
	const next: SetupRecord = {
		...record,
		notYetVerified: [
			...record.notYetVerified,
			...waits.map(({ field, command, missing }) => ({
				field,
				command,
				reason: missingToolReason(missing),
				missing,
			})),
		],
		unverified: record.unverified.filter((entry) => !waits.some((wait) => same(wait)(entry))),
	};
	await writeSetupRecord(input.queueDir, next);
	// The file says so too, in place of the note that told the person to edit it.
	let updated = text;
	for (const { field, command, missing } of waits) {
		updated = noteBlueprintCommandWaiting(updated, field, command, missingToolReason(missing));
	}
	if (updated !== text) await writeBlueprint(input.identity.path, updated);
	return next;
}

/**
 * The commands to try split from the test commands that failed their tests on the base before (D-121): those are tried
 * again only when the base has moved past the commit they failed on, since trying them on it would only fail again. Git
 * is asked for the base's commit only when there is such a command.
 */
async function withoutFailingOnSameBase(
	input: SetupInput,
	record: SetupRecord,
	commands: Array<{ field: SetupField; command: string }>,
): Promise<{
	pending: Array<{ field: SetupField; command: string }>;
	failingAgain: Array<{ field: SetupField; command: string }>;
}> {
	const failing = commands.filter((entry) => failsOnBase(record, entry.field, entry.command));
	if (failing.length === 0) {
		return { pending: commands, failingAgain: [] };
	}
	const commit = await baseCommit(input.identity.path, input.baseBranch).catch(() => undefined);
	const moved = failing.filter((entry) => {
		const mark = failsOnBaseOf(
			record.unverified.find((other) => other.field === entry.field && other.command === entry.command),
		);
		return commit === undefined || mark?.commit === undefined || mark.commit !== commit;
	});
	return { pending: commands.filter((entry) => !failing.includes(entry)), failingAgain: moved };
}

/**
 * The failing commands a task's branch fixed, which the base may now have (REPO-06): those the base has moved past the
 * last commit they failed on. Git is asked for the base's commit only when there is such a command.
 */
async function commandsToTryAfterMerge(input: SetupInput, record: SetupRecord): Promise<AwaitingMerge[]> {
	if (commandsAwaitingMerge(record, undefined).length === 0) {
		return [];
	}
	return commandsAwaitingMerge(record, await baseCommit(input.identity.path, input.baseBranch));
}

/**
 * What this machine has verified of a blueprint that is already there. With no record, the file was written before
 * this machine kept one, by hand, by a teammate or by an earlier relay, and its commands are taken as found, as they
 * always were (D-09).
 *
 * FAIL CLOSED. A record that is there but cannot be read counts for nothing. It may have held a command that failed
 * here, and taking the file as found would make that command a gate; so nothing is verified until it passes again.
 */
export async function setupRecordFor(
	queueDir: string,
	blueprint: Blueprint,
): Promise<{ record: SetupRecord; state: "read" | "missing" | "unreadable" }> {
	const record = await readSetupRecord(queueDir);
	if (record) {
		return { record, state: "read" };
	}
	if (existsSync(setupRecordPath(queueDir))) {
		return { record: emptySetupRecord(), state: "unreadable" };
	}
	return { record: recordFoundBlueprint(blueprint), state: "missing" };
}

/** How the reason of a command not verified because it failed when last tried begins. */
export const FAILED_WHEN_TRIED = "failed when tried: ";

/** The commands not verified on this machine yet, with why: put off by the guard, or failing when last tried. */
export function notYetVerifiedCommands(blueprint: Blueprint, record: SetupRecord): DeferredCommand[] {
	return pendingSetupCommands(blueprint, record).map(({ field, command }) => {
		const same = (entry: { field: SetupField; command: string }) =>
			entry.field === field && entry.command === command;
		const deferred = record.notYetVerified.find(same);
		if (deferred) {
			return deferred;
		}
		const failed = record.unverified.find(same);
		return { field, command, reason: failed ? `${FAILED_WHEN_TRIED}${failed.reason}` : "not tried yet" };
	});
}

/** The save confirmation: the file written and what it holds (LOGIN_PLAN §2 F3). */
function announceSaved(input: SetupInput, path: string, blueprint: Blueprint): void {
	const line = `saved ${path}, not committed: ${describeBlueprintContents(blueprint)}`;
	input.log?.(line);
	input.onProgress?.({ type: "saved", path, line });
}

/** How to retry a command setup left out, from the terminal, with the blueprint file (REPO-03). */
function retryHint(baseBranch: string): string {
	return `to retry a command that was left out, put it, fixed, under its field in ${BLUEPRINT_PATH} (the comments at the top say why each was left out) and run \`${APP_NAME} queue run\` again. A command that is new or changed since setup is tried once on ${baseBranch} before any task, and is a check only once it passes`;
}

/** What was put off, and how it gets verified later (LOGIN_PLAN §2 F3). */
function deferredHint(command: DeferredCommand): string {
	return `not yet verified: ${command.field} \`${command.command}\`, put off by the ten-minute guard, so it is not a check yet. The next \`${APP_NAME} queue run\` tries it once before any task and adds it to the file if it passes; the repository's page in \`${APP_NAME} panel\` can try it now`;
}

/** What waits for its services, and when it is tried again (REPO-08). */
function servicesHint(command: DeferredCommand): string {
	return `not verified here: ${command.field} \`${command.command}\`, which ${command.reason}, so it is not a check yet. The next \`${APP_NAME} queue run\` tries it first, with its services, and adds it to the file if it passes`;
}

export interface UnattendedStart {
	/** A run was already working the queue, so nothing was started. */
	alreadyRunning?: number;
	pid?: number;
	logFile: string;
	/** Where this start's lines begin in `logFile`, so a stop's cause is read from this run's lines only. */
	logStart?: number;
	/**
	 * Settles when the started run's process ends, however soon (3 Nov 2026): a caller that waits for the run to take
	 * the queue can tell "it stopped at once" from "it is working" (`waitForRunStart`).
	 */
	exited?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * Starts `relay queue run` in the background for the repository at `repoPath`, logging to the queue's
 * `runs/unattended.log`. The child is detached, so it keeps working after the caller exits.
 *
 * With `attachedTo`, the run is still started this way but lives only as long as that process (Free, D-64): it is
 * passed `--attached-to <pid>` and stops once the process is gone (`stopWhenAsked`). It is detached all the same, on
 * purpose: in the panel's own process group, the Ctrl+C that stops the panel would reach the run as well, and the
 * panel's SIGTERM after it would count as the second signal, which forces the run out without handing its attempts
 * back to the queue.
 */
export async function startUnattendedRun(input: {
	repoPath: string;
	queueDir: string;
	deadline?: number;
	spendCapUsd?: number;
	/** The pid of the process the run is attached to: it stops when that process is gone. */
	attachedTo?: number;
	/** `--verbose`, passed on to the run. */
	verbose?: boolean;
	entrypoint?: string;
	execArgv?: readonly string[];
	/** The run's environment; this process's own unless given (first run's set-up task turns D-84 on for its run). */
	env?: NodeJS.ProcessEnv;
	/** `provider/id`: the chat's model, for a run attached to the chat (`--model`). */
	model?: string;
}): Promise<UnattendedStart> {
	const logDir = join(input.queueDir, "runs");
	const logFile = join(logDir, "unattended.log");
	const running = await runningSupervisorPid(input.queueDir);
	if (running) {
		return { alreadyRunning: running, logFile };
	}
	const entrypoint = input.entrypoint ?? process.argv[1];
	if (!entrypoint && !isBunBinary) {
		throw new Error(`Cannot find the ${APP_NAME} entry point to start an unattended run.`);
	}
	mkdirSync(logDir, { recursive: true });
	const forwarded = [
		...(input.deadline === undefined ? [] : ["--until", new Date(input.deadline).toISOString()]),
		...(input.spendCapUsd === undefined ? [] : ["--spend-cap", String(input.spendCapUsd)]),
		...(input.verbose ? ["--verbose"] : []),
		// A run tied to nothing is unattended: it starts the sandbox image early and never waits on a question (REPO-10).
		...(input.attachedTo === undefined ? ["--started-unattended"] : ["--attached-to", String(input.attachedTo)]),
		...(input.model && input.attachedTo !== undefined ? ["--model", input.model] : []),
	];
	const logStart = fileSize(logFile);
	const output = openSync(logFile, "a");
	try {
		// Through the one launch helper: a native build is started without its virtual entry path (3 Nov 2026).
		const launch = createCliSubprocessLaunchSpec(
			["queue", "run", ...forwarded],
			process.execPath,
			input.execArgv ?? process.execArgv,
			entrypoint,
		);
		const child = spawn(launch.command, launch.args, {
			cwd: input.repoPath,
			detached: true,
			stdio: ["ignore", output, output],
			env: input.env ?? process.env,
		});
		const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
			child.once("exit", (code, signal) => resolve({ code, signal }));
			child.once("error", () => resolve({ code: null, signal: null }));
		});
		child.unref();
		return { ...(child.pid === undefined ? {} : { pid: child.pid }), logFile, logStart, exited };
	} finally {
		closeSync(output);
	}
}

/** How long a start waits for its run to take the task before it lets the chat go on (`waitForRunStart`). */
export const RUN_START_WAIT_MS = 10_000;

/** What became of a run just started: it took the task, it is still getting ready, or it stopped before taking it. */
export type RunStartOutcome =
	| { kind: "started" }
	/** Still getting ready after the wait (detecting the repository, a sandbox image): `later` says how it ends. */
	| { kind: "starting"; later: Promise<RunStartOutcome> }
	| { kind: "stopped"; cause?: string; logFile: string };

/**
 * WAITS FOR A RUN JUST STARTED TO TAKE THE TASK (3 Nov 2026, decision 21).
 *
 * 0.6.126's chat said nothing when the run it started stopped: the card folded, no agent block came, and the task sat
 * queued. A run can stop before it takes the task for many reasons (it refused its own arguments, the repository has
 * no command to verify with, the plan), so the start watches the task itself: once it leaves "queued" the run took it;
 * if the run's process ends while the task is still queued, the run stopped without it, and the cause is the last
 * telling line it wrote to its log. A run still getting ready after `waitMs` is "starting", and `later` keeps
 * watching, without a deadline, so a stop after the wait is said too.
 *
 * Without `taskId` (a run started for the whole queue) the run has taken the queue once it holds its pid file.
 */
export async function waitForRunStart(
	queueDir: string,
	started: UnattendedStart,
	options: { taskId?: string; waitMs?: number; pollMs?: number } = {},
): Promise<RunStartOutcome> {
	if (started.alreadyRunning !== undefined || !started.exited) return { kind: "started" };
	const pollMs = options.pollMs ?? 150;
	let ended = false;
	void started.exited.then(() => {
		ended = true;
	});
	const taken = async (): Promise<boolean> => {
		if (options.taskId === undefined) return (await runningSupervisorPid(queueDir)) !== undefined;
		const task = (await new QueueStore(queueDir).read().catch(() => undefined))?.tasks.find(
			(each) => each.id === options.taskId,
		);
		// A task the store cannot show is not one this watch can speak for.
		return task === undefined || task.status !== "queued";
	};
	const stopped = (): RunStartOutcome => {
		const cause = readRunStopCause(started.logFile, started.logStart ?? 0);
		return { kind: "stopped", logFile: started.logFile, ...(cause ? { cause } : {}) };
	};
	const watch = async (deadline: number): Promise<RunStartOutcome | undefined> => {
		while (Date.now() < deadline) {
			if (await taken()) return { kind: "started" };
			if (ended) return (await taken()) ? { kind: "started" } : stopped();
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
		return undefined;
	};
	const first = await watch(Date.now() + (options.waitMs ?? RUN_START_WAIT_MS));
	if (first) return first;
	return {
		kind: "starting",
		later: (async () => (await watch(Number.POSITIVE_INFINITY)) ?? { kind: "started" })(),
	};
}

/**
 * Why a run stopped, from what it wrote to its log since `from`: the last line that says something went wrong (an
 * error, a refusal), else its last line, without timestamps, "Error:" prefixes or stack frames.
 */
export function runStopCause(logText: string): string | undefined {
	const lines = logText
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line !== "" &&
				!line.startsWith("at ") &&
				!/^Queue for /u.test(line) &&
				!/^last run report/u.test(line) &&
				!/^\^+$/u.test(line),
		)
		.map((line) => line.replace(/^\[[^\]]+\]\s*/u, "").replace(/^(?:Error|error):\s*/u, ""));
	const wrong = lines.filter((line) =>
		// "no" for "has no test, lint or build command" (3 Nov 2026), which came after "saved …, not committed".
		/\b(no|not|cannot|can't|couldn't|failed|error|refused|unknown|off)\b/iu.test(line),
	);
	return (wrong.at(-1) ?? lines.at(-1))?.slice(0, 300);
}

/** `runStopCause` of the log from byte `from`; undefined when it cannot be read. */
export function readRunStopCause(logFile: string, from: number): string | undefined {
	try {
		return runStopCause(readFileSync(logFile).subarray(from).toString("utf8"));
	} catch {
		return undefined;
	}
}

function fileSize(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

/**
 * Asks the run working the queue to stop, as Ctrl+C does: its running attempts go back to the queue and resume on the
 * next run (D-40). Returns the pid signalled, or undefined when no run is working the queue.
 */
export async function stopQueueRun(queueDir: string): Promise<number | undefined> {
	const pid = await runningSupervisorPid(queueDir);
	if (pid === undefined) {
		return undefined;
	}
	try {
		process.kill(pid, "SIGTERM");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") {
			return undefined;
		}
		throw error;
	}
	return pid;
}

/** How often an attached run looks for its panel: a panel that died without shutting down is noticed this soon. */
export const ATTACHED_WATCH_MS = 2_000;

export interface RunStop {
	/** Aborted once the run has been asked to stop. The run hands its running attempts back to the queue. */
	readonly signal: AbortSignal;
	/** Stops listening: the run is over. */
	dispose(): void;
}

/**
 * HOW A RUN WORKING IN THIS PROCESS IS ASKED TO STOP.
 *
 * The first Ctrl+C or SIGTERM — `relay queue stop`, the panel's Stop, the panel shutting down — stops it gently: the
 * run aborts and its running attempts go back to the queue, to resume on the next run (D-40). A second signal forces
 * the exit.
 *
 * ── A RUN ATTACHED TO THE PANEL (Free, D-64) ──
 *
 * With `attachedTo`, the run also stops gently once that process is gone, however it went. The panel stops its runs
 * itself when it shuts down on Ctrl+C, SIGTERM or the terminal closing; this watch is what holds when it cannot — a
 * SIGKILL, a crash. It is a gentle stop, not a signal, so it never counts towards the second signal that forces the
 * exit.
 */
export function stopWhenAsked(options: {
	log: (line: string) => void;
	attachedTo?: number;
	watchMs?: number;
}): RunStop {
	const controller = new AbortController();
	let signals = 0;
	const onSignal = () => {
		signals++;
		if (signals === 1) {
			options.log("stopping: running attempts go back to the queue (signal again to force)");
			controller.abort();
			return;
		}
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	const { attachedTo } = options;
	const stopWatching =
		attachedTo === undefined
			? undefined
			: watchAttachedProcess(
					attachedTo,
					() => {
						if (controller.signal.aborted) return;
						options.log(
							`the panel this run is attached to (pid ${attachedTo}) has closed: stopping, and running attempts go back to the queue`,
						);
						controller.abort();
					},
					options.watchMs,
				);
	return {
		signal: controller.signal,
		dispose() {
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			stopWatching?.();
		},
	};
}

/** Calls `onGone` once, when the process `pid` is gone. Returns a function that stops watching. */
export function watchAttachedProcess(pid: number, onGone: () => void, intervalMs = ATTACHED_WATCH_MS): () => void {
	const timer = setInterval(() => {
		if (attachedProcessAlive(pid)) return;
		clearInterval(timer);
		onGone();
	}, intervalMs);
	// The run's own work keeps it alive; the watch must not keep a finished run from exiting.
	timer.unref();
	return () => clearInterval(timer);
}

/**
 * Whether the process this run is attached to is still there: the panel, which started it.
 *
 * ── IT MUST BE THE PARENT, SO A REUSED PID IS NOT THE PANEL ──
 *
 * The panel spawns its runs itself, so it is their parent, and only a parent counts. When a process dies, the system
 * hands its children to init (or a subreaper) at once, so `process.ppid` stops naming the panel the moment it is gone:
 * before its pid could be given to anything else, and even while it lingers unreaped, when `kill(pid, 0)` would still
 * succeed. A pid that is not this run's parent is never taken for the panel, so `--attached-to` cannot tie a run to
 * some other long-lived process either.
 *
 * `kill(pid, 0)` is kept for Windows, which does not reparent: there the parent pid never changes, and a run notices
 * its panel is gone only by the pid disappearing.
 */
export function attachedProcessAlive(pid: number): boolean {
	if (process.ppid !== pid) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: alive, and another user's. Only ESRCH says it is gone.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * THE RUNS THE PANEL HOLDS OPEN (Free, D-64).
 *
 * On Free, work runs only while something the person has open is running it. A run started from the panel is attached
 * to the panel's process, and the panel keeps here the run it started for each queue. When it shuts down it stops
 * them as `relay queue stop` does, so each running attempt goes back to the queue. A panel that could not shut down —
 * SIGKILL, a crash — is covered by the run, which watches the panel's pid (`stopWhenAsked`).
 */
export class AttachedRuns {
	/** Queue folder to the pid of the run this panel started there. */
	private readonly runs = new Map<string, number>();

	/** @param holder The process the runs are attached to: the panel's own. */
	constructor(readonly holder: number = process.pid) {}

	add(queueDir: string, pid: number): void {
		this.runs.set(queueDir, pid);
	}

	/** Whether `pid`, working the queue in `queueDir`, is a run this panel started attached to itself. */
	holds(queueDir: string, pid: number): boolean {
		return this.runs.get(queueDir) === pid;
	}

	/**
	 * Stops every attached run still working its queue. Returns the pids signalled; never rejects.
	 *
	 * A run that has not taken its queue's lock yet — started a moment before the panel closed — is not signalled: its
	 * pid is not yet the lock's, and a signal before it listens would end it without a word. It stops itself instead, as
	 * it would after a SIGKILL: it refuses to start once its panel is gone, and its watch stops it if the panel goes
	 * after that.
	 */
	async stopAll(): Promise<number[]> {
		const stopped: number[] = [];
		for (const [queueDir, pid] of [...this.runs]) {
			this.runs.delete(queueDir);
			// Only the run this panel started: one begun since, from a terminal, belongs to whoever began it.
			if ((await runningSupervisorPid(queueDir)) !== pid) continue;
			const signalled = await stopQueueRun(queueDir).catch(() => undefined);
			if (signalled !== undefined) stopped.push(signalled);
		}
		return stopped;
	}
}
