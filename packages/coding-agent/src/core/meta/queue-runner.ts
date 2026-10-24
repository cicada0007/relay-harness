/**
 * PARALLEL ATTEMPTS IN THE QUEUE (D-98). With the meta-harness on, the supervisor's runner for a task's attempt is this
 * one: the task goes through the parts (`parts.ts`), understand, route, run arms, verify and record, and the picked
 * attempt's change is applied to the task's own worktree. From there the supervisor does what it always does: commits
 * it, verifies it with the queue's checks in a clean checkout, writes the report, and opens the pull request through
 * the publisher, which here adds how the change was chosen and why.
 *
 * The arms start from the task's worktree as it is (an attempt that carries on from earlier work starts every arm
 * there), so the picked change applies to it as one patch. When no attempt is picked, the attempt ends with the
 * verifier's reason and the queue tries again or parks the task, as it does any failed attempt; an attempt that only
 * reported it was blocked brings its BLOCKED.md, so the queue handles it as it handles any blocked attempt (D-38, D-74).
 *
 * A person's cancel or pause for the task stops every arm: Relay's arms read it from the control channel as any queue
 * attempt does, and this runner stops the others. What every arm spent, and the verifier's checks, count as the
 * attempt's spend. A task the queue has no checks for (a new project's set-up task, D-84) is worked as before, by the
 * queue's own runner in the task's worktree: there is nothing to tell its attempts apart by.
 *
 * WIRED (D-103). The real parts come from `MetaTaskRunnerOptions.real` (`wire.ts`) while each is on, with what this
 * runner knows of the attempt: its abort signal, the queue's commands and check machine, and the one repair try, which
 * sends a close attempt back to the arm that made it (`repairArm`). What Understand spent counts against the task's
 * budget before the router splits it. Where Understand found no checks that run in a clean machine, the queue's own
 * checks stand in, since the queue checks every attempt on its check machine anyway. Record runs after every attempt
 * the verifier looked at, picked or not; the verifier's proof goes out as `RunResult.proof`, and the pull request
 * carries it in place of "How this change was chosen", which says less.
 *
 * AMENDED 25 OCT 2026 (D-99, D-103).
 * - The repair try works in a copy of the attempt's worktree (`repairArm`); the verifier keeps the better of the two
 *   (`PickResult.repairTry`), and the other's copy is removed at once. What the repair spent is counted as it is
 *   spent, and taken out of the pick's cost, which holds it too unless the repaired attempt is handed over.
 * - A reproducing test the verifier added to the picked change (`ReproducingTest.inChange`) is written into the task's
 *   worktree with the attempt's change, so the pull request carries it.
 * - The proof of each task's picked attempt is kept beside the queue (`saveProof`), so a pull request opened later
 *   from that verified attempt, by the GitHub worker (D-102), carries it too.
 * - The verifier's checks run on the person's own runner (D-69) only over ssh, one command per run; a runner command
 *   or a GitHub Actions workflow gives one verdict for them all, so they run in a clean checkout here, and the pick
 *   says why (`verifierMachine`). The stand-in's checks never push a branch to GitHub Actions for an attempt either.
 */

import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
	type CheckRunner,
	type ControlCommand,
	ControlFollower,
	LocalCheckRunner,
	type QueueCommands,
	type RunnerKind,
	RunnerNotUsed,
	type RunRequest,
	type RunResult,
	runGates,
	type Task,
	type TaskPublisher,
	type TaskRunner,
} from "@relay/supervisor";
import { taskText } from "../queue/task-text.js";
import type { FetchLike } from "../sandbox/envd.js";
import { type CliArmOptions, cliArmDriver, type OpenArmSandbox } from "./arms/cli-arm.js";
import { CLAUDE_CODE, type CliHarness, CODEX } from "./arms/harnesses.js";
import { RelayArmDriver } from "./arms/relay-arm.js";
import { type ArmDriver, armTaskDir, createRunArms, describeArm, repairArm } from "./arms/run-arms.js";
import { applyAttempt, armBaseCommit, attemptCommit, removeArmWorktree } from "./arms/worktrees.js";
import { type MetaContext, metaParts, type RealMetaParts, writesBlockedNote } from "./parts.js";
import type {
	ArmSpec,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	RoutePlan,
	TaskDifficulty,
	TaskProfile,
	VerifierCheck,
} from "./types.js";
import {
	ACTIONS_NOTE,
	type CheckMachineInfo,
	clearProof,
	proofForPullRequest,
	repairSendBackText,
	saveProof,
	verifierMachine,
} from "./verify/index.js";

