/**
 * RUN ARMS (D-98): every arm of a task's plan, at once, each in its own copy of the repository.
 *
 * For each arm the router chose: a fresh git worktree of the repository at the task's base commit, readied as the queue
 * readies a task's worktree (`initialize`, then `maintenance`) when it works on this machine, and the arm's harness run
 * there: Relay's own worker session, the person's Claude Code, or the person's Codex (`relay-arm.ts`, `cli-arm.ts`).
 * An arm in E2B works in a sandbox brought to its worktree, and its work comes back to that worktree (D-89).
 *
 * Each arm is stopped at its own budget and at the task's abort signal, and leaves a `FinishedAttempt`: its whole
 * change against the base (new files included), the steps it took, what it cost, how long it ran and how it ended. An
 * arm that cannot run (its harness is not installed, its person is not signed in, its sandbox cannot be had) ends
 * `failed` with the reason in plain words. One arm failing never fails the others, or the task.
 *
 * Amended 25 Oct 2026:
 * - **Strategies** are words every harness is told (`strategy.ts`), the same for each.
 * - **Resume.** An arm an earlier run of the same attempt finished is used again rather than worked again (`resume.ts`),
 *   and an arm that finishes, or stops at its budget, is kept for a later run.
 * - **Steer and budget.** For a harness that does not read the queue's control channel itself (Claude Code, Codex), a
 *   person's message is given as one more round once the current one ends, the same follow-up the verifier's repair
 *   try uses, and a lowered budget reaches the arm while it works (`control.ts`).
 * - **E2B sandbox cost.** What an arm's sandbox cost is in its cost (`FinishedAttempt.sandboxUsd` shows it), and goes
 *   in the run's log as the queue's own attempts' sandboxes do (`attempt.sandbox`).
 *
 * Amended in round 3 on 25 Oct 2026:
 * - **Each attempt as soon as its arm ends** goes to `watch.finished`, so the verifier checks it while the others work.
 * - **An arm still working when another attempt is proven is stopped** (`watch.stop`): it ends `superseded`, with the
 *   proven arm named, what it spent so far counted as its cost, and it is never kept for a later run or checked.
 *
 * Amended 30 Oct 2026 (the redesign's E8): **each arm working here has ports of its own** (`ports.ts`): a block of ten
 * taken before it starts and given back when it ends, `PORT` in its environment and one sentence in its prompt, so two
 * arms' dev servers never take the same port. The repair try's copy takes a block of its own.
 *
 * Amended 30 Oct 2026 (the redesign's E7, D-108): **an arm can ask the person, and nothing waits on it**
 * (`questions.ts`, `question-desk.ts`). With a question desk (`RunArmsOptions.questions`) every arm is told how to ask
 * (`QUESTION.md`) and the person's rules in place of "No one will answer questions". A round that ends with a question
 * (the file, a permission Claude Code was refused, an approval Codex asked for) is parked on the task while the other
 * arms keep working; the arm uses nothing while it waits. Answered, it goes on for one more round in the same copy,
 * told the answer (a command the person allowed is run by Relay first); "stop" ends it `cancelled`; another attempt
 * proven first closes the question and the arm ends `superseded`; unanswered in time, it ends with what it left.
 */

import { join } from "node:path";
import { harnessActor } from "@relay/supervisor";
import { SANDBOX_REPO_DIR } from "../../sandbox/check-runner.js";
import { worktreeTree } from "../../sandbox/task-sandbox.js";
import { harnessLabel } from "../harness-ids.js";
import { lessonsWords } from "../lessons/arms.js";
import type {
	ArmEnding,
	ArmSpec,
	ArmStep,
	BuiltInHarnessId,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	RoutePlan,
	RunArms,
	TaskProfile,
} from "../types.js";
import { ArmActivity, type ArmReport } from "./activity.js";
import { type ArmControl, type ArmSteering, steerText } from "./control.js";
import { type ArmPortPool, type ArmPorts, processPortBlocks } from "./ports.js";
import type { ArmQuestions } from "./question-desk.js";
import { type ArmQuestion, answerSendBack, takeQuestionFile } from "./questions.js";
import type { ArmResume, SavedArm } from "./resume.js";
import { portWords } from "./sandbox.js";
import { strategyText } from "./strategy.js";
import {
	addArmWorktree,
	attemptDiff,
	copyArmWorktree,
	removeArmWorktree,
	restoreArmFiles,
	treeOf,
} from "./worktrees.js";

export { strategyText } from "./strategy.js";

/** What a harness is given to work one arm. */
export interface ArmRunInput {
	task: MetaTask;
	profile: TaskProfile;
	arm: ArmSpec;
	/** The arm's own worktree, at the task's base commit, readied when the arm works here. */
	worktree: string;
	/** What the arm is asked, for a harness that takes a prompt: the request, the rules and the strategy. */
	prompt: string;
	/** The task's abort signal: the arm stops when it aborts. */
	signal: AbortSignal;
	/**
	 * Added 25 Oct 2026. A person's budget changes for the task, for a harness that does not read the control channel
	 * itself: the arm stops once it has spent what `limitUsd` allows.
	 */
	control?: ArmControl;
	/** Added 30 Oct 2026 (E8). The arm's own block of ports, when it works here and one was free. */
	ports?: ArmPorts;
	/**
	 * Added 30 Oct 2026 (E1). Where the driver tells what its harness prints, line by line, as it comes, so each command,
	 * edit and stall goes in the task's log as it happens.
	 */
	report?: ArmReport;
	/**
	 * Added 30 Oct 2026 (E7, D-108). What the arm is told about asking the person, for a harness that is not given
	 * `prompt` (Relay's own worker adds it to its brief).
	 */
	questionContract?: string;
}

