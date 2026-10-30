/**
 * The router's starting table as relay.arch had it before the founder's decision 10 (30 Oct 2026, "race by default"):
 * Relay's own arm in every row, Claude Code beside it on hard tasks, and Codex as an optional third. Pinned here for the
 * tests whose point is a mechanism the table only feeds (exploring, a queue run's arms worked by scripted Relay
 * workers), so they keep their exact expectations while relay.arch's own table starts Codex and Claude Code.
 */

import type { RelayArch, RelayArchRouter } from "../../src/core/arch/schema.js";

export const ROUTER_TABLE_BEFORE_DECISION_10: RelayArchRouter["table"] = [
	{
		id: "easy",
		difficulty: ["easy"],
		arms: [{ harness: "relay", strategy: "direct" }],
		words: "On easy tasks a second attempt added nothing in Relay's tests and doubled the cost.",
	},
	{
		id: "medium",
		difficulty: ["medium"],
		arms: [{ harness: "relay", strategy: "direct" }],
		words: "One attempt, until this repository's own results show a second one pays on tasks like it.",
	},
	{
		id: "hard-bug",
		difficulty: ["hard"],
		kinds: ["bug", "test"],
		arms: [
			{ harness: "relay", strategy: "reproduce-first" },
			{ harness: "claude-code", strategy: "direct", otherwise: { harness: "relay", strategy: "direct" } },
			{ harness: "codex", strategy: "direct", optional: true },
		],
		words: "On hard tasks a second attempt and a good pick did better than one attempt in Relay's tests; Codex joins as a third once it is installed and signed in here.",
	},
	{
		id: "hard",
		difficulty: ["hard"],
		arms: [
			{ harness: "relay", strategy: "direct" },
			{ harness: "claude-code", strategy: "direct", otherwise: { harness: "relay", strategy: "plan-first" } },
			{ harness: "codex", strategy: "direct", optional: true },
		],
		words: "On hard tasks a second attempt and a good pick did better than one attempt in Relay's tests; Codex joins as a third once it is installed and signed in here.",
	},
];

/** The router's rules with the table before decision 10. */
export function routerRulesBeforeDecision10(rules: RelayArchRouter): RelayArchRouter {
	return { ...rules, table: ROUTER_TABLE_BEFORE_DECISION_10 };
}

/** relay.arch with the router's table before decision 10, everything else as it is. */
export function archBeforeDecision10(arch: RelayArch): RelayArch {
	if (!arch.router) throw new Error(`relay.arch version ${arch.version} has no router`);
	return { ...arch, router: routerRulesBeforeDecision10(arch.router) };
}