const DEFAULT_GATE_TIMEOUT_MS = 20 * 60_000;
/** How often a running task looks for a person's cancel or pause, while its arms work. */
const CONTROL_POLL_MS = 2_000;
const MAX_CHECK_DETAIL_CHARS = 600;

export interface MetaTaskRunnerOptions {
	/** The main checkout. */
	repo: string;
	/** The project's key, as the self model and the client model name it (`owner/name`). */
	projectKey: string;
	/** The queue's folder: arms work in `<queueDir>/meta/arms/<task>/<arm>`, and its control channel is here. */
	queueDir: string;
	/** The blueprint's commands: arms on this machine are readied with `initialize` and `maintenance`. */
	commands: QueueCommands;
	/** The queue's own runner: it works a task there is nothing to check attempts of. */
	fallback: TaskRunner;
	/**
	 * A Relay worker runner for one arm, following the control channel from `since`: on this machine, or in E2B when
	 * the arm asks and the run has it. Undefined when it cannot run where the arm asks.
	 */
	relayRunner: (arm: ArmSpec, since: number) => TaskRunner | undefined;
	/** Opens an E2B sandbox for a Claude Code or Codex arm, when the run has E2B (D-89). */
	openSandbox?: OpenArmSandbox;
	/** Where the queue's checks run. Default: a clean checkout beside the queue's worktrees, as the supervisor's. */
	checkRunner?: CheckRunner;
	/**
	 * The person's own runner the blueprint names (D-69, D-70), and whether this run uses it (`used`: on Team, and able to
	 * reach GitHub for a workflow); `checkRunner` is then that runner, or this machine with why it is not. Added by
	 * D-99's amendment of 25 Oct 2026.
	 */
	ownRunner?: { kind: RunnerKind; used: boolean };
	worktreesDir: string;
	/** `meta.attempts`, when a person set it. */
	attempts?: number;
	/** Whether a task must be worked one attempt at a time, whatever `meta.attempts` says (the Claude plan route). */
	singleArm?: (task: Task) => boolean;
	/** Whether the queue's tasks work in E2B. */
	e2b: boolean;
	/** The spend ceiling per attempt in force now, for a task with no spend limit of its own. */
	ceilingUsd?: () => number | undefined;
	gateTimeoutMs?: number;
	/** Extra environment for the blueprint's commands, as the supervisor's. Empty means none. */
	commandEnv?: Record<string, string>;
	/** The environment the person's Claude Code and Codex run with here. Default: this process's. */
	env?: NodeJS.ProcessEnv;
	/** How the model proxy of arms in E2B reaches the providers. Tests replace it. */
	fetch?: FetchLike;
	/** Tests replace the harnesses' E2B install. */
	install?: NonNullable<CliArmOptions["e2b"]>["install"];
	/** Tests replace the Python the model proxy runs on in the sandbox. */
	proxyPython?: string;
	/** How often a task looks for a person's cancel or pause while its arms work. Tests shorten it. */
	controlPollMs?: number;
	/** The run's real parts, each while its switch is on (D-103, `wire.ts`). Without it, every part is its stand-in. */
	real?: RealMetaParts;
	/** The environment the switches read for the proof on the pull request. Default: this process's. */
	switches?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
}

