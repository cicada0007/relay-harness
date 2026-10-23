/**
 * Which lessons on this machine may be shared (D-94). A lesson qualifies only when all of these hold:
 *
 * - **It is accepted**: live in the store with the content the gate let in (D-90), and the gate passed it itself. A
 *   lesson the gate held and a person then kept is the person's to use, not one to hand to every other Relay.
 * - **It is clean**: its session read nothing untrusted before it was planned (D-90's taint).
 * - **It is proven here**: used in at least `MIN_PASSING_TASKS` (3) different queue tasks that then passed their checks,
 *   counted since this version of it went live.
 * - **It is a lesson, not code**: a prompt note, a memory or a sub-agent spec. A skill entry is a pointer to Python code
 *   on this machine, and code is never shared.
 * - **It still passes the gate's checks** today (no secret, no instruction to skip checks or send data away, short
 *   enough), and **redaction leaves no path or name in it** (`redact.ts`).
 *
 * Nothing here writes or sends anything. With the learning gate off nothing qualifies: without it, nothing records
 * which model wrote a lesson or what its session read.
 */

import { createHash } from "node:crypto";
import { getModels, getProviders, type KnownProvider } from "@relay/ai";
import { knownSecretValues, runSafetyChecks } from "../learning/checks.js";
import { lessonHash } from "../learning/hash.js";
import {
	gateStarted,
	type LessonProposal,
	listProposals,
	type VerifiedUse,
	verifiedUses,
} from "../learning/proposals.js";
import { learningGateOnIn } from "../learning/session.js";
import { getGlobalHarnessStateDir, loadHarnessState, type RefinementKind } from "../refinement/refinement.js";
import { type MachineNames, machineNames, screenLesson } from "./redact.js";

/** Tasks that used a lesson and then passed their checks, before it may be shared. */
export const MIN_PASSING_TASKS = 3;

export const SHAREABLE_KINDS: readonly RefinementKind[] = ["prompt", "memory", "subagent"];

/** One lesson exactly as it is sent: the lesson's words, its kind, the model tag, and its pass count. */
export interface SharedLesson {
	kind: "prompt" | "memory" | "subagent";
	title: string;
	text: string;
	/** `provider/model-id` for a public provider's catalogued model, `provider/other` for another of its models, else `unknown`. */
	model: string;
	/** Different queue tasks that used it and then passed their checks, on this machine. */
	passes: number;
}

export interface QualifiedLesson {
	/** `memory:build_command`, this machine's own id for it. Never sent. */
	key: string;
	lesson: SharedLesson;
	/** sha256 over kind, title and text as sent: how this machine remembers what it sent. */
	hash: string;
	/** Placeholders redaction put in it. */
	replaced: string[];
}

/** A lesson that will not be shared, and why, for the person on this machine only. */
export interface UnsharedLesson {
	key: string;
	title: string;
	why: string;
	passes?: number;
}

export interface Qualification {
	/** Whether the learning gate is on: without it, nothing qualifies. */
	gate: boolean;
	minPassingTasks: number;
	qualified: QualifiedLesson[];
	/** Accepted and clean, still short of its passing tasks. */
	waiting: UnsharedLesson[];
	/** Accepted, and never to be shared as it is. */
	refused: UnsharedLesson[];
}

export interface QualifyOptions {
	minPassingTasks?: number;
	/** Repositories this machine works on beyond the ones its lessons were used in, so their names are redacted too. */
	repos?: ReadonlyArray<{ owner?: string; name?: string; github?: string; path?: string }>;
	/** For tests: this machine's names, instead of reading them. */
	names?: MachineNames;
	/** For tests: secret values to match, instead of this process's environment. */
	knownSecrets?: readonly string[];
}

/** The model tag as shared: only a public provider's name, and a model id only when it is in Relay's catalogue. */
export function publicModelTag(model: string | undefined): string {
	const [provider, ...rest] = (model ?? "").split("/");
	const id = rest.join("/");
	if (!provider || !id) return "unknown";
	const providers: readonly string[] = getProviders();
	if (!providers.includes(provider)) return "unknown";
	const known = getModels(provider as KnownProvider).some((entry) => entry.id === id);
	return known && /^[A-Za-z0-9._:/-]{1,100}$/u.test(id) ? `${provider}/${id}` : `${provider}/other`;
}

