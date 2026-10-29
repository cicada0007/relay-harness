/**
 * `relay policy` (D-56): the organization's ceilings, kept on this machine until a hosted control plane holds them.
 * Every repository's queue is held to them; `relay queue policy` sets a repository's own, lower ones.
 */

import { parseArgs } from "node:util";
import { formatUsd } from "@relay/supervisor";
import { APP_NAME } from "../config.js";
import {
	checkAutonomyEnforced,
	type OrgPolicy,
	orgPolicyPath,
	readOrgPolicy,
	writeOrgPolicy,
} from "../core/queue/policy.js";
import { parseAutonomy, positiveInteger, positiveNumber } from "./queue-command.js";

/** Runs `relay policy [flags]`. Returns the process exit code. */
export async function runPolicyCommand(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		strict: true,
		allowPositionals: false,
		options: {
			turns: { type: "string" },
			usd: { type: "string" },
			"day-usd": { type: "string" },
			"month-usd": { type: "string" },
			autonomy: { type: "string" },
			"retention-days": { type: "string" },
			"learning-ablation": { type: "string" },
			clear: { type: "boolean" },
		},
	});
	const given: Omit<OrgPolicy, "version" | "updatedAt"> = {
		...(values.turns === undefined ? {} : { maxTurnsPerTask: positiveInteger(values.turns, "--turns") }),
		...(values.usd === undefined ? {} : { maxUsdPerTask: positiveNumber(values.usd, "--usd") }),
		...(values["day-usd"] === undefined ? {} : { maxUsdPerDay: positiveNumber(values["day-usd"], "--day-usd") }),
		...(values["month-usd"] === undefined
			? {}
			: { maxUsdPerMonth: positiveNumber(values["month-usd"], "--month-usd") }),
		...(values.autonomy === undefined ? {} : { autonomy: parseAutonomy(values.autonomy) }),
		...(values["retention-days"] === undefined
			? {}
			: { retentionDays: positiveInteger(values["retention-days"], "--retention-days") }),
		...(values["learning-ablation"] === undefined
			? {}
			: { learningAblation: onOrOff(values["learning-ablation"], "--learning-ablation") }),
	};
	const changing = Object.keys(given).length > 0;
	if (values.clear && changing) {
		throw new Error("Give --clear alone, or the ceilings to set, not both.");
	}
	if (given.autonomy) {
		checkAutonomyEnforced(given.autonomy);
	}
	let policy = await readOrgPolicy();
	if (values.clear) {
		policy = await writeOrgPolicy({});
		console.log("Cleared this computer's limits.");
	} else if (changing) {
		// Only the ceilings are read from what is passed, so the version and the old time are not carried over.
		policy = await writeOrgPolicy({ ...policy, ...given });
		console.log("Saved this computer's limits. Every queue on this computer is held to them from its next task.");
		if (given.learningAblation === true) {
			// TEAM-15: said here, because turning it on costs resolved tasks and the person should hear that now.
			console.log(
				"The learning ablation is on. From the next task, a third of this machine's tasks run with no learning and a third with what was learned held still, so the panel's Learning page can say whether learning helps.",
			);
		}
	}
	console.log(formatOrgPolicy(policy).join("\n"));
	return 0;
}

/** `on` or `off` for a switch, so a policy flag reads the way the thing it names does. */
function onOrOff(value: string, flag: string): boolean {
	if (value === "on") return true;
	if (value === "off") return false;
	throw new Error(`${flag} is on or off.`);
}

export function formatOrgPolicy(policy: OrgPolicy): string[] {
	const row = (label: string, value: string | undefined) => `  ${label.padEnd(18)}${value ?? "none"}`;
	const money = (value: number | undefined) => (value === undefined ? undefined : formatUsd(value));
	return [
		`Limits for every queue on this computer (${orgPolicyPath()}):`,
		row("turns per task", policy.maxTurnsPerTask === undefined ? undefined : String(policy.maxTurnsPerTask)),
		row("spend per task", money(policy.maxUsdPerTask)),
		row("spend per day", money(policy.maxUsdPerDay)),
		row("spend per month", money(policy.maxUsdPerMonth)),
		row("autonomy", policy.autonomy ?? "deliver (default)"),
		row("keep history", policy.retentionDays === undefined ? "forever" : `${policy.retentionDays} days`),
		row("learning ablation", policy.learningAblation ? "on (tasks split three ways)" : "off (every task learns)"),
		...(policy.updatedAt === undefined ? [] : [`Last changed ${new Date(policy.updatedAt).toISOString()}.`]),
		`Days and months are UTC. Set a repository's lower ceilings with ${APP_NAME} queue policy.`,
	];
}