/** What a task's last meta attempt picked, for its pull request. */
interface MetaPick {
	pick: PickResult;
	attempts: Array<Pick<FinishedAttempt, "arm" | "ending" | "costUsd" | "durationMs" | "error">>;
	/** The verifier's proof, when it gave one: the pull request carries it, and "How this change was chosen" is left out. */
	proof?: string;
}

export class MetaTaskRunner implements TaskRunner {
	private readonly picks = new Map<string, MetaPick>();
	/** The verifier's check machine, made once for the run, so each check's estimate follows the machine's last one. */
	private verifierChecks?: { runner: CheckRunner; info: CheckMachineInfo };

	constructor(private readonly options: MetaTaskRunnerOptions) {}

	async run(request: RunRequest): Promise<RunResult> {
		// A proof kept from an earlier attempt of the task is not this attempt's.
		await clearProof(this.options.queueDir, request.task.id).catch(() => undefined);
		if (request.gates.length === 0) {
			return this.options.fallback.run(request);
		}
		const since = Date.now();
		const stopArms = new AbortController();
		const control = this.followControl(request.task.id, since, () => stopArms.abort());
		const spend: AttemptSpend = { usd: 0, attempts: [], copies: [] };
		try {
			return await this.work(request, since, AbortSignal.any([request.signal, stopArms.signal]), control, spend);
		} finally {
			control.close();
			request.onCost?.(spend.usd);
			for (const worktree of [...spend.attempts.map((attempt) => attempt.worktree), ...spend.copies]) {
				await removeArmWorktree(this.options.repo, worktree);
			}
			await rm(armTaskDir(this.armsDir, request.task.id), { recursive: true, force: true }).catch(() => undefined);
		}
	}

	/** Where the arms work: `<queueDir>/meta/arms`. */
	private get armsDir(): string {
		return join(this.options.queueDir, "meta", "arms");
	}

