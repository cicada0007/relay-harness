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
 *
 * AMENDED 25 Oct 2026 (D-99, D-103):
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
 *
 * AMENDED IN ROUND 3, 25 Oct 2026 (D-98, D-103):
 * - **Every arm and every check starts from the same runnable snapshot** (`arms/start.ts`). Once the profile is known,
 *   its snapshot is checked to be current for the attempt's base commit; then an arm in E2B starts its sandbox from it,
 *   the verifier's E2B checks start from it, and an arm's copy here is set up with its setup commands instead of the
 *   blueprint's `initialize` and `maintenance`. Otherwise, or with no snapshot, the arms start as before, and the run's
 *   log says why.
 * - **An arm still working when another attempt is proven is stopped.** Each attempt is checked as soon as its arm ends
 *   (`Verify.start`: its tests, project checks and requirements), and once one is proven (no failed project check or
 *   reproducing test, every requirement met) the arms still working stop, end `superseded` for the router, and the
 *   pick goes on with what finished. While arms work, what they may yet spend (their budgets, and an hour of E2B for one
 *   in E2B) is held back from what the checks may spend, and every early check's cost is the attempt's, picked or not.
 * - **Nothing proven after the repair try: an honest stop, work kept** (`arms/kept.ts`). The closest attempt's change is
 *   kept as a patch beside the queue and on the local branch `relay/<task>/best-attempt`, never pushed; the other
 *   copies are removed as before; and one plain sentence on the report says what was tried, why none was handed over,
 *   and where the work is.
 * - **Limits across tasks** (`limits.ts`): every E2B machine takes a slot of the machine's pool (`E2BTasks`'s `slots`,
 *   made by `relay queue run` while the meta-harness is on) and every model call of an arm in E2B one of its
 *   provider's pool (`callSlots`); one that finds none free waits, and the log says so.
 *
 * AMENDED 29 Oct 2026 (D-98, D-103), after a real end-to-end run:
 * - **The attempt's turns are the picked arm's** (`FinishedAttempt.turns`), so the task's report counts them; with
 *   none picked, every arm's together.
 * - **A lockfile an install made stays out of the change** (`bring`): one git does not track in the task's worktree, or
 *   that the attempt added, matching the verifier's lockfile rule, unless the task asked for dependency changes.
 *
 * AMENDED 30 Oct 2026 (D-107, the founder's decision 4):
 * - **Plans, not dollars.** With the plan meter given (`MetaTaskRunnerOptions.plan`), a Claude Code or Codex arm on the
 *   person's plan runs on a share of it (`core/plan-usage/plan-arm.ts`), and every arm of the task on the same plan
 *   shares one 25% of the 5-hour window. With an API key, nothing changes.
 * - **Waiting for a reset.** An arm its plan refused waits for the reset with its work checkpointed; the run's log says
 *   `meta.waiting` and `meta.resumed`, the task's note in `<queue>/meta/waiting/` says which arms wait and until when,
 *   and once every arm still working waits, `task.waiting` says the task waits. Another attempt proven meanwhile stops
 *   the wait, as it stops any arm.
 * - **Kept awake.** While a task works or waits, the machine is kept awake (`keepAwake`), and let go when it ends.
 *
 * AMENDED 30 Oct 2026 (E7, D-108): **parked questions.** Each attempt has a question desk (`arms/question-desk.ts`):
 * an arm that asks the person (its `QUESTION.md`, a permission Claude Code was refused, an approval Codex asked for)
 * parks its question on the task (`Task.question`, `task.question` in the logs, the person told once) while the other
 * arms keep going; `relay answer` gives it back and the arm goes on; another attempt proven first closes it. Arms are
 * told the person's rules from the repository's `.relay/config.toml`.
 * AMENDED 30 Oct 2026 (D-98, the redesign's E6, honest stop v2):
 * - **Main is red: stop before any arm.** When the snapshot's baseline (`Runnable.baseline`) has tests failing on main
 *   that the blueprint does not allow (`allowed_failures`), the attempt ends before any arm starts, with a structured
 *   stop on the repository's side (`stop.ts` `redMainStop`) and `stopNow`, so the queue parks it at once: no plan
 *   usage is spent, and another try would meet the same main.
 * - **A structured stop, every branch kept.** With nothing handed over, every attempt with work is kept on its own local
 *   branch `relay/<task>-<agent>` (`keepArmBranches`) besides the closest one's best-attempt branch and patch, and the
 *   attempt's `RunResult.stop` says the cause, whose side it is on (Relay's snapshot, the agents, the provider, the
 *   repository), the one command that gets it going (`relay snapshot --add webkit && relay retry 214`) and every
 *   branch (`stopOfPick`). The supervisor keeps it on the task when it parks it, and writes it on the task's log.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import {
	BLOCKED_NOTE,
	type CheckRunner,
	type ControlCommand,
	ControlFollower,
	DECIDER_BLOCKED_NOTE_OPENING,
	failingTestNames,
	gatePassed,
	hasAttemptsTable,
	LocalCheckRunner,
	type QueueCommands,
	QueueStore,
	type RunnerKind,
	RunnerNotUsed,
	type RunRequest,
	type RunResult,
	runEnding,
	runGates,
	type Task,
	type TaskEvent,
	type TaskPublisher,
	type TaskRunner,
	withoutAttemptsTable,
} from "@relay/supervisor";
import type { Slots } from "../../utils/slot-pool.js";
import { getNotifyHub } from "../notify/index.js";
import type { KeepAwake } from "../plan-usage/keep-awake.js";
import type { PlanArmOptions } from "../plan-usage/plan-arm.js";
import { TaskWaiting } from "../plan-usage/waiting.js";
import { taskText } from "../queue/task-text.js";
import { sandboxUsd } from "../sandbox/e2b-pricing.js";
import type { FetchLike } from "../sandbox/envd.js";
import { verdictFields } from "./arms/activity.js";
import { type CliArmOptions, cliArmDriver, type OpenArmSandbox } from "./arms/cli-arm.js";
import { ArmSteering } from "./arms/control.js";
import { type DeclaredHarness, declaredArmDrivers } from "./arms/declared.js";
import { CLAUDE_CODE, type CliHarness, CODEX } from "./arms/harnesses.js";
import { keepArmBranches, keepBestAttempt } from "./arms/kept.js";
import type { ArmPortPool } from "./arms/ports.js";
import type { PricedProvider } from "./arms/pricing.js";
import { QuestionDesk, type QuestionNotify } from "./arms/question-desk.js";
import { readNeverRules } from "./arms/questions.js";
import { RelayArmDriver } from "./arms/relay-arm.js";
import { ArmResumeStore, removeTaskArms, tasksWithArms } from "./arms/resume.js";
import { type ArmDriver, type ArmWatch, armTaskDir, createRunArms, describeArm, repairArm } from "./arms/run-arms.js";
import { type ArmStart, armStartFor, armStartLine } from "./arms/start.js";
import { armRows, armTable, endingText } from "./arms/table.js";
import {
	addedPaths,
	applyAttempt,
	armBaseCommit,
	attemptCommit,
	removeArmWorktree,
	untrackedPaths,
} from "./arms/worktrees.js";
import { hasEntries, withCommandEnv } from "./check-env.js";
import { lessonsForArms } from "./lessons/arms.js";
import { type MetaContext, metaParts, type RealMetaParts, writesBlockedNote } from "./parts.js";
import { redMainStop, stopOfPick, taskWord } from "./stop.js";
import type {
	ArmEnding,
	ArmSpec,
	EarlyVerdict,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	RoutePlan,
	TaskDifficulty,
	TaskProfile,
	VerifierCheck,
	VerifySession,
} from "./types.js";
import { readUnderstanding } from "./understand/understanding.js";
import { startCommitOf } from "./verify/git.js";
import {
	ACTIONS_NOTE,
	type CheckMachineInfo,
	clearProof,
	proofForPullRequest,
	provenWords,
	repairSendBackText,
	requirementsProofOf,
	saveProof,
	verifierMachine,
} from "./verify/index.js";
import { isLockfilePath } from "./verify/pick.js";

