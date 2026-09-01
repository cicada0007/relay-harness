import type { Contract, Phase, PhaseState, TodoItem, TodoState } from "../state/harness-state.js";

/**
 * The on-disk shape of `relay.contract.json`.
 *
 * The contract is read from a file rather than produced by a tool the agent
 * calls, on purpose. A contract states what would count as success; letting the
 * agent write it would let the thing being judged define the criteria it is
 * judged against. A file is human-authored, reviewable in a diff, and versioned
 * with the code it describes.
 */
export interface ContractFile {
	readonly taskId?: string;
	readonly goal: string;
	readonly successCriteria?: readonly string[];
	readonly budgetMinutes?: number;
	readonly scopeLocked?: boolean;
	readonly memoryNote?: string;
	readonly schedule?: readonly { readonly name: string; readonly minutes: number; readonly state?: PhaseState }[];
	readonly plan?: readonly { readonly text: string; readonly state?: TodoState; readonly assignee?: string }[];
	readonly gate?: readonly { readonly name: string; readonly command: string; readonly note?: string }[];
}

/** A declared check plus the command whose exit status decides it. */
export interface GateSpec {
	readonly name: string;
	readonly command: string;
	readonly note?: string;
}

export interface ParsedContract {
	readonly contract: Contract;
	readonly schedule: readonly Phase[];
	readonly plan: readonly TodoItem[];
	readonly gate: readonly GateSpec[];
}

export type ParseResult =
	| { readonly ok: true; readonly value: ParsedContract }
	| { readonly ok: false; readonly error: string };

const MINUTE = 60_000;
const PHASE_STATES: readonly PhaseState[] = ["planned", "active", "done"];
const TODO_STATES: readonly TodoState[] = ["pending", "active", "done"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStrings(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Validate a parsed JSON value into harness state.
 *
 * Every failure names the field, because this file is written by hand and the
 * cost of a vague message is a person guessing at JSON in a side file while
 * the panel silently stays empty.
 */
export function parseContract(raw: unknown, defaultTaskId: string): ParseResult {
	if (!isRecord(raw)) return { ok: false, error: "relay.contract.json must contain a JSON object" };

	const goal = raw.goal;
	if (typeof goal !== "string" || goal.trim().length === 0) {
		return { ok: false, error: 'relay.contract.json needs a non-empty "goal" string' };
	}

	const budgetMinutes = raw.budgetMinutes;
	if (
		budgetMinutes !== undefined &&
		(typeof budgetMinutes !== "number" || !Number.isFinite(budgetMinutes) || budgetMinutes <= 0)
	) {
		return { ok: false, error: '"budgetMinutes" must be a positive number of minutes' };
	}

	const schedule: Phase[] = [];
	if (raw.schedule !== undefined) {
		if (!Array.isArray(raw.schedule)) return { ok: false, error: '"schedule" must be an array of phases' };
		for (const [index, entry] of raw.schedule.entries()) {
			if (!isRecord(entry) || typeof entry.name !== "string") {
				return { ok: false, error: `schedule[${index}] needs a "name" string` };
			}
			const minutes = entry.minutes;
			if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes < 0) {
				return { ok: false, error: `schedule[${index}] needs a non-negative "minutes" number` };
			}
			const state =
				typeof entry.state === "string" && PHASE_STATES.includes(entry.state as PhaseState)
					? (entry.state as PhaseState)
					: "planned";
			schedule.push({ name: entry.name, plannedMs: minutes * MINUTE, state });
		}
	}

	const plan: TodoItem[] = [];
	if (raw.plan !== undefined) {
		if (!Array.isArray(raw.plan)) return { ok: false, error: '"plan" must be an array of to-dos' };
		for (const [index, entry] of raw.plan.entries()) {
			if (!isRecord(entry) || typeof entry.text !== "string") {
				return { ok: false, error: `plan[${index}] needs a "text" string` };
			}
			const state =
				typeof entry.state === "string" && TODO_STATES.includes(entry.state as TodoState)
					? (entry.state as TodoState)
					: "pending";
			plan.push({
				text: entry.text,
				state,
				...(typeof entry.assignee === "string" ? { assignee: entry.assignee } : {}),
			});
		}
	}

	const gate: GateSpec[] = [];
	if (raw.gate !== undefined) {
		if (!Array.isArray(raw.gate)) return { ok: false, error: '"gate" must be an array of checks' };
		for (const [index, entry] of raw.gate.entries()) {
			if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.length === 0) {
				return { ok: false, error: `gate[${index}] needs a "name" string` };
			}
			// The command is required, and it is the whole point: a check whose
			// result is not decided by something running is not a check.
			if (typeof entry.command !== "string" || entry.command.trim().length === 0) {
				return {
					ok: false,
					error: `gate[${index}] ("${entry.name}") needs a "command" whose exit status decides it`,
				};
			}
			gate.push({
				name: entry.name,
				command: entry.command,
				...(typeof entry.note === "string" ? { note: entry.note } : {}),
			});
		}
	}

	const contract: Contract = {
		taskId: typeof raw.taskId === "string" && raw.taskId.length > 0 ? raw.taskId : defaultTaskId,
		goal,
		successCriteria: readStrings(raw.successCriteria),
		budgetMs: (budgetMinutes ?? 0) * MINUTE,
		// Elapsed is measured from session start, never read from the file: a
		// hand-written number would be wrong the moment it was saved.
		elapsedMs: 0,
		scopeLocked: raw.scopeLocked === true,
		...(typeof raw.memoryNote === "string" ? { memoryNote: raw.memoryNote } : {}),
	};

	return { ok: true, value: { contract, schedule, plan, gate } };
}
