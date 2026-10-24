/**
 * What every part of the verifier works with (D-99): the task, the model it asks, the check machine it runs commands
 * on, relay.arch's rules and the budget they all count against. A model call goes through Relay's own model layer,
 * the Decider's `askForJson` (one JSON answer, checked, sent back once when it fails its check), on the tier relay.arch
 * names for the verifier, and only when its most possible cost fits what is left; that cost is held while it runs.
 */

import type { Checked, CheckRunner, QueueCommands } from "@relay/supervisor";
import type { RelayArchVerify } from "../../arch/schema.js";
import { askForJson, type DeciderAnswer, type DeciderCall } from "../../queue/decider.js";
import type { MetaTask, TaskProfile } from "../types.js";
import { type VerifyBudget, worstCallUsd } from "./budget.js";

export interface VerifyContext {
	task: MetaTask;
	profile: TaskProfile;
	/** The verifier's model, with the signal of this verification. */
	call: DeciderCall;
	/** Runs the project's checks and the reproducing tests on a clean copy of a commit (D-50, D-89). */
	runner: CheckRunner;
	/** The queue's own commands: how a clean copy is prepared, and its gates. */
	commands: QueueCommands;
	rules: RelayArchVerify;
	budget: VerifyBudget;
	/** Per command on the check machine. */
	timeoutMs: number;
	signal?: AbortSignal;
	log: (line: string) => void;
}

/** A model's answer, or why there is none, in plain words. */
export type Asked<T> = { ok: true; value: T } | { ok: false; why: string };

/** Rounds of a call: the answer, and one more after an answer that fails its check (D-46). */
const ROUNDS = 2;

/** Asks the verifier's model for one JSON answer, when its most possible cost fits the budget, and counts what it cost. */
export async function ask<T>(
	ctx: VerifyContext,
	systemPrompt: string,
	request: string,
	maxTokens: number,
	check: (value: unknown) => Checked<T>,
): Promise<Asked<T>> {
	const worst = worstCallUsd(ctx.call.model, systemPrompt.length + request.length, maxTokens, ROUNDS);
	const refused = ctx.budget.refusal(worst);
	if (refused) return { ok: false, why: refused };
	const release = ctx.budget.hold(worst);
	let answer: DeciderAnswer<T>;
	try {
		answer = await askForJson(ctx.call, systemPrompt, request, maxTokens, check, ROUNDS);
	} finally {
		release();
	}
	ctx.budget.spend(answer.costUsd);
	ctx.signal?.throwIfAborted();
	if (answer.value === undefined) return { ok: false, why: `${answer.model} gave no usable answer: ${answer.error}` };
	return { ok: true, value: answer.value };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string field of a JSON answer, trimmed, or "" when it is not a string. */
export function text(value: Record<string, unknown>, key: string): string {
	const field = value[key];
	return typeof field === "string" ? field.trim() : "";
}

export function cut(value: string, max: number): string {
	return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

/** The end of a command's output, within `max` characters. */
export function tail(value: string, max: number): string {
	const trimmed = value.trimEnd();
	return trimmed.length > max ? `...${trimmed.slice(trimmed.length - max + 3)}` : trimmed;
}
