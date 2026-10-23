// Written by `npm run arch` (scripts/sync-relay-arch.ts) from relay.arch.json. Do not edit here: edit relay.arch.json (D-91).

import type { SuitabilityRow } from "./route.js";
import type { StuckThresholds } from "./stuck.js";

/** The parts of relay.arch the engine reads: the default suitability table, the Decider's share, and what counts as stuck. */
export const ENGINE_ARCH: {
	suitability: readonly SuitabilityRow[];
	deciderShare: number;
	stuck: StuckThresholds;
} = {
	"suitability": [
		{
			"id": "high-risk",
			"when": [
				{
					"risk": [
						"high"
					]
				}
			],
			"tier": "strong",
			"reviewAtDone": true
		},
		{
			"id": "tests",
			"when": [
				{
					"kind": [
						"tests"
					]
				}
			],
			"tier": "strong"
		},
		{
			"id": "research",
			"when": [
				{
					"kind": [
						"research"
					]
				}
			],
			"tier": "fast"
		},
		{
			"id": "small-low-risk",
			"when": [
				{
					"size": [
						"S",
						"M"
					],
					"risk": [
						"low"
					],
					"singleLanguage": true,
					"testsExist": true
				}
			],
			"tier": "fast"
		},
		{
			"id": "large-or-cross-file",
			"when": [
				{
					"size": [
						"L"
					]
				},
				{
					"crossFile": true
				},
				{
					"risk": [
						"medium"
					]
				}
			],
			"tier": "strong"
		}
	],
	"deciderShare": 0.15,
	"stuck": {
		"idleTurns": 3,
		"repeatedActions": 3,
		"alternationWindow": 6,
		"repeatedErrors": 3,
		"errorWindowTurns": 8
	}
};