/** An arm's E2B sandbox, once it was killed: how long it ran and what that cost at E2B's prices. */
export interface ArmSandboxUse {
	id: string;
	seconds: number;
	usd: number;
	/** The driver already put it in the run's log (a Relay arm's worker does). */
	reported?: boolean;
}

/** What a harness says about the arm it worked. Its change is read from the worktree afterwards. */
export interface ArmRunOutput {
	steps: ArmStep[];
	/** What its model calls cost. Its E2B sandbox's cost is `sandbox.usd`, added to it by the arm runner. */
	costUsd: number;
	ending: ArmEnding;
	error?: string;
	/** Added 25 Oct 2026. Its E2B sandbox, when it worked in one. */
	sandbox?: ArmSandboxUse;
	/** Added 25 Oct 2026. The session a Relay arm worked in, kept with the arm for a later run. */
	sessionFile?: string;
	/** Added 25 Oct 2026 (round 3). The harness and its version as it ran: `claude-code@2.1.300`. */
	version?: string;
	/** Added 29 Oct 2026. The model it actually ran on, `provider/id`, when its session or output says. */
	model?: string;
	/** Added 29 Oct 2026. The turns this round took, when its harness says. */
	turns?: number;
	/**
	 * Added 30 Oct 2026 (E7, D-108). The round ended at a question for the person its harness's output asked (a
	 * permission refused, an approval asked for), which the arm runner parks. A question in `QUESTION.md` is read there.
	 */
	question?: ArmQuestion;
	/**
	 * Added 31 Oct 2026 (canvas round 2, T13/T17 "used 11% of your ChatGPT 5-hour window"). What the task has used of
	 * the arm's plan's 5-hour window when the arm ended, as the plan meter read it; only for an arm on a Claude or
	 * ChatGPT plan.
	 */
	planUsedPct?: number;
}

/** Works one arm with one harness. Never throws for the arm's own failure: it ends `failed` with a reason. */
export interface ArmDriver {
	run(input: ArmRunInput): Promise<ArmRunOutput>;
	/**
	 * One more round for an arm that already worked the task, in the same worktree, told `sendBack` (the verifier's one
	 * repair try, D-99, D-103). Its steps are the arm's whole steps after it, the first round's included. A driver
	 * without it is run again with a follow-up prompt (`armPrompt` with `sendBack`), and its new steps follow the first
	 * round's.
	 */
	followUp?(input: ArmRunInput, sendBack: string): Promise<ArmRunOutput>;
	/**
	 * Added 25 Oct 2026. Whether the harness reads a person's messages and budget changes from the queue's control
	 * channel itself, as Relay's worker does. Otherwise the arm runner gives it each message as one more round.
	 */
	readonly readsControl?: boolean;
	/** Added 25 Oct 2026. An arm an earlier run finished is used again: what the driver needs of it (Relay: its session). */
	restore?(arm: ArmSpec, saved: SavedArm): void;
	/**
	 * Added 30 Oct 2026 (E1). Whether the driver gives every line its harness prints to `ArmRunInput.report`, so a
	 * silence of 90 s means the agent stalled. Relay's worker says what it did itself, through the run's events.
	 */
	readonly reportsLines?: boolean;
	/**
	 * Added 30 Oct 2026 (the audit's fixes). The model an arm will run on, when the driver knows it before the harness
	 * starts (Relay's worker: the queue's default model for a "default" arm), so its start names it.
	 */
	modelFor?(arm: ArmSpec): string | undefined;
}

/** An event for the run's log, as the queue's runners send them. */
export type ArmEvent = { type: string; [key: string]: unknown };

