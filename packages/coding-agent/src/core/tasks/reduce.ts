/**
 * A TASK VIEW, ONE EVENT AT A TIME (E1, D-104's amendment of 30 Oct 2026). `applyTaskEvent` applies one `TaskEvent` to
 * a `TaskView` and returns the new view; the old one is never changed, so a screen can keep the one it drew. The chat's
 * live blocks (C04, C06, C07), the board (M02) and `relay watch` hold a view and apply each event as it comes, from the
 * engine or from the task's log (`log.ts`).
 *
 * The rules, where an event says less than the view holds:
 * - A state change clears what belonged to the state it left: the question once it is not `needs-answer`, the stop
 *   once it is not `stopped`, the resume time once it is not `waiting`. A phase only stays while the task is worked.
 * - Agents are named as rows name them ("codex"); an event about an agent the view does not hold changes nothing.
 * - An agent's end clears its phase; its checks while Relay verifies it go on the agent (C07), a check of the same name
 *   replacing the one before.
 * - `plan.usage` is about a plan, not a task, and leaves the view as it is.
 */

import type { ArmView, ProofCheck, TaskEvent, TaskPhase, TaskState, TaskView } from "./view.js";

/** The view after one event. Events of another task change nothing. */
export function applyTaskEvent(view: TaskView, event: TaskEvent): TaskView {
	if (event.type === "plan.usage" || event.taskId !== view.id) return view;
	const next: TaskView = { ...view, times: { ...view.times, updatedAt: Math.max(view.times.updatedAt, event.at) } };
	switch (event.type) {
		case "task.state": {
			const moved = withState(next, event.state, event.phase, event.at);
			// 25 Nov 2026: whose calls fail goes with the phase that says they do, and only with it.
			return moved.phase === "models-failing" && event.modelsDown
				? { ...moved, modelsDown: { ...event.modelsDown } }
				: moved;
		}
		case "task.requirements":
			return { ...next, requirements: event.requirements.map((requirement) => ({ ...requirement })) };
		case "arm.started": {
			const arms = next.arms.filter((arm) => arm.name !== event.arm.name);
			const started = withStart(next, event.at);
			return { ...started, arms: [...arms, structuredClone(event.arm)] };
		}
		case "arm.step":
			return withArm(next, event.arm, (arm) => ({ ...arm, step: { ...event.step } }));
		case "arm.usage":
			return withArm(next, event.arm, (arm) => ({
				...arm,
				...(event.tokens === undefined ? {} : { tokens: event.tokens }),
				...(event.usage5hPct === undefined ? {} : { usage5hPct: event.usage5hPct }),
			}));
		case "arm.phase":
			return withArm(next, event.arm, (arm) => {
				const { phase: _phase, ...rest } = arm;
				return {
					...rest,
					...(event.phase ? { phase: event.phase } : {}),
					...(event.change ? { change: { ...event.change } } : {}),
				};
			});
		case "arm.ended":
			return withArm(next, event.arm, (arm) => {
				const { phase: _phase, ...rest } = arm;
				return {
					...rest,
					ended: { ...event.ended },
					...(event.branch ? { branch: event.branch } : {}),
				};
			});
		case "proof.check":
			return withArm(next, event.arm, (arm) => ({ ...arm, checks: upsertCheck(arm.checks ?? [], event.check) }));
		case "task.question":
			return withState({ ...next, question: structuredClone(event.question) }, "needs-answer", view.phase, event.at);
		case "task.answered": {
			const { question: _question, ...rest } = next;
			return rest;
		}
		case "task.question.closed": {
			// E7: nothing waits on it any more; a task that only waited on it is worked again.
			const { question: _question, ...rest } = next;
			return rest.state === "needs-answer" ? withState(rest, "running", view.phase, event.at) : rest;
		}
		case "task.proven": {
			const proven = withState(next, "proven", undefined, event.at);
			return { ...proven, proof: structuredClone(event.proof) };
		}
		case "task.stopped": {
			const stopped = withState(next, "stopped", undefined, event.at);
			// E6: every agent's kept branch goes on its row too (C10 "What each agent tried").
			const branches = event.stop.branches ?? [];
			const arms = stopped.arms.map((arm) => {
				const kept = branches.find((each) => each.arm === arm.name)?.branch;
				return kept ? { ...arm, branch: kept } : arm;
			});
			return { ...stopped, arms, stop: structuredClone(event.stop) };
		}
		case "task.waiting": {
			const waiting = withState(next, "waiting", undefined, event.at);
			return { ...waiting, resumesAt: event.resumesAt };
		}
		case "task.pr":
			return { ...next, pullRequest: { ...event.pullRequest } };
	}
}

/** Every event in order: the view after the last. */
export function reduceTaskEvents(view: TaskView, events: Iterable<TaskEvent>): TaskView {
	let current = view;
	for (const event of events) current = applyTaskEvent(current, event);
	return current;
}

/** The view in `state`, with what belonged to the state it left cleared. */
function withState(view: TaskView, state: TaskState, phase: TaskPhase | undefined, at: number): TaskView {
	const { phase: _phase, question, stop, resumesAt, modelsDown, ...rest } = view;
	const next: TaskView = {
		...rest,
		state,
		...(phase && (state === "running" || state === "needs-answer") ? { phase } : {}),
		...(question && state === "needs-answer" ? { question } : {}),
		...(stop && state === "stopped" ? { stop } : {}),
		...(resumesAt !== undefined && state === "waiting" ? { resumesAt } : {}),
		...(modelsDown && phase === "models-failing" && (state === "running" || state === "needs-answer")
			? { modelsDown }
			: {}),
	};
	if (state === "running" || state === "needs-answer") return withStart(next, at);
	if ((state === "proven" || state === "stopped") && next.times.finishedAt === undefined) {
		return { ...next, times: { ...next.times, finishedAt: at } };
	}
	return next;
}

function withStart(view: TaskView, at: number): TaskView {
	return view.times.startedAt === undefined ? { ...view, times: { ...view.times, startedAt: at } } : view;
}

function withArm(view: TaskView, name: string, change: (arm: ArmView) => ArmView): TaskView {
	if (!view.arms.some((arm) => arm.name === name)) return view;
	return { ...view, arms: view.arms.map((arm) => (arm.name === name ? change(arm) : arm)) };
}

function upsertCheck(checks: readonly ProofCheck[], check: ProofCheck): ProofCheck[] {
	const at = checks.findIndex((each) => each.name === check.name);
	if (at < 0) return [...checks, { ...check }];
	return checks.map((each, index) => (index === at ? { ...check } : each));
}