const DEFAULT_GATE_TIMEOUT_MS = 20 * 60_000;
/** How often a running task looks for a person's cancel or pause, while its arms work. */
const CONTROL_POLL_MS = 2_000;
const MAX_CHECK_DETAIL_CHARS = 600;
/**
 * How long an arm in E2B is held to have its sandbox, for what checks made while it works may not spend: E2B's Hobby
 * plan ends a sandbox after an hour (D-89).
 */
const E2B_ARM_HELD_SECONDS = 60 * 60;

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
	 * the arm asks and the run has it, its sandbox from the repository's runnable snapshot when `start` names a current
	 * one (round 3). Undefined when it cannot run where the arm asks.
	 */
	relayRunner: (arm: ArmSpec, since: number, start?: { snapshotId?: string }) => TaskRunner | undefined;
	/**
	 * Added 30 Oct 2026 (the audit's fixes). The model Relay's own worker runs a "default" arm on (`provider/id`, the
	 * queue's default model), so the arm's row names it from its start rather than "default".
	 */
	relayModel?: string;
	/** Added 1 Nov 2026 (decision 20). The model the person set for each official agent with /model. */
	agentModels?: { claude?: string; codex?: string };
	/**
	 * Added in round 3 (D-98): the queue's E2B check machine, each check's sandbox from the repository's runnable
	 * snapshot. Given only when the queue's checks run in the person's E2B account and no runner of theirs takes its place.
	 */
	snapshotChecks?: (snapshotId: string) => CheckRunner;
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
	/**
	 * Added 17 Nov 2026 (D-116). `meta.race`: a hard task's attempts are worked at once, as the router's table plans
	 * them. Off (the default), every task starts one attempt, and the next one in its plan only after the one before it
	 * failed Relay's own checks.
	 */
	race?: boolean;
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
	/** Added 30 Oct 2026 (E8). More names the person allowed in an arm's clean environment (`meta.armEnv`). */
	armEnv?: readonly string[];
	/** Added 30 Oct 2026 (E8). The person let Codex arms here reach the network (`meta.armNetwork`). */
	armNetwork?: boolean;
	/** Added 30 Oct 2026 (E8). Where each arm here takes its own block of ports: every Relay process's on this machine. */
	ports?: ArmPortPool;
	/** Added 25 Oct 2026 (round 3, D-98). The harnesses the person declared: each arm of one is worked by its driver. */
	harnesses?: readonly DeclaredHarness[];
	/** How the model proxy of arms in E2B reaches the providers. Tests replace it. */
	fetch?: FetchLike;
	/** Tests replace the harnesses' E2B install. */
	install?: NonNullable<CliArmOptions["e2b"]>["install"];
	/** Tests replace the Python the model proxy runs on in the sandbox. */
	proxyPython?: string;
	/**
	 * Added in round 3 (D-98): each provider's pool of model calls at once, which the arms in E2B take slots of through
	 * the model proxy, for every task on this machine (`limits.ts`).
	 */
	callSlots?: (provider: PricedProvider) => Slots | undefined;
	/** How often a task looks for a person's cancel or pause while its arms work. Tests shorten it. */
	controlPollMs?: number;
	/** The run's real parts, each while its switch is on (D-103, `wire.ts`). Without it, every part is its stand-in. */
	real?: RealMetaParts;
	/** The environment the switches read for the proof on the pull request. Default: this process's. */
	switches?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	/**
	 * Added 30 Oct 2026 (D-107). The plan meter and the tasks' shares: Claude Code and Codex arms on the person's plan
	 * run on it. Without it, every arm runs on dollars.
	 */
	plan?: Omit<PlanArmOptions, "onWait">;
	/** Added 30 Oct 2026 (D-107). Held while a task works or waits, so the machine does not sleep. */
	keepAwake?: Pick<KeepAwake, "acquire">;
	/**
	 * Added 30 Oct 2026 (E7, D-108). How an arm's parked question waits: how often answers are looked for, how long it
	 * waits once shown, and who tells the person (default: the chat's notification hub, when this process has one;
	 * `false` for nobody).
	 */
	questions?: { pollMs?: number; waitMs?: number; notify?: QuestionNotify | false };
}

/** What a task's last meta attempt picked, for its pull request. */
interface MetaPick {
	pick: PickResult;
	attempts: Array<
		Pick<FinishedAttempt, "arm" | "ending" | "costUsd" | "durationMs" | "error" | "sandboxUsd" | "model" | "turns">
	>;
	/** The verifier's proof, when it gave one: the pull request carries it, and "How this change was chosen" is left out. */
	proof?: string;
}

/** Tasks whose arms are kept for a later run: those still waiting or being worked. */
const LIVE_STATUSES: ReadonlySet<string> = new Set(["queued", "running"]);

export class MetaTaskRunner implements TaskRunner {
	private readonly picks = new Map<string, MetaPick>();
	private swept = false;
	/**
	 * The verifier's check machines, made once for the run (one for each snapshot checks start from), so each check's
	 * estimate follows the machine's last one.
	 */
	private readonly verifierChecks = new Map<string, { runner: CheckRunner; info: CheckMachineInfo }>();

	constructor(private readonly options: MetaTaskRunnerOptions) {}