export interface RunArmsOptions {
	/** Where the arms' worktrees go: `<dir>/<task>/<arm>`. */
	dir: string;
	/** A driver for each harness this run can work. A harness without one ends its arms `failed`. */
	drivers: Partial<Record<HarnessId, ArmDriver>>;
	/**
	 * Readies an arm's copy on this machine as the queue readies a task's worktree: `initialize`, then `maintenance`.
	 * Returns why it failed, when it did. An arm in E2B is readied in its sandbox instead.
	 */
	prepare?: (worktree: string, signal: AbortSignal) => Promise<string | undefined>;
	now?: () => number;
	log?: (line: string) => void;
	/** Added 25 Oct 2026. A person's messages and budget changes for arms that do not read the control channel. */
	steering?: ArmSteering;
	/** Added 25 Oct 2026. Finished arms kept for, and taken from, other runs of the same attempt. */
	resume?: ArmResume;
	/**
	 * Added 25 Oct 2026. Events for the run's log: each arm's E2B sandbox, a message given to an arm. Added 30 Oct 2026
	 * (E1): what each arm does as it does it (`activity.ts`), which the run's log writes into the task's own log.
	 */
	onEvent?: (event: ArmEvent) => void;
	/** Added 30 Oct 2026 (E1). No output for this long and an arm is stalled. Default: `STALL_AFTER_MS`, 90 s. */
	stallAfterMs?: number;
	/** Added in round 3 (25 Oct 2026). Told each attempt as its arm ends, and stops the arms still working. */
	watch?: ArmWatch;
	/**
	 * Added 30 Oct 2026 (E8). Where each arm working here takes its block of ports: every Relay process's on this machine
	 * (`ArmPortBlocks` with a folder). Default: this process's own blocks.
	 */
	ports?: ArmPortPool;
	/**
	 * Added 30 Oct 2026 (E7, D-108). Where an arm's question for the person waits while the others keep going. Without
	 * it, arms are told nobody will answer, as before.
	 */
	questions?: ArmQuestions;
}

/** Added in round 3 (25 Oct 2026). Who watches the arms end, to check each attempt at once. */
export interface ArmWatch {
	/** An arm ended, or an earlier run of the attempt had finished it: its attempt, as the verifier will read it. */
	finished(attempt: FinishedAttempt): void;
	/** Aborts once an attempt is proven: the arms still working are stopped, and end `superseded`. */
	readonly stop: AbortSignal;
	/** Why they were stopped, in plain words: "another attempt, a1, was proven first". */
	stopReason(): string;
}

/** Relay's harnesses, as a person reads them. A declared one's is its label (`harnessLabel`, round 3). */
export const HARNESS_NAMES: Readonly<Record<BuiltInHarnessId, string>> = {
	relay: "Relay",
	"claude-code": "Claude Code",
	codex: "Codex",
};

/** The run-arms part (D-98). */
export function createRunArms(options: RunArmsOptions): RunArms {
	return (task, profile, plan, signal, only) =>
		runArms(options, task, profile, plan, signal ?? new AbortController().signal, only);
}

