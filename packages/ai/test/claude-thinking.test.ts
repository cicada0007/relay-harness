/**
 * How a Claude model thinks is read from its version, so a Claude that arrives in the downloaded catalogue between
 * releases gets the request its generation accepts: never a thinking budget for 4.6 and later (the newest reject one
 * with a 400), and never sampling parameters or `thinking: {type: "disabled"}` for Fable, Mythos, or Opus and Sonnet 5.5
 * and later.
 */

import { describe, expect, it } from "vitest";
import {
	isAdaptiveThinkingClaude,
	isAlwaysOnThinkingClaude,
	isLowestEffortWhenOffClaude,
} from "../src/providers/claude-thinking.js";

describe("adaptive thinking, by version", () => {
	it.each([
		"claude-opus-4-6",
		"claude-opus-4.6",
		"claude-opus-4-8",
		"claude-sonnet-4-6",
		"claude-opus-5",
		"claude-opus-5-5",
		"claude-sonnet-5",
		"claude-fable-5-1",
		"claude-mythos-5",
		"claude-mythos-preview",
		// Never shipped yet: the reason this is a rule and not a list.
		"claude-opus-6",
		"claude-haiku-5",
		"anthropic.claude-opus-5-5-20260901-v1:0",
		"anthropic/claude-opus-5.5",
	])("%s thinks adaptively", (id) => {
		expect(isAdaptiveThinkingClaude(id)).toBe(true);
	});

	it.each([
		"claude-opus-4-5",
		"claude-opus-4-5-20251101",
		"claude-haiku-4-5-20251001",
		"claude-opus-4-1",
		// A date suffix is not a minor version: this is Sonnet 4, which takes a budget.
		"claude-sonnet-4-20250514",
		"claude-3-7-sonnet-20250219",
		"gpt-6-astra",
	])("%s takes a thinking budget, or is not Claude", (id) => {
		expect(isAdaptiveThinkingClaude(id)).toBe(false);
	});
});

describe("thinking every turn", () => {
	it("is Fable and Mythos 5 and later, and the Mythos preview", () => {
		for (const id of [
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-fable-6",
			"claude-mythos-5",
			"claude-mythos-preview",
		]) {
			expect(isAlwaysOnThinkingClaude(id)).toBe(true);
		}
	});

	it("is Opus and Sonnet 5.5 and later, which reject thinking disabled", () => {
		for (const id of [
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-opus-5-6",
			"claude-sonnet-5-6",
			"claude-opus-6",
			"claude-sonnet-6",
			"global.anthropic.claude-sonnet-5-5",
			"anthropic.claude-opus-5-5-20260901-v1:0",
			"anthropic/claude-opus-5.5",
		]) {
			expect(isAlwaysOnThinkingClaude(id)).toBe(true);
		}
	});

	it("is not Opus or Sonnet before 5.5, which can turn thinking off", () => {
		for (const id of [
			"claude-opus-5",
			"claude-sonnet-5",
			"claude-opus-4-8",
			"claude-sonnet-4-6",
			// A date suffix is not a minor version.
			"claude-opus-5-20260601",
			"claude-haiku-4-5",
		]) {
			expect(isAlwaysOnThinkingClaude(id)).toBe(false);
		}
	});
});

describe("thinking off runs at the lowest effort", () => {
	it("on Opus and Sonnet 5.5 and later, which used to take disabled", () => {
		for (const id of [
			"claude-opus-5-5",
			"claude-sonnet-5-5",
			"claude-sonnet-5-6",
			"claude-opus-6",
			"global.anthropic.claude-sonnet-5-5",
		]) {
			expect(isLowestEffortWhenOffClaude(id)).toBe(true);
		}
	});

	it("not on Fable or Mythos, which keep their request, nor on models that take disabled", () => {
		for (const id of [
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-mythos-5",
			"claude-mythos-preview",
			"claude-opus-5",
			"claude-sonnet-5",
		]) {
			expect(isLowestEffortWhenOffClaude(id)).toBe(false);
		}
	});
});
