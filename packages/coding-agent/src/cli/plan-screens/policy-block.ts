/**
 * RT08, blocked by team policy, ask the admin, as the canvas draws it (30 Oct 2026), under a stopped task's card:
 *
 *     ✗ Blocked by scriptonia's policy: "never add packages" · set by @maya
 *       This rule is a team floor; you can't turn it off locally. Nothing was installed and #224 is unchanged.
 *     ╭──────────────────────────────────────────────────────────────────────────────────────────────╮
 *     │ ❯ 1. Ask @maya to allow iconv-lite for #224   sends to Slack #relay + Maya's inbox · #224 parks … │
 *     │   2. Try without a new package                Node's built-in TextDecoder · ~6 min · …          │
 *     │   3. Leave it                                 kept on relay/224                                 │
 *     ╰──────────────────────────────────────────────────────────────────────────────────────────────╯
 *     ● Asked @maya · Slack #relay and their Relay inbox · 11:42 · with the failing test and the package details
 *
 *       ? waiting on @maya · parked · 0 cloud min   #224 CSV unicode   bell here when they answer
 *
 * NOT REACHED TODAY, and only drawn here. Three things it stands on do not exist yet:
 * - a team rule that names an action ("never: add packages"): the team policy (`team-policy.ts`) carries ceilings
 *   (turns, spend, autonomy) and nothing that forbids an action, and nothing in the agent enforces one;
 * - the stop that names a missing package as its cause, with a fix kept on a branch (the result cards' lane, C10);
 * - a request to the admin. The web has to add it; the machine's side is:
 *
 *       POST /api/team/requests       Authorization: Bearer <the machine's Relay sign-in>
 *         { "task": "#224", "kind": "allow_package", "package": "iconv-lite", "rule": "never add packages" }
 *       201 { "id": "req_…", "sent_to": ["slack:#relay", "inbox:maya"], "at": "2026-10-30T11:42:00Z" }
 *       and the admin's answer comes back on the policy pull (`/api/policy`) as a one-task exception.
 *
 * Phone pings are not built (decision 11), so the waiting row says the bell, not the phone. No gender is known for a
 * person, so the lines say "their" and "they" where the canvas says "her" and "she".
 */

import { type BoxChoice, box, choiceLines, type Line, run, trimEnd } from "./paint.js";

export interface PolicyBlock {
	/** "scriptonia". */
	team: string;
	/** "never add packages". */
	rule: string;
	/** "maya": who set the rule, and who is asked. */
	admin: string;
	/** "#224". */
	task: string;
	/** "CSV unicode". */
	title: string;
	/** "iconv-lite". */
	package: string;
	/** Where the request goes: "Slack #relay". */
	channel?: string;
	/** The second choice: what Relay would try instead, and what it costs. */
	without: string;
	/** "relay/224". */
	branch: string;
}

export function policyChoices(block: PolicyBlock): BoxChoice[] {
	const sendsTo = [block.channel, `${capital(block.admin)}'s inbox`].filter(Boolean).join(" + ");
	return [
		{
			label: `Ask @${block.admin} to allow ${block.package} for ${block.task}`,
			detail: `sends to ${sendsTo} · ${block.task} parks · your other work continues`,
		},
		{ label: "Try without a new package", detail: block.without },
		{ label: "Leave it", detail: `kept on ${block.branch}` },
	];
}

/** The refusal, then the choice in its box. */
export function policyBlockLines(block: PolicyBlock, columns: number, selected = 0): Line[] {
	return [
		[
			run("red", "✗"),
			run("text", " "),
			run("white", `Blocked by ${block.team}'s policy: "${block.rule}"`),
			run("dim", ` · set by @${block.admin}`),
		],
		[
			run("text", "  This rule is a team floor; you can't turn it off locally. "),
			run("dim", `Nothing was installed and ${block.task} is unchanged.`),
		],
		...box(choiceLines(policyChoices(block), selected, columns - 4), columns, "green").map(trimEnd),
	];
}

/** After choice 1: who was asked, where, and the parked row. */
export function askedLines(block: PolicyBlock, at: string): Line[] {
	const where = [block.channel, "their Relay inbox"].filter(Boolean).join(" and ");
	return [
		[
			run("green", "●"),
			run("text", ` Asked @${block.admin}`),
			run("dim", ` · ${where} · ${at} · with the failing test and the package details`),
		],
		[],
		[
			run("text", "  "),
			run("amber", "?"),
			run(
				"text",
				` ${`waiting on @${block.admin} · parked · 0 cloud min`.padEnd(41)} ${block.task} ${block.title}`.padEnd(
					62,
				),
			),
			run("dim", "bell here when they answer"),
		],
	];
}

function capital(word: string): string {
	return word.length === 0 ? word : `${word[0]?.toUpperCase()}${word.slice(1)}`;
}
