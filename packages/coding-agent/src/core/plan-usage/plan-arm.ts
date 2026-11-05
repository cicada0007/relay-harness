/**
 * A CLAUDE CODE OR CODEX ARM ON THE PERSON'S PLAN (D-107, the founder's decision 4; the canvas's T21 and P2).
 *
 * On this machine, when the harness says it is signed in with a Claude or ChatGPT plan (`CliHarness.billing`), its arm
 * runs on the plan, not on dollars:
 *
 * - **No dollar cap.** It gets no `--max-budget-usd`, and Codex keeps its session file, where its plan's windows are
 *   written (`codex.ts`). Claude Code says its windows in its own output (`claude.ts`).
 * - **The meter.** Every reading goes into the machine's plan meter (`store.ts`), the status line's numbers.
 * - **The task's share.** It stops once the task has used 25% of the 5-hour window, all its arms on that plan
 *   together, or once the week reaches the 20% Relay keeps for the person (`budget.ts`). It ends `stopped-at-budget`,
 *   so what it did is still checked.
 * - **A plan limit pauses it, never ends it.** When the plan refuses it, or the harness moves to another model than the
 *   one it started on, its work is committed on `relay/<task>-<arm>` (`checkpoint.ts`), it waits for the window's reset
 *   with the machine kept awake, and then goes on from that commit in the same copy. Nothing is bought and no model is
 *   swapped: an arm that ran on another model than it asked for is stopped, never accepted.
 * - **A stop ends the wait.** The task's cancel or pause, or another attempt proven first, ends the wait at once; the
 *   checkpoint stays on its branch.
 */

import { startCli } from "../meta/arms/cli-process.js";
import { armModel, type CliHarness, type HarnessStream } from "../meta/arms/harnesses.js";
import type { ArmRunInput, ArmRunOutput } from "../meta/arms/run-arms.js";
import { isRecord, parseJsonLine } from "../meta/arms/steps.js";
import type { ArmStep } from "../meta/types.js";
import { type PlanShares, type PlanStop, planStart } from "./budget.js";
import { checkpointArm, checkpointBranch, restoreCheckpoint } from "./checkpoint.js";
import { claudeLimitFromEvent, claudeLimitFromText, claudeReadingFromEvent } from "./claude.js";
import { type PlanClock, realClock } from "./clock.js";
import { codexHome, codexLimitFromText, findCodexSession, lastReadingInFile } from "./codex.js";
import type { PlanUsageStore } from "./store.js";
import type { PlanLimit, PlanProvider, PlanReading } from "./types.js";

/** What an arm on a plan needs: the meter, the task's shares, a clock, and who is told when it waits. */
export interface PlanArmOptions {
	store: Pick<PlanUsageStore, "latest" | "record">;
	shares: PlanShares;
	clock?: PlanClock;
	/** Told when an arm starts to wait for its plan's reset, and when it goes on (`resetsAt` undefined). */
	onWait?: (event: PlanWaitEvent) => void;
	/** How often a Codex arm's session file is read for its plan's windows. Default 5 s. */
	codexPollMs?: number;
	/** How long after a window's reset the arm goes on, so the plan has opened it. Default one minute. */
	graceMs?: number;
	/** How many times an arm may wait before it gives up. Default 6. */
	maxWaits?: number;
}

export interface PlanWaitEvent {
	taskId: string;
	armId: string;
	provider: PlanProvider;
	/** When it goes on; undefined once it has. */
	resetsAt: number | undefined;
	branch: string;
	reason: string;
}

const DEFAULT_GRACE_MS = 60_000;
/** When a plan refuses without saying when it resets, the arm looks again after this long. */
const UNKNOWN_RESET_MS = 15 * 60_000;

/** What one run of the harness did. */
interface Round {
	stream: HarnessStream;
	code: number | null;
	error: string | undefined;
	stderr: string;
	limit: PlanLimit | undefined;
	stop: PlanStop | undefined;
	/** The model it moved to, when it ran on another one than it started with. */
	switched: string | undefined;
	model: string | undefined;
}