async function runArms(
	options: RunArmsOptions,
	task: MetaTask,
	profile: TaskProfile,
	plan: RoutePlan,
	taskSignal: AbortSignal,
	/** D-116: the arms to work now; the others keep their place in the plan and are not started by this call. */
	only?: readonly string[],
): Promise<FinishedAttempt[]> {
	const watch = options.watch;
	// Round 3: an arm stops with the task, and once another attempt is proven.
	const signal = watch ? AbortSignal.any([taskSignal, watch.stop]) : taskSignal;
	// E7: the arms still working, for a question's "let codex finish alone".
	const now = plan.arms.map((arm, index) => ({ arm, index })).filter(({ arm }) => !only || only.includes(arm.id));
	const working = new Set(now.map(({ arm }) => arm.id));
	const others = (self: ArmSpec): string[] => [
		...new Set(
			plan.arms
				.filter((arm) => arm.id !== self.id && working.has(arm.id))
				.map((arm) => harnessActor(arm.harness))
				.filter((name) => name !== harnessActor(self.harness)),
		),
	];
	return Promise.all(
		now.map(async ({ arm, index }): Promise<FinishedAttempt> => {
			// E1: what the arm does, as it does it, for the task's log; its sandbox letter is its place in the plan.
			const activity = armActivity(
				options,
				task,
				arm,
				armWorktreeDir(options.dir, task.id, arm.id),
				sandboxLetter(index),
			);
			// T10: a person may stop this one agent; the others go on.
			const stopped = options.steering?.armSignal(harnessActor(arm.harness));
			const armSignal = stopped ? AbortSignal.any([signal, stopped]) : signal;
			const attempt = await runOneArm(options, task, profile, arm, armSignal, activity, () => others(arm));
			working.delete(arm.id);
			const byPerson =
				stopped?.aborted && !signal.aborted && attempt.ending !== "finished"
					? {
							...attempt,
							ending: "cancelled" as const,
							error: "a person stopped it; its work is kept on its branch",
						}
					: undefined;
			const ended = byPerson ?? (watch ? supersededBy(attempt, taskSignal, watch) : undefined);
			if (ended && watch) {
				options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) was stopped: ${watch.stopReason()}`);
			}
			const result = ended ?? attempt;
			if (activity?.begun) activity.value.finished(result);
			watch?.finished(result);
			return result;
		}),
	);
}

/**
 * The attempt as an arm stopped by `watch` ended (round 3): `superseded`, saying which attempt was proven, when the
 * proof stopped it before it finished; undefined when it ended on its own, or with the task.
 */
function supersededBy(attempt: FinishedAttempt, taskSignal: AbortSignal, watch: ArmWatch): FinishedAttempt | undefined {
	if (!watch.stop.aborted || taskSignal.aborted || attempt.ending !== "timed-out") return undefined;
	return { ...attempt, ending: "superseded", error: `it was stopped before it finished: ${watch.stopReason()}` };
}

/** An arm's activity for the run's log (E1), when the run has a log; `begun` once its harness starts. */
interface ArmActivityHandle {
	value: ArmActivity;
	begun: boolean;
}

function armActivity(
	options: Pick<RunArmsOptions, "onEvent" | "drivers" | "now" | "stallAfterMs">,
	task: MetaTask,
	arm: ArmSpec,
	worktree: string,
	sandbox: string,
): ArmActivityHandle | undefined {
	const emit = options.onEvent;
	if (!emit) return undefined;
	const model = arm.model === "default" ? options.drivers[arm.harness]?.modelFor?.(arm) : undefined;
	const value = new ArmActivity({
		arm,
		sandbox,
		worktree,
		...(model ? { model } : {}),
		emit: (event) => emit({ ...event, taskId: task.id }),
		watchSilence: options.drivers[arm.harness]?.reportsLines === true,
		...(options.now ? { now: options.now } : {}),
		...(options.stallAfterMs === undefined ? {} : { stallAfterMs: options.stallAfterMs }),
	});
	return { value, begun: false };
}

/** "a", "b", … "z", then "a27": an arm's sandbox, by its place in the plan (the task view's `ArmView.sandbox`). */
export function sandboxLetter(index: number): string {
	return index < 26 ? String.fromCharCode(97 + index) : `a${index + 1}`;
}

async function runOneArm(
	options: RunArmsOptions,
	task: MetaTask,
	profile: TaskProfile,
	arm: ArmSpec,
	signal: AbortSignal,
	activity?: ArmActivityHandle,
	others: () => string[] = () => [],
): Promise<FinishedAttempt> {
	const now = options.now ?? Date.now;
	const worktree = armWorktreeDir(options.dir, task.id, arm.id);
	const driver = options.drivers[arm.harness];
	const kept = await options.resume?.load(task, arm).catch(() => undefined);
	if (kept) {
		driver?.restore?.(arm, kept);
		options.log?.(
			`${task.id} arm ${arm.id} (${describeArm(arm)}) finished in an earlier run of this attempt, so what it left is used again`,
		);
		return kept.attempt;
	}
	const startedAt = now();
	const finish = async (output: ArmRunOutput): Promise<FinishedAttempt> => {
		const diff = await attemptDiff(worktree, task.baseCommit).catch(() => "");
		const sandboxUsd = finiteUsd(output.sandbox?.usd ?? 0);
		return {
			arm,
			worktree,
			baseCommit: task.baseCommit,
			diff,
			steps: output.steps,
			costUsd: finiteUsd(output.costUsd) + sandboxUsd,
			durationMs: Math.max(0, now() - startedAt),
			ending: output.ending,
			...(output.error ? { error: output.error } : {}),
			...(sandboxUsd > 0 ? { sandboxUsd } : {}),
			...(output.version ? { harnessVersion: output.version } : {}),
			...(output.model ? { model: output.model } : {}),
			...(output.turns !== undefined ? { turns: output.turns } : {}),
			...(output.planUsedPct !== undefined ? { planUsedPct: output.planUsedPct } : {}),
		};
	};
	const failed = (error: string): Promise<FinishedAttempt> =>
		finish({ steps: [], costUsd: 0, ending: signal.aborted ? "timed-out" : "failed", error });
	try {
		await addArmWorktree(task.repoDir, worktree, task.baseCommit);
	} catch (error) {
		return {
			arm,
			worktree,
			baseCommit: task.baseCommit,
			diff: "",
			steps: [],
			costUsd: 0,
			durationMs: Math.max(0, now() - startedAt),
			ending: "failed",
			error: `its copy of the repository could not be made: ${messageOf(error)}`,
		};
	}
	if (!driver) {
		return failed(`${harnessLabel(arm.harness)} arms cannot run in this queue run`);
	}
	// E8: its own ports, for as long as it works here.
	const ports = await takePorts(options, task, arm, arm.id);
	try {
		if (arm.where === "local" && options.prepare) {
			const failure = await options.prepare(worktree, signal);
			if (failure) return failed(`readying its copy of the repository failed: ${failure}`);
		}
		signal.throwIfAborted();
		const contract = options.questions?.contract();
		const prompt = armPrompt(
			task,
			profile,
			arm,
			arm.where === "e2b" ? SANDBOX_REPO_DIR : worktree,
			undefined,
			ports,
			contract,
		);
		const control = driver.readsControl ? undefined : options.steering?.forArm();
		const input: ArmRunInput = {
			task,
			profile,
			arm,
			worktree,
			prompt,
			signal,
			...(control ? { control } : {}),
			...(ports ? { ports } : {}),
			...(activity ? { report: activity.value } : {}),
			...(contract ? { questionContract: contract } : {}),
		};
		if (activity) {
			activity.begun = true;
			activity.value.started();
		}
		let output = await driver.run(input);
		reportSandbox(options, arm, output.sandbox);
		options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) ${endingWords(output)}`);
		// E7: with a question desk, a person's messages and the arm's questions take turns (`answeredRounds`).
		if (options.questions) {
			output = await answeredRounds(options, options.questions, input, driver, control, output, activity, others);
		} else if (control) output = await steeredRounds(options, input, driver, control, output);
		const attempt = await finish(output);
		if (!signal.aborted && (attempt.ending === "finished" || attempt.ending === "stopped-at-budget")) {
			await options.resume
				?.save(task, { attempt, ...(output.sessionFile ? { sessionFile: output.sessionFile } : {}) })
				.catch((error: unknown) => {
					options.log?.(`${task.id} arm ${arm.id} could not be kept for a later run: ${messageOf(error)}`);
				});
		}
		return attempt;
	} catch (error) {
		return failed(signal.aborted ? "the task was stopped before this arm finished" : messageOf(error));
	} finally {
		ports?.release();
	}
}

/**
 * A block of ports for an arm that works here (E8), or none: an arm in E2B has its sandbox's own, and when every block
 * is taken the arm works without, which the run's log says.
 */
async function takePorts(
	options: Pick<RunArmsOptions, "ports" | "log">,
	task: MetaTask,
	arm: ArmSpec,
	what: string,
): Promise<ArmPorts | undefined> {
	if (arm.where !== "local") return undefined;
	const ports = await (options.ports ?? processPortBlocks).take(`${task.id}'s arm ${what}`).catch(() => undefined);
	if (!ports) {
		options.log?.(
			`${task.id} arm ${arm.id} works without a port of its own: every block of ports Relay gives arms here is taken`,
		);
	}
	return ports;
}

/**
 * The rounds a person's messages give an arm that does not read the control channel itself: once its current round
 * ends, each message sent meanwhile is given as one more round in the same copy, as the verifier's repair try is, held
 * to what is left of its budget. Returns the arm's whole output, every round's steps and cost included.
 */
async function steeredRounds(
	options: RunArmsOptions,
	input: ArmRunInput,
	driver: ArmDriver,
	control: ArmControl,
	first: ArmRunOutput,
): Promise<ArmRunOutput> {
	const { task, profile, arm, worktree, signal } = input;
	let output = first;
	// E7: a round that asked the person stops here, for the question to be parked first.
	while (output.ending === "finished" && !signal.aborted && !output.question) {
		const messages = control.takeMessages();
		if (messages.length === 0) break;
		const left = control.limitUsd(arm.budgetUsd) - finiteUsd(output.costUsd) - finiteUsd(output.sandbox?.usd ?? 0);
		if (!(left > 0)) {
			options.log?.(
				`${task.id} arm ${arm.id} has no budget left for a person's message, so it was not given one more round`,
			);
			break;
		}
		const sendBack = steerText(messages);
		const roundArm: ArmSpec = { ...arm, budgetUsd: left };
		const prompt = armPrompt(
			task,
			profile,
			roundArm,
			arm.where === "e2b" ? SANDBOX_REPO_DIR : worktree,
			sendBack,
			input.ports,
			input.questionContract,
		);
		const round: ArmRunInput = { ...input, arm: roundArm, prompt };
		for (const text of messages) options.onEvent?.({ type: "control.applied", action: "message", text, arm: arm.id });
		let next: ArmRunOutput;
		try {
			next = driver.followUp ? await driver.followUp(round, sendBack) : await driver.run(round);
		} catch (error) {
			signal.throwIfAborted();
			next = { steps: [], costUsd: 0, ending: "failed", error: messageOf(error) };
		}
		reportSandbox(options, arm, next.sandbox);
		options.log?.(
			`${task.id} arm ${arm.id} (${describeArm(arm)}) had a round for a person's message: ${endingWords(next)}`,
		);
		output = withRound(output, next, driver.followUp !== undefined);
	}
	return output;
}

/** The arm's whole output after one more round: every round's steps and cost, and the last round's ending. */
function withRound(output: ArmRunOutput, next: ArmRunOutput, followUp: boolean): ArmRunOutput {
	return {
		steps: followUp ? next.steps : [...output.steps, ...next.steps],
		costUsd: finiteUsd(output.costUsd) + finiteUsd(next.costUsd),
		ending: next.ending,
		...(next.error ? { error: next.error } : {}),
		...(output.sandbox || next.sandbox ? { sandbox: addSandbox(output.sandbox, next.sandbox) } : {}),
		...((next.sessionFile ?? output.sessionFile) ? { sessionFile: next.sessionFile ?? output.sessionFile } : {}),
		...((output.version ?? next.version) ? { version: output.version ?? next.version } : {}),
		...((next.model ?? output.model) ? { model: next.model ?? output.model } : {}),
		...(output.turns !== undefined || next.turns !== undefined
			? { turns: (output.turns ?? 0) + (next.turns ?? 0) }
			: {}),
		...(next.question ? { question: next.question } : {}),
	};
}

/**
 * E7 (D-108): the rounds an arm's questions give it. Once a round ends, the question it asked (its output's, or
 * `QUESTION.md` in its copy, which is removed either way) is parked on the desk while the other arms work; the arm's
 * harness has stopped, and it is not watched for silence meanwhile. Then, by the answer:
 * - an answer, or a command the person allowed (run by Relay first): one more round in the same copy, told it, held to
 *   what is left of its budget; then its next question, if it asks;
 * - "stop": it ends `cancelled`, with what it left;
 * - closed because the arm must stop (another attempt proven first, the task stopped): it ends `timed-out`, which the
 *   arm runner makes `superseded` when a proof stopped it;
 * - closed unanswered in time: it ends as its round did, and what it left is checked.
 * A round that asks nothing is followed by the rounds a person's messages give it (`steeredRounds`), any of which may
 * ask in turn.
 */
async function answeredRounds(
	options: RunArmsOptions,
	questions: ArmQuestions,
	input: ArmRunInput,
	driver: ArmDriver,
	control: ArmControl | undefined,
	first: ArmRunOutput,
	activity: ArmActivityHandle | undefined,
	others: () => string[],
): Promise<ArmRunOutput> {
	const { task, profile, arm, worktree, signal } = input;
	const agent = harnessActor(arm.harness);
	let output = first;
	for (;;) {
		const { question: said, ...rest } = output;
		// The file goes whatever happens next, so it is never part of the arm's change.
		const filed = await takeQuestionFile(worktree);
		const question = said ?? filed;
		output = rest;
		if (signal.aborted || output.ending !== "finished") return output;
		if (!question) {
			// No question: a person's messages sent meanwhile are its next rounds, and one of those may ask.
			const steered = control ? await steeredRounds(options, input, driver, control, output) : output;
			if (steered === output) return output;
			output = steered;
			continue;
		}
		activity?.value.stop();
		const parked = await questions.park({
			armId: arm.id,
			agent,
			others: others(),
			question,
			signal,
			closeReason: () =>
				options.watch?.stop.aborted ? options.watch.stopReason() : "the task was stopped before it was answered",
		});
		if ("closed" in parked) {
			if (parked.aborted) {
				return { ...output, ending: "timed-out", error: `its question closed unanswered: ${parked.closed}` };
			}
			options.log?.(`${task.id} arm ${arm.id} ends with what it left: its question closed, ${parked.closed}`);
			return output;
		}
		const { answered } = parked;
		if (answered.action === "stop") {
			options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) was stopped by the person, at its question`);
			return { ...output, ending: "cancelled", error: "a person stopped it at its question" };
		}
		const left =
			(control?.limitUsd(arm.budgetUsd) ?? arm.budgetUsd) -
			finiteUsd(output.costUsd) -
			finiteUsd(output.sandbox?.usd ?? 0);
		if (!(left > 0)) {
			options.log?.(`${task.id} arm ${arm.id} has no budget left to go on with the person's answer`);
			return output;
		}
		const ran =
			answered.action === "allow" && question.command
				? await questions.allow(question.command, worktree)
				: undefined;
		if (signal.aborted) return { ...output, ending: "timed-out", error: "the task was stopped before it went on" };
		const sendBack = answerSendBack(question, answered.text, ran);
		const roundArm: ArmSpec = { ...arm, budgetUsd: left };
		const prompt = armPrompt(
			task,
			profile,
			roundArm,
			arm.where === "e2b" ? SANDBOX_REPO_DIR : worktree,
			sendBack,
			input.ports,
			questions.contract(),
		);
		const round: ArmRunInput = { ...input, arm: roundArm, prompt };
		activity?.value.resumed();
		let next: ArmRunOutput;
		try {
			next = driver.followUp ? await driver.followUp(round, sendBack) : await driver.run(round);
		} catch (error) {
			signal.throwIfAborted();
			next = { steps: [], costUsd: 0, ending: "failed", error: messageOf(error) };
		}
		reportSandbox(options, arm, next.sandbox);
		options.log?.(
			`${task.id} arm ${arm.id} (${describeArm(arm)}) went on with the person's answer: ${endingWords(next)}`,
		);
		output = withRound(output, next, driver.followUp !== undefined);
	}
}