	/** One attempt of a task, through the parts. What the arms and the verifier spent goes in `spend` as it is known. */
	private async work(
		request: RunRequest,
		since: number,
		armSignal: AbortSignal,
		control: ControlWatch,
		spend: AttemptSpend,
	): Promise<RunResult> {
		const { options } = this;
		const { task: queueTask, cwd, signal } = request;
		const log = options.log;
		const baseCommit = await armBaseCommit(cwd);
		const task: MetaTask = {
			id: queueTask.id,
			repoDir: options.repo,
			projectKey: options.projectKey,
			request: request.planRequest
				? `${taskText(queueTask)}\n\nFrom the request:\n${request.planRequest}`
				: taskText(queueTask),
			baseCommit,
			budgetUsd: queueTask.budgets.usd ?? options.ceilingUsd?.() ?? Number.POSITIVE_INFINITY,
		};
		const commands: QueueCommands = { ...options.commands, gates: request.gates };
		const relay = new RelayArmDriver({ request, runnerFor: (arm) => options.relayRunner(arm, since) });
		const e2b: CliArmOptions["e2b"] = options.openSandbox
			? {
					open: options.openSandbox,
					...(options.install ? { install: options.install } : {}),
					...(options.proxyPython ? { python: options.proxyPython } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
				}
			: undefined;
		const cli = (harness: CliHarness) =>
			cliArmDriver({
				harness,
				...(options.env ? { env: options.env } : {}),
				...(e2b ? { e2b } : {}),
				...(log ? { log } : {}),
			});
		const drivers: Partial<Record<HarnessId, ArmDriver>> = {
			relay,
			"claude-code": cli(CLAUDE_CODE),
			codex: cli(CODEX),
		};
		const runArms = createRunArms({
			dir: this.armsDir,
			drivers,
			prepare: (worktree, prepareSignal) => this.prepare(commands, worktree, prepareSignal),
			...(log ? { log } : {}),
		});
		// The profile and the budget the arms were given, for the one repair try, which the verifier asks for later.
		let worked: { task: MetaTask; profile: TaskProfile } | undefined;
		// What the one repair try spent, counted as it is spent.
		let repairUsd = 0;
		const machine = this.verifierMachine();
		const context: MetaContext = {
			checks: [...request.gates],
			...(difficultyOf(queueTask) ? { difficulty: difficultyOf(queueTask) } : {}),
			...(options.singleArm?.(queueTask)
				? { attempts: 1 }
				: options.attempts === undefined
					? {}
					: { attempts: options.attempts }),
			e2b: options.e2b,
			queueChecks: (metaTask, attempt, checkSignal) =>
				this.queueChecks(request, commands, metaTask, attempt, checkSignal),
			runArms,
			...(log ? { log } : {}),
			signal: armSignal,
			commands,
			checkRunner: machine.runner,
			checkMachine: machine.info,
			worktreesDir: options.worktreesDir,
			repair: async (attempt, failures, repairOptions) => {
				if (!worked) throw new Error("the task's attempts have not been worked yet");
				// In a copy of the attempt's worktree, readied as the arm's own copy was, so the first one stays as it is.
				const next = await repairArm(
					{
						drivers,
						prepare: (worktree, prepareSignal) => this.prepare(commands, worktree, prepareSignal),
						...(log ? { log } : {}),
					},
					{
						task: worked.task,
						profile: worked.profile,
						attempt,
						sendBack: repairSendBackText(failures),
						budgetUsd: repairOptions.budgetUsd,
						signal: repairOptions.signal ? AbortSignal.any([armSignal, repairOptions.signal]) : armSignal,
					},
				);
				// The copy goes with the arms' copies; what the one more try spent is the attempt's as soon as it is known.
				if (next.worktree !== attempt.worktree) spend.copies.push(next.worktree);
				const spent = Math.max(0, finite(next.costUsd) - finite(attempt.costUsd));
				spend.usd += spent;
				repairUsd += spent;
				return next;
			},
			...(options.real ? { real: options.real } : {}),
		};
		const parts = metaParts(context);
		const understood = await this.ask(() => parts.understand(task), control);
		if ("stopped" in understood) return understood.stopped;
		spend.usd += finite(understood.value.costUsd ?? 0);
		signal.throwIfAborted();
		// D-103: what Understand spent is the task's, so the router splits what is left; and where it found no checks that
		// run in a clean machine, the queue's own stand in, since the queue checks every attempt on its machine anyway.
		const budgeted: MetaTask = { ...task, budgetUsd: task.budgetUsd - finite(understood.value.costUsd ?? 0) };
		const profile = withQueueChecks(understood.value, request.gates);
		worked = { task: budgeted, profile };
		const routed = await this.ask(() => parts.route(budgeted, profile), control);
		if ("stopped" in routed) return routed.stopped;
		// A task that must be worked one attempt at a time (the Claude plan route) gets the router's first arm alone.
		const plan = options.singleArm?.(queueTask) ? oneAtATime(routed.value) : routed.value;
		signal.throwIfAborted();
		log?.(
			`${task.id} works ${plan.arms.length === 1 ? "1 attempt" : `${plan.arms.length} attempts at once`}: ${plan.arms.map((arm) => `${arm.id} ${describeArm(arm)}`).join("; ")} (${plan.reason})`,
		);
		request.onEvent?.({
			type: "meta.route",
			kind: profile.kind,
			difficulty: profile.difficulty,
			arms: plan.arms,
			reason: plan.reason,
			profile: profile.reason,
		});
		const attempts = await parts.runArms(budgeted, profile, plan, armSignal);
		spend.attempts = attempts;
		spend.usd += attempts.reduce((sum, attempt) => sum + finite(attempt.costUsd), 0);
		signal.throwIfAborted();
		const stopped = control.stopped() ?? queueStop(relay.results);
		if (stopped) return stopped;
		const pick = await parts.verify(budgeted, profile, attempts, signal);
		// The repair try is counted above as it was spent; the pick's cost holds it too, unless its attempt is handed over.
		spend.usd += Math.max(0, finite(pick.costUsd) - (pick.repairedAttempt ? 0 : repairUsd));
		signal.throwIfAborted();
		// The attempts as the verifier last checked them: the one repair try's result in place of the attempt it repaired,
		// when it stands; the copy that lost is removed now.
		const repairTry = pick.repairTry;
		const final = attempts.map((attempt) =>
			repairTry?.stands && repairTry.armId === attempt.arm.id ? repairTry.attempt : attempt,
		);
		if (repairTry) {
			const first = attempts.find((attempt) => attempt.arm.id === repairTry.armId)?.worktree;
			const [kept, lost] = repairTry.stands
				? [repairTry.attempt.worktree, first]
				: [first, repairTry.attempt.worktree];
			if (lost && lost !== kept) await removeArmWorktree(options.repo, lost);
		}
		await parts.record(budgeted, profile, final, pick).catch((error: unknown) => {
			log?.(`${task.id} could not record what its attempts did: ${messageOf(error)}`);
		});
		request.onEvent?.({
			type: "meta.pick",
			picked: pick.picked,
			repaired: pick.repaired,
			reason: pick.reason,
			attempts: final.map((attempt) => ({
				arm: attempt.arm.id,
				harness: attempt.arm.harness,
				ending: attempt.ending,
				costUsd: attempt.costUsd,
				durationMs: attempt.durationMs,
			})),
		});
		log?.(`${task.id} ${pick.picked ? `keeps ${pick.picked}` : "keeps no attempt"}: ${pick.reason}`);
		const picked = pick.picked
			? ((pick.repaired && pick.repairedAttempt?.arm.id === pick.picked ? pick.repairedAttempt : undefined) ??
				final.find((attempt) => attempt.arm.id === pick.picked))
			: undefined;
		if (picked) {
			await this.bring(picked, task, cwd, pick);
			const proof = proofForPullRequest(pick, final, options.switches);
			this.picks.set(queueTask.id, { pick, attempts: final.map(summaryOf), ...(proof ? { proof } : {}) });
			if (proof) {
				// D-102: a pull request the GitHub worker opens later from this verified attempt carries the proof too.
				await saveProof(options.queueDir, queueTask.id, request.attempt, proof).catch((error: unknown) => {
					log?.(`${task.id} could not keep its proof for a later pull request: ${messageOf(error)}`);
				});
			}
			const sessionFile = relay.results.get(picked.arm.id)?.sessionFile;
			return { ...(sessionFile ? { sessionFile } : {}), ...(proof ? { proof } : {}) };
		}
		this.picks.delete(queueTask.id);
		const blocked = final.find(
			(attempt) =>
				(attempt.ending === "finished" || attempt.ending === "stopped-at-budget") &&
				writesBlockedNote(attempt.diff),
		);
		if (blocked) {
			// D-38: the queue reads BLOCKED.md in the task's branch, and parks or retries the task as it always has.
			await this.bring(blocked, task, cwd);
			return { blocked: true };
		}
		const limit = [...relay.results.values()].find((result) => result.providerLimit)?.providerLimit;
		if (limit) {
			return { providerLimit: limit, error: `the model provider's usage limit: ${limit.message}` };
		}
		return { error: `no attempt was good enough to hand over: ${pick.reason}` };
	}

	/**
	 * A part asked before any arm starts (Understand, Route): its answer, or a person's cancel or pause that stopped it.
	 * Anything else it throws is the attempt's failure, as before.
	 */
	private async ask<T>(part: () => Promise<T>, control: ControlWatch): Promise<{ value: T } | { stopped: RunResult }> {
		try {
			const value = await part();
			const stopped = control.stopped();
			return stopped ? { stopped } : { value };
		} catch (error) {
			const stopped = control.stopped();
			if (stopped) return { stopped };
			throw error;
		}
	}

	/**
	 * The publisher, with how each picked change was chosen in its pull request: the verifier's proof when it gave one
	 * (the supervisor carries it as `PublishContext.proof`), else "How this change was chosen".
	 */
	publisher(inner: TaskPublisher): TaskPublisher {
		return {
			publish: (task, context) => {
				const picked = this.picks.get(task.id);
				if (!picked) return inner.publish(task, context);
				const proof = context.proof ?? picked.proof;
				return inner.publish(
					task,
					proof ? { ...context, proof } : { ...context, report: withPick(context.report, task, picked) },
				);
			},
		};
	}

	/** What the task's last meta attempt picked, when it picked one. */
	pickFor(taskId: string): PickResult | undefined {
		return this.picks.get(taskId)?.pick;
	}

	/**
	 * Applies an attempt's change to the task's worktree, whose files are the arms' base, and with it each reproducing
	 * test the verifier added to that change (D-99, amended 25 Oct 2026).
	 */
	private async bring(attempt: FinishedAttempt, task: MetaTask, cwd: string, pick?: PickResult): Promise<void> {
		const commit = await attemptCommit(attempt.worktree, task.baseCommit, `relay: ${attempt.arm.id}'s change`);
		await applyAttempt(cwd, task.baseCommit, commit);
		const root = resolve(cwd);
		for (const test of pick?.reproducingTests ?? []) {
			if (test.inChange !== "added") continue;
			for (const file of test.files) {
				const path = resolve(root, file.path);
				if (!path.startsWith(`${root}${sep}`)) continue;
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, file.content);
			}
		}
	}

