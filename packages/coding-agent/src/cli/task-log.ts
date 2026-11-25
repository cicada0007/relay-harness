/**
 * A TASK'S LOG, ONE LINE PER THING THAT HAPPENED (V1 of the redesign, Main §10 "every command run, with exit codes").
 * `relay log` prints it, `relay watch` follows it. Two sources give the same lines:
 *   - the redesign's `TaskEvent` stream (`core/tasks/view.ts`), which the fixtures and, from lane E1, the engine write;
 *   - today's queue run logs (`<queue>/runs/<run>/events.jsonl`), where the supervisor and the meta-harness write a
 *     task's tries, the agents chosen, every check command with its exit code, and how the task ended.
 * A line holds facts and a few plain words; nothing here reads a file.
 */

import { tryWord } from "@relay/supervisor";
import type { HarnessId } from "../core/meta/types.js";
import { windowShareShortWords } from "../core/plan-usage/words.js";
import { modelsFailingLogWords } from "../core/queue/models-trouble.js";
import { armName, type LoggedTaskEvent, modelId } from "../core/tasks/from-records.js";
import type { ProofCheck, TaskEvent, TaskPhase, TaskState } from "../core/tasks/view.js";

/** One line of a task's log. */
export interface TaskLogLine {
	/** Milliseconds since the epoch. */
	at: number;
	taskId: string;
	/** Who did it: an agent ("claude", "codex", "relay"), or unset for Relay itself. */
	who?: string;
	text: string;
	/** A command's exit code, when the line is a command Relay ran. */
	exit?: number | null;
}

const STATE_WORDS: Record<TaskState, string> = {
	queued: "queued",
	running: "working",
	waiting: "waiting for a plan's limit to reset",
	"needs-answer": "needs your answer",
	stopped: "stopped",
	proven: "proven",
};

const PHASE_WORDS: Record<TaskPhase, string> = {
	"said-done": "said done · not verified yet",
	verifying: "verifying · Relay checks the work on a clean copy",
	stalled: "no output for a while",
	"models-failing": "waiting · the models aren't answering",
};

/** The lines of the redesign's event stream. Plan usage belongs to no task and has no line. */
export function logLinesOfEvents(events: readonly TaskEvent[]): TaskLogLine[] {
	return events.flatMap((event): TaskLogLine[] => {
		if (event.type === "plan.usage") return [];
		const line = (text: string, who?: string, exit?: number | null): TaskLogLine => ({
			at: event.at,
			taskId: event.taskId,
			...(who ? { who } : {}),
			text,
			...(exit === undefined ? {} : { exit }),
		});
		switch (event.type) {
			case "task.state":
				return [line(event.phase ? PHASE_WORDS[event.phase] : STATE_WORDS[event.state])];
			case "task.requirements":
				return event.requirements.map((requirement) => line(`${requirement.id}  ${requirement.text}`));
			case "arm.started":
				return [line(`started · ${event.arm.model} · sandbox ${event.arm.sandbox}`, event.arm.name)];
			case "arm.step":
				return [line(`plan ${event.step.index}/${event.step.of} · ${event.step.text}`, event.arm)];
			case "arm.usage": {
				const parts = [
					...(event.tokens === undefined ? [] : [`${tokenWords(event.tokens)} tokens`]),
					...(event.usage5hPct === undefined ? [] : [windowShareShortWords(event.usage5hPct)]),
				];
				return parts.length > 0 ? [line(parts.join(" · "), event.arm)] : [];
			}
			case "arm.phase": {
				const parts = [
					...(event.phase ? [PHASE_WORDS[event.phase]] : []),
					...(event.change ? [changeWords(event.change)] : []),
				];
				return parts.length > 0 ? [line(parts.join(" · "), event.arm)] : [];
			}
			case "arm.ended": {
				const proven =
					event.ended.proven === true ? "✓ tests pass" : event.ended.proven === false ? "✗ checks failed" : "";
				const parts = [
					event.ended.ending,
					...(proven ? [proven] : []),
					...(event.ended.picked ? ["picked"] : []),
					...(event.ended.why ? [event.ended.why] : []),
					...(event.branch ? [`kept on ${event.branch}`] : []),
				];
				return [line(parts.join(" · "), event.arm)];
			}
			case "proof.check":
				return [line(checkWords(event.check), event.arm, exitOf(event.check.detail))];
			case "task.question":
				return [line(`asks: ${event.question.text}`, event.question.arm)];
			case "task.answered":
				return [line(`answered: ${event.answer}`, "you")];
			case "task.question.closed":
				return [line(`question closed · ${event.reason}`)];
			case "task.proven":
				return [
					line(
						`✓ done · tests pass${event.proof.by ? ` · ${event.proof.by}` : ""}${event.proof.commit ? ` on ${event.proof.commit}` : ""}`,
					),
				];
			case "task.stopped":
				return [line(`stopped ✗ · ${event.stop.cause}`)];
			case "task.waiting":
				return [line(`waiting for ${event.provider}'s 5-hour window to reset`)];
			case "task.pr":
				return [
					line(
						`PR #${event.pullRequest.number}${event.pullRequest.draft ? " (draft)" : ""} · ${event.pullRequest.url}`,
					),
				];
		}
		return [];
	});
}

