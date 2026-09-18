import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Blueprint, DeferredCommand, OmittedCommand, SetupField } from "./blueprint.js";
import {
	defaultCommands,
	describeDetection,
	detectionSources,
	detectProject,
	type ProjectDetection,
	proposeBlueprint,
} from "./detect.js";
import { commandSucceeded, type GateRun } from "./gates.js";
import { addDetachedWorktree, headCommit, removeWorktree } from "./git.js";
import {
	formatDeferred,
	formatSetupDuration,
	formatSetupStep,
	projectSetup,
	runSetupStep,
	SETUP_GUARD_MS,
	type SetupRun,
	type SetupStep,
} from "./setup.js";

export interface DetectBlueprintOptions {
	repo: string;
	/** The branch detected commands are tried on. */
	baseBranch: string;
	/** Where the throwaway checkout goes. */
	scratchDir: string;
	timeoutMs: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
	log?: (line: string) => void;
	/** How long setup may take before build is put off (LOGIN_PLAN §2 F3). Tests shorten it. */
	guardMs?: number;
	/** Said once, before any command is tried: what the repository's files say about it. */
	onDetected?: (description: string) => void;
	/** Said as each command starts, for a live view of setup. */
	onRunning?: (field: SetupField, command: string) => void;
	/** Said as each command completes, with the same result the log line gives. */
	onStep?: (step: SetupStep) => void;
	/** Said for each command the guard puts off. */
	onDeferred?: (command: DeferredCommand) => void;
}

export interface DetectedBlueprint {
	blueprint: Blueprint;
	omitted: OmittedCommand[];
	/** Build commands the ten-minute guard put off. They are not in the blueprint until they pass. */
	deferred: DeferredCommand[];
	/** Every command whose result setup kept, in the order they ran. */
	steps: SetupStep[];
	/** The commit of the base branch the commands ran on. */
	commit: string;
	/** The files the kept commands were read from. */
	sources: string[];
	/** Everything detection read, the parts no blueprint field holds yet included (D-64). */
	detection: ProjectDetection;
}

/**
 * Proposes a blueprint from the project's own files, then runs each proposed command once, in order, in a clean
 * checkout of the base branch. A command that fails is left out with its reason, so the file never lists a gate that
 * does not pass today (D-09).
 *
 * Each result is logged as one timed line as it completes (REPO-03). Install, the tests and lint always run; build is
 * put off when setup, projected from the runs before it, would take longer than the guard allows.
 */