	async run(request: RunRequest): Promise<RunResult> {
		// A proof kept from an earlier attempt of the task is not this attempt's.
		await clearProof(this.options.queueDir, request.task.id).catch(() => undefined);
		if (request.gates.length === 0) {
			return this.options.fallback.run(request);
		}
		await this.sweep();
		const since = Date.now();
		const stopArms = new AbortController();
		const steering = new ArmSteering();
		const control = this.followControl(request.task.id, since, () => stopArms.abort(), steering);
		const resume = new ArmResumeStore(this.armsDir, request.attempt);
		// D-107: the machine stays awake while the task works, or waits for its plan to reset.
		const awake = this.options.keepAwake?.acquire();
		const waiting: { task?: TaskWaiting } = {};
		const spend: AttemptSpend = {
			usd: 0,
			attempts: [],
			keep: false,
			copies: [],
			repairUsd: 0,
			verifierCounted: false,
		};
		try {
			return await this.work(
				request,
				since,
				AbortSignal.any([request.signal, stopArms.signal]),
				control,
				spend,
				steering,
				resume,
				waiting,
			);
		} finally {
			control.close();
			awake?.();
			await waiting.task?.clear();
			this.options.plan?.shares.release(request.task.id);
			// Round 3: what checks made while the arms worked spent is the attempt's, also when no pick followed (a stop).
			if (spend.session && !spend.verifierCounted) {
				spend.usd += Math.max(0, finite(spend.session.spentUsd) - spend.repairUsd);
			}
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
		// The copies the one repair try worked in are never kept: a later run goes on with the arm as it first finished.
		for (const copy of spend.copies) await removeArmWorktree(this.options.repo, copy);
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

	/**
	 * Where the run started, for test integrity (D-113): the commit the task's stack grew from off the queue's base
	 * branch. Undefined for a task that starts from the base itself, and when the queue or git cannot say.
	 */
	private async startCommit(cwd: string, baseCommit: string, signal: AbortSignal): Promise<string | undefined> {
		try {
			const { baseBranch } = await new QueueStore(this.options.queueDir).read();
			return baseBranch ? await startCommitOf(cwd, baseBranch, baseCommit, signal) : undefined;
		} catch {
			signal.throwIfAborted();
			return undefined;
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
		waiting: { task?: TaskWaiting } = {},
	): Promise<RunResult> {
		const { options } = this;
		const { task: queueTask, cwd, signal } = request;
		const log = options.log;
		const baseCommit = await armBaseCommit(cwd);
		// D-113: where the run started, for a task that builds on earlier tasks: tests they wrote are the run's own.
		const startCommit = await this.startCommit(cwd, baseCommit, signal);
		const ownText = taskText(queueTask);
		const whole = request.planRequest?.trim();
		const task: MetaTask = {
			id: queueTask.id,
			repoDir: options.repo,
			projectKey: options.projectKey,
			request: request.planRequest ? `${ownText}\n\nFrom the request:\n${request.planRequest}` : ownText,
			// D-114: a piece of a larger request is reviewed as that piece, the whole request only its background.
			...(whole && whole !== ownText.trim()
				? {
						piece: {
							title: queueTask.title,
							text: ownText,
							whole,
							others: (request.plannedWith ?? []).map((other) => ({
								id: other.id,
								title: other.title,
								...(other.doneCriteria?.length ? { doneCriteria: [...other.doneCriteria] } : {}),
							})),
						},
					}
				: {}),
			baseCommit,
			...(startCommit ? { startCommit } : {}),
			budgetUsd: queueTask.budgets.usd ?? options.ceilingUsd?.() ?? Number.POSITIVE_INFINITY,
			attempt: request.attempt,
		};
		// D-109: the lessons the person accepted here, which every arm is told.
		const lessons = lessonsForArms(options.repo);
		if (lessons.length > 0) task.lessons = lessons;
		const commands: QueueCommands = { ...options.commands, gates: request.gates };
		// Round 3: where the arms start, once the profile is known: the runnable snapshot when it is current.
		let start: ArmStart | undefined;
		let snapshotRunner: CheckRunner | undefined;
		const relay = new RelayArmDriver({
			request,
			...(options.relayModel ? { defaultModel: options.relayModel } : {}),
			runnerFor: (arm, runnable) =>
				options.relayRunner(arm, since, runnable?.snapshotId ? { snapshotId: runnable.snapshotId } : undefined),
		});
		const e2b: CliArmOptions["e2b"] = options.openSandbox
			? {
					open: options.openSandbox,
					...(options.install ? { install: options.install } : {}),
					...(options.proxyPython ? { python: options.proxyPython } : {}),
					...(options.fetch ? { fetch: options.fetch } : {}),
					...(options.callSlots ? { callSlots: options.callSlots } : {}),
				}
			: undefined;
		// D-107: an arm on the person's plan waits out its plan's limit; the run's log and the task's note say so.
		const planArm: PlanArmOptions | undefined = options.plan
			? {
					...options.plan,
					onWait: (event) => {
						if (event.resetsAt === undefined) {
							waiting.task?.resume(event.armId);
							request.onEvent?.({
								type: "meta.resumed",
								arm: event.armId,
								provider: event.provider,
								branch: event.branch,
							});
							return;
						}
						waiting.task?.wait({
							armId: event.armId,
							provider: event.provider,
							resetsAt: event.resetsAt,
							branch: event.branch,
							reason: event.reason,
						});
						request.onEvent?.({
							type: "meta.waiting",
							arm: event.armId,
							provider: event.provider,
							resetsAt: new Date(event.resetsAt).toISOString(),
							branch: event.branch,
							reason: event.reason,
						});
					},
				}
			: undefined;
		const cli = (harness: CliHarness) =>
			cliArmDriver({
				harness,
				...(options.env ? { env: options.env } : {}),
				...(options.armEnv ? { allowEnv: options.armEnv } : {}),
				...(options.armNetwork ? { network: true } : {}),
				...(e2b ? { e2b } : {}),
				...(log ? { log } : {}),
				...(planArm ? { plan: planArm } : {}),
				...(agentModelFor(options.agentModels, harness)
					? { defaultModel: agentModelFor(options.agentModels, harness) }
					: {}),
			});
		const drivers: Partial<Record<HarnessId, ArmDriver>> = {
			relay,
			"claude-code": cli(CLAUDE_CODE),
			codex: cli(CODEX),
			...declaredArmDrivers(options.harnesses ?? [], {
				...(options.env ? { env: options.env } : {}),
				...(options.armEnv ? { allowEnv: options.armEnv } : {}),
				...(log ? { log } : {}),
			}),
		};
		const onEvent = (event: TaskEvent) => request.onEvent?.(event);
		const prepare = (worktree: string, prepareSignal: AbortSignal) =>
			this.prepare(commands, worktree, prepareSignal, start);
		// Round 3: each attempt is checked as soon as its arm ends; once one is proven, the arms still working stop.
		const proven = new AbortController();
		let provenBy: string | undefined;
		let onArmEnded: ((attempt: FinishedAttempt) => void) | undefined;
		const watch: ArmWatch = {
			stop: proven.signal,
			stopReason: () => `another attempt, ${provenBy ?? "one of them"}, was proven first`,
			finished: (attempt) => {
				waiting.task?.ended(attempt.arm.id);
				onArmEnded?.(attempt);
			},
		};
		// E7: an arm's question for the person waits here while the other arms keep going. A question an earlier run
		// left on the task (it stopped while one waited) is not this attempt's: its arm asks again if it still needs to.
		if (queueTask.question) {
			await new QueueStore(options.queueDir)
				.update(queueTask.id, (current) => {
					delete current.question;
				})
				.catch(() => undefined);
		}
		const notify = questionNotify(options.questions?.notify);
		const questions = new QuestionDesk({
			queueDir: options.queueDir,
			taskId: queueTask.id,
			taskName: queueTask.source.kind === "issue" ? `#${queueTask.source.number}` : queueTask.slug,
			emit: onEvent,
			never: readNeverRules(options.repo),
			...(options.env ? { env: options.env } : {}),
			...(options.questions?.pollMs === undefined ? {} : { pollMs: options.questions.pollMs }),
			...(options.questions?.waitMs === undefined ? {} : { waitMs: options.questions.waitMs }),
			...(notify ? { notify } : {}),
			...(log ? { log } : {}),
		});
		const runArms = createRunArms({
			dir: this.armsDir,
			drivers,
			prepare,
			...(log ? { log } : {}),
			steering,
			resume,
			onEvent,
			watch,
			...(options.ports ? { ports: options.ports } : {}),
			questions,
		});
		// The profile and the budget the arms were given, for the one repair try, which the verifier asks for later.
		let worked: { task: MetaTask; profile: TaskProfile } | undefined;
		const machine = this.verifierMachine();
		const context: MetaContext = {
			checks: [...request.gates],
			// D-109: a lesson written from the attempt is the attempt's spend.
			onLearningCost: (usd) => {
				spend.usd += finite(usd);
			},
			...(difficultyOf(queueTask) ? { difficulty: difficultyOf(queueTask) } : {}),
			...(options.singleArm?.(queueTask)
				? { attempts: 1, oneAtATime: true }
				: options.attempts === undefined
					? {}
					: { attempts: options.attempts }),
			e2b: options.e2b,
			queueChecks: (metaTask, attempt, checkSignal) =>
				this.queueChecks(request, commands, metaTask, attempt, checkSignal, snapshotRunner),
			runArms,
			...(log ? { log } : {}),
			signal: armSignal,
			commands,
			checkRunner: machine.runner,
			checkMachine: machine.info,
			worktreesDir: options.worktreesDir,
			repair: async (attempt, failures, repairOptions) => {
				if (!worked) throw new Error("the task's attempts have not been worked yet");
				// In a copy of the attempt's worktree, readied as the arm's own copy was, so the first one stays as it is:
				// what an earlier run kept of the arm (D-98's resume) is still what it first left, and stays kept.
				const next = await repairArm(
					{
						drivers,
						prepare,
						...(log ? { log } : {}),
						onEvent,
						...(options.ports ? { ports: options.ports } : {}),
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
				spend.repairUsd += spent;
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
			// C03's "3. Just codex" (30 Oct 2026): the person chose the agents on the task card before it started.
			const chosen = (await readUnderstanding(this.options.queueDir, task.id).catch(() => undefined))?.onlyAgents;
			if (chosen && chosen.length > 0) plan = onlyAgents(plan, chosen);
			signal.throwIfAborted();
			await resume.savePlan(task, { profile, plan, budgetUsd: budgeted.budgetUsd }).catch((error: unknown) => {
				log?.(`${task.id} could not keep its attempts' plan for a later run: ${messageOf(error)}`);
			});
		}
		// E6: tests that fail on main before any agent ran, and the blueprint does not allow, stop the task here: no arm
		// starts and no plan usage is spent (T22). Another try would meet the same main, so it is parked now.
		const red = redMainStop({
			word: taskWord(queueTask),
			baseline: profile.runnable.baseline,
			allowed: commands.allowedFailures,
			...(commands.failingOnBase ? { failingOnBase: commands.failingOnBase.commands } : {}),
		});
		if (red) {
			log?.(`${task.id} stops before any agent starts: ${red.cause}`);
			return { error: `main is red: ${red.cause}`, stop: red, stopNow: true };
		}
		// Round 3: every arm and every check starts from the repository's runnable snapshot while it is current.
		start = await armStartFor({ profile, queueDir: options.queueDir, repo: options.repo, baseCommit });
		log?.(armStartLine(task.id, start));
		profile = start.profile;
		let verify = parts.verify;
		if (start.snapshotId) {
			const fromSnapshot = this.verifierMachine(start.snapshotId);
			if (fromSnapshot.runner !== machine.runner) {
				snapshotRunner = fromSnapshot.runner;
				verify = metaParts({
					...context,
					checkRunner: fromSnapshot.runner,
					checkMachine: fromSnapshot.info,
				}).verify;
			}
		}
		worked = { task: budgeted, profile };
		// D-116 (17 Nov 2026): one attempt by default. A plan's arms are worked at once only when racing is on and the
		// task is hard (the founder's decision 17), or the person asked for that many at once (`RoutePlan.atOnce`).
		// Otherwise the first arm starts alone, and each later one only after the one before it failed Relay's checks.
		const inTurn = plan.arms.length > 1 && !racesAtOnce(plan, profile, options.race === true);
		const [firstArm, ...laterArms] = plan.arms;
		const describe = (arms: readonly ArmSpec[]) => arms.map((arm) => `${arm.id} ${describeArm(arm)}`).join("; ");
		log?.(
			inTurn && firstArm
				? `${task.id} works 1 attempt first: ${describe([firstArm])}; then, only if it fails Relay's own checks: ${describe(laterArms)} (${plan.reason} ${inTurnWords(profile, options.race === true)})`
				: `${task.id} works ${plan.arms.length === 1 ? "1 attempt" : `${plan.arms.length} attempts at once`}: ${describe(plan.arms)} (${plan.reason})`,
		);
		request.onEvent?.({
			type: "meta.route",
			kind: profile.kind,
			difficulty: profile.difficulty,
			// Worked one at a time, the route names the arm that starts; the others are named as each one starts.
			arms: inTurn && firstArm ? [firstArm] : plan.arms,
			reason: inTurn ? `${plan.reason} ${inTurnWords(profile, options.race === true)}` : plan.reason,
			profile: profile.reason,
			...(inTurn ? { later: laterArms } : {}),
			...(earlier ? { resumed: true } : {}),
		});
		const running = new Set(plan.arms.map((arm) => arm.id));
		if (options.plan) {
			let wasWaiting = false;
			waiting.task = new TaskWaiting(options.queueDir, task.id, inTurn ? 1 : plan.arms.length, (state) => {
				const now = state?.waiting === true;
				if (now && !wasWaiting && state) {
					request.onEvent?.({ type: "task.waiting", resetsAt: new Date(state.resetsAt).toISOString() });
				}
				wasWaiting = now;
			});
		}
		/** Why each later arm was started, in order (D-116). */
		const nextArmWhy: string[] = [];
		/** The arms that have started: all of them at once, or one at a time (D-116). */
		const startedArms = new Set<string>(inTurn ? [] : plan.arms.map((arm) => arm.id));
		const session = verify.start?.(budgeted, profile, {
			armsHeldUsd: () =>
				plan.arms.filter((arm) => running.has(arm.id)).reduce((sum, arm) => sum + heldForArm(arm), 0),
			signal: armSignal,
		});
		if (session) spend.session = session;
		const early: Promise<void>[] = [];
		/** What each attempt's check said as its arm ended, by arm (D-116: it decides whether the next arm starts). */
		const verdicts = new Map<string, EarlyVerdict>();
		onArmEnded = (attempt) => {
			running.delete(attempt.arm.id);
			if (!session) return;
			early.push(
				session.check(attempt).then(
					(verdict) => {
						verdicts.set(verdict.armId, verdict);
						if (!verdict.proven || proven.signal.aborted) return;
						provenBy = verdict.armId;
						// D-116: an arm that has not started is not stopped, and is not said to be.
						const still = plan.arms
							.filter((arm) => running.has(arm.id) && startedArms.has(arm.id))
							.map((arm) => arm.id);
						log?.(
							`${task.id} ${verdict.armId} is proven as soon as its arm ended (${verdict.reason})${still.length > 0 ? `, so the attempts still working are stopped: ${still.join(", ")}` : ""}`,
						);
						request.onEvent?.({
							type: "meta.proven",
							arm: verdict.armId,
							stopped: still,
							reason: verdict.reason,
						});
						proven.abort();
					},
					(error: unknown) => {
						log?.(`${task.id} ${attempt.arm.id} could not be checked as its arm ended: ${messageOf(error)}`);
					},
				),
			);
		};
		let attempts: FinishedAttempt[];
		if (!inTurn) {
			attempts = await parts.runArms(budgeted, profile, plan, armSignal);
			// The checks made as each arm ended are done before anything reads them.
			await Promise.allSettled(early);
		} else {
			// D-116: one arm at a time. The next starts only when the one before it failed a check Relay ran itself, or
			// left nothing to check; an attempt whose checks pass, or could not be made yet, goes to the pick as it is.
			attempts = [];
			// Known to the clean-up as they end, should a later arm's start throw.
			spend.attempts = attempts;
			for (const [index, arm] of plan.arms.entries()) {
				if (index > 0) {
					waiting.task?.started();
					request.onEvent?.({
						type: "meta.route",
						kind: profile.kind,
						difficulty: profile.difficulty,
						arms: plan.arms.slice(0, index + 1),
						reason: `${arm.id} starts, as ${plan.arms[index - 1]?.id} ${nextArmWhy.at(-1) ?? "failed Relay's own checks"}.`,
						profile: profile.reason,
						later: plan.arms.slice(index + 1),
						next: true,
					});
				}
				startedArms.add(arm.id);
				const ended = await parts.runArms(budgeted, profile, plan, armSignal, [arm.id]);
				await Promise.allSettled(early);
				// A run-arms part that knows nothing of `only` works every arm: only the one asked for is taken.
				const own = ended.find((attempt) => attempt.arm.id === arm.id);
				if (own) attempts.push(own);
				const next = plan.arms[index + 1];
				if (!next) break;
				const why =
					own && !armSignal.aborted && !control.stopped() && !queueStop(relay.results)
						? whyNextArm(own, verdicts.get(arm.id))
						: undefined;
				if (!why) {
					// The arms that never start hold nothing back from the checks any more.
					for (const later of plan.arms.slice(index + 1)) running.delete(later.id);
					if (own && !armSignal.aborted) {
						log?.(
							`${task.id} starts no second attempt: ${arm.id} ${verdicts.get(arm.id)?.proven ? "is proven" : "failed none of the checks Relay ran itself"}`,
						);
					}
					break;
				}
				nextArmWhy.push(why);
				log?.(`${task.id} starts ${next.id} (${describeArm(next)}), as ${arm.id} ${why}`);
			}
		}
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
			if (session) {
				spend.usd += finite(session.spentUsd);
				spend.verifierCounted = true;
			}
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
		const pick = session ? await session.pick(attempts, signal) : await verify(budgeted, profile, attempts, signal);
		// The repair try is counted above as it was spent; the pick's cost holds it too, unless its attempt is handed over.
		// With early checks, the pick's cost holds what they spent as well.
		// A second try that did not stand is in the pick's cost even then, and was counted as it was spent too.
		const repairInPick = pick.repairedAttempt
			? Math.max(0, spend.repairUsd - finite(pick.repairTry?.costUsd ?? spend.repairUsd))
			: spend.repairUsd;
		spend.usd += Math.max(0, finite(pick.costUsd) - repairInPick);
		spend.verifierCounted = true;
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
			// The arm as it first finished is no longer what stands, so a later run does not go on with it.
			if (repairTry.stands) await resume.forget(budgeted, repairTry.armId).catch(() => undefined);
		}
		await parts.record(budgeted, profile, final, pick).catch((error: unknown) => {
			log?.(`${task.id} could not record what its attempts did: ${messageOf(error)}`);
		});
		// Round 3: nothing proven after the repair try: the closest attempt's work is kept, never pushed, and said so.
		const kept = pick.picked
			? undefined
			: await keepBestAttempt({
					repo: options.repo,
					queueDir: options.queueDir,
					task,
					attempts: final,
					pick,
					...(log ? { log } : {}),
					...(inTurn ? { inTurn: true } : {}),
				});
		if (kept) log?.(`${task.id} ${kept.sentence}`);
		// E6: every attempt with work on its own local branch too, and the structured stop: cause, whose, next, branches.
		const branches = kept
			? await keepArmBranches({ repo: options.repo, task, attempts: final, ...(log ? { log } : {}) })
			: [];
		const stop = kept
			? stopOfPick({
					word: taskWord(queueTask),
					attempts: final,
					pick,
					// The person's words for what failed (rewrite 8); the log keeps the whole sentence above.
					sentence: kept.cause,
					branches,
					...(kept.armId ? { closest: kept.armId } : {}),
					...(profile.runnable.baseline ? { baseline: profile.runnable.baseline } : {}),
					...(commands.allowedFailures ? { allowed: commands.allowedFailures } : {}),
				})
			: undefined;
		if (stop)
			log?.(`${task.id} stopped: ${stop.cause} (${stop.whose}'s side)${stop.next ? `; next: ${stop.next}` : ""}`);
		// E1: every check the verifier ran on each attempt, for the task's log, before the verdict they decided.
		// D-115: the request check is left out of this event, whose readers know the five kinds before it; its verdict is
		// in the pick's reason, in the proof, and in the requirements the task's `task.verified` carries.
		if (Object.keys(pick.checks).length > 0) {
			request.onEvent?.({ type: "meta.checks", checks: withoutRequestCheck(pick.checks) });
		}
		// D-98's amendment: a row for every arm, in words, which the task's report shows as a table (`arms/table.ts`).
		// E1: and what failed for each attempt not picked, and the requirements the picked one proves, for the task's log.
		request.onEvent?.({
			type: "meta.pick",
			picked: pick.picked,
			repaired: pick.repaired,
			reason: pick.reason,
			attempts: armRows(shownAttempts(final, pick), pick.picked),
			// D-116: the attempts were worked one after another, which the task's report says.
			...(inTurn && final.length > 1 ? { inTurn: true } : {}),
			...(kept ? { kept: kept.sentence } : {}),
			...verdictFields(pick),
			// What the checks did not cover, so a board read after the run says it as the runner's own pick does.
			...(pick.notVerified && pick.notVerified.length > 0 ? { notVerified: pick.notVerified } : {}),
		});
		log?.(`${task.id} ${pick.picked ? `keeps ${pick.picked}` : "keeps no attempt"}: ${pick.reason}`);
		const picked = pick.picked
			? ((pick.repaired && pick.repairedAttempt?.arm.id === pick.picked ? pick.repairedAttempt : undefined) ??
				final.find((attempt) => attempt.arm.id === pick.picked))
			: undefined;
		if (picked) {
			await this.bring(picked, task, cwd, pick, profile, await refutedNote(picked, pick, log, task.id));
			const proof = proofForPullRequest(pick, final, options.switches);
			this.picks.set(queueTask.id, { pick, attempts: final.map(summaryOf), ...(proof ? { proof } : {}) });
			if (proof) {
				// D-102: a pull request the GitHub worker opens later from this verified attempt carries the proof too.
				await saveProof(options.queueDir, queueTask.id, request.attempt, proof).catch((error: unknown) => {
					log?.(`${task.id} could not keep its proof for a later pull request: ${messageOf(error)}`);
				});
			}
			const sessionFile = relay.results.get(picked.arm.id)?.sessionFile;
			// D-115: what Relay's own checks proved of the task's requirements on the attempt handed over. One marked
			// "not met" makes the task partly proven: the supervisor keeps it on the task and never calls the run done.
			const requirements = requirementsProofOf(pick.checks[picked.arm.id] ?? []);
			if (requirements && requirements.unproven.some((entry) => entry.verdict === "not met")) {
				log?.(`${task.id} is partly proven: ${provenWords(requirements)} on ${picked.arm.id}'s change`);
			}
			// Amended 29 Oct 2026: the attempt's turns are the picked arm's, every round of it, so its report counts them.
			return {
				...(sessionFile ? { sessionFile } : {}),
				...(proof ? { proof } : {}),
				...(picked.turns !== undefined ? { turns: picked.turns } : {}),
				...(requirements ? { requirements } : {}),
			};
		}
		this.picks.delete(queueTask.id);
		// With none picked, the attempt's turns are every arm's together: all of them were its work.
		const turns = turnsOf(final);
		const blocked = final.find(
			(attempt) =>
				(attempt.ending === "finished" || attempt.ending === "stopped-at-budget") &&
				writesBlockedNote(attempt.diff),
		);
		if (blocked) {
			// D-38: the queue reads BLOCKED.md in the task's branch, and parks or retries the task as it always has.
			await this.bring(blocked, task, cwd);
			return { blocked: true, ...turns };
		}
		const limit = [...relay.results.values()].find((result) => result.providerLimit)?.providerLimit;
		if (limit) {
			return { providerLimit: limit, error: `the model provider's usage limit: ${limit.message}`, ...turns };
		}
		// D-118: an attempt on Relay's models that reached its spend limit or ran out of credits stops the task for good:
		// the queue parks it with the work kept (the closest attempt's branch) instead of trying again on more money.
		const money = [...relay.results.values()].find(
			(result) => result.stop?.kind === "spend-limit" || result.stop?.kind === "out-of-credits",
		)?.stop;
		if (money) {
			const branch = stop?.branch ?? money.branch;
			return {
				error: `no attempt was good enough to hand over: ${money.cause}`,
				stop: {
					...money,
					...(branch
						? { branch, cause: money.branch ? money.cause.replace(money.branch, branch) : money.cause }
						: {}),
					...(stop?.branches ? { branches: stop.branches } : {}),
				},
				stopNow: true,
				...turns,
			};
		}
		return {
			error: `no attempt was good enough to hand over: ${pick.reason}${kept ? ` ${kept.sentence}` : ""}`,
			...(stop ? { stop } : {}),
			...turns,
		};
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

	/**
	 * Applies an attempt's change to the task's worktree, whose files are the arms' base, and with it each reproducing
	 * test the verifier added to that change (D-99, amended 25 Oct 2026).
	 */
	private async bring(
		attempt: FinishedAttempt,
		task: MetaTask,
		cwd: string,
		pick?: PickResult,
		profile?: TaskProfile,
		refuted?: string,
	): Promise<void> {
		const commit = await attemptCommit(attempt.worktree, task.baseCommit, `relay: ${attempt.arm.id}'s change`);
		// Amended 29 Oct 2026: a lockfile the repository does not have, which an install made (the queue's own in the
		// task's worktree, or the arm's in its copy), is left out of the change, by the verifier's rule for lockfiles,
		// unless the task asked for dependency changes.
		const leaveOut = asksForDependencies(task.request, profile)
			? []
			: [
					...new Set(
						[
							...(await untrackedPaths(cwd)),
							...(await addedPaths(attempt.worktree, task.baseCommit, commit)),
						].filter(isLockfilePath),
					),
				];
		if (refuted) leaveOut.push(refuted);
		await applyAttempt(cwd, task.baseCommit, commit, leaveOut);
		const root = resolve(cwd);
		for (const path of leaveOut) {
			const file = resolve(root, path);
			if (file.startsWith(`${root}${sep}`)) await rm(file, { force: true });
		}
		if (leaveOut.length > 0) {
			this.options.log?.(
				`${task.id} leaves ${leaveOut.map((path) => `\`${path}\``).join(", ")} out of ${attempt.arm.id}'s change: an install made ${leaveOut.length === 1 ? "it" : "them"}, the repository has no such lockfile, and the task did not ask for dependency changes`,
			);
		}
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
	private verifierMachine(snapshotId?: string): { runner: CheckRunner; info: CheckMachineInfo } {
		const { options } = this;
		const own = options.ownRunner;
		// Round 3: with a current runnable snapshot, each E2B check starts from it (one machine for each snapshot).
		const fromSnapshot = snapshotId && own === undefined ? options.snapshotChecks : undefined;
		const key = fromSnapshot && snapshotId ? snapshotId : "";
		let made = this.verifierChecks.get(key);
		if (!made) {
			made = verifierMachine({
				machine: withCommandEnv(
					(fromSnapshot && snapshotId ? fromSnapshot(snapshotId) : options.checkRunner) ?? this.localChecks(),
					options.commandEnv,
				),
				local: () => withCommandEnv(this.localChecks(), options.commandEnv),
				...(own?.used ? { ownRunner: own.kind } : {}),
				// The queue's checks are in E2B in the person's own account only when no runner of theirs takes their place.
				billed: options.e2b && own === undefined,
			});
			this.verifierChecks.set(key, made);
		}
		return made;
	}

	private localChecks(): CheckRunner {
		return new LocalCheckRunner({ repo: this.options.repo, worktreesDir: this.options.worktreesDir });
	}

	/**
	 * Readies an arm's worktree here as the supervisor readies a task's: `initialize`, then `maintenance`. Round 3: with
	 * a current runnable snapshot, its setup commands instead, in its folder, so every copy is set up the same way.
	 */
	private async prepare(
		commands: QueueCommands,
		worktree: string,
		signal: AbortSignal,
		start?: ArmStart,
	): Promise<string | undefined> {
		const folder = start?.setup ? start.workingDirectory : commands.workingDirectory;
		const workDir = folder ? join(worktree, folder) : worktree;
		const stages = start?.setup ? [start.setup] : [commands.initialize, commands.maintenance];
		for (const stage of stages) {
			if (stage.length === 0) continue;
			const report = await runGates(stage, workDir, {
				timeoutMs: this.options.gateTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS,
				signal,
				...(hasEntries(this.options.commandEnv) ? { env: this.options.commandEnv } : {}),
			});
			if (!report.passed) {
				const failed = report.runs.at(-1);
				return failed ? `\`${failed.command}\` ${runEnding(failed)}` : "a command failed";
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
		/** Round 3: the E2B check machine from the repository's runnable snapshot, when it is current. */
		fromSnapshot?: CheckRunner,
	): Promise<VerifierCheck[]> {
		const { options } = this;
		const head = await attemptCommit(attempt.worktree, task.baseCommit, `relay: ${attempt.arm.id}'s change, checked`);
		// Never a GitHub Actions workflow for an attempt: it would push the attempt's commit to the task's branch, which
		// the person's runner setting allows for the task's own commit only (D-70).
		const runner =
			options.ownRunner?.used && options.ownRunner.kind === "github_actions"
				? new RunnerNotUsed(this.localChecks(), "github_actions", ACTIONS_NOTE)
				: (fromSnapshot ?? options.checkRunner ?? this.localChecks());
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
		return ran.map((run) => {
			// E6: a run whose every failed test the blueprint allows passes; a failed one names the tests it failed.
			const passed = gatePassed(run);
			const failing = passed ? undefined : failingTestNames(run.output);
			return {
				name: run.command,
				kind: "project" as const,
				passed,
				detail: `${run.timedOut ? "timed out" : `exit ${run.exitCode ?? "without a code"}`} in ${where}${run.exitCode === 0 ? "" : `: ${tail(run.output)}`}`,
				...(run.allowed && run.allowed.length > 0 ? { allowed: [...run.allowed] } : {}),
				...(failing ? { failing } : {}),
			};
		});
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
				else if (command.action === "stop-arm") steering.stopArm(command.arm);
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

/** What one attempt of a task spent, and the arms' attempts and repair copies to clean up after it. */
interface AttemptSpend {
	usd: number;
	attempts: FinishedAttempt[];
	/** The worktrees the one repair try worked in, beside the arms' own. */
	copies: string[];
	/** A person paused the task: the finished arms are kept for the run that resumes it. */
	keep: boolean;
	/** What the one repair try spent, counted as it was spent. */
	repairUsd: number;
	/** Round 3: the verification begun as the arms ended, whose spend is counted once, with the pick or without one. */
	session?: VerifySession;
	/** What verifying spent is in `usd` already. */
	verifierCounted: boolean;
}

/**
 * What an arm still working may yet spend (round 3): its budget, and an arm in E2B its sandbox for an hour, as E2B's
 * Hobby plan lets one live (D-89). Held back from what checks made meanwhile may spend.
 */
export function heldForArm(arm: ArmSpec): number {
	const budget = Number.isFinite(arm.budgetUsd) ? Math.max(0, arm.budgetUsd) : Number.POSITIVE_INFINITY;
	return budget + (arm.where === "e2b" ? sandboxUsd(E2B_ARM_HELD_SECONDS) : 0);
}

/**
 * An attempt as the router records it when a person cancelled or paused the task before its attempts were checked: it
 * ends `cancelled` or `paused`, whatever it did first, since its run was never judged; one that had already finished
 * says so. The router leaves such a run out, so it neither wins nor loses (D-101).
 */
export function stoppedBy(attempt: FinishedAttempt, how: "cancelled" | "paused"): FinishedAttempt {
	const before =
		attempt.ending === "timed-out" ||
		attempt.ending === "cancelled" ||
		attempt.ending === "paused" ||
		attempt.ending === "superseded"
			? "before this arm finished"
			: `before it was checked (it had ${endingText(attempt.ending, attempt.error)})`;
	return { ...attempt, ending: how, error: `a person ${how} the task ${before}` };
}

/**
 * Whether a plan's arms are worked at once (D-116, the founder's decision 17: "two agents only on hard tasks"): the
 * person asked for that many at once (`RoutePlan.atOnce`, their `meta.attempts`), or racing is on (`meta.race`) and the
 * task is hard. Otherwise one attempt at a time.
 */
export function racesAtOnce(plan: RoutePlan, profile: Pick<TaskProfile, "difficulty">, race: boolean): boolean {
	if (plan.arms.length < 2) return false;
	return plan.atOnce === true || (race && profile.difficulty === "hard");
}

/** Why a plan with several arms starts one, in a sentence for the route's reason. */
function inTurnWords(profile: Pick<TaskProfile, "difficulty">, race: boolean): string {
	return race
		? `Racing is on for hard tasks only, and this one is ${profile.difficulty}, so one attempt starts, and the next only if it fails Relay's own checks.`
		: "Racing is off (meta.race), so one attempt starts, and the next only if it fails Relay's own checks.";
}

/**
 * Why the next arm of a plan worked one at a time starts (D-116), or undefined when it does not: the attempt before it
 * failed (its arm gave up), left nothing to check, or failed a check Relay ran itself (a project check, a reproducing
 * test, test integrity). A requirement not met, or a reviewer's refusal, starts no second attempt: the repair try is for
 * the first. Nor does an attempt that only reported it was blocked, which another arm would meet too.
 */
export function whyNextArm(attempt: FinishedAttempt, verdict: EarlyVerdict | undefined): string | undefined {
	if (attempt.ending === "failed") return `failed (${attempt.error ?? "it gave no reason"})`;
	if (attempt.ending !== "finished" && attempt.ending !== "stopped-at-budget") return undefined;
	if (writesBlockedNote(attempt.diff)) return undefined;
	if (!attempt.diff.trim()) return "changed nothing";
	const failed = verdict?.failed ?? [];
	return failed.length > 0 ? `failed ${failed.slice(0, 3).join(", ")}` : undefined;
}

/** Every arm's checks without the request check (D-115), for readers that know the kinds before it. */
function withoutRequestCheck(checks: PickResult["checks"]): PickResult["checks"] {
	return Object.fromEntries(
		Object.entries(checks).map(([arm, own]) => [arm, own.filter((check) => check.kind !== "request")]),
	);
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
/**
 * The plan cut to the agents the person chose on the task card (C03's "Just codex"), each keeping its own share. A
 * choice the plan has none of leaves the plan as it was, and says so.
 */
export function onlyAgents(plan: RoutePlan, harnesses: readonly HarnessId[]): RoutePlan {
	const kept = plan.arms.filter((arm) => harnesses.includes(arm.harness));
	if (kept.length === 0) {
		return {
			...plan,
			reason: `${plan.reason} You chose ${harnesses.join(" and ")}, which cannot be used here now, so the plan stands.`,
		};
	}
	if (kept.length === plan.arms.length) return plan;
	return {
		...plan,
		arms: kept,
		reason: `${plan.reason} You chose ${harnesses.join(" and ")} on the task card, so only ${kept.length === 1 ? "it starts" : "they start"}.`,
	};
}

export function oneAtATime(plan: RoutePlan): RoutePlan {
	const [first, ...rest] = plan.arms;
	if (!first || rest.length === 0) return plan;
	return {
		...plan,
		arms: [{ ...first, budgetUsd: plan.arms.reduce((sum, arm) => sum + arm.budgetUsd, 0) }],
		reason: `${plan.reason} This task's model works one attempt at a time, so only the first is started, with what ${rest.length === 1 ? "both" : "all of them"} could spend.`,
	};
}

/**
 * Whether a task asks for dependency changes (amended 29 Oct 2026): Understand took it for a chore, or its request names
 * dependencies or a lockfile. Its change then keeps the lockfiles its attempt added.
 */
export function asksForDependencies(request: string, profile?: Pick<TaskProfile, "kind">): boolean {
	if (profile?.kind === "chore") return true;
	return /\b(?:dependenc(?:y|ies)|deps|lock ?files?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock)\b/iu.test(
		request,
	);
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

/** Every arm's turns together, when any arm said how many it took. */
function turnsOf(attempts: readonly FinishedAttempt[]): { turns?: number } {
	const said = attempts.filter((attempt) => attempt.turns !== undefined);
	return said.length > 0 ? { turns: said.reduce((sum, attempt) => sum + (attempt.turns ?? 0), 0) } : {};
}

function summaryOf(attempt: FinishedAttempt): MetaPick["attempts"][number] {
	return {
		arm: attempt.arm,
		ending: attempt.ending,
		costUsd: attempt.costUsd,
		durationMs: attempt.durationMs,
		...(attempt.error ? { error: attempt.error } : {}),
		...(attempt.sandboxUsd ? { sandboxUsd: attempt.sandboxUsd } : {}),
		...(attempt.model ? { model: attempt.model } : {}),
		...(attempt.turns !== undefined ? { turns: attempt.turns } : {}),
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

/**
 * E7: who tells the person a question waits: the one given, nobody for `false`, else the chat's notification hub when
 * this process has one (a queue run inside the chat). Read when told, so a hub installed later is used.
 */
function questionNotify(given: QuestionNotify | false | undefined): QuestionNotify | undefined {
	if (given === false) return undefined;
	if (given) return given;
	return {
		notify: (transition) => getNotifyHub()?.notify(transition),
		observe: (task, state) => getNotifyHub()?.observe(task, state),
	};
}

/** The model the person set with /model for an official agent's harness (decision 20), when they set one. */
function agentModelFor(
	models: { claude?: string; codex?: string } | undefined,
	harness: CliHarness,
): string | undefined {
	if (harness.id === "claude-code") return models?.claude;
	if (harness.id === "codex") return models?.codex;
	return undefined;
}

/**
 * A BLOCKED.md that says the checks cannot run, on an attempt whose checks all just passed on a clean copy, is refuted by
 * them: an agent's own sandbox can stop what a clean copy runs. Such a note is left out of the change, so the verified work
 * is not parked. A note about anything else, a missing credential say, or the Decider's own, still parks the task.
 */
export function blockedNoteRefuted(note: string, checks: readonly VerifierCheck[]): boolean {
	if (note.includes(DECIDER_BLOCKED_NOTE_OPENING)) return false;
	const project = checks.filter((check) => check.kind === "project");
	if (project.length === 0 || project.some((check) => check.passed !== true)) return false;
	return /\b(tests?|checks?|lint|sandbox|eperm|spawn\w*|npm run)\b/iu.test(note);
}

async function refutedNote(
	picked: FinishedAttempt,
	pick: PickResult,
	log: ((line: string) => void) | undefined,
	taskId: string,
): Promise<string | undefined> {
	if (!writesBlockedNote(picked.diff)) return undefined;
	const note = await readFile(join(picked.worktree, BLOCKED_NOTE), "utf8").catch(() => "");
	if (!blockedNoteRefuted(note, pick.checks[picked.arm.id] ?? [])) return undefined;
	log?.(`${taskId} leaves ${BLOCKED_NOTE} out of ${picked.arm.id}'s change: its checks passed on a clean copy`);
	return BLOCKED_NOTE;
}
