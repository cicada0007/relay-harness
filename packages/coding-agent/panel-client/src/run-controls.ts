/**
 * What a run page's header controls may do now (DASHBOARD §7, DASH-10): Pause, Resume, Message and Stop, each on or off
 * with the reason it is off, and the one line that says what is happening.
 *
 * Worked out from the run's answer alone (its state and `controls`), so the page offers a control only when the engine
 * would act on it, and a page a stream just redrew shows the same as a page opened fresh.
 *
 * ── PAUSING IS A STATE OF ITS OWN ──
 *
 * A pause stops each attempt at the end of its turn, which can take a while. Until the attempt reaches it, the run is
 * "pausing": Pause is off (it was asked), Resume calls the pause off, and Message is off, because a session about to
 * stop would not read it.
 */

import type { PanelRunAttempt, PanelRunDetail } from "../../src/panel/api-types.js";

export interface ControlState {
	enabled: boolean;
	/** What the control does when it is on, or why it is off. */
	title: string;
}

export interface RunControlStates {
	chip: { status: string; label: string };
	pause: ControlState;
	resume: ControlState;
	message: ControlState;
	stop: ControlState;
	/** The attempts a message can reach: running, and not pausing. */
	messageable: PanelRunAttempt[];
	/** What is happening, when a control changed it. */
	note?: string;
}

export function runControlStates(detail: PanelRunDetail): RunControlStates {
	const { run, controls } = detail;
	const live = detail.state === "running";
	const pausing = controls.working.filter((attempt) => attempt.pausing);
	const messageable = controls.working.filter((attempt) => !attempt.pausing);
	const paused = controls.queuePaused;
	const ended = "The run is not working now.";

	const chip = run.finishedAt
		? { status: "verified", label: (run.stopReason ?? "finished").replaceAll("_", " ") }
		: !live
			? { status: "paused", label: "stopped without finishing" }
			: pausing.length > 0
				? { status: "paused", label: "pausing at the end of the turn" }
				: paused
					? { status: "paused", label: "paused, stopping" }
					: { status: "running", label: "running" };

	const pause: ControlState = !live
		? { enabled: false, title: `${ended} Pause its queue on the queue page.` }
		: paused && messageable.length === 0
			? {
					enabled: false,
					title:
						pausing.length > 0
							? "Pausing: the attempt stops at the end of its current turn."
							: "The queue is paused: this run starts no new task.",
				}
			: {
					enabled: true,
					title: "Pause the queue: each running attempt stops at the end of its turn, and the next run resumes it.",
				};

	const resume: ControlState = controls.quarantined
		? { enabled: false, title: "The repository is quarantined. Lift the quarantine on its queue page first." }
		: !paused
			? { enabled: false, title: "Nothing is paused." }
			: {
					enabled: true,
					title:
						live && pausing.length > 0
							? "Call off the pause: the attempt goes on without stopping."
							: "Resume the queue, so a run takes its tasks again.",
				};

	const message: ControlState = !live
		? { enabled: false, title: `${ended} No attempt would read a message.` }
		: controls.working.length === 0
			? { enabled: false, title: "The run is between tasks: no attempt would read a message." }
			: messageable.length === 0
				? {
						enabled: false,
						title: "The attempt is pausing and would stop before reading a message. Resume first.",
					}
				: { enabled: true, title: "Tell the running attempt something. It reads it at the end of its turn." };

	const stop: ControlState = live
		? { enabled: true, title: "Stop the run now: its attempts go back to the queue and resume on the next run." }
		: { enabled: false, title: ended };

	return { chip, pause, resume, message, stop, messageable, ...noteOf(detail, pausing) };
}

function noteOf(detail: PanelRunDetail, pausing: PanelRunAttempt[]): { note?: string } {
	const { controls } = detail;
	const paused = controls.queuePaused;
	const reason = paused?.reason ? ` (${paused.reason})` : "";
	if (detail.state === "running" && pausing.length > 0) {
		const ids = pausing.map((attempt) => attempt.taskId).join(", ");
		const one = pausing.length === 1;
		return {
			note: `Pausing ${ids}${reason}: ${one ? "it stops" : "they stop"} at the end of the current turn and ${one ? "goes" : "go"} back to the queue, and the run stops. The next run resumes ${one ? "its session" : "their sessions"}. Resume calls the pause off.`,
		};
	}
	if (detail.state === "running" && paused) {
		return { note: `The queue is paused${reason}, so this run starts no new task and stops.` };
	}
	if (paused && !controls.quarantined) {
		return { note: `The queue is paused${reason}. Resume it, then start a run to go on.` };
	}
	return {};
}
