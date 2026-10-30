/**
 * RT04 · Where should it run? against the canvas at 139 columns, with the design's sample (2 agents × ~10 min, 10h 0m
 * of cloud left, both keys present). Rows 14–25 above the question are the task card's (lane "task card / chat ask").
 *
 * The question is not asked today (`whereToRunOffer`): Relay does not run a task's agents in its cloud yet (wave 3).
 */

import { describe, expect, it } from "vitest";
import { whereToRunLines, whereToRunOffer } from "../../../src/cli/plan-screens/where-to-run.js";
import { FREE_PLAN, PLAN_LIMITS } from "../../../src/core/relay-account/plan.js";
import { expectCanvas } from "./plan-screens-helpers.js";

describe("RT04 · Where should it run?, as drawn", () => {
	it("renders the question in its box and the status line at 139 columns", () => {
		const lines = whereToRunLines(
			{
				agents: 2,
				expectedMinutes: 10,
				cloudLeftMinutes: 600,
				laptopPlans: "Claude Max and ChatGPT Pro",
				laptopShare: "~12% and ~8% of 5h",
				keys: [
					{ name: "ANTHROPIC_API_KEY", present: true },
					{ name: "OPENAI_API_KEY", present: true },
				],
				keysFrom: "read from your keychain, never stored by Relay",
				where: ["scriptonia", "main"],
				usage: ["claude 5h 44% · wk 54%", "codex 5h 25% · wk 31%", "cloud 10h 0m"],
			},
			139,
		);
		expectCanvas("RT04", lines, 27, [
			{
				row: 37,
				decision: "drawn 10 columns past the window's edge · decision 13, the T-pages status line",
				pastTheEdge: 139,
				tForm: true,
			},
		]);
	});

	it("is not offered until Relay can run a task's agents in its cloud, nor without cloud minutes", () => {
		const pro = {
			plan: {
				...FREE_PLAN,
				plan: "pro" as const,
				limits: PLAN_LIMITS.pro,
				sandbox: {
					periodStart: "2026-10-01T00:00:00.000Z",
					usedMinutes: 0,
					allowanceMinutes: 300,
					packMinutes: 0,
					overageCapMinutes: 500,
					availableMinutes: 300,
				},
			},
			freshness: "server" as const,
		};
		expect(whereToRunOffer(pro)).toEqual({
			offered: false,
			why: "Relay does not run a task's agents in its cloud yet",
		});
		expect(whereToRunOffer({ plan: FREE_PLAN, freshness: "server" }, true)).toEqual({
			offered: false,
			why: "this account has no cloud minutes left this month",
		});
		expect(whereToRunOffer(pro, true)).toEqual({ offered: true });
	});
});
