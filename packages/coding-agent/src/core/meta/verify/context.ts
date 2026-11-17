/**
 * What every part of the verifier works with (D-99): the task, the model it asks, the check machine it runs commands
 * on, relay.arch's rules and the budget they all count against. A model call goes through Relay's own model layer,
 * the Decider's `askForJson` (one JSON answer, checked, sent back once when it fails its check), on the tier relay.arch
 * names for the verifier, and only when its most possible cost fits what is left; that cost is held while it runs.
 *
 * Amended 25 Oct 2026: when the model layer moves a refused model's call to the model that takes over (D-61), it asks
 * the same round again there, which the price held for the call did not allow for. That ask is priced on the new model
 * and held too, and when it does not fit, the call ends there instead of running past the budget.
 */

import type { Api, Model } from "@relay/ai";
import type { Checked, CheckRunner, QueueCommands } from "@relay/supervisor";
import type { RelayArchVerify } from "../../arch/schema.js";
import { modelName } from "../../model-team.js";
import { askForJson, type DeciderAnswer, type DeciderCall } from "../../queue/decider.js";
import type { MetaTask, TaskProfile } from "../types.js";
import { type VerifyBudget, worstCallUsd } from "./budget.js";

/** What the verifier knows of its check machine (D-99, amended 25 Oct 2026). */
export interface CheckMachineInfo {
	/**
	 * Each command is a run of its own: the person's own runner over ssh (D-69), so every verdict it reports is one
	 * command's.
	 */
	onePerRun?: boolean;
	/** It bills by the second, as an E2B sandbox in the person's own account does (D-89). */
	billed?: boolean;
	/** Why the checks run where they do, when that is not on the runner the person chose; said in the pick's reason. */
	note?: string;
}

export interface VerifyContext {
	task: MetaTask;
	profile: TaskProfile;
	/** The verifier's model, with the signal of this verification. */
	call: DeciderCall;
	/** Runs the project's checks and the reproducing tests on a clean copy of a commit (D-50, D-89). */
	runner: CheckRunner;
	/** What is known of that machine: whether it bills, and whether each command is a run of its own. */
	machine: CheckMachineInfo;
	/** The queue's own commands: how a clean copy is prepared, and its gates. */
	commands: QueueCommands;
	rules: RelayArchVerify;
	budget: VerifyBudget;
	/** Per command on the check machine. */
	timeoutMs: number;
	signal?: AbortSignal;
	log: (line: string) => void;
	/**
	 * Added 17 Nov 2026 (D-117). The model the request check asks, when not the verifier's: on Relay models, the helper.
	 */
	helperCall?: DeciderCall;
	/**
	 * Added 17 Nov 2026 (D-117). The reviewer of a change made on a Relay model (`relay/<slug>`): never of its family.
	 * Undefined for one it has none for, which the verifier's model then reviews.
	 */
	relayReviewer?: (codeModel: string) => DeciderCall | undefined;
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
	const chars = systemPrompt.length + request.length;
	const worst = worstCallUsd(ctx.call.model, chars, maxTokens, ROUNDS);
	const refused = ctx.budget.refusal(worst);
	if (refused) return { ok: false, why: refused };
	const releases = [ctx.budget.hold(worst)];
	// D-61: a refused model's round is asked again of the model that takes over. That ask is priced and held as well.
	let swapRefused: string | undefined;
	const onRefused = ctx.call.onRefused;
	const call: DeciderCall = onRefused
		? {
				...ctx.call,
				onRefused: async (model: Model<Api>, refusal) => {
					const next = await onRefused(model, refusal);
					if (!next) return undefined;
					const again = worstCallUsd(next, chars, maxTokens, ROUNDS);
					const tooMuch = ctx.budget.refusal(again);
					if (tooMuch) {
						swapRefused = `${modelName(model)} was refused, and asking ${modelName(next)} in its place does not fit: ${tooMuch}`;
						return undefined;
					}
					releases.push(ctx.budget.hold(again));
					return next;
				},
			}
		: ctx.call;
	let answer: DeciderAnswer<T>;
	try {
		answer = await askForJson(call, systemPrompt, request, maxTokens, check, ROUNDS);
	} finally {
		for (const release of releases) release();
	}
	ctx.budget.spend(answer.costUsd);
	ctx.signal?.throwIfAborted();
	if (swapRefused !== undefined) return { ok: false, why: swapRefused };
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