/** An arm's E2B sandbox in the run's log, as `attempt.sandbox` is for the queue's own attempts (D-89). */
function reportSandbox(
	options: Pick<RunArmsOptions, "onEvent">,
	arm: ArmSpec,
	sandbox: ArmSandboxUse | undefined,
): void {
	if (!sandbox || sandbox.reported) return;
	options.onEvent?.({
		type: "attempt.sandbox",
		arm: arm.id,
		sandboxId: sandbox.id,
		seconds: Math.round(sandbox.seconds),
		usd: sandbox.usd,
		// D-98's amendment: an arm's sandbox is in the attempt's spend, not beside it.
		inSpend: true,
	});
}

function addSandbox(left: ArmSandboxUse | undefined, right: ArmSandboxUse | undefined): ArmSandboxUse {
	return {
		id: right?.id ?? left?.id ?? "",
		seconds: (left?.seconds ?? 0) + (right?.seconds ?? 0),
		usd: finiteUsd(left?.usd ?? 0) + finiteUsd(right?.usd ?? 0),
		reported: true,
	};
}

/**
 * The verifier's one repair try for one arm (D-99, D-103): the arm that made `attempt` works one more round, told
 * `sendBack`, held to `budgetUsd` and stopped by `signal`. A Relay arm goes on through its runner, its session told what
 * failed; Claude Code and Codex get a follow-up prompt. The result is the attempt as the arm left it then: its whole
 * change, its steps, and its cost and time with the first round's.
 *
 * Amended 25 Oct 2026: the round works in a copy of the attempt's worktree (`repairWorktreeDir`), a new detached
 * worktree with the attempt's files laid over the base and readied as the arm's own copy was, so the attempt as it
 * first finished is still there for the verifier to keep when the repair does worse. A Relay session that goes on is
 * told its work moved there; should the round change the first copy all the same, that copy is put back as it was.
 * The copy is the result's worktree, and whoever keeps the result removes it (`removeArmWorktree`). Throws only when
 * `signal` stops it, when the copy cannot be made or readied, or when this run cannot work the arm's harness at all;
 * the copy is removed first.
 */
