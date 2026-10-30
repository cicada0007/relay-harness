/**
 * RT08 · Blocked by team policy, ask the admin, against the canvas at 139 columns, with the design's sample. Rows 12–19
 * above it are the header and the stopped task's card (lanes "home" and "result cards"); row 31 is a running row
 * (lane "live agents"); the composer and status line are the chat's.
 *
 * Not reached today: see `policy-block.ts` for the three things it stands on that do not exist yet.
 */

import { describe, it } from "vitest";
import { askedLines, type PolicyBlock, policyBlockLines } from "../../../src/cli/plan-screens/policy-block.js";
import { expectCanvas } from "./plan-screens-helpers.js";

const BLOCK: PolicyBlock = {
	team: "scriptonia",
	rule: "never add packages",
	admin: "maya",
	task: "#224",
	title: "CSV unicode",
	package: "iconv-lite",
	channel: "Slack #relay",
	without: "Node's built-in TextDecoder · ~6 min · ~4% of Claude · same proof",
	branch: "relay/224",
};

describe("RT08 · Blocked by team policy, as drawn", () => {
	it("renders the refusal, the choice, the request and the parked row at 139 columns", () => {
		expectCanvas("RT08", [...policyBlockLines(BLOCK, 139), ...askedLines(BLOCK, "11:42")], 21, [
			{
				row: 28,
				decision: "no gender is known for a person: 'their', not 'her'",
				shows: "● Asked @maya · Slack #relay and their Relay inbox · 11:42 · with the failing test and the package details",
			},
			{
				row: 30,
				decision: "decision 11 (bell only, no phone); no gender is known: 'they', not 'she'",
				shows: "  ? waiting on @maya · parked · 0 cloud min   #224 CSV unicode   bell here when they answer",
			},
		]);
	});
});
