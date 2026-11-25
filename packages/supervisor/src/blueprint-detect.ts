import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	type Blueprint,
	type DeferredCommand,
	type OmittedCommand,
	type ProposedCommand,
	SETUP_FIELDS,
	type SetupField,
} from "./blueprint.js";
import {
	defaultCommands,
	describeDetection,
	detectionSources,
	detectProject,
	MODEL_ORIGIN,
	type ProjectDetection,
	proposeBlueprint,
} from "./detect.js";
import { commandSucceeded, type GateRun, runEnding } from "./gates.js";
import { addDetachedWorktree, headCommit, removeWorktree } from "./git.js";
import { missingToolReason, stepMissingTool } from "./missing-tool.js";
import { DockerCheck, needsServicesReason, type ServicesOutcome, withServices } from "./services.js";
import {
	describeOutcome,
	failedTestsOnBase,
	formatDeferred,
	formatSetupDuration,
	formatSetupStep,
	projectSetup,
	runSetupStep,
	SETUP_GUARD_MS,
	type SetupRun,
	type SetupStep,
} from "./setup.js";
import {
	guardProposal,
	missingFileReason,
	narrowingReason,
	oneLine,
	outputTail,
	readSetupFiles,
	redactSecrets,
	type SetupAdvisor,
	type SetupContextFile,
} from "./setup-proposals.js";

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
	/**
	 * Asks a model for commands the repository's files leave out, and for one fix to a command that fails (REPO-05).
	 * Whatever it proposes is guarded like a CI command and tried like a detected one, and kept only if it passes.
	 */
	advisor?: SetupAdvisor;
	/** Whether Docker is here, asked once for the whole setup (REPO-08). Tests give one with a stubbed runner. */
	docker?: DockerCheck;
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
	/** The commands the model proposed that passed, and so are in the blueprint (REPO-05). */
	proposed: ProposedCommand[];
	/** The services the test commands ran with, when the blueprint names any and has a test command (REPO-08). */
	services?: ServicesOutcome;
	/**
	 * D-121: test commands that ran on the base and failed tests there, kept in the blueprint's test because no other
	 * command passed: each is the check of every task. Not among `omitted`.
	 */
	failingOnBase: OmittedCommand[];
}

