/**
 * Learning from chat (D-96): what the person types in Relay's chat, read by `detect.ts`'s rules and learned into the
 * client model. Statements are learned at once; a correction is learned once it has been made twice.
 *
 * Only what the person typed at Relay's own chat comes here: never a queue task's prompt (that is Relay's, from a task
 * or an issue), another agent's message, or a tool's output. A long message may hold text the person pasted from
 * somewhere else, so what it says is held for their Keep or Forget rather than used.
 *
 * With the switch off nothing is read or written.
 */

import { detectChatFindings } from "./detect.js";
import {
	type ClientCandidate,
	type ClientFact,
	type ClientProjectRef,
	clientProjectOf,
	clip,
	learnClientFacts,
	noteCorrection,
	readClientModel,
	writeClientModel,
} from "./model.js";
import { clientModelEnabled } from "./switch.js";

/** A message longer than this, or with more lines, may hold text someone else wrote. */
const PASTED_CHARS = 1_200;
const PASTED_LINES = 15;
const PASTED = "it was in a long message, which may hold text someone else wrote";

export interface ChatContext {
	agentDir: string;
	/** Where the chat runs, for the project a fact about the project is about. */
	cwd: string;
	sessionId?: string;
	now?: number;
	/** Whether the switch is on; RELAY_CLIENT_MODEL unless a caller says. */
	enabled?: boolean;
}

/** What one message taught Relay, for the line the chat shows. */
export interface ChatLearned {
	fact: ClientFact;
	/** It waits for the person's Keep. */
	held: boolean;
	/** The older fact it replaced. */
	replaced?: ClientFact;
}

/** Learns what a message says about the person. Writes nothing when it says nothing, or when the switch is off. */
export function learnFromChat(message: string, context: ChatContext): ChatLearned[] {
	if (!(context.enabled ?? clientModelEnabled())) return [];
	const findings = detectChatFindings(message);
	if (findings.statements.length === 0 && findings.corrections.length === 0) return [];
	const now = context.now ?? Date.now();
	const pasted = message.length > PASTED_CHARS || message.split("\n").length > PASTED_LINES;
	const needsProject = [...findings.statements, ...findings.corrections].some((each) => each.scope === "project");
	const project: ClientProjectRef | undefined = needsProject ? clientProjectOf(context.cwd) : undefined;
	// Outside a repository there is no project for it to be about: it is about the person.
	const scoped = <T extends { scope: "person" | "project" }>(each: T): T =>
		each.scope === "project" && !project ? { ...each, scope: "person" } : each;
	findings.statements = findings.statements.map(scoped);
	findings.corrections = findings.corrections.map(scoped);
	const model = readClientModel(context.agentDir, now);
	const session = context.sessionId ? context.sessionId.slice(0, 8) : undefined;
	const candidates: ClientCandidate[] = findings.statements.map((finding) => ({
		text: finding.text,
		kind: finding.kind,
		topic: finding.topic,
		value: finding.value,
		scope: finding.scope,
		confidence: finding.confidence,
		explicit: !pasted,
		...(pasted ? { held: PASTED } : {}),
		source: {
			kind: "chat",
			words: `you said "${clip(finding.said, 80)}" in chat`,
			...(session ? { session } : {}),
			said: clip(finding.said, 200),
		},
	}));
	for (const correction of findings.corrections) {
		const promoted = noteCorrection(
			model,
			{ ...correction, ...(pasted ? { held: PASTED } : {}) },
			{ ...(project ? { project } : {}), ...(session ? { session } : {}), said: clip(correction.said, 200), now },
		);
		if (promoted) candidates.push(promoted);
	}
	const result = learnClientFacts(model, candidates, { ...(project ? { project } : {}), now });
	writeClientModel(context.agentDir, model);
	const replacedBy = new Map(model.history.filter((entry) => entry.replacedAt === now).map((e) => [e.replacedBy, e]));
	return [
		...result.learned.map((fact) => ({
			fact,
			held: false,
			...(replacedBy.get(fact.id) ? { replaced: replacedBy.get(fact.id)?.fact } : {}),
		})),
		...result.held.map((fact) => ({ fact, held: true })),
	];
}

/** The one line the chat shows after a message taught Relay something, or undefined when it taught nothing new. */
export function chatLearnedLine(learned: readonly ChatLearned[], command = "/me"): string | undefined {
	const live = learned.filter((each) => !each.held);
	const held = learned.filter((each) => each.held);
	const quote = (facts: readonly ChatLearned[]) => facts.map((each) => lower(each.fact.text)).join("; ");
	if (live.length > 0) {
		const replaced = live.flatMap((each) => (each.replaced ? [lower(each.replaced.text)] : []));
		return `Relay will remember: ${quote(live)}${replaced.length > 0 ? ` (instead of: ${replaced.join("; ")})` : ""}. ${command} shows what Relay knows about you.`;
	}
	if (held.length > 0) {
		return `Relay noted ${quote(held)}, and waits for you to keep it before using it: ${command}.`;
	}
	return undefined;
}

function lower(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1);
}
