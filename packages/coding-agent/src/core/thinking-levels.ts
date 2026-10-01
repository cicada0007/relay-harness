import type { ThinkingLevel } from "@relay/agent-core";

export const THINKING_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Said when someone asks for "off" on a model that thinks every turn (Fable, Opus and Sonnet 5.5 and later). */
export function thinkingOffUnavailableMessage(level: ThinkingLevel): string {
	return `Thinking can't be turned off on this model; using ${level}.`;
}