/**
 * Proposes a blueprint from the project's own files, then runs each proposed command once, in order, in a clean
 * checkout of the base branch. A command that fails is left out with its reason, so the file never lists a gate that
 * does not pass today (D-09).
 *
 * Each result is logged as one timed line as it completes (REPO-03). Install, the tests and lint always run; build is
 * put off when setup, projected from the runs before it, would take longer than the guard allows.
 *
 * ── THE MODEL PASS (REPO-05) ──
 *
 * With an advisor, a field the files named no command for is offered to the model, in one request, before anything
 * runs; a field they filled never is. A command that fails is offered once, for one command in its place, and that
 * command is never offered again, so there is no loop. Every proposal passes the CI guard (REPO-02) and names only
 * files the checkout has, is tried like any other command, and is kept only if it passes. Its line says `(proposed)`.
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
		/** Put off: by the guard, for services that cannot be up here, or for a tool this machine does not have. */
		const deferred: DeferredCommand[] = [];
		const log = (line: string) => options.log?.(line);
		let runs = 0;
		// The test commands run with the services' compose project named, while the services are up (REPO-08).
		let commandEnv = options.env;
		const trySetup = async (
			field: SetupField,
			command: string,
			junitPath?: string,
			from?: ProposedCommand,
		): Promise<SetupRun> => {
			options.signal?.throwIfAborted();
			options.onRunning?.(field, command);
			const tried = await runSetupStep(field, command, dir, {
				timeoutMs: options.timeoutMs,
				...(options.signal ? { signal: options.signal } : {}),
				...(commandEnv ? { env: commandEnv } : {}),
				...(junitPath ? { junitPath } : {}),
			});
			runs++;
			return from ? { ...tried, step: proposedStep(tried.step, from) } : tried;
		};
		const keep = (tried: SetupRun) => {
			steps.push(tried.step);
			log(formatSetupStep(tried.step));
			options.onStep?.(tried.step);
		};

		// THE MODEL PASS (REPO-05). What it proposes, by field and command, until it has been tried.
		const advisor = options.advisor;
		const offered = new Map<string, ProposedCommand>();
		const proposed: ProposedCommand[] = [];
		let files: SetupContextFile[] | undefined;
		const contextFiles = async () => {
			files ??= await readSetupFiles(dir, detection.secrets);
			return files;
		};
		if (advisor) {
			const fields = SETUP_FIELDS.filter((field) => proposal[field].length === 0);
			const answers =
				fields.length === 0
					? []
					: await advisor.proposeCommands({
							dir,
							fields,
							found: Object.fromEntries(
								SETUP_FIELDS.filter((field) => proposal[field].length > 0).map((field) => [
									field,
									[...proposal[field]],
								]),
							),
							detected: description,
							files: await contextFiles(),
							secrets: [...detection.secrets],
						});
			for (const answer of answers) {
				const field = SETUP_FIELDS.find((candidate) => candidate === answer.field.trim());
				const command = answer.command.trim();
				const why = !field
					? `${oneLine(answer.field) ? `"${oneLine(answer.field)}"` : "it"} is not one of ${SETUP_FIELDS.join(", ")}`
					: !fields.includes(field)
						? `the repository's files name a ${field} command already, and a proposal never replaces one`
						: proposal[field].length > 0
							? `the model proposed a ${field} command already, and one is tried for each field`
							: guardProposal(command);
				if (!field || why) {
					log(
						// The model's words are shown on one line, whatever it wrote: a refused command may span several.
						`not trying the ${oneLine(answer.field) || "unnamed"} command the model proposed, \`${oneLine(command)}\`: ${why}`,
					);
					continue;
				}
				const offer: ProposedCommand = { field, command, because: answer.because };
				proposal[field].push(command);
				offered.set(key(field, command), offer);
				detection.candidates.push({
					kind: field === "initialize" ? "setup" : field,
					command,
					source: MODEL_ORIGIN,
					origin: MODEL_ORIGIN,
					confidence: "low",
					...(answer.because ? { because: answer.because } : {}),
				});
				log(`the model proposes ${field} \`${command}\`${answer.because ? `: ${answer.because}` : ""}`);
			}
		}

		/** Whether a proposal may run now: it names only files the checkout has, the commands before it included. */
		const mayRun = (offer: ProposedCommand): boolean => {
			const missing = missingFileReason(offer.command, dir);
			if (missing) {
				log(
					offer.fixes === undefined
						? `not trying the ${offer.field} command the model proposed, \`${offer.command}\`: ${missing}`
						: `not trying the fix the model proposed for ${offer.field} \`${offer.fixes}\`, \`${offer.command}\`: ${missing}`,
				);
			}
			return missing === undefined;
		};

		/**
		 * One fix for a command that failed (§5.3): asked once, guarded, tried once, and kept only if it passes. A fix
		 * that fails is not offered again. A test run whose JUnit output shows failing tests ran the tests, so it is the
		 * code that fails, not the command, and nothing is asked: the failing tests become a suggested first task (D-64).
		 */
		const tryFix = async (field: SetupField, failed: SetupStep, earlier?: SetupStep): Promise<string | undefined> => {
			if (!advisor || failed.fixes !== undefined) return undefined;
			const failing = failed.tests?.failed || earlier?.tests?.failed || 0;
			if (failing > 0) {
				log(
					`no fix asked for ${field} \`${failed.command}\`: it ran the tests and ${failing} failed, which is for the code to fix, not the command`,
				);
				return undefined;
			}
			// Spec §2 rule 8 (25 Nov 2026): a runner that is not installed is not a broken command. A model asked for one in
			// its place answered with an install (`pip install -e .`), which the rules never allow; the fix is the person's.
			const missing = stepMissingTool(failed);
			if (missing) {
				log(
					`no fix asked for ${field} \`${failed.command}\`: ${missing.tool} isn't installed here, and another command would not install it`,
				);
				return undefined;
			}
			const answer = await advisor.proposeFix({
				dir,
				field,
				command: failed.command,
				outcome: describeOutcome(failed),
				output: redactSecrets(outputTail(failed.output ?? ""), detection.secrets),
				detected: description,
				files: await contextFiles(),
				secrets: [...detection.secrets],
			});
			if (!answer) return undefined;
			const command = answer.command.trim();
			const why =
				command === failed.command
					? "it is the command that failed"
					: proposal[field].includes(command) ||
							steps.some((step) => step.field === field && step.command === command)
						? `it is a ${field} command setup tries anyway`
						: (guardProposal(command) ?? narrowingReason(field, failed.command, command));
			if (why) {
				log(
					`not trying the fix the model proposed for ${field} \`${failed.command}\`, \`${oneLine(command)}\`: ${why}`,
				);
				return undefined;
			}
			const offer: ProposedCommand = { field, command, because: answer.because, fixes: failed.command };
			detection.candidates.push({
				kind: field === "initialize" ? "setup" : field,
				command,
				source: MODEL_ORIGIN,
				origin: MODEL_ORIGIN,
				confidence: "low",
				...(answer.because ? { because: answer.because } : {}),
				fixes: failed.command,
			});
			log(
				`the model proposes \`${command}\` in place of ${field} \`${failed.command}\`${answer.because ? `: ${answer.because}` : ""}`,
			);
			if (!mayRun(offer)) return undefined;
			log(`trying the fix for ${field}: ${command}`);
			const tried = await trySetup(field, command, undefined, offer);
			keep(tried);
			if (!commandSucceeded(tried.run)) return undefined;
			proposed.push(offer);
			return command;
		};

		/** What follows a failure: a detected command is left out with why, and either kind is offered for one fix. */
		const afterFailure = async (field: SetupField, tried: SetupRun, earlier?: SetupStep): Promise<string[]> => {
			// Spec §2 rule 8: a check whose tool is not here waits for it, as one waits for its services. It is not left
			// out, so the run after the tool is installed tries it first; and nothing is asked of the model.
			const missing = tried.step.origin === "model" ? undefined : stepMissingTool(tried.step);
			if (missing) {
				const put: DeferredCommand = {
					field,
					command: tried.step.command,
					reason: missingToolReason(missing),
					missing,
				};
				deferred.push(put);
				log(
					`${field} \`${put.command}\` waits for ${missing.tool}, which isn't installed here: no other command is asked for, and the next \`relay queue run\` tries it first`,
				);
				options.onDeferred?.(put);
				return [];
			}
			if (tried.step.origin !== "model") {
				omitted.push({
					field,
					command: tried.step.command,
					reason: describeFailure(tried.run, options.baseBranch),
				});
			}
			const fixed = await tryFix(field, tried.step, earlier);
			return fixed === undefined ? [] : [fixed];
		};

		const keepPassing = async (
			field: OmittedCommand["field"],
			commands: string[],
			/** What the JUnit variant of the command found, for the plain command when it fails the same way (REPO-11). */
			found?: Pick<SetupStep, "tests" | "failing">,
		): Promise<string[]> => {
			const kept: string[] = [];
			for (const command of commands) {
				const offer = offered.get(key(field, command));
				if (offer && !mayRun(offer)) continue;
				log(`trying ${field}${offer ? " (proposed)" : ""}: ${command}`);
				const ran = await trySetup(field, command, undefined, offer);
				// The variant's failing tests stay on the plain command's line, and tell the fix pass the code failed (REPO-05).
				const tried = found && !commandSucceeded(ran.run) ? { ...ran, step: { ...ran.step, ...found } } : ran;
				keep(tried);
				if (commandSucceeded(tried.run)) {
					kept.push(command);
					if (offer) proposed.push(offer);
				} else {
					kept.push(...(await afterFailure(field, tried)));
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
		const tryTests = async () => {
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
					test.push(...(await afterFailure("test", tried)));
				}
			}
		};
		/* REPO-08: THE TESTS' SERVICES, UP FOR THE TEST COMMANDS AND DOWN AFTER. Without Docker, or when one does not
		   come up, no test command is tried: a result without its services says nothing about the command. Each is put
		   off as `needs services: not verified here`, as the guard puts a build off, and the rest of setup goes on. */
		let services: DetectedBlueprint["services"];
		if (proposal.services.length > 0 && proposal.test.length > 0) {
			// What the file would hold: the team's own command, not the variant relay asks for JUnit with (D-45).
			const tests = [...new Set(proposal.test.map((command) => plainCommands.get(command) ?? command))];
			const ran = await withServices(
				{
					services: proposal.services,
					cwd: dir,
					docker: options.docker ?? new DockerCheck(undefined, dir),
					commands: tests,
					...(options.env ? { env: options.env } : {}),
					...(options.signal ? { signal: options.signal } : {}),
					log,
				},
				async (env) => {
					commandEnv = env;
					try {
						await tryTests();
					} finally {
						commandEnv = options.env;
					}
				},
			);
			services = ran.outcome;
			if (!ran.ran) {
				for (const command of tests) {
					const put: DeferredCommand = {
						field: "test",
						command,
						reason: needsServicesReason(proposal.services, ran.reason),
						needsServices: true,
					};
					deferred.push(put);
					log(formatDeferred(put));
					options.onDeferred?.(put);
				}
			}
		} else {
			await tryTests();
		}
		const lint = await keepPassing("lint", proposal.lint);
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
		/* D-121: MAIN IS RED. With no command that passes, a test command that ran the tests and failed some is kept, as
		   the check of every task, instead of being left out: a task that turns it green is proven, and one that leaves it
		   red is not. One that could not run at all is still left out. */
		const failingOnBase: OmittedCommand[] = [];
		if (test.length + lint.length + build.length === 0) {
			for (const entry of omitted.filter((each) => each.field === "test")) {
				const step = [...steps].reverse().find((each) => each.field === "test" && each.command === entry.command);
				if (step && failedTestsOnBase(step) && !test.includes(entry.command)) {
					failingOnBase.push(entry);
					test.push(entry.command);
				}
			}
		}
		const left = omitted.filter((entry) => !failingOnBase.includes(entry));
		return {
			blueprint: { ...proposal, initialize, test, lint, build, junit },
			omitted: left,
			failingOnBase,
			deferred,
			steps,
			commit,
			sources: detectionSources(detection),
			detection,
			proposed: proposed.filter((offer) => [...initialize, ...test, ...lint, ...build].includes(offer.command)),
			...(services ? { services } : {}),
		};
	} finally {
		await removeWorktree(options.repo, dir).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	}
}

function key(field: SetupField, command: string): string {
	return `${field}\0${command}`;
}

/** A step of a command the model proposed, marked as one, with its reason and the command it replaces. */
function proposedStep(step: SetupStep, from: ProposedCommand): SetupStep {
	return {
		...step,
		origin: "model",
		...(from.because ? { because: from.because } : {}),
		...(from.fixes === undefined ? {} : { fixes: from.fixes }),
	};
}

function describeFailure(run: GateRun, base: string): string {
	const how = run.timedOut ? `timed out after ${Math.round(run.durationMs / 1000)}s` : runEnding(run);
	const last = run.output.trim().split("\n").at(-1)?.trim();
	return `${how} in a clean checkout of ${base}${last ? ` (${last.slice(0, 160)})` : ""}.`;
}
