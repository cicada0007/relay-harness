/**
 * A TASK'S LOG AS TASK EVENTS (E1, D-104's amendment of 30 Oct 2026). The per-task log (`<queue>/tasks/<id>/log.jsonl`,
 * written by `@relay/supervisor`'s `TaskLogWriter`) read back as the redesign's `TaskEvent` stream, so a screen that
 * holds a `TaskView` replays a task from its log with `applyTaskEvent` (`reduce.ts`), exactly as it applies the live
 * events: Home, watch, the PR body and the reply on an issue all read the same log, so they never disagree (Main).
 *
 * What a line becomes:
 * - `state` is `task.state`; `proven` is `task.proven` with the checks Relay ran on the proven attempt; `stopped` is
 *   `task.stopped`; `waiting` with a known reset and plan is `task.waiting`; a pull request is `task.pr`.
 * - `start` is `arm.started`; `plan` is `arm.step`; `tokens` is `arm.usage`; `stall` and `active` set and clear the
 *   agent's `stalled` phase; `said` is its `said-done` phase with its change; `ended` is `arm.ended`; an `edit` adds to
 *   the agent's change so far (C04's "+36").
 * - Relay's `check` lines and its clean `run` lines about an agent are `proof.check` on that agent (C07); a verdict
 *   marks the agent's end proven (and picked) or not.
 * - `question` and `answer` are `task.question` and `task.answered`, and `closed` is `task.question.closed` (E7).
 * - The task's own phase follows its agents: `verifying` once Relay checks, else `said-done` once one said done, else
 *   `models-failing` while the model calls keep failing (`models-failing` until `models-answering`, 25 Nov 2026), else
 *   `stalled` while every agent still working is stalled (M02).
 * An agent's own `run` is on the record, and changes no view.
 */

import { streamTaskLog, type TaskLogEntry, type TaskStop } from "@relay/supervisor";
import type {
	ArmEnd,
	ArmView,
	ChangeSize,
	ModelsDown,
	PlanProvider,
	ProofCheck,
	StopView,
	TaskEvent,
	TaskPhase,
	TaskState,
} from "./view.js";

/** What the reader knows of one agent so far. */
interface ArmMemory {
	phase?: TaskPhase;
	ended?: ArmEnd;
	change: ChangeSize;
	files: Set<string>;
	checks: ProofCheck[];
}

/** Turns log entries into task events, in order, remembering what each later line needs. */
export class TaskLogReader {
	private state: TaskState = "queued";
	private phase: TaskPhase | undefined;
	private readonly arms = new Map<string, ArmMemory>();
	/** Relay's checks on a clean copy that name no agent: the queue's own gates. */
	private gates: ProofCheck[] = [];
	private checked = false;
	private picked: string | undefined;
	/** The queue's own worker said done: it has no row of its own, so its claim is the task's phase. */
	private saidByTask = false;
	private attempt: number | undefined;
	/** Whose model calls keep failing now, while they do (25 Nov 2026). */
	private modelsDown: ModelsDown | undefined;