	/**
	 * The queue's check machine as the verifier uses it (D-103): the run's own, or a clean checkout beside the queue's
	 * worktrees, given the person's environment for checks as the supervisor gives it to its own. Where the person chose
	 * their own runner, only one that runs each command on its own (ssh); otherwise a clean checkout here, and the pick
	 * says why (D-99, amended 25 Oct 2026). Made once for the run.
	 */
	private verifierMachine(): { runner: CheckRunner; info: CheckMachineInfo } {
		const { options } = this;
		const own = options.ownRunner;
		this.verifierChecks ??= verifierMachine({
			machine: this.withCheckEnv(options.checkRunner ?? this.localChecks()),
			local: () => this.withCheckEnv(this.localChecks()),
			...(own?.used ? { ownRunner: own.kind } : {}),
			// The queue's checks are in E2B in the person's own account only when no runner of theirs takes their place.
			billed: options.e2b && own === undefined,
		});
		return this.verifierChecks;
	}

	private localChecks(): CheckRunner {
		return new LocalCheckRunner({ repo: this.options.repo, worktreesDir: this.options.worktreesDir });
	}

	private withCheckEnv(machine: CheckRunner): CheckRunner {
		const env = this.options.commandEnv;
		if (!hasEntries(env)) return machine;
		return { check: (request) => machine.check({ ...request, env: { ...env, ...request.env } }) };
	}