export async function detectBlueprint(options: DetectBlueprintOptions): Promise<DetectedBlueprint> {
	const startedAt = Date.now();
	const dir = join(options.scratchDir, `detect-${randomBytes(3).toString("hex")}`);
	await mkdir(options.scratchDir, { recursive: true });
	await addDetachedWorktree(options.repo, dir, options.baseBranch);
	try {
		const detection = await detectProject(dir);
		// Said before any command is tried, which can take minutes, so the panel and the queue log show what was read.
		const description = describeDetection(detection);
		options.log?.(`detected: ${description}`);
		options.onDetected?.(description);
		const proposal = proposeBlueprint(detection);
		const omitted: OmittedCommand[] = [];
		const steps: SetupStep[] = [];
		let runs = 0;
		const trySetup = async (field: SetupField, command: string, junitPath?: string): Promise<SetupRun> => {
			options.signal?.throwIfAborted();
			options.onRunning?.(field, command);
			const tried = await runSetupStep(field, command, dir, {
				timeoutMs: options.timeoutMs,
				...(options.signal ? { signal: options.signal } : {}),
				...(options.env ? { env: options.env } : {}),
				...(junitPath ? { junitPath } : {}),
			});
			runs++;
			return tried;
		};
		const keep = (tried: SetupRun) => {
			steps.push(tried.step);
			options.log?.(formatSetupStep(tried.step));
			options.onStep?.(tried.step);
		};
		const keepPassing = async (
			field: OmittedCommand["field"],
			commands: string[],
			/** What the JUnit variant of the command found, for the plain command when it fails the same way. */
			found?: Pick<SetupStep, "tests" | "failing">,
		): Promise<string[]> => {
			const kept: string[] = [];
			for (const command of commands) {
				options.log?.(`trying ${field}: ${command}`);
				const tried = await trySetup(field, command);
				keep(found && !commandSucceeded(tried.run) ? { ...tried, step: { ...tried.step, ...found } } : tried);
				if (commandSucceeded(tried.run)) {
					kept.push(command);
				} else {
					omitted.push({ field, command, reason: describeFailure(tried.run, options.baseBranch) });
				}
			}
			return kept;
		};
		const initialize = await keepPassing("initialize", proposal.initialize);
		// D-45: a test command's JUnit variant stays only when it passes and writes its file. Otherwise the plain command is
		// tried in its place.
		const plainCommands = new Map<string, string>();
		for (const candidate of Object.values(defaultCommands(detection))) {
			if (candidate?.junit) {
				plainCommands.set(candidate.junit.command, candidate.command);
			}
		}
		const junit: Record<string, string> = {};
		const test: string[] = [];
		for (const command of proposal.test) {
			const path = proposal.junit[command];
			const plain = plainCommands.get(command);
			if (!path || !plain) {
				test.push(...(await keepPassing("test", [command])));
				continue;
			}
			options.log?.(`trying test with JUnit output: ${command}`);
			const tried = await trySetup("test", command, path);
			if (commandSucceeded(tried.run) && tried.junitWritten) {
				keep(tried);
				test.push(command);
				junit[command] = path;
			} else if (plain !== command) {
				// The variant is how relay asks for JUnit, not the team's command, so its result is no line of its own.
				options.log?.(
					`the JUnit variant ${commandSucceeded(tried.run) ? `wrote no ${path}` : describeFailure(tried.run, options.baseBranch).replace(/\.$/u, "")} (${formatSetupDuration(tried.step.durationMs)}); trying the plain command`,
				);
				// REPO-11: a variant that failed with failing tests in its JUnit shows the tests failing, not the reporter. The
				// plain command is still what is tried and kept (D-45); if it fails too, its line keeps which tests failed.
				const found =
					tried.step.failing && tried.step.failing.length > 0
						? { ...(tried.step.tests ? { tests: tried.step.tests } : {}), failing: tried.step.failing }
						: undefined;
				test.push(...(await keepPassing("test", [plain], found)));
			} else if (commandSucceeded(tried.run)) {
				// A command that writes JUnit on its own, and did not this time: kept, without a file to read.
				keep(tried);
				test.push(command);
			} else {
				keep(tried);
				omitted.push({ field: "test", command, reason: describeFailure(tried.run, options.baseBranch) });
			}
		}
		const lint = await keepPassing("lint", proposal.lint);
		const deferred: DeferredCommand[] = [];
		let build: string[] = [];
		const guardMs = options.guardMs ?? SETUP_GUARD_MS;
		const projection = projectSetup(Date.now() - startedAt, runs, proposal.build.length);
		if (proposal.build.length > 0 && projection.projectedMs > guardMs) {
			const reason = `setup had taken ${formatSetupDuration(projection.elapsedMs)} and would have taken about ${formatSetupDuration(projection.projectedMs)} with it, over its ${formatSetupDuration(guardMs)} limit`;
			options.log?.(`putting build off: ${reason}`);
			for (const command of proposal.build) {
				const put = { field: "build" as const, command, reason: `put off because ${reason}` };
				deferred.push(put);
				options.log?.(formatDeferred(put));
				options.onDeferred?.(put);
			}
		} else {
			build = await keepPassing("build", proposal.build);
		}
		const commit = await headCommit(dir);
		return {
			blueprint: { ...proposal, initialize, test, lint, build, junit },
			omitted,
			deferred,
			steps,
			commit,
			sources: detectionSources(detection),
			detection,
		};
	} finally {
		await removeWorktree(options.repo, dir).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
}

function describeFailure(run: GateRun, base: string): string {
	const how = run.timedOut
		? `timed out after ${Math.round(run.durationMs / 1000)}s`
		: `exited ${run.exitCode ?? "without a code"}`;
	const last = run.output.trim().split("\n").at(-1)?.trim();
	return `${how} in a clean checkout of ${base}${last ? ` (${last.slice(0, 160)})` : ""}.`;
}