	/** The events one line makes. */
	events(entry: TaskLogEntry): TaskEvent[] {
		const { taskId, at } = entry;
		const out: TaskEvent[] = [];
		switch (entry.kind) {
			case "state": {
				// A new attempt starts afresh; a run that resumes the same attempt keeps the agents an earlier run started.
				if (entry.state === "running" && entry.attempt !== undefined && entry.attempt !== this.attempt) {
					this.attempt = entry.attempt;
					this.newAttempt();
				}
				this.state = entry.state;
				if (entry.state === "proven") {
					const proof = {
						level: "L1" as const,
						...(this.picked ? { by: this.picked } : {}),
						...(entry.commit ? { commit: entry.commit } : {}),
						checks: (this.picked ? this.arms.get(this.picked)?.checks : undefined) ?? this.gates,
						notVerified: [],
					};
					// The attempt proven as its agent ended is the one handed over, unless the pick said another.
					const picked = this.picked ? this.arms.get(this.picked) : undefined;
					if (this.picked && picked?.ended && !picked.ended.picked) {
						picked.ended = { ...picked.ended, picked: true };
						out.push({ type: "arm.ended", taskId, at, arm: this.picked, ended: { ...picked.ended } });
					}
					out.push({ type: "task.proven", taskId, at, proof: structuredClone(proof) });
					if (entry.pullRequest) out.push({ type: "task.pr", taskId, at, pullRequest: { ...entry.pullRequest } });
					this.phase = undefined;
					return out;
				}
				if (entry.state === "stopped") {
					this.phase = undefined;
					// E6: the structured stop when the line has one (whose, kind, next, every agent's branch), else the reason.
					return [{ type: "task.stopped", taskId, at, stop: stopViewOf(entry.stop, entry.reason) }];
				}
				const provider = planProvider(entry.provider);
				if (entry.state === "waiting" && entry.resumesAt !== undefined && provider) {
					this.phase = undefined;
					return [{ type: "task.waiting", taskId, at, provider, resumesAt: entry.resumesAt }];
				}
				this.phase = entry.phase ?? (entry.state === "running" ? this.derivedPhase() : undefined);
				return [this.stateEvent(taskId, at, entry.state)];
			}
			case "start": {
				this.arms.set(entry.actor, { change: { files: 0, added: 0, removed: 0 }, files: new Set(), checks: [] });
				const plan = planProvider(entry.actor);
				const arm: ArmView = {
					name: entry.actor,
					model: entry.model,
					sandbox: entry.sandbox ?? String.fromCharCode(96 + this.arms.size),
					...(plan ? { plan: { provider: plan } } : {}),
				};
				out.push({ type: "arm.started", taskId, at, arm });
				break;
			}
			case "plan":
				out.push({
					type: "arm.step",
					taskId,
					at,
					arm: entry.actor,
					step: { index: entry.index, of: entry.of, text: entry.text },
				});
				break;
			case "tokens":
				out.push({ type: "arm.usage", taskId, at, arm: entry.actor, tokens: entry.tokens });
				break;
			case "stall":
			case "active": {
				const arm = this.arms.get(entry.actor);
				if (!arm) break;
				if (entry.kind === "stall") arm.phase = "stalled";
				else delete arm.phase;
				out.push({
					type: "arm.phase",
					taskId,
					at,
					arm: entry.actor,
					...(arm.phase ? { phase: arm.phase } : {}),
				});
				break;
			}
			case "models-failing":
				// 25 Nov 2026: the task's own, whoever's calls they are: the queue's worker has no row of its own.
				this.modelsDown = { who: entry.who, reason: entry.reason, since: at };
				break;
			case "models-answering":
				this.modelsDown = undefined;
				break;
			case "edit": {
				const arm = this.arms.get(entry.actor);
				if (!arm) break;
				arm.files.add(entry.path);
				arm.change = {
					files: arm.files.size,
					added: arm.change.added + (entry.added ?? 0),
					removed: arm.change.removed + (entry.removed ?? 0),
				};
				out.push({
					type: "arm.phase",
					taskId,
					at,
					arm: entry.actor,
					...(arm.phase ? { phase: arm.phase } : {}),
					change: { ...arm.change },
				});
				break;
			}
			case "said": {
				const arm = this.arms.get(entry.actor);
				if (arm) {
					arm.phase = "said-done";
					if (entry.change) arm.change = { ...entry.change };
					out.push({
						type: "arm.phase",
						taskId,
						at,
						arm: entry.actor,
						phase: "said-done",
						...(entry.change ? { change: { ...entry.change } } : {}),
					});
				} else {
					this.saidByTask = true;
				}
				break;
			}
			case "ended": {
				const arm = this.arms.get(entry.actor);
				if (!arm) break;
				if (entry.change) {
					arm.change = { ...entry.change };
					out.push({ type: "arm.phase", taskId, at, arm: entry.actor, change: { ...entry.change } });
				}
				// An agent that said done keeps that phase in the reader until Relay's verdict; its row shows its end.
				if (arm.phase === "stalled") delete arm.phase;
				arm.ended = {
					ending: entry.ending as ArmEnd["ending"],
					picked: false,
					...(entry.why ? { why: entry.why } : {}),
					...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
				};
				out.push({ type: "arm.ended", taskId, at, arm: entry.actor, ended: { ...arm.ended } });
				break;
			}
			case "run":
			case "check": {
				if (entry.actor !== "relay") break;
				const check = proofCheckOf(entry);
				if (!check) break;
				this.checked = true;
				const arm = entry.about ? this.arms.get(entry.about) : undefined;
				if (arm && entry.about) {
					arm.checks = upsert(arm.checks, check);
					out.push({ type: "proof.check", taskId, at, arm: entry.about, check: { ...check } });
				} else if (!entry.about) {
					this.gates = upsert(this.gates, check);
				}
				break;
			}
			case "verdict": {
				const about = entry.about;
				const arm = about ? this.arms.get(about) : undefined;
				if (entry.verdict === "proven" && about) {
					if (!entry.early) this.picked = about;
					else this.picked ??= about;
				}
				if (!arm || !about || !arm.ended) break;
				arm.ended =
					entry.verdict === "proven"
						? { ...arm.ended, proven: true, picked: entry.early ? arm.ended.picked : true }
						: {
								...arm.ended,
								proven: false,
								...(entry.failed && entry.failed.length > 0 && !arm.ended.why
									? { why: `failed: ${entry.failed.join(", ")}` }
									: {}),
							};
				delete arm.phase;
				out.push({ type: "arm.ended", taskId, at, arm: about, ended: { ...arm.ended } });
				break;
			}
			case "question":
				out.push({
					type: "task.question",
					taskId,
					at,
					question: {
						text: entry.text,
						choices: (entry.choices ?? []).map((label) => ({ label })),
						...(entry.recommended === undefined ? {} : { recommended: entry.recommended }),
						arm: entry.actor,
						askedAt: at,
						...(entry.blockedBy ? { blockedBy: entry.blockedBy } : {}),
						...(entry.command ? { command: entry.command } : {}),
						...(entry.why ? { reason: entry.why } : {}),
					},
				});
				return out;
			case "answer":
				out.push({
					type: "task.answered",
					taskId,
					at,
					answer: entry.text,
					...(entry.choice === undefined ? {} : { choice: entry.choice }),
				});
				return out;
			case "closed":
				out.push({ type: "task.question.closed", taskId, at, reason: entry.reason });
				return out;
		}
		// The task's own phase follows its agents while it is worked.
		if (this.state === "running" || this.state === "needs-answer") {
			const phase = this.derivedPhase();
			if (phase !== this.phase) {
				this.phase = phase;
				out.push(this.stateEvent(taskId, at, this.state));
			}
		}
		return out;
	}

