/**
 * "What Relay learned" (D-90), as one line per lesson: what the panel's Learning page and the self record show. Held
 * lessons come first, each with Keep and Forget; then the lessons in use; then the ones refused. Nothing here leaves
 * the machine.
 */

import type { PanelLessonProposal } from "../../panel/api-types.js";
import { type LessonProposal, listProposals } from "./proposals.js";

const VIA_WORDS: Record<LessonProposal["origin"]["via"], string> = {
	refine: "/refine",
	"auto-refine": "automatic refine",
	kernel: "the Python kernel",
	extension: "an extension",
	rollback: "a rollback",
	outside: "outside the gate",
	before: "before the gate was on",
	you: "you",
};

const ORDER: Record<LessonProposal["status"], number> = {
	held: 0,
	refused: 1,
	live: 2,
	removed: 3,
	replaced: 4,
	forgotten: 5,
	expired: 6,
};

function sourceLine(proposal: LessonProposal): string {
	const parts = [VIA_WORDS[proposal.origin.via] ?? proposal.origin.via];
	const task = proposal.origin.task;
	if (task) parts.push(`task ${task.id}${task.title ? ` "${task.title}"` : ""}`);
	else if (proposal.origin.sessionId) parts.push(`session ${proposal.origin.sessionId.slice(0, 8)}`);
	return parts.join(", ");
}

function taintLine(proposal: LessonProposal): string {
	const { taint } = proposal;
	if (!taint.tainted) return "clean";
	if (taint.how === "unknown") return "tainted: nobody can say what its session read";
	const first = taint.marks[0]?.what ?? "untrusted input";
	const more = taint.marks.length - 1 + taint.more;
	return `tainted: its session read ${first}${more > 0 ? ` and ${more} more` : ""}`;
}

function gateLine(proposal: LessonProposal): string {
	if (proposal.gate.held) return proposal.gate.held;
	if (proposal.origin.via === "before") return "in use: it was in the store before the gate was on";
	if (proposal.decidedBy === "you") return "in use: you kept it";
	return `passed: checks passed, ${proposal.gate.replay.status}`;
}

export function lessonLine(proposal: LessonProposal): PanelLessonProposal {
	return {
		id: proposal.id,
		key: proposal.key,
		title: proposal.title,
		status: proposal.status,
		why: proposal.why,
		source: sourceLine(proposal),
		model: proposal.model,
		tainted: proposal.taint.tainted,
		taint: taintLine(proposal),
		gate: gateLine(proposal),
		createdAt: Date.parse(proposal.createdAt) || 0,
		expiresAt: Date.parse(proposal.expiresAt) || 0,
		canKeep: proposal.status === "held" || (proposal.status === "live" && proposal.decidedBy !== "you"),
		canForget: proposal.status === "held" || proposal.status === "refused" || proposal.status === "live",
	};
}

/** The working set as lines, the ones waiting on the person first. Archived lessons are not listed. */
export function lessonLines(harnessDir: string): PanelLessonProposal[] {
	return listProposals(harnessDir)
		.filter((proposal) => proposal.status === "held" || proposal.status === "live" || proposal.status === "refused")
		.sort((left, right) => ORDER[left.status] - ORDER[right.status] || right.createdAt.localeCompare(left.createdAt))
		.map(lessonLine);
}
