/**
 * `relay team` (RT07; 30 Oct 2026): the team this machine's account is on, drawn as the canvas draws it
 * (`plan-screens/team-sheet.ts`).
 *
 *     relay 0.6 · org scriptonia · Team · you are @maya, admin · claude ✓ Claude Max · codex ✓ ChatGPT
 *
 *     Scriptonia · Team · October
 *
 *       Seats         8 active of 10 · billed for active seats only · $20/seat yearly
 *       Cloud pool    100h this month · 58h 20m used · resets Nov 1   ████████████░░░░░░░░ 58%   10h per active seat, pooled
 *
 *       person      proven   cloud used / cap       plan usage, % of their own Claude / ChatGPT window
 *       …
 *     ╭─ 1. Change cloud caps · 2. Edit policy · 3. Invite someone ─╮
 *
 * WHAT IT READS. The plan answer (`GET /api/plan`: the team's name, its seats and the pool's minutes this month), the
 * team policy (`GET /api/policy`: the ceilings every member's machine is held to), and the roster
 * (`GET /api/team/roster`, `core/relay-account/team-roster.ts`): who is on the team, each person's proven count, cloud
 * time and plan usage %, the approvers and the Slack channel. relayevals.com does not answer the roster yet, so until it
 * does the people table, the approvers and Slack are not drawn and a line links the Team page instead. The agents in
 * the header are `relay agents`'s own reading.
 *
 * THE MENU IS AN ADMIN'S, AND THE WEB DOES THE WRITING. The roster says who is an admin; only they get the menu, and
 * only at a terminal. Each choice opens the Team page where that change is made (caps, the policy, an invite): this
 * command never writes anything.
 */

import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import type { PlanUsage } from "../core/plan-usage/types.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import { type PlanState, relayPlan } from "../core/relay-account/plan.js";
import { type TeamPolicyState, teamPolicy } from "../core/relay-account/team-policy.js";
import { type TeamRoster, teamRoster } from "../core/relay-account/team-roster.js";
import { SettingsManager } from "../core/settings-manager.js";
import { AGENT_NAMES, type AgentStatus, defaultAgentsPorts } from "../modes/interactive/onboarding-agents.js";
import { detectNoBrowser } from "../utils/headless.js";
import { openUrl } from "../utils/open-url.js";
import { cliPaint, type Line, type Paint, paintLine, whereWords, words } from "./plan-screens/paint.js";
import { noTeamWords, teamBody, teamMenu, teamMenuUrl, teamSheet } from "./plan-screens/team-sheet.js";
import { meterUsage, WIDE } from "./plans-command.js";
import { personAtTerminal } from "./relay-sign-in-here.js";
import { stdinKeys, type TerminalKeys } from "./relay-sign-in-terminal.js";
import { chooseInTerminal, wrap } from "./terminal-choice.js";

/** What `relay team` reaches outside itself, so a test can stand in for each. */
export interface TeamCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	write?: (text: string) => void;
	plan?: (options: { refresh: boolean }) => Promise<PlanState>;
	policy?: (options: { refresh: boolean }) => Promise<TeamPolicyState>;
	/** The team's roster, as relayevals.com answers it to an admin's machine; undefined when it does not. */
	roster?: () => Promise<TeamRoster | undefined>;
	/** The connected agents for the header: "claude ✓ Claude Max". */
	agents?: () => Promise<string[]>;
	usage?: () => PlanUsage[];
	where?: readonly string[];
	interactive?: boolean;
	keys?: TerminalKeys;
	openUrl?: (url: string) => void;
	paint?: Paint;
	columns?: number;
}