	/** Readies an arm's worktree here as the supervisor readies a task's: `initialize`, then `maintenance`. */
	private async prepare(commands: QueueCommands, worktree: string, signal: AbortSignal): Promise<string | undefined> {
		const workDir = commands.workingDirectory ? join(worktree, commands.workingDirectory) : worktree;
		for (const stage of [commands.initialize, commands.maintenance]) {
			if (stage.length === 0) continue;
			const report = await runGates(stage, workDir, {
				timeoutMs: this.options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
				signal,
				...(hasEntries(this.options.commandEnv) ? { env: this.options.commandEnv } : {}),
			});
			if (!report.passed) {
				const failed = report.runs.at(-1);
				return failed
					? `\`${failed.command}\` ${failed.timedOut ? "timed out" : `exited ${failed.exitCode ?? "without a code"}`}`
					: "a command failed";
			}
		}
		return undefined;
	}

	/** The queue's own checks on one attempt's change, in a clean checkout of a commit of it, as the queue verifies. */
	private async queueChecks(
		request: RunRequest,
		commands: QueueCommands,
		task: MetaTask,
		attempt: FinishedAttempt,
		signal: AbortSignal | undefined,
	): Promise<VerifierCheck[]> {
		const { options } = this;
		const head = await attemptCommit(attempt.worktree, task.baseCommit, `relay: ${attempt.arm.id}'s change, checked`);
		// Never a GitHub Actions workflow for an attempt: it would push the attempt's commit to the task's branch, which
		// the person's runner setting allows for the task's own commit only (D-70).
		const runner =
			options.ownRunner?.used && options.ownRunner.kind === "github_actions"
				? new RunnerNotUsed(this.localChecks(), "github_actions", ACTIONS_NOTE)
				: (options.checkRunner ?? this.localChecks());
		const result = await runner.check({
			task: { ...request.task, id: `${request.task.id}.${attempt.arm.id}` },
			attempt: request.attempt,
			head,
			base: request.base ?? task.baseCommit,
			commands,
			timeoutMs: options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
			...(signal ? { signal } : {}),
			...(hasEntries(options.commandEnv) ? { env: options.commandEnv } : {}),
		});
		const ran = result.report.runs;
		if (result.failedStage) {
			const failed = ran.at(-1);
			return [
				{
					name: failed?.command ?? result.failedStage,
					kind: "project",
					passed: false,
					detail: `readying ${result.place} failed during ${result.failedStage}${failed ? `: ${tail(failed.output)}` : ""}`,
				},
			];
		}
		const where = result.fallback ? `${result.where} (${result.fallback})` : result.where;
		return ran.map((run) => ({
			name: run.command,
			kind: "project" as const,
			passed: run.exitCode === 0 && !run.timedOut,
			detail: `${run.timedOut ? "timed out" : `exit ${run.exitCode ?? "without a code"}`} in ${where}${run.exitCode === 0 ? "" : `: ${tail(run.output)}`}`,
		}));
	}