	/** The task's state with its phase, and whose calls fail while that is the phase. */
	private stateEvent(taskId: string, at: number, state: TaskState): TaskEvent {
		return {
			type: "task.state",
			taskId,
			at,
			state,
			...(this.phase ? { phase: this.phase } : {}),
			...(this.phase === "models-failing" && this.modelsDown ? { modelsDown: { ...this.modelsDown } } : {}),
		};
	}

	private newAttempt(): void {
		this.modelsDown = undefined;
		this.arms.clear();
		this.gates = [];
		this.checked = false;
		this.picked = undefined;
		this.saidByTask = false;
		this.phase = undefined;
	}

	/**
	 * verifying once Relay checks; said-done once an agent said done; models-failing while the calls keep failing;
	 * stalled while every working agent is.
	 */
	private derivedPhase(): TaskPhase | undefined {
		if (this.checked) return "verifying";
		const arms = [...this.arms.values()];
		if (this.saidByTask || arms.some((arm) => arm.phase === "said-done")) return "said-done";
		if (this.modelsDown) return "models-failing";
		const working = arms.filter((arm) => !arm.ended);
		if (working.length > 0 && working.every((arm) => arm.phase === "stalled")) return "stalled";
		return undefined;
	}
}

/** Every event a log's entries make, in order. */
export function* taskEventsOfLog(entries: Iterable<TaskLogEntry>): Generator<TaskEvent> {
	const reader = new TaskLogReader();
	for (const entry of entries) yield* reader.events(entry);
}

/** A task's log, streamed from `<queue>/tasks/<id>/log.jsonl` as task events. A task with no log yields nothing. */
export async function* readTaskEvents(queueDir: string, taskId: string): AsyncGenerator<TaskEvent> {
	const reader = new TaskLogReader();
	for await (const entry of streamTaskLog(queueDir, taskId)) yield* reader.events(entry);
}

/** A log line's stop as the view's (E6): the structured stop as it is, or the line's reason alone. */
export function stopViewOf(stop: TaskStop | undefined, reason?: string): StopView {
	if (!stop) return { cause: reason ?? "stopped" };
	return {
		cause: stop.cause,
		whose: stop.whose,
		...(stop.kind ? { kind: stop.kind } : {}),
		...(stop.next ? { next: stop.next } : {}),
		...(stop.branch ? { branch: stop.branch } : {}),
		...(stop.branches && stop.branches.length > 0 ? { branches: stop.branches.map((each) => ({ ...each })) } : {}),
		...(stop.missing ? { missing: stop.missing } : {}),
		...(stop.mainRed ? { mainRed: { ...stop.mainRed, failing: [...stop.mainRed.failing] } } : {}),
		...(stop.limit ? { limit: { ...stop.limit } } : {}),
	};
}

function planProvider(name: string | undefined): PlanProvider | undefined {
	return name === "claude" || name === "codex" ? name : undefined;
}

/** A Relay check line, or a clean run of Relay's, as the check the task view shows. */
function proofCheckOf(entry: TaskLogEntry): ProofCheck | undefined {
	if (entry.kind === "check") {
		return {
			name: entry.name,
			kind: checkKind(entry.check),
			passed: entry.passed,
			...(entry.detail ? { detail: entry.detail } : {}),
		};
	}
	if (entry.kind === "run" && entry.clean) {
		return {
			name: entry.command,
			kind: "project",
			passed: entry.timedOut ? false : entry.exitCode === null ? null : entry.exitCode === 0,
			detail: entry.timedOut ? "timed out" : entry.exitCode === null ? "no exit code" : `exit ${entry.exitCode}`,
		};
	}
	return undefined;
}

function checkKind(kind: string): ProofCheck["kind"] {
	return kind === "reproduce" || kind === "integrity" || kind === "requirement" || kind === "review"
		? kind
		: "project";
}

function upsert(checks: readonly ProofCheck[], check: ProofCheck): ProofCheck[] {
	const at = checks.findIndex((each) => each.name === check.name);
	return at < 0 ? [...checks, check] : checks.map((each, index) => (index === at ? check : each));
}