export async function repairArm(
	options: Pick<RunArmsOptions, "drivers" | "prepare" | "now" | "log" | "onEvent" | "ports" | "stallAfterMs">,
	input: {
		task: MetaTask;
		profile: TaskProfile;
		attempt: FinishedAttempt;
		sendBack: string;
		budgetUsd: number;
		signal: AbortSignal;
	},
): Promise<FinishedAttempt> {
	const { task, profile, attempt, signal } = input;
	const now = options.now ?? Date.now;
	const startedAt = now();
	const arm: ArmSpec = { ...attempt.arm, budgetUsd: Math.max(0, input.budgetUsd) };
	const driver = options.drivers[arm.harness];
	if (!driver) {
		// Not run again: the attempt stands as it was, and the verifier says the try failed.
		throw new Error(`${harnessLabel(arm.harness)} arms cannot run in this queue run`);
	}
	const copy = repairWorktreeDir(attempt.worktree);
	// E1: the one more try's commands and edits go in the task's log as the arm's, and its claim and end again.
	const activity = armActivity(options, task, arm, copy, "");
	let state: string;
	try {
		state = await copyArmWorktree(task.repoDir, attempt.worktree, attempt.baseCommit, copy);
	} catch (error) {
		await removeArmWorktree(task.repoDir, copy);
		throw new Error(`its copy for one more try could not be made: ${messageOf(error)}`);
	}
	let output: ArmRunOutput;
	let steps: ArmStep[];
	// E8: the copy's own ports, for as long as the try works.
	const ports = await takePorts(options, task, arm, `${arm.id}'s repair try`);
	try {
		if (arm.where === "local" && options.prepare) {
			const failure = await options.prepare(copy, signal);
			if (failure) throw new Error(`readying its copy for one more try failed: ${failure}`);
		}
		signal.throwIfAborted();
		// A Relay session that goes on knows the first copy's paths: it is told where its work is now.
		const sendBack = driver.followUp ? `${copiedText(copy, attempt.worktree)}\n\n${input.sendBack}` : input.sendBack;
		const prompt = armPrompt(task, profile, arm, arm.where === "e2b" ? SANDBOX_REPO_DIR : copy, sendBack, ports);
		const runInput: ArmRunInput = {
			task,
			profile,
			arm,
			worktree: copy,
			prompt,
			signal,
			...(ports ? { ports } : {}),
			...(activity ? { report: activity.value } : {}),
		};
		activity?.value.resumed();
		try {
			if (driver.followUp) {
				output = await driver.followUp(runInput, sendBack);
				steps = output.steps;
			} else {
				output = await driver.run(runInput);
				steps = [...attempt.steps, ...output.steps];
			}
		} catch (error) {
			signal.throwIfAborted();
			output = { steps: [], costUsd: 0, ending: "failed", error: messageOf(error) };
			steps = attempt.steps;
		}
	} catch (error) {
		activity?.value.stop();
		await removeArmWorktree(task.repoDir, copy);
		throw error;
	} finally {
		ports?.release();
	}
	// The attempt as it first finished must still be there: put back whatever the round changed in its copy.
	const firstTree = await treeOf(task.repoDir, state);
	const nowTree = await worktreeTree(attempt.worktree).catch(() => firstTree);
	if (nowTree !== firstTree) {
		await restoreArmFiles(attempt.worktree, state);
		options.log?.(
			`${task.id} arm ${arm.id}'s one more try changed its first copy too, which is put back as it first finished`,
		);
	}
	reportSandbox(options, arm, output.sandbox);
	options.log?.(`${task.id} arm ${arm.id} (${describeArm(arm)}) had one more try: ${endingWords(output)}`);
	const diff = await attemptDiff(copy, attempt.baseCommit).catch(() => attempt.diff);
	// D-98's amendment: the round's E2B sandbox is in the arm's cost, as the first round's is.
	const roundSandboxUsd = finiteUsd(output.sandbox?.usd ?? 0);
	const sandboxUsd = finiteUsd(attempt.sandboxUsd ?? 0) + roundSandboxUsd;
	const { error: _first, ...before } = attempt;
	activity?.value.finished({
		ending: output.ending,
		...(output.error ? { error: output.error } : {}),
		durationMs: Math.max(0, now() - startedAt),
		diff,
	});
	return {
		...before,
		worktree: copy,
		diff,
		steps,
		costUsd: finiteUsd(attempt.costUsd) + finiteUsd(output.costUsd) + roundSandboxUsd,
		durationMs: attempt.durationMs + Math.max(0, now() - startedAt),
		ending: output.ending,
		...(output.error ? { error: output.error } : {}),
		...(sandboxUsd > 0 ? { sandboxUsd } : {}),
		...((output.model ?? attempt.model) ? { model: output.model ?? attempt.model } : {}),
		...(attempt.turns !== undefined || output.turns !== undefined
			? { turns: (attempt.turns ?? 0) + (output.turns ?? 0) }
			: {}),
		// The task's share is counted across the repair too: the later reading is the whole.
		...((output.planUsedPct ?? attempt.planUsedPct) !== undefined
			? { planUsedPct: output.planUsedPct ?? attempt.planUsedPct }
			: {}),
	};
}

