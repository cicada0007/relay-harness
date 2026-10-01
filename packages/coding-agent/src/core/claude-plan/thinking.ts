/**
 * Relay's thinking level as Claude Code's `thinking` and `effort` options, following what anthropic.ts sends the
 * Messages API for the same model and level (streamSimpleAnthropic), so a model thinks the same on both routes.
 */
import {
	type Api,
	clampThinkingLevel,
	isAdaptiveThinkingClaude,
	isAlwaysOnThinkingClaude,
	isLowestEffortWhenOffClaude,
	type Model,
	type ModelThinkingLevel,
	type ThinkingBudgets,
} from "@relay/ai";
import type { EffortLevel, ThinkingConfig } from "./port.js";

const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);

const DEFAULT_BUDGETS: Required<ThinkingBudgets> = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };

export interface ClaudePlanThinking {
	/** Omitted: Claude Code's default (adaptive at medium effort, per the S5 spike). */
	thinking?: ThinkingConfig;
	effort?: EffortLevel;
	/** The output ceiling for the call (CLAUDE_CODE_MAX_OUTPUT_TOKENS), including a thinking budget when one is set. */
	maxOutputTokens?: number;
}

/** The effort for a level, from the model's thinkingLevelMap, clamped to what the model offers. */
export function claudePlanEffort(model: Model<Api>, level: ModelThinkingLevel): EffortLevel {
	const effective = clampThinkingLevel(model, level);
	const mapped = model.thinkingLevelMap?.[effective];
	if (typeof mapped === "string" && EFFORTS.has(mapped)) return mapped as EffortLevel;
	switch (effective) {
		case "off":
		case "minimal":
		case "low":
			return "low";
		case "medium":
		case "high":
		case "xhigh":
		case "max":
			return effective;
		default:
			return "high";
	}
}

export function claudePlanThinking(
	model: Model<Api>,
	options: { reasoning?: ModelThinkingLevel; thinkingBudgets?: ThinkingBudgets; maxTokens?: number } = {},
): ClaudePlanThinking {
	const base = options.maxTokens ?? (model.maxTokens > 0 ? Math.min(model.maxTokens, 32_000) : undefined);
	const ceiling = base === undefined ? {} : { maxOutputTokens: base };
	const level = options.reasoning;
	if (!model.reasoning) return { thinking: { type: "disabled" }, ...ceiling };
	if (!level || level === "off") {
		// Opus/Sonnet 5.5+ refuse `disabled`: run at their lowest effort, as anthropic.ts does.
		if (isLowestEffortWhenOffClaude(model.id)) {
			return { thinking: { type: "adaptive" }, effort: claudePlanEffort(model, "off"), ...ceiling };
		}
		// Fable and Mythos never took `disabled`: leave thinking to Claude Code's default.
		if (isAlwaysOnThinkingClaude(model.id)) return ceiling;
		return { thinking: { type: "disabled" }, ...ceiling };
	}
	if (isAdaptiveThinkingClaude(model.id)) {
		return {
			thinking: { type: "adaptive", display: "summarized" },
			effort: claudePlanEffort(model, level),
			...ceiling,
		};
	}
	// Older models think on a token budget, which the ceiling has to make room for.
	const budgets = { ...DEFAULT_BUDGETS, ...options.thinkingBudgets };
	const budgetLevel = level === "xhigh" || level === "max" ? "high" : level;
	let budgetTokens = budgets[budgetLevel];
	const maxOutputTokens = Math.min((base ?? 0) + budgetTokens, model.maxTokens > 0 ? model.maxTokens : Infinity);
	if (maxOutputTokens <= budgetTokens) budgetTokens = Math.max(0, maxOutputTokens - 1024);
	return { thinking: { type: "enabled", budgetTokens, display: "summarized" }, maxOutputTokens };
}