/**
 * The lines of today's run logs, for one task or for every task when `taskId` is unset. Arms are named the way rows
 * name them, from the latest `meta.route` before the line. Lines that only the panel needs (setup, sandboxes, release
 * pins) are left out.
 */
export function logLinesOfRecords(events: readonly LoggedTaskEvent[], taskId?: string): TaskLogLine[] {
	const armNames = new Map<string, string>();
	const lines: TaskLogLine[] = [];
	for (const event of events) {
		if (!event.taskId || (taskId !== undefined && event.taskId !== taskId)) continue;
		const at = Date.parse(event.ts ?? "") || 0;
		const push = (text: string, who?: string, exit?: number | null) =>
			lines.push({
				at,
				taskId: event.taskId!,
				...(who ? { who } : {}),
				text,
				...(exit === undefined ? {} : { exit }),
			});
		const arm = (id: unknown): string | undefined =>
			typeof id === "string" ? (armNames.get(`${event.taskId}\u0000${id}`) ?? id) : undefined;
		switch (event.type) {
			case "attempt.started":
				push(
					`${tryWord(numberOr(event.attempt, 1))} started on ${stringOr(event.branch, "its branch")}${typeof event.base === "string" ? ` from ${event.base}` : ""}`,
				);
				break;
			case "meta.route": {
				const arms = Array.isArray(event.arms) ? event.arms : [];
				const chosen: string[] = [];
				for (const item of arms) {
					if (!isRecord(item) || typeof item.id !== "string" || typeof item.harness !== "string") continue;
					const name = armName(item.harness as HarnessId);
					armNames.set(`${event.taskId}\u0000${item.id}`, name);
					chosen.push(typeof item.model === "string" ? `${name} (${modelId(item.model)})` : name);
				}
				const profile =
					typeof event.kind === "string" && typeof event.difficulty === "string"
						? ` · ${event.kind} · ${event.difficulty}`
						: "";
				push(`agents chosen: ${chosen.length > 0 ? chosen.join(", ") : "none"}${profile}`);
				break;
			}
			case "attempt.progress": {
				const tools = numberOr(event.toolCalls, 0);
				push(
					`turn ${numberOr(event.turn, 0)} · ${tools} tool ${tools === 1 ? "call" : "calls"}${event.changed === true ? " · changed files" : ""}`,
				);
				break;
			}
			case "check.runner":
				push(`checks ran ${typeof event.kind === "string" ? `on ${event.kind}` : "elsewhere"}`);
				break;
			case "attempt.finished": {
				push(`${tryWord(numberOr(event.attempt, 1))} ended: ${outcomeWord(stringOr(event.outcome, "unknown"))}`);
				for (const gate of Array.isArray(event.gates) ? event.gates : []) {
					if (!isRecord(gate) || typeof gate.command !== "string") continue;
					const exit = typeof gate.exitCode === "number" ? gate.exitCode : null;
					const seconds = typeof gate.durationMs === "number" ? ` · ${(gate.durationMs / 1000).toFixed(1)}s` : "";
					push(
						`$ ${gate.command}  ${gate.timedOut === true ? "timed out" : `exit ${exit ?? "none"}`}${seconds}`,
						undefined,
						exit,
					);
				}
				break;
			}
			case "meta.proven":
				push(
					`✓ done${typeof event.reason === "string" && event.reason ? ` · ${event.reason}` : ""}`,
					arm(event.arm),
				);
				break;
			case "meta.pick":
				push(typeof event.picked === "string" ? `picked ${arm(event.picked)}` : "no attempt picked");
				break;
			case "task.verified":
				push(`✓ done${typeof event.pullRequest === "string" ? ` · ${event.pullRequest}` : ""}`);
				break;
			case "task.parked":
				push(`stopped ✗ · ${stringOr(event.reason, "set aside")}`);
				break;
			case "task.retry":
				push(
					`not proven${typeof event.failingCommand === "string" ? `: ${event.failingCommand} failed` : ""}; it gets another try`,
				);
				break;
			case "task.cancelled":
				push(`stopped by you${typeof event.note === "string" && event.note ? ` · ${event.note}` : ""}`);
				break;
			case "task.requeued":
			case "task.interrupted":
				// 20 Nov 2026: a task that waits (a plan's limit, Relay's models paused) says why, and what to do now.
				push(
					event.type === "task.requeued" && event.waiting === true && typeof event.reason === "string"
						? `waits · ${event.reason}`
						: "back in the queue; the next run goes on with it",
				);
				break;
			case "task.paused":
				push("paused at the end of its turn");
				break;
			case "models.failing":
				// 25 Nov 2026: once per streak of failing calls, not per call.
				push(
					modelsFailingLogWords({
						who: stringOr(event.who, "The models"),
						reason: stringOr(event.reason, "an error on every call"),
					}),
				);
				break;
			case "models.answering":
				push("the models answer again · working");
				break;
			case "control.applied":
				push(`your ${stringOr(event.action, "command")} reached it`);
				break;
			// E7 (D-108): a question an agent parked, its answer, and a question that closed itself.
			case "task.question":
				push(`asks: ${stringOr(event.text, "a question")}`, arm(event.arm));
				break;
			case "task.answered":
				push(`answered: ${stringOr(event.answer, "")}`, "you");
				break;
			case "task.question.closed":
				push(`question closed · ${stringOr(event.reason, "it closed")}`);
				break;
		}
	}
	return lines;
}

/** How a try ended, in the spec's words (§6): the record keeps "verified", "parked" and the rest. */
function outcomeWord(outcome: string): string {
	return (
		{ verified: "done", parked: "needs you", error: "stopped", stopped: "stopped", failed: "checks failed" }[
			outcome
		] ?? outcome
	);
}

function checkWords(check: ProofCheck): string {
	const mark = check.passed === true ? "✓" : check.passed === false ? "✗" : "…";
	return `${mark} ${check.name}${check.detail ? `  ${check.detail}` : ""}`;
}

/** "exit 0 · 419 passed" is exit 0; a check with no exit in its detail has none. */
function exitOf(detail: string | undefined): number | undefined {
	const match = detail?.match(/\bexit (\d+)\b/u);
	return match?.[1] === undefined ? undefined : Number(match[1]);
}

export function tokenWords(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

export function changeWords(change: { files: number; added: number; removed: number }): string {
	return `${change.files} ${change.files === 1 ? "file" : "files"} +${change.added} −${change.removed}`;
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
	return typeof value === "string" && value ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