export function sharedLessonHash(lesson: Pick<SharedLesson, "kind" | "title" | "text">): string {
	return createHash("sha256").update(`${lesson.kind}\0${lesson.title}\0${lesson.text}`, "utf8").digest("hex");
}

/** Different verified tasks that used `key` at or after `since`. */
function passingTasks(uses: readonly VerifiedUse[], key: string, since: number): number {
	const tasks = new Set<string>();
	for (const use of uses) {
		if (use.at >= since && use.keys.includes(key)) tasks.add(`${use.task.queueDir}\0${use.task.id}`);
	}
	return tasks.size;
}

function liveSince(proposal: LessonProposal): number {
	return Date.parse(proposal.applied?.at ?? proposal.decidedAt ?? proposal.createdAt) || 0;
}

export function qualifyLessons(agentDir: string, options: QualifyOptions = {}): Qualification {
	const minPassingTasks = Math.max(1, Math.floor(options.minPassingTasks ?? MIN_PASSING_TASKS));
	const empty: Qualification = { gate: false, minPassingTasks, qualified: [], waiting: [], refused: [] };
	if (!learningGateOnIn(agentDir)) return empty;
	const harnessDir = getGlobalHarnessStateDir(agentDir);
	if (!gateStarted(harnessDir)) return { ...empty, gate: true };
	const state = loadHarnessState(harnessDir, "global");
	const uses = verifiedUses(harnessDir);
	const names =
		options.names ??
		machineNames(agentDir, [...uses.flatMap((use) => (use.repo ? [use.repo] : [])), ...(options.repos ?? [])]);
	const knownSecrets = options.knownSecrets ?? knownSecretValues();
	const result: Qualification = { ...empty, gate: true };
	for (const proposal of listProposals(harnessDir)) {
		if (proposal.status !== "live" || !proposal.applied?.hash) continue;
		const [kind, ...rest] = proposal.key.split(":") as [RefinementKind, ...string[]];
		const id = rest.join(":");
		const entry = state.entries[kind]?.[id];
		// Not what the gate accepted any more: no session uses it, so it is nobody's lesson.
		if (!entry || lessonHash({ ...entry, kind, id }) !== proposal.applied.hash) continue;
		const title = entry.title || id;
		const refuse = (why: string) => result.refused.push({ key: proposal.key, title, why });
		if (!SHAREABLE_KINDS.includes(kind)) {
			refuse("a skill entry points at Python code on this machine, and code is never shared");
			continue;
		}
		if (proposal.taint.tainted) {
			refuse("its session read untrusted input before it was written");
			continue;
		}
		if (!proposal.gate.passed) {
			refuse("the gate held it and you kept it; a shared lesson must pass the gate itself");
			continue;
		}
		const checks = runSafetyChecks(
			{ action: "update", kind, id, title: entry.title, content: entry.content },
			proposal.key,
			{
				pinned: new Set(),
				knownSecrets,
			},
		);
		const failed = checks.filter((check) => !check.ok);
		if (failed.length > 0) {
			refuse(`it no longer passes the gate's checks: ${failed.map((check) => check.note).join("; ")}`);
			continue;
		}
		const passes = passingTasks(uses, proposal.key, liveSince(proposal));
		if (passes < minPassingTasks) {
			result.waiting.push({
				key: proposal.key,
				title,
				passes,
				why: `used in ${passes} of the ${minPassingTasks} passing tasks it needs`,
			});
			continue;
		}
		const screened = screenLesson({ title: entry.title || id, text: entry.content }, names, knownSecrets);
		if (!screened.ok) {
			result.refused.push({ key: proposal.key, title, why: screened.why, passes });
			continue;
		}
		const lesson: SharedLesson = {
			kind: kind as SharedLesson["kind"],
			title: screened.title,
			text: screened.text,
			model: publicModelTag(proposal.model),
			passes,
		};
		result.qualified.push({ key: proposal.key, lesson, hash: sharedLessonHash(lesson), replaced: screened.replaced });
	}
	const byKey = (left: { key: string }, right: { key: string }) => left.key.localeCompare(right.key);
	result.qualified.sort(byKey);
	result.waiting.sort(byKey);
	result.refused.sort(byKey);
	return result;
}