/** Where an attempt's repair try works: a copy beside its worktree, `<worktree>-repair`. */
export function repairWorktreeDir(worktree: string): string {
	return `${worktree.replace(/\/+$/u, "")}-repair`;
}

/** What a Relay session that goes on in the copy is told first. */
function copiedText(copy: string, first: string): string {
	return `Your work so far has been copied to ${copy}, and this try works there: change files only in ${copy}, not in ${first}, where you worked before.`;
}

function finiteUsd(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** `<dir>/<task>/<arm>`, with only safe characters in the names. */
export function armWorktreeDir(dir: string, taskId: string, armId: string): string {
	return join(armTaskDir(dir, taskId), safeName(armId));
}

/** `<dir>/<task>`: where a task's arms work. */
export function armTaskDir(dir: string, taskId: string): string {
	return join(dir, safeName(taskId));
}

function safeName(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]/gu, "_") || "_";
}

/** "Relay, default model, in E2B". */
export function describeArm(arm: ArmSpec): string {
	const parts = [harnessLabel(arm.harness), arm.model === "default" ? "its own model" : arm.model];
	if (arm.strategy !== "direct") parts.push(arm.strategy);
	if (arm.where === "e2b") parts.push("in E2B");
	return parts.join(", ");
}

function endingWords(output: ArmRunOutput): string {
	const cost = `$${output.costUsd.toFixed(2)}`;
	switch (output.ending) {
		case "finished":
			return `finished, ${cost}`;
		case "stopped-at-budget":
			return `stopped at its budget, ${cost}`;
		case "timed-out":
			return `was stopped with the task, ${cost}`;
		case "cancelled":
			return `was stopped: a person cancelled the task, ${cost}`;
		case "paused":
			return `was stopped: a person paused the task, ${cost}`;
		default:
			return `failed: ${output.error ?? "it gave no reason"}`;
	}
}