	/** Follows the control channel for the task's cancel and pause while its arms work. */
	private followControl(taskId: string, since: number, stop: () => void): ControlWatch {
		const follower = new ControlFollower(this.options.queueDir, since);
		let seen: ControlCommand | undefined;
		const look = () => {
			if (seen) return;
			try {
				seen = follower
					.take()
					.find(
						(command) => command.taskId === taskId && (command.action === "cancel" || command.action === "pause"),
					);
			} catch {
				return;
			}
			if (seen) stop();
		};
		const timer = setInterval(look, this.options.controlPollMs ?? CONTROL_POLL_MS);
		timer.unref?.();
		return {
			stopped: () => {
				look();
				if (seen?.action === "cancel") return { cancelled: seen.note ?? "" };
				if (seen?.action === "pause") return { paused: seen.reason ?? "" };
				return undefined;
			},
			close: () => clearInterval(timer),
		};
	}
}

/** What one attempt of a task spent, and the arms' attempts and repair copies to clean up after it. */
interface AttemptSpend {
	usd: number;
	attempts: FinishedAttempt[];
	/** The worktrees the one repair try worked in, beside the arms' own. */
	copies: string[];
}

interface ControlWatch {
	stopped(): RunResult | undefined;
	close(): void;
}

/** A person's cancel or pause a Relay arm read, which the queue acts on for the whole task. */
function queueStop(results: ReadonlyMap<string, RunResult>): RunResult | undefined {
	for (const result of results.values()) {
		if (result.cancelled !== undefined) return { cancelled: result.cancelled };
	}
	for (const result of results.values()) {
		if (result.paused !== undefined) return { paused: result.paused };
	}
	return undefined;
}

/**
 * The profile the arms and the verifier work with (D-103): Understand's, and where it found no checks that run in a
 * clean machine, the queue's own checks in their place, which the queue runs on its check machine for every attempt
 * anyway (a clean checkout here, or its E2B sandbox). Understand's kind and difficulty stand, and its reason says so.
 */