/** Runs `relay team [--json] [--refresh]`. Returns the process exit code. */
export async function runTeamCommand(args: string[], options: TeamCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" }, refresh: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Usage: ${APP_NAME} team [--json] [--refresh]`);
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const refresh = values.refresh === true;
	const json = values.json === true;
	const [state, policy, roster, agents] = await Promise.all([
		(options.plan ?? ((o) => relayPlan({ ...o, agentDir })))({ refresh }),
		(options.policy ?? ((o) => teamPolicy({ ...o, agentDir })))({ refresh }),
		(
			options.roster ??
			(async () => {
				const answer = await teamRoster({ agentDir });
				return answer.kind === "roster" ? answer.roster : undefined;
			})
		)().catch(() => undefined),
		json ? Promise.resolve([]) : (options.agents ?? (() => connectedAgents(agentDir, env)))().catch(() => []),
	]);
	if (json) {
		log(JSON.stringify(teamJson(state, policy, roster), null, 2));
		return 0;
	}
	const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? WIDE;
	const origin = relayServerOrigin(env);
	const interactive = options.interactive ?? personAtTerminal(env);
	const paint = options.paint ?? (await cliPaint(env));
	const sheet = teamSheet({
		state,
		policy,
		roster,
		agents,
		usage: (options.usage ?? (() => meterUsage(agentDir, env)))(),
		where: options.where ?? whereWords(),
		origin,
		interactive,
		columns,
	});
	if (!sheet) {
		for (const words of noTeamWords(state, origin)) for (const line of wrap("", words, columns)) log(line);
		return 0;
	}
	for (const line of teamBody(sheet, columns)) log(paintLine(line, paint));
	if (sheet.choices.length === 0) {
		for (const line of teamMenu(sheet, columns)) log(paintLine(line, paint));
		return 0;
	}
	const drawn = (lines: Line[]) => lines.map((line) => paintLine(line, paint));
	const picked = await chooseInTerminal(sheet.choices, {
		keys: options.keys ?? stdinKeys(),
		write: options.write ?? ((text: string) => process.stdout.write(text)),
		width: columns,
		render: (selected) => drawn(teamMenu(sheet, columns, selected)),
		done: (_picked, selected) => drawn(teamMenu(sheet, columns, selected).slice(0, -1)),
	});
	if (picked === undefined) return 0;
	const url = teamMenuUrl(origin, picked);
	log(
		paintLine(
			[
				{ role: "green", text: "●" },
				{ role: "text", text: ` Opening the Team page · ${url}` },
			],
			paint,
		),
	);
	(options.openUrl ?? (detectNoBrowser(env) === undefined ? openUrl : () => {}))(url);
	return 0;
}

/** Every line `relay team` prints, without colour or menu (the tests', and a script's). */
export function teamLines(input: {
	state: PlanState;
	policy: TeamPolicyState;
	roster?: TeamRoster | undefined;
	agents?: readonly string[];
	origin: string;
	width?: number;
}): string[] {
	const width = input.width ?? WIDE;
	const sheet = teamSheet({
		state: input.state,
		policy: input.policy,
		roster: input.roster,
		agents: input.agents ?? [],
		usage: [],
		where: [],
		origin: input.origin,
		interactive: false,
		columns: width,
	});
	if (!sheet) return noTeamWords(input.state, input.origin).flatMap((each) => wrap("", each, width));
	return [...teamBody(sheet, width), ...teamMenu(sheet, width)].map(words);
}

/** "claude ✓ Claude Max · codex ✓ ChatGPT": the agents signed in on this machine, as `relay agents` reads them. */
async function connectedAgents(agentDir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
	let npmCommand: string[] | undefined;
	try {
		npmCommand = SettingsManager.create(process.cwd(), agentDir).getNpmCommand();
	} catch {
		npmCommand = undefined;
	}
	const ports = defaultAgentsPorts({
		env,
		agentDir,
		...(npmCommand ? { npmCommand } : {}),
		runInTerminal: (run) => run(),
		runOnTerminal: (file, args) =>
			new Promise((resolve) => {
				const child = spawn(file, args, { stdio: "inherit", env });
				child.on("error", () => resolve(null));
				child.on("close", (code) => resolve(code));
			}),
	});
	const found = await Promise.all(
		AGENT_NAMES.map((name) =>
			ports.detect(name).catch((): AgentStatus => ({ name, installed: false, signedIn: false })),
		),
	);
	return found.filter((each) => each.signedIn).map((each) => `${each.name} ✓${each.plan ? ` ${each.plan}` : ""}`);
}

/** The JSON form: the team, its seats and pool, the ceilings, and the roster when there is one. */
export function teamJson(
	state: PlanState,
	policy: TeamPolicyState,
	roster: TeamRoster | undefined,
): Record<string, unknown> {
	const { plan } = state;
	return {
		team: plan.source === "team" ? plan.team : null,
		plan: plan.plan,
		source: plan.source,
		seats: plan.seats,
		sandbox: plan.sandbox
			? {
					period_start: plan.sandbox.periodStart,
					used_minutes: plan.sandbox.usedMinutes,
					allowance_minutes: plan.sandbox.allowanceMinutes,
					available_minutes: plan.sandbox.availableMinutes,
				}
			: null,
		policy: policy.policy
			? { version: policy.policy.version, team: policy.policy.teamSlug, ceilings: policy.policy.ceilings }
			: null,
		...(policy.awaitingConsentFor ? { awaiting_consent_for: policy.awaitingConsentFor } : {}),
		roster: roster ?? null,
		answer: state.freshness,
	};
}
