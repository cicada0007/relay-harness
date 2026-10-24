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
 * AMENDED 25 Oct 2026 (D-98, D-103):
 * - **Resume.** When the run stops in the middle of a task (the daemon or `relay queue run` stopped) or a person pauses
 *   it, the arms that finished are kept with what they left, and so are Understand's and the router's answers for the
 *   attempt (`arms/resume.ts`); the next run of the same attempt, from the same base commit, uses them and starts only
 *   the arms that had not finished. Once the attempt is done (picked or not), or the task is cancelled, its arms'
 *   copies are removed, and at the start of each run so are those of tasks that are no longer waiting or working.
 * - **Steer and budget for every arm.** Relay's arms read the control channel themselves; for Claude Code and Codex
 *   this runner hands a person's messages and budget changes to the arm runner (`arms/control.ts`).
 * - **Each arm on the report.** The `meta.pick` event carries a row for every arm (`arms/table.ts`), which the
 *   supervisor's report shows as a table; the proof shows the same rows, so a pull request with a proof leaves the
 *   report's table out.
 * - **A cancel or pause is recorded** for the router, each arm it stopped ending `cancelled` or `paused`, which the
 *   router counts neither as a win nor as a loss (D-101).
 */

import { join } from "node:path";
import {
	type CheckRunner,
	type ControlCommand,
	ControlFollower,
	hasAttemptsTable,
	LocalCheckRunner,
	type QueueCommands,
	QueueStore,
	type RunRequest,
	type RunResult,
	runGates,
	type Task,
	type TaskEvent,
	type TaskPublisher,
	type TaskRunner,
	withoutAttemptsTable,
} from "@relay/supervisor";
import { taskText } from "../queue/task-text.js";
import type { FetchLike } from "../sandbox/envd.js";
import { type CliArmOptions, cliArmDriver, type OpenArmSandbox } from "./arms/cli-arm.js";
import { ArmSteering } from "./arms/control.js";
import { CLAUDE_CODE, type CliHarness, CODEX } from "./arms/harnesses.js";
import { RelayArmDriver } from "./arms/relay-arm.js";
import { ArmResumeStore, removeTaskArms, tasksWithArms } from "./arms/resume.js";
import { type ArmDriver, armTaskDir, createRunArms, describeArm, repairArm } from "./arms/run-arms.js";
import { armRows, armTable, endingText } from "./arms/table.js";
import { applyAttempt, armBaseCommit, attemptCommit, removeArmWorktree } from "./arms/worktrees.js";
import { type MetaContext, metaParts, type RealMetaParts, writesBlockedNote } from "./parts.js";
import type {
	ArmEnding,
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
import { proofForPullRequest, repairSendBackText } from "./verify/index.js";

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
	attempts: Array<Pick<FinishedAttempt, "arm" | "ending" | "costUsd" | "durationMs" | "error" | "sandboxUsd">>;
	/** The verifier's proof, when it gave one: the pull request carries it, and "How this change was chosen" is left out. */
	proof?: string;
}

/** Tasks whose arms are kept for a later run: those still waiting or being worked. */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "running"]);

export class MetaTaskRunner implements TaskRunner {
	private readonly picks = new Map<string, MetaPick>();
	private swept = false;

	constructor(private readonly options: MetaTaskRunnerOptions) {}

	async run(request: RunRequest): Promise<RunResult> {
		if (request.gates.length === 0) {
			return this.options.fallback.run(request);
		}
		await this.sweep();
		const since = Date.now();
		const stopArms = new AbortController();
		const steering = new ArmSteering();
		const control = this.followControl(request.task.id, since, () => stopArms.abort(), steering);
		const resume = new ArmResumeStore(this.armsDir, request.attempt);
		const spend: AttemptSpend = { usd: 0, attempts: [], keep: false };
		try {
			return await this.work(
				request,
				since,
				AbortSignal.any([request.signal, stopArms.signal]),
				control,
				spend,
				steering,
				resume,
			);
		} finally {
			control.close();
			request.onCost?.(spend.usd);
			const keep = request.signal.aborted || spend.keep;
			if (keep) {
				await resume.markCounted(
					request.task.id,
					spend.attempts.map((attempt) => attempt.arm.id),
				);
			}
			await this.cleanUp(request.task.id, spend, keep, resume);
		}
	}