/**
 * What a Claude Code or Codex arm is asked. It always begins with words, so no request is ever read as a command-line
 * option. With `ports` (amended 30 Oct 2026, E8) it says which port is its own. With the task's lessons (D-109) it lists
 * them. Relay's own arm is asked the way the queue asks its worker (`buildAttemptPrompt`), with the strategy added.
 * With `sendBack` it is the follow-up of the verifier's one repair try (D-103): the arm's work is already in the copy
 * it is given (a copy of its first one, D-99's amendment), and it is told what failed instead of how to begin. With
 * `questions` (amended 30 Oct 2026, E7) it is told how to ask the person (`questionContract`) instead of that no one
 * will answer.
 */
export function armPrompt(
	task: MetaTask,
	profile: TaskProfile,
	arm: ArmSpec,
	folder: string,
	sendBack?: string,
	ports?: ArmPorts,
	questions?: string,
): string {
	const checks = profile.runnable.checks;
	const lines = [
		"Here is a task for this repository.",
		"",
		task.request.trim(),
		"",
		questions
			? `You are working unattended, in a copy of the repository at ${folder}. Work only there.`
			: `You are working unattended, in a copy of the repository at ${folder}. Work only there. No one will answer questions: make reasonable assumptions and check them.`,
	];
	// Amended 30 Oct 2026 (E7, D-108): with a question desk, how to ask the person instead.
	if (questions) lines.push("", questions);
	// Amended 30 Oct 2026 (E8): its own port, so its servers never meet another arm's.
	const port = portWords(ports);
	if (port) lines.push(port);
	// D-109: the lessons the repository's person accepted, which its AGENTS.md and CLAUDE.md say too.
	const lessons = lessonsWords(task.lessons);
	if (lessons) lines.push("", lessons);
	const strategy = strategyText(arm.strategy);
	if (sendBack) {
		lines.push(
			"",
			"You have already worked on this task, and your change is in this copy's working tree. Carry on from it.",
			"",
			sendBack.trim(),
		);
	} else if (strategy) lines.push("", strategy);
	if (checks.length > 0) {
		lines.push(
			"",
			`The project's own checks must pass when you are done: ${checks.map((check) => `\`${check}\``).join(", ")}. Run them yourself before you stop. Do not weaken, skip or delete tests or checks to make them pass.`,
		);
	} else {
		lines.push("", "Run the project's tests yourself before you stop, if it has any.");
	}
	lines.push(
		"",
		"If something outside the repository blocks you, such as a missing credential or a service you cannot reach, write a short BLOCKED.md at the root of the repository saying exactly what, and stop.",
		"Leave your changes in the working tree; you need not commit them.",
	);
	return lines.join("\n");
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