export function withQueueChecks(profile: TaskProfile, gates: readonly string[]): TaskProfile {
	if (profile.runnable.ok || gates.length === 0) return profile;
	return {
		...profile,
		runnable: { ok: true, checks: [...gates] },
		reason: `${profile.reason} The queue's own checks still run on every attempt, where the queue checks its tasks: ${gates.map((gate) => `\`${gate}\``).join(", ")}.`,
	};
}

/**
 * A plan cut to its first arm, which may spend what every arm could, for a task that is worked one attempt at a time
 * (D-103): the Claude plan route's tasks run one at a time, and so do their attempts.
 */
export function oneAtATime(plan: RoutePlan): RoutePlan {
	const [first, ...rest] = plan.arms;
	if (!first || rest.length === 0) return plan;
	return {
		...plan,
		arms: [{ ...first, budgetUsd: plan.arms.reduce((sum, arm) => sum + arm.budgetUsd, 0) }],
		reason: `${plan.reason} This task's model works one attempt at a time, so only the first is started, with what ${rest.length === 1 ? "both" : "all of them"} could spend.`,
	};
}

/** The queue's difficulty for a task, from the size its profile gives it. */
export function difficultyOf(task: Task): TaskDifficulty | undefined {
	switch (task.profile?.size) {
		case "S":
			return "easy";
		case "M":
			return "medium";
		case "L":
			return "hard";
		default:
			return undefined;
	}
}

function summaryOf(attempt: FinishedAttempt): MetaPick["attempts"][number] {
	return {
		arm: attempt.arm,
		ending: attempt.ending,
		costUsd: attempt.costUsd,
		durationMs: attempt.durationMs,
		...(attempt.error ? { error: attempt.error } : {}),
	};
}

/** The task's report, then how its change was chosen: the verifier's reason, and each attempt in a line. */
export function withPick(report: string | undefined, task: Pick<Task, "title">, picked: MetaPick): string {
	const lines = [
		(report ?? `# ${task.title}\n`).trimEnd(),
		"",
		"## How this change was chosen",
		"",
		picked.pick.reason.endsWith(".") ? picked.pick.reason : `${picked.pick.reason}.`,
		"",
		...picked.attempts.map((attempt) => {
			const minutes = Math.max(1, Math.round(attempt.durationMs / 60_000));
			const how =
				attempt.ending === "finished"
					? "finished"
					: attempt.ending === "stopped-at-budget"
						? "stopped at its budget"
						: attempt.ending === "timed-out"
							? "was stopped with the task"
							: `failed: ${attempt.error ?? "it gave no reason"}`;
			const mark = attempt.arm.id === picked.pick.picked ? " (kept)" : "";
			return `- ${attempt.arm.id}${mark}: ${describeArm(attempt.arm)}; ${how}; $${attempt.costUsd.toFixed(2)}, ${minutes} min`;
		}),
		"",
	];
	return lines.join("\n");
}

/** What the queue command runs with: the plain runner and publisher, or the meta-harness's while its switch is on. */
export function queueRunnerFor(input: {
	enabled: boolean;
	runner: TaskRunner;
	publisher?: TaskPublisher;
	meta: () => Omit<MetaTaskRunnerOptions, "fallback">;
}): { runner: TaskRunner; publisher?: TaskPublisher; meta?: MetaTaskRunner } {
	if (!input.enabled) {
		return { runner: input.runner, ...(input.publisher ? { publisher: input.publisher } : {}) };
	}
	const meta = new MetaTaskRunner({ ...input.meta(), fallback: input.runner });
	return { runner: meta, meta, ...(input.publisher ? { publisher: meta.publisher(input.publisher) } : {}) };
}

function hasEntries(env: Record<string, string> | undefined): env is Record<string, string> {
	return env !== undefined && Object.keys(env).length > 0;
}

function finite(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

function tail(text: string): string {
	const trimmed = text.trim();
	return trimmed.length > MAX_CHECK_DETAIL_CHARS ? `…${trimmed.slice(-MAX_CHECK_DETAIL_CHARS)}` : trimmed;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