/** Whether two model names are the same model: one may carry a date the other leaves out. */
export function sameModel(left: string, right: string): boolean {
	const a = left.replace(/^[\w-]+\//u, "");
	const b = right.replace(/^[\w-]+\//u, "");
	if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
	// Claude Code's short names (`--model opus`, the auto model's pick, 6 Nov 2026) are the newest of that family:
	// "opus" is the same model as "claude-opus-5-5", never a switch.
	const family = (short: string, full: string) =>
		/^(opus|sonnet|haiku)$/u.test(short) && new RegExp(`(^|-)${short}(-|$)`, "u").test(full);
	return family(a, b) || family(b, a);
}

/** The prompt an arm goes on with after a wait. */
export function resumePrompt(prompt: string, branch: string): string {
	return [
		prompt,
		"",
		`You have already worked on this task and were paused when the plan's usage limit was reached. Everything you did is in this copy's working tree (and committed on the local branch ${branch}). Pick up from there: look at what is done, then finish the rest. Do not start over.`,
	].join("\n");
}

/** "21:00", local time. */
function clockText(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Works one arm on the person's plan, waiting out its plan's limits. `ready` is the harness's path. What it ends with
 * carries the task's share of the plan's 5-hour window used so far (`planUsedPct`, T13 and T17's "used 11%").
 */
export async function runArmOnPlan(
	input: ArmRunInput,
	harness: CliHarness,
	ready: string,
	env: NodeJS.ProcessEnv,
	plan: PlanArmOptions,
	ended: (
		stream: HarnessStream,
		exit: { code: number | null; stderr: string[]; atBudget: boolean; aborted: boolean },
	) => ArmRunOutput,
	log?: (line: string) => void,
	network = false,
): Promise<ArmRunOutput> {
	const output = await workArmOnPlan(input, harness, ready, env, plan, ended, log, network);
	const used = plan.shares.of(input.task.id, harness.planProvider).usedPct;
	return Number.isFinite(used) ? { ...output, planUsedPct: used } : output;
}

async function workArmOnPlan(
	input: ArmRunInput,
	harness: CliHarness,
	ready: string,
	env: NodeJS.ProcessEnv,
	plan: PlanArmOptions,
	ended: (
		stream: HarnessStream,
		exit: { code: number | null; stderr: string[]; atBudget: boolean; aborted: boolean },
	) => ArmRunOutput,
	log?: (line: string) => void,
	/** E8: the person let arms here reach the network (`meta.armNetwork`). Default: no network, as off the plan. */
	network = false,
): Promise<ArmRunOutput> {
	const clock = plan.clock ?? realClock;
	const provider = harness.planProvider;
	const share = plan.shares.of(input.task.id, provider);
	share.start(plan.store.latest(provider), clock.now());
	const branch = checkpointBranch(input.task.id, input.arm.id);
	const what = `${input.task.id} arm ${input.arm.id} (${harness.name})`;
	const asked = armModel(input.arm, undefined).model;
	let prompt = input.prompt;
	// After a restart, the work an earlier run kept at a limit is laid into this fresh copy first.
	if (await restoreCheckpoint(input.worktree, input.task.baseCommit, branch).catch(() => false)) {
		log?.(`${what} picks up from its checkpoint on ${branch}`);
		prompt = resumePrompt(input.prompt, branch);
	}
	const steps: ArmStep[] = [];
	let costUsd = 0;
	let turns: number | undefined;
	let model = asked;
	let waits = 0;
	const startedAt = clock.now();
	const total = (stream: HarnessStream): HarnessStream => ({
		steps: [...steps, ...stream.steps],
		costUsd: costUsd + stream.costUsd,
		atBudget: stream.atBudget,
		failure: stream.failure,
		ended: stream.ended,
		model: stream.model,
		turns: stream.turns === undefined && turns === undefined ? undefined : (turns ?? 0) + (stream.turns ?? 0),
		question: stream.question,
		add: () => undefined,
	});
	for (;;) {
		let limit: PlanLimit | undefined;
		const before = planStart(plan.store.latest(provider), clock.now());
		if ("refuse" in before) {
			log?.(`${what} does not start: ${before.refuse}`);
			return {
				steps,
				costUsd,
				ending: "stopped-at-budget",
				error: before.refuse,
				...(turns === undefined ? {} : { turns }),
			};
		}
		let round: Round | undefined;
		if ("wait" in before) {
			limit = before.wait;
		} else {
			round = await runRound(input, harness, ready, env, plan, prompt, model, clock, network);
			model ??= round.model;
			if (round.error) {
				return {
					steps: [...steps, ...round.stream.steps],
					costUsd: costUsd + round.stream.costUsd,
					ending: "failed",
					error: `${harness.name} could not be started: ${round.error}`,
				};
			}
			if (round.stop) {
				log?.(`${what} is stopped: ${round.stop.text}`);
				const out = ended(total(round.stream), {
					code: round.code,
					stderr: round.stderr.split("\n"),
					atBudget: true,
					aborted: input.signal.aborted,
				});
				return out;
			}
			if (input.signal.aborted || !round.limit) {
				return ended(total(round.stream), {
					code: round.code,
					stderr: round.stderr.split("\n"),
					atBudget: false,
					aborted: input.signal.aborted,
				});
			}
			limit = round.limit;
			steps.push(...round.stream.steps);
			costUsd += round.stream.costUsd;
			if (round.stream.turns !== undefined) turns = (turns ?? 0) + round.stream.turns;
		}
		waits++;
		if (waits > (plan.maxWaits ?? 6)) {
			return {
				steps,
				costUsd,
				ending: "failed",
				error: `${harness.name} met its plan's limit ${waits - 1} times; its work is kept on ${branch}`,
				...(turns === undefined ? {} : { turns }),
			};
		}
		const now = clock.now();
		const latest = plan.store.latest(provider);
		const resetsAt =
			limit.resetsAt !== undefined && limit.resetsAt > now
				? limit.resetsAt
				: latest?.resetsAt !== undefined && latest.resetsAt > now
					? latest.resetsAt
					: now + UNKNOWN_RESET_MS;
		const reason = round?.switched
			? `${harness.name} moved from ${model ?? "its model"} to ${round.switched}; Relay never falls back to another model, so it waits for the plan's reset`
			: `the ${provider === "claude" ? "Claude" : "ChatGPT"} plan's limit was reached (${limit.message})`;
		await checkpointArm(input.worktree, input.task.baseCommit, branch, reason).catch((error: unknown) => {
			log?.(
				`${what} could not checkpoint its work on ${branch}: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		const minutes = Math.max(1, Math.round((now - startedAt) / 60_000));
		log?.(
			`${what} reached its plan's limit after ${minutes}m, not an error: ${reason}. Its work is checkpointed on ${branch}; it resumes at ${clockText(resetsAt)}`,
		);
		plan.onWait?.({ taskId: input.task.id, armId: input.arm.id, provider, resetsAt, branch, reason });
		try {
			await clock.sleepUntil(resetsAt + (plan.graceMs ?? DEFAULT_GRACE_MS), input.signal);
		} catch {
			plan.onWait?.({ taskId: input.task.id, armId: input.arm.id, provider, resetsAt: undefined, branch, reason });
			return {
				steps,
				costUsd,
				ending: "timed-out",
				error: `the task was stopped while this arm waited for its plan to reset; its work is kept on ${branch}`,
				...(turns === undefined ? {} : { turns }),
				...(model ? { model: `${provider === "claude" ? "anthropic" : "openai"}/${model}` } : {}),
			};
		}
		plan.onWait?.({ taskId: input.task.id, armId: input.arm.id, provider, resetsAt: undefined, branch, reason });
		log?.(`${what} goes on after its plan's reset, from ${branch}`);
		prompt = resumePrompt(input.prompt, branch);
	}
}

/** One run of the harness on the plan: read its usage as it goes, and stop it at the task's share or a limit. */
async function runRound(
	input: ArmRunInput,
	harness: CliHarness,
	ready: string,
	env: NodeJS.ProcessEnv,
	plan: PlanArmOptions,
	prompt: string,
	expected: string | undefined,
	clock: PlanClock,
	network: boolean,
): Promise<Round> {
	const provider = harness.planProvider;
	const share = plan.shares.of(input.task.id, provider);
	const { model: asked, effort } = armModel(input.arm, undefined);
	const stream = harness.stream(asked, env);
	let limit: PlanLimit | undefined;
	let lastRejected: PlanLimit | undefined;
	let stop: PlanStop | undefined;
	let switched: string | undefined;
	let first: string | undefined = expected;
	let halt: (() => void) | undefined;
	const halted = () => halt?.();
	const observe = (reading: PlanReading | undefined) => {
		if (!reading) return;
		const kept = plan.store.record(reading);
		const verdict = share.observe(kept);
		if (verdict && !stop) {
			stop = verdict;
			halted();
		}
	};
	const sawModel = (name: unknown) => {
		if (typeof name !== "string" || !name || name === "<synthetic>") return;
		if (!first) {
			first = name;
			return;
		}
		if (!sameModel(first, name) && !switched) {
			switched = name;
			limit = lastRejected ?? { provider, window: "unknown", resetsAt: undefined, message: `it moved to ${name}` };
			halted();
		}
	};
	// Codex says its plan's windows only in its session file, found by the thread its first event names.
	let poll: NodeJS.Timeout | undefined;
	let session: string | undefined;
	let thread: string | undefined;
	const readSession = async () => {
		if (!session && thread)
			session = await findCodexSession(codexHome(env), thread, clock.now()).catch(() => undefined);
		if (!session) return;
		observe(await lastReadingInFile(session, clock.now()).catch(() => undefined));
	};
	const follow = (threadId: string) => {
		thread = threadId;
		poll = setInterval(() => void readSession(), plan.codexPollMs ?? 5_000);
		poll.unref?.();
		void readSession();
	};
	const run = startCli({
		command: ready,
		args: harness.args({
			prompt,
			cwd: input.worktree,
			...(asked ? { model: asked } : {}),
			...(effort ? { effort } : {}),
			budgetUsd: Number.POSITIVE_INFINITY,
			keepSession: true,
			...(network ? { network: true } : {}),
		}),
		cwd: input.worktree,
		env,
		onLine: (line) => {
			stream.add(line);
			// E7 (D-108): a question for the person stops the harness there; the arm runner parks it.
			if (stream.question) halted();
			const entry = parseJsonLine(line);
			if (!entry) return;
			if (provider === "claude") {
				observe(claudeReadingFromEvent(entry, clock.now()));
				const refused = claudeLimitFromEvent(entry);
				if (refused) {
					lastRejected = refused;
					// A model's own weekly bucket (Opus) refusing is met by Claude Code moving models; the model check stops it.
					if (refused.window !== "model_week" && !limit) {
						limit = refused;
						halted();
					}
				}
				if (entry.type === "system" && entry.subtype === "init") sawModel(entry.model);
				if (entry.type === "assistant" && isRecord(entry.message)) sawModel(entry.message.model);
			} else {
				if (entry.type === "thread.started" && typeof entry.thread_id === "string" && !poll)
					follow(entry.thread_id);
				if (entry.type === "turn.failed" || entry.type === "error") {
					const said = isRecord(entry.error) ? entry.error.message : (entry.message ?? entry.error);
					const refused = typeof said === "string" ? codexLimitFromText(said, clock.now()) : undefined;
					if (refused && !limit) {
						limit = refused;
						halted();
					}
				}
				if (typeof entry.model === "string") sawModel(entry.model);
			}
		},
	});
	halt = run.stop;
	const onAbort = () => run.stop();
	input.signal.addEventListener("abort", onAbort, { once: true });
	if (input.signal.aborted) run.stop();
	const exit = await run.done.finally(() => {
		input.signal.removeEventListener("abort", onAbort);
		if (poll) clearInterval(poll);
	});
	// The session's last words on the plan, once the run has ended.
	await readSession();
	if (!limit && !stop && stream.failure) {
		limit =
			provider === "claude"
				? claudeLimitFromText(stream.failure, lastRejected?.resetsAt)
				: codexLimitFromText(stream.failure, clock.now());
	}
	return {
		stream,
		code: exit.code,
		error: exit.error,
		stderr: exit.stderr,
		limit,
		stop,
		switched,
		model: first,
	};
}