	/**
	 * After a task's attempt: every arm's copy removed, or, when the run stopped in the middle of it or a person paused
	 * it, only the copies of arms that had not finished, so the next run of the attempt goes on with the others.
	 */
	private async cleanUp(taskId: string, spend: AttemptSpend, keep: boolean, resume: ArmResumeStore): Promise<void> {
		if (!keep) {
			await removeTaskArms(this.options.repo, this.armsDir, taskId);
			return;
		}
		for (const attempt of spend.attempts) {
			if (!resume.kept(taskId, attempt.arm.id)) await removeArmWorktree(this.options.repo, attempt.worktree);
		}
	}

	/**
	 * Once a run: the arms' copies of tasks that are no longer waiting or being worked (verified, set aside or taken off
	 * the queue while no run was working them), which no run will go on with. Never fails the task.
	 */
	private async sweep(): Promise<void> {
		if (this.swept) return;
		this.swept = true;
		try {
			const queue = await new QueueStore(this.options.queueDir).read();
			const live = new Set(
				queue.tasks.filter((task) => LIVE_STATUSES.has(task.status)).map((task) => armTaskDir("", task.id)),
			);
			for (const name of await tasksWithArms(this.armsDir)) {
				if (!live.has(armTaskDir("", name))) await removeTaskArms(this.options.repo, this.armsDir, name);
			}
		} catch {
			// A queue that cannot be read now is read by the next run; nothing is removed meanwhile.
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
		steering: ArmSteering,
		resume: ArmResumeStore,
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
		const onEvent = (event: TaskEvent) => request.onEvent?.(event);
		const runArms = createRunArms({
			dir: this.armsDir,
			drivers,
			prepare: (worktree, prepareSignal) => this.prepare(commands, worktree, prepareSignal),
			...(log ? { log } : {}),
			steering,
			resume,
			onEvent,
		});
		// The profile and the budget the arms were given, for the one repair try, which the verifier asks for later.
		let worked: { task: MetaTask; profile: TaskProfile } | undefined;
		const repaired = new Map<string, FinishedAttempt>();
		const context: MetaContext = {
			checks: [...request.gates],
			...(difficultyOf(queueTask) ? { difficulty: difficultyOf(queueTask) } : {}),
			...(options.singleArm?.(queueTask)
				? { attempts: 1, oneAtATime: true }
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
			checkRunner: this.checkMachine(),
			worktreesDir: options.worktreesDir,
			repair: async (attempt, failures, repairOptions) => {
				if (!worked) throw new Error("the task's attempts have not been worked yet");
				// The arm works again in its copy, so what was kept of it is no longer what it left.
				await resume.forget(worked.task, attempt.arm.id);
				const next = await repairArm(
					{ drivers, ...(log ? { log } : {}), onEvent },
					{
						task: worked.task,
						profile: worked.profile,
						attempt,
						sendBack: repairSendBackText(failures),
						budgetUsd: repairOptions.budgetUsd,
						signal: repairOptions.signal ? AbortSignal.any([armSignal, repairOptions.signal]) : armSignal,
					},
				);
				// What the one more try spent is the arm's, and the attempt's spend as soon as it is known.
				spend.usd += Math.max(0, finite(next.costUsd) - finite(attempt.costUsd));
				repaired.set(attempt.arm.id, next);
				if (!armSignal.aborted && (next.ending === "finished" || next.ending === "stopped-at-budget")) {
					const sessionFile = relay.results.get(next.arm.id)?.sessionFile;
					await resume
						.save(worked.task, { attempt: next, ...(sessionFile ? { sessionFile } : {}) })
						.catch(() => undefined);
				}
				return next;
			},
			...(options.real ? { real: options.real } : {}),
		};
		const parts = metaParts(context);
		// D-98's amendment: an attempt an earlier run started on the same commit goes on with what Understand and the
		// router said then, so its finished arms are the same arms; otherwise anything it left is cleared.
		const earlier = await resume.loadPlan(task);
		let budgeted: MetaTask;
		let profile: TaskProfile;
		let plan: RoutePlan;
		if (earlier) {
			budgeted = { ...task, budgetUsd: earlier.budgetUsd };
			profile = earlier.profile;
			plan = earlier.plan;
			log?.(`${task.id} goes on with the attempts an earlier run of it started from the same commit`);
		} else {
			await removeTaskArms(options.repo, this.armsDir, task.id);
			const understood = await this.ask(() => parts.understand(task), control);
			if ("stopped" in understood) return understood.stopped;
			spend.usd += finite(understood.value.costUsd ?? 0);
			signal.throwIfAborted();
			// D-103: what Understand spent is the task's, so the router splits what is left; and where it found no checks
			// that run in a clean machine, the queue's own stand in, since the queue checks every attempt on its machine.
			budgeted = { ...task, budgetUsd: task.budgetUsd - finite(understood.value.costUsd ?? 0) };
			profile = withQueueChecks(understood.value, request.gates);
			const routed = await this.ask(() => parts.route(budgeted, profile), control);
			if ("stopped" in routed) return routed.stopped;
			// A task that must be worked one attempt at a time (the Claude plan route) gets the router's first arm alone.
			plan = options.singleArm?.(queueTask) ? oneAtATime(routed.value) : routed.value;
			signal.throwIfAborted();
			await resume.savePlan(task, { profile, plan, budgetUsd: budgeted.budgetUsd }).catch((error: unknown) => {
				log?.(`${task.id} could not keep its attempts' plan for a later run: ${messageOf(error)}`);
			});
		}
		worked = { task: budgeted, profile };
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
			...(earlier ? { resumed: true } : {}),
		});
		const attempts = await parts.runArms(budgeted, profile, plan, armSignal);
		spend.attempts = attempts;
		// An arm an earlier run finished was counted in that run's spend, unless that run was killed before it could say.
		spend.usd += attempts
			.filter((attempt) => !resume.counted.has(attempt.arm.id))
			.reduce((sum, attempt) => sum + finite(attempt.costUsd), 0);
		signal.throwIfAborted();
		const stopped = control.stopped() ?? queueStop(relay.results);
		if (stopped) {
			// D-98's amendment: a pause keeps the finished arms for the run that resumes the task; a cancel drops them.
			// Either way what the arms did is written down, each arm it stopped ending so, for the router.
			const how: ArmEnding = stopped.cancelled !== undefined ? "cancelled" : "paused";
			spend.keep = how === "paused";
			const ended = attempts.map((attempt) => stoppedBy(attempt, how));
			await parts
				.record(budgeted, profile, ended, {
					picked: null,
					checks: {},
					repaired: false,
					reason: `a person ${how} the task before its attempts were checked`,
					costUsd: 0,
				})
				.catch((error: unknown) => {
					log?.(`${task.id} could not record what its attempts did: ${messageOf(error)}`);
				});
			return stopped;
		}
		const pick = await parts.verify(budgeted, profile, attempts, signal);
		spend.usd += finite(pick.costUsd);
		signal.throwIfAborted();
		// The attempts as the verifier last checked them: the one repair try's result in place of the attempt it repaired.
		const final = attempts.map((attempt) => repaired.get(attempt.arm.id) ?? attempt);
		await parts.record(budgeted, profile, final, pick).catch((error: unknown) => {
			log?.(`${task.id} could not record what its attempts did: ${messageOf(error)}`);
		});
		// D-98's amendment: a row for every arm, in words, which the task's report shows as a table (`arms/table.ts`).
		request.onEvent?.({
			type: "meta.pick",
			picked: pick.picked,
			repaired: pick.repaired,
			reason: pick.reason,
			attempts: armRows(shownAttempts(final, pick), pick.picked),
		});
		log?.(`${task.id} ${pick.picked ? `keeps ${pick.picked}` : "keeps no attempt"}: ${pick.reason}`);
		const picked = pick.picked
			? ((pick.repaired && pick.repairedAttempt?.arm.id === pick.picked ? pick.repairedAttempt : undefined) ??
				final.find((attempt) => attempt.arm.id === pick.picked))
			: undefined;
		if (picked) {
			await this.bring(picked, task, cwd);
			const proof = proofForPullRequest(pick, final, options.switches);
			this.picks.set(queueTask.id, { pick, attempts: final.map(summaryOf), ...(proof ? { proof } : {}) });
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
	 * (the supervisor carries it as `PublishContext.proof`), else "How this change was chosen". The proof has every
	 * arm's row, so with it the report's table of the attempts is left out of the pull request: it is said once.
	 */
	publisher(inner: TaskPublisher): TaskPublisher {
		return {
			publish: (task, context) => {
				const picked = this.picks.get(task.id);
				if (!picked) return inner.publish(task, context);
				const proof = context.proof ?? picked.proof;
				if (proof) {
					return inner.publish(task, {
						...context,
						...(context.report === undefined ? {} : { report: withoutAttemptsTable(context.report) }),
						proof,
					});
				}
				return inner.publish(task, { ...context, report: withPick(context.report, task, picked) });
			},
		};
	}

	/** What the task's last meta attempt picked, when it picked one. */
	pickFor(taskId: string): PickResult | undefined {
		return this.picks.get(taskId)?.pick;
	}

	/** Applies an attempt's change to the task's worktree, whose files are the arms' base. */
	private async bring(attempt: FinishedAttempt, task: MetaTask, cwd: string): Promise<void> {
		const commit = await attemptCommit(attempt.worktree, task.baseCommit, `relay: ${attempt.arm.id}'s change`);
		await applyAttempt(cwd, task.baseCommit, commit);
	}

	/**
	 * The queue's check machine as the verifier uses it (D-103): the run's own, or a clean checkout beside the queue's
	 * worktrees, given the person's environment for checks as the supervisor gives it to its own.
	 */
	private checkMachine(): CheckRunner {
		const { options } = this;
		const machine =
			options.checkRunner ?? new LocalCheckRunner({ repo: options.repo, worktreesDir: options.worktreesDir });
		const env = options.commandEnv;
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
		const runner =
			options.checkRunner ?? new LocalCheckRunner({ repo: options.repo, worktreesDir: options.worktreesDir });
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
		return ran.map((run) => ({
			name: run.command,
			kind: "project" as const,
			passed: run.exitCode === 0 && !run.timedOut,
			detail: `${run.timedOut ? "timed out" : `exit ${run.exitCode ?? "without a code"}`} in ${result.where}${run.exitCode === 0 ? "" : `: ${tail(run.output)}`}`,
		}));
	}

	/**
	 * Follows the control channel for the task while its arms work: a cancel or pause stops every arm, and a person's
	 * message or budget goes to `steering`, for the arms that do not read the channel themselves (D-98's amendment).
	 */
	private followControl(taskId: string, since: number, stop: () => void, steering: ArmSteering): ControlWatch {
		const follower = new ControlFollower(this.options.queueDir, since);
		let seen: ControlCommand | undefined;
		const look = () => {
			if (seen) return;
			let commands: ControlCommand[];
			try {
				commands = follower.take().filter((command) => command.taskId === taskId);
			} catch {
				return;
			}
			for (const command of commands) {
				if (command.action === "message") steering.message(command.text);
				else if (command.action === "budget" && command.usd !== undefined) steering.budget(command.usd);
			}
			seen = commands.find((command) => command.action === "cancel" || command.action === "pause");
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

/** What one attempt of a task spent, and the arms' attempts to clean up after it. */
interface AttemptSpend {
	usd: number;
	attempts: FinishedAttempt[];
	/** A person paused the task: the finished arms are kept for the run that resumes it. */
	keep: boolean;
}

/**
 * An attempt as the router records it when a person cancelled or paused the task before its attempts were checked: it
 * ends `cancelled` or `paused`, whatever it did first, since its run was never judged; one that had already finished
 * says so. The router leaves such a run out, so it neither wins nor loses (D-101).
 */
export function stoppedBy(attempt: FinishedAttempt, how: "cancelled" | "paused"): FinishedAttempt {
	const before =
		attempt.ending === "timed-out" || attempt.ending === "cancelled" || attempt.ending === "paused"
			? "before this arm finished"
			: `before it was checked (it had ${endingText(attempt.ending, attempt.error)})`;
	return { ...attempt, ending: how, error: `a person ${how} the task ${before}` };
}

/** The attempts as the verifier last checked them, the repaired one in place of the first. */
function shownAttempts(attempts: readonly FinishedAttempt[], pick: PickResult): FinishedAttempt[] {
	return attempts.map((attempt) =>
		pick.repaired && pick.repairedAttempt && attempt.arm.id === pick.picked ? pick.repairedAttempt : attempt,
	);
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
		...(attempt.sandboxUsd ? { sandboxUsd: attempt.sandboxUsd } : {}),
	};
}

/**
 * The task's report, then how its change was chosen: the verifier's reason. The report's table has every attempt
 * (D-98's amendment); a report without one (it could not be written) gets the table here.
 */
export function withPick(report: string | undefined, task: Pick<Task, "title">, picked: MetaPick): string {
	const text = (report ?? `# ${task.title}\n`).trimEnd();
	const lines = [
		text,
		"",
		"## How this change was chosen",
		"",
		picked.pick.reason.endsWith(".") ? picked.pick.reason : `${picked.pick.reason}.`,
		"",
	];
	if (!hasAttemptsTable(text)) {
		lines.push(...armTable(armRows(picked.attempts as FinishedAttempt[], picked.pick.picked)), "");
	}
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
