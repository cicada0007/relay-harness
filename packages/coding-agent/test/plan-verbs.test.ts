/**
 * V2 of the redesign: the plan and team verbs (`relay plans`, `relay upgrade`'s picker and wait, `relay team`,
 * `relay agents list|add`). The words are golden files under `test/golden/plan-verbs/`, rendered from the plan answers
 * below at the canvas's widths, 137 and 80 columns. Every outside call is a stand-in: no request reaches relayevals.com
 * or Polar, no CLI is run, no browser opens.
 */

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentsCommandOptions, type DeclaredAgentStatus, runAgentsCommand } from "../src/cli/agents-command.js";
import { getCommandSpec } from "../src/cli/command-registry.js";
import { runUpgradeCommand, type UpgradeCommandOptions } from "../src/cli/plan-command.js";
import { runPlansCommand } from "../src/cli/plans-command.js";
import type { TerminalKeys } from "../src/cli/relay-sign-in-terminal.js";
import { runTeamCommand, type TeamCommandOptions } from "../src/cli/team-command.js";
import { limitsDiff, planChanged } from "../src/cli/upgrade-wait.js";
import type { PlanUsage } from "../src/core/plan-usage/types.js";
import {
	FREE_PLAN,
	PLAN_LIMITS,
	type PlanState,
	planRecheckPath,
	type RelayPlan,
} from "../src/core/relay-account/plan.js";
import { PLAN_OFFERS } from "../src/core/relay-account/plan-catalogue.js";
import type { TeamPolicyState } from "../src/core/relay-account/team-policy.js";
import { readRoster, type TeamRoster } from "../src/core/relay-account/team-roster.js";
import type { AgentName, AgentStatus } from "../src/modes/interactive/onboarding-agents.js";

const GOLDEN = "./golden/plan-verbs";
const ENV = { RELAY_SERVER: "https://relayevals.com", RELAY_MOTION: "full" } as NodeJS.ProcessEnv;
const OCTOBER = "2026-10-01T00:00:00.000Z";

/* ── the plan answers ─────────────────────────────────────────────────────── */

const free: PlanState = { plan: { ...FREE_PLAN }, freshness: "server", checkedAt: "2026-10-30T10:00:00.000Z" };

const proPlan: RelayPlan = {
	plan: "pro",
	source: "personal",
	team: null,
	seats: null,
	trialEndsAt: null,
	renewsAt: "2027-03-03T00:00:00.000Z",
	limits: PLAN_LIMITS.pro,
	sandbox: {
		periodStart: OCTOBER,
		usedMinutes: 48,
		allowanceMinutes: 300,
		packMinutes: 0,
		overageCapMinutes: 500,
		availableMinutes: 252,
	},
};
const pro: PlanState = { plan: proPlan, freshness: "server" };

const trial: PlanState = {
	plan: { ...proPlan, source: "trial", renewsAt: null, trialEndsAt: "2026-11-13T00:00:00.000Z" },
	freshness: "server",
};

const teamPlan: RelayPlan = {
	plan: "team",
	source: "team",
	team: { slug: "scriptonia", name: "Scriptonia" },
	seats: 10,
	trialEndsAt: null,
	renewsAt: "2027-01-15T00:00:00.000Z",
	limits: PLAN_LIMITS.team,
	sandbox: {
		periodStart: OCTOBER,
		usedMinutes: 3_500,
		allowanceMinutes: 6_000,
		packMinutes: 0,
		overageCapMinutes: 500,
		availableMinutes: 2_500,
	},
};
const team: PlanState = { plan: teamPlan, freshness: "server" };

const USAGE: PlanUsage[] = [
	{ provider: "claude", fiveHourPct: 34, weekPct: 52, resetsAt: undefined },
	{ provider: "codex", fiveHourPct: 18, weekPct: 30, resetsAt: undefined },
];

const text = (lines: readonly string[]) => `${lines.join("\n")}\n`;

/**
 * What a terminal shows after `written`: newlines move down, `CSI nA` moves up, `\r CSI 2K` clears the row. Enough of
 * a terminal for the picker's redraw and the wait's live line.
 */
function screen(written: string): string {
	const rows: string[] = [""];
	let row = 0;
	const tokens = written.split(/(\n|\r\u001b\[2K|\u001b\[\d+A)/u);
	for (const token of tokens) {
		if (token === "") continue;
		if (token === "\n") {
			row += 1;
			if (rows[row] === undefined) rows[row] = "";
			continue;
		}
		if (token === "\r\u001b[2K") {
			rows[row] = "";
			continue;
		}
		const up = /^\u001b\[(\d+)A$/u.exec(token);
		if (up) {
			row = Math.max(0, row - Number(up[1]));
			continue;
		}
		rows[row] = `${rows[row] ?? ""}${token}`;
	}
	return `${rows.join("\n").trimEnd()}\n`;
}

/** Keys pressed at the stand-in terminal: each `listen` gets the next script's keys, one tick apart. */
function scriptedKeys(scripts: string[][]): TerminalKeys & { listens: number } {
	const keys = {
		listens: 0,
		listen(onKey: (key: string) => void) {
			const script = scripts[keys.listens] ?? [];
			keys.listens += 1;
			let stopped = false;
			void (async () => {
				for (const key of script) {
					await new Promise((resolve) => setTimeout(resolve, 0));
					if (stopped) return;
					onKey(key);
				}
			})();
			return () => {
				stopped = true;
			};
		},
	};
	return keys;
}

/* ── relay plans ──────────────────────────────────────────────────────────── */

async function plans(state: PlanState, columns: number, extra: Parameters<typeof runPlansCommand>[1] = {}) {
	const printed: string[] = [];
	const code = await runPlansCommand([], {
		env: ENV,
		log: (line) => printed.push(line),
		plan: async () => state,
		usage: () => USAGE,
		interactive: false,
		columns,
		where: ["scriptonia", "main"],
		...extra,
	});
	return { code, printed };
}

describe("relay plans (RT01)", () => {
	it("on Free, at 137 and 80 columns: this month, the four plans, and the command to upgrade", async () => {
		const wide = await plans(free, 137);
		expect(wide.code).toBe(0);
		await expect(text(wide.printed)).toMatchFileSnapshot(`${GOLDEN}/plans-free-137.txt`);
		const narrow = await plans(free, 80);
		await expect(text(narrow.printed)).toMatchFileSnapshot(`${GOLDEN}/plans-free-80.txt`);
		for (const line of narrow.printed) expect(line.length).toBeLessThanOrEqual(80);
	});

	it("on Pro: the month's sandbox minutes from the server's answer, and no choice", async () => {
		const wide = await plans(pro, 137);
		await expect(text(wide.printed)).toMatchFileSnapshot(`${GOLDEN}/plans-pro-137.txt`);
		const narrow = await plans(pro, 80);
		await expect(text(narrow.printed)).toMatchFileSnapshot(`${GOLDEN}/plans-pro-80.txt`);
		expect(wide.printed.join("\n")).not.toContain("❯");
	});

	it("never drops the plan you are on: Team at 80 columns keeps its own column", async () => {
		const narrow = await plans(team, 80);
		await expect(text(narrow.printed)).toMatchFileSnapshot(`${GOLDEN}/plans-team-80.txt`);
		expect(narrow.printed.find((line) => line.includes("← you"))).toContain("Team  ← you");
		for (const line of narrow.printed) expect(line.length).toBeLessThanOrEqual(80);
	});

	it("at a terminal on Free, ends with Upgrade or stay; 1 runs relay upgrade", async () => {
		let written = "";
		let upgraded = 0;
		const result = await plans(free, 137, {
			interactive: true,
			keys: scriptedKeys([["1"]]),
			write: (chunk) => {
				written += chunk;
			},
			upgrade: async () => {
				upgraded += 1;
				return 0;
			},
		});
		expect(result.code).toBe(0);
		expect(upgraded).toBe(1);
		await expect(screen(written)).toMatchFileSnapshot(`${GOLDEN}/plans-free-choice.txt`);
	});

	it("Esc closes the choice and nothing is opened", async () => {
		let upgraded = 0;
		await plans(free, 137, {
			interactive: true,
			keys: scriptedKeys([["\u001b"]]),
			write: () => {},
			upgrade: async () => {
				upgraded += 1;
				return 0;
			},
		});
		expect(upgraded).toBe(0);
	});

	it("does not offer Pro to a machine that could not ask", async () => {
		const offline: PlanState = { plan: { ...FREE_PLAN }, freshness: "offline", note: "no answer" };
		const result = await plans(offline, 137, { interactive: true, keys: scriptedKeys([]), write: () => {} });
		expect(result.printed.join("\n")).toContain("Ask again: relay plans --refresh");
		expect(result.printed.join("\n")).not.toContain("❯");
	});

	it("--json: the server's answer, every plan's limits, minutes and Relay price, and the AI usage %", async () => {
		const printed: string[] = [];
		await runPlansCommand(["--json"], {
			env: ENV,
			log: (line) => printed.push(line),
			plan: async () => pro,
			usage: () => USAGE,
		});
		const json = JSON.parse(printed.join("\n"));
		expect(json.current.plan).toBe("pro");
		expect(json.current.sandbox.availableMinutes).toBe(252);
		expect(json.plans.map((each: { plan: string }) => each.plan)).toEqual(["free", "pro", "team", "enterprise"]);
		expect(json.plans[1]).toMatchObject({
			sandbox_minutes: 300,
			price: { currency: "USD", month_minor: 1500, year_minor: 14400 },
		});
		expect(json.plans[2]).toMatchObject({
			per_seat: true,
			min_seats: 2,
			price: { month_minor: 2500, year_minor: 24000 },
		});
		expect(json.plans[3].price.from_year_minor).toBe(2_000_000);
		expect(json.ai_usage).toEqual([
			{ provider: "claude", five_hour_pct: 34, week_pct: 52 },
			{ provider: "codex", five_hour_pct: 18, week_pct: 30 },
		]);
	});

	it("the comparison's limits are the ones the gates enforce", () => {
		for (const offer of PLAN_OFFERS) expect(offer.limits).toBe(PLAN_LIMITS[offer.plan]);
	});
});

/* ── relay upgrade: the picker and the wait (RT03) ────────────────────────── */

describe("relay upgrade at a terminal (RT03)", () => {
	let agentDir: string;
	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-v2-"));
	});
	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	/** A stand-in relayevals.com: the plan before checkout, then `after` once `pollsBefore` answers have gone by. */
	function upgradeRun(input: {
		keys: string[][];
		after?: PlanState;
		pollsBefore?: number;
		args?: string[];
		extra?: Partial<UpgradeCommandOptions>;
	}) {
		let clock = Date.parse("2026-10-30T10:00:00Z");
		let asked = 0;
		let written = "";
		const opened: string[] = [];
		const options: UpgradeCommandOptions = {
			env: ENV,
			agentDir,
			signedIn: () => true,
			wait: true,
			keys: scriptedKeys(input.keys),
			write: (chunk) => {
				written += chunk;
			},
			log: (line) => {
				written += `${line}\n`;
			},
			error: (line) => {
				written += `${line}\n`;
			},
			openUrl: (url) => opened.push(url),
			plan: async () => {
				asked += 1;
				// The first answer is the plan before checkout; the rest are the polls.
				return asked - 1 > (input.pollsBefore ?? 2) && input.after ? input.after : free;
			},
			sleep: async (ms) => {
				clock += ms;
				await new Promise((resolve) => setTimeout(resolve, 0));
			},
			now: () => clock,
			askSync: async () => undefined,
			where: ["scriptonia", "main"],
			usage: () => USAGE,
			...input.extra,
		};
		return {
			run: () => runUpgradeCommand(input.args ?? [], options),
			out: () => screen(written),
			opened,
			asked: () => asked,
		};
	}

	it("picks Pro yearly, opens checkout, waits, and prints what changed", async () => {
		const run = upgradeRun({ keys: [["\r"], []], after: pro });
		expect(await run.run()).toBe(0);
		expect(run.opened).toEqual(["https://relayevals.com/upgrade?plan=pro&interval=year"]);
		await expect(run.out()).toMatchFileSnapshot(`${GOLDEN}/upgrade-pro-yearly.txt`);
		// Every Relay process on the machine keeps asking for two hours, whatever the wait saw.
		expect(existsSync(planRecheckPath(agentDir))).toBe(true);
	});

	it("fits 80 columns: the picker's details are cut, a limit's meaning moves to its own line", async () => {
		const run = upgradeRun({ keys: [["\r"], []], after: pro, extra: { columns: 80 } });
		expect(await run.run()).toBe(0);
		await expect(run.out()).toMatchFileSnapshot(`${GOLDEN}/upgrade-pro-yearly-80.txt`);
		for (const line of run.out().split("\n")) {
			// The checkout link is the one line a person copies whole, so it is never cut.
			if (!line.includes("https://")) expect(line.length).toBeLessThanOrEqual(80);
		}
	});

	it("an account that never had the trial: the trial line, no price", async () => {
		const run = upgradeRun({ keys: [["2"], []], after: trial });
		expect(await run.run()).toBe(0);
		expect(run.opened).toEqual(["https://relayevals.com/upgrade?plan=pro&interval=month"]);
		await expect(run.out()).toMatchFileSnapshot(`${GOLDEN}/upgrade-trial.txt`);
	});

	it("Not now, or Esc at the picker, opens nothing", async () => {
		for (const key of ["4", "\u001b"]) {
			const run = upgradeRun({ keys: [[key]] });
			expect(await run.run()).toBe(0);
			expect(run.opened).toEqual([]);
			expect(run.out()).toContain("Nothing opened. relay plans shows the plans again.");
		}
	});

	it("Esc while waiting stops the wait and says the plan still arrives", async () => {
		const run = upgradeRun({ keys: [["\r"], ["\u001b"]] });
		expect(await run.run()).toBe(0);
		expect(run.out()).toContain("Stopped waiting. Nothing has changed on this machine yet");
	});

	it("gives up after the timeout, saying how to ask again", async () => {
		const run = upgradeRun({ keys: [[], []], args: ["team"], extra: { timeoutMs: 60_000, pollMs: 5_000 } });
		expect(await run.run()).toBe(0);
		expect(run.opened).toEqual(["https://relayevals.com/upgrade?plan=team&interval=month"]);
		expect(run.out()).toContain("Still on Free after 1 minutes.");
		// One question before checkout, then one every 5 s for a minute.
		expect(run.asked()).toBeGreaterThanOrEqual(12);
	});

	it("a word or flag skips the picker; --no-wait and --json never wait", async () => {
		const named = upgradeRun({ keys: [[]], args: ["pro", "--yearly", "--no-wait"] });
		expect(await named.run()).toBe(0);
		expect(named.out()).toContain("Starting Pro:");
		expect(named.out()).not.toContain("Waiting for checkout");
		const json = upgradeRun({ keys: [[]], args: ["--json"] });
		expect(await json.run()).toBe(0);
		expect(JSON.parse(json.out())).toEqual({
			target: "pro",
			interval: "month",
			url: "https://relayevals.com/upgrade?plan=pro&interval=month",
			plan: "free",
		});
		expect(json.asked()).toBe(0);
	});

	it("the limits diff names only what changed", () => {
		expect(limitsDiff(proPlan, { ...proPlan })).toEqual([]);
		expect(limitsDiff(proPlan, { ...teamPlan })).toEqual([
			"    cloud this month   100 h       41h 40m left · resets Nov 1",
			"    your own runners   on          checks on the runners your blueprint names",
		]);
		expect(planChanged(FREE_PLAN, { ...FREE_PLAN })).toBe(false);
		expect(planChanged(proPlan, trial.plan)).toBe(true);
	});
});

/* ── relay team (RT07) ────────────────────────────────────────────────────── */

const policy: TeamPolicyState = {
	policy: {
		version: 4,
		teamSlug: "scriptonia",
		ceilings: { maxTurnsPerTask: 40, autonomy: "deliver", maxUsdPerTask: 5 },
	},
	freshness: "server",
};

const H = 60;

/** A stand-in for the roster relayevals.com has to add (GET /api/team/roster), read as the machine reads it. */
const ROSTER: TeamRoster = readRoster({
	schema: "relay.team.roster/1",
	team: { slug: "scriptonia", name: "Scriptonia" },
	you: { login: "maya", role: "admin" },
	seats: { active: 8, paid: 10, billing: "active" },
	members: [
		{
			login: "maya",
			role: "admin",
			proven_this_month: 24,
			cloud_used_minutes: 14 * H,
			cloud_cap_minutes: 30 * H,
			plan_usage: [
				{ provider: "claude", week_pct: 40 },
				{ provider: "codex", week_pct: 22 },
			],
		},
		{
			login: "arjun",
			role: "member",
			proven_this_month: 41,
			cloud_used_minutes: 32 * H,
			cloud_cap_minutes: 40 * H,
			plan_usage: [
				{ provider: "claude", week_pct: 66 },
				{ provider: "codex", week_pct: 38 },
			],
			cap_alert_at: "2026-10-30T10:14:00",
		},
		{
			login: "sam",
			role: "member",
			proven_this_month: 2,
			cloud_used_minutes: 0,
			cloud_cap_minutes: 20 * H,
			plan_usage: [{ provider: "claude", week_pct: 4 }],
			joined_at: "2026-10-22T09:00:00",
		},
	],
	approvers: [{ paths: "payments/**", login: "maya" }],
	slack: { channel: "#relay", sends: ["proven", "stopped", "questions", "requests to you", "80% cloud alerts"] },
}) as TeamRoster;

async function teamRun(
	state: PlanState,
	columns: number,
	roster?: TeamRoster,
	args: string[] = [],
	extra: Partial<TeamCommandOptions> = {},
) {
	const printed: string[] = [];
	const code = await runTeamCommand(args, {
		env: ENV,
		log: (line) => printed.push(line),
		plan: async () => state,
		policy: async () => policy,
		roster: async () => roster,
		agents: async () => ["claude ✓ Claude Max", "codex ✓ ChatGPT"],
		usage: () => USAGE,
		where: ["scriptonia", "main"],
		interactive: false,
		columns,
		...extra,
	});
	return { code, printed };
}

describe("relay team (RT07)", () => {
	it("seats, the pool this month and the team's limits, with the web's Team page for the rest", async () => {
		const wide = await teamRun(team, 137);
		expect(wide.code).toBe(0);
		await expect(text(wide.printed)).toMatchFileSnapshot(`${GOLDEN}/team-137.txt`);
		const narrow = await teamRun(team, 80);
		await expect(text(narrow.printed)).toMatchFileSnapshot(`${GOLDEN}/team-80.txt`);
		for (const line of narrow.printed) if (!line.includes("https://")) expect(line.length).toBeLessThanOrEqual(80);
	});

	it("draws the people table, approvers and Slack when the roster is answered", async () => {
		const wide = await teamRun(team, 137, ROSTER);
		await expect(text(wide.printed)).toMatchFileSnapshot(`${GOLDEN}/team-roster-137.txt`);
		const narrow = await teamRun(team, 80, ROSTER);
		await expect(text(narrow.printed)).toMatchFileSnapshot(`${GOLDEN}/team-roster-80.txt`);
		for (const line of narrow.printed) expect(line.length).toBeLessThanOrEqual(80);
	});

	it("K13: the people are listed by name, never by how many tasks they proved", async () => {
		const wide = await teamRun(team, 137, ROSTER);
		const order = wide.printed
			.map((line) => /^ {2}@(\w+)/u.exec(line)?.[1])
			.filter((login): login is string => login !== undefined);
		expect(order).toEqual(["arjun", "maya", "sam"]);
	});

	it("an admin at a terminal gets the menu; each choice opens the Team page where that change is made", async () => {
		let written = "";
		const opened: string[] = [];
		const result = await teamRun(team, 137, ROSTER, [], {
			interactive: true,
			keys: scriptedKeys([["\u001b[B", "\r"]]),
			write: (chunk) => {
				written += chunk;
			},
			openUrl: (url) => opened.push(url),
		});
		expect(result.code).toBe(0);
		expect(opened).toEqual(["https://relayevals.com/control/team#policy"]);
		await expect(screen(written)).toMatchFileSnapshot(`${GOLDEN}/team-menu.txt`);
		expect(result.printed.at(-1)).toBe("● Opening the Team page · https://relayevals.com/control/team#policy");
	});

	it("a member gets no menu, only where the changes are made", async () => {
		const member = { ...ROSTER, you: { login: "sam", role: "member" as const } };
		const result = await teamRun(team, 137, member, [], { interactive: true });
		expect(result.printed.at(-2)).toBe(
			"  Cloud caps, the policy and invites are on the Team page: https://relayevals.com/control/team",
		);
		// Decision 13: the status line under it, in the T-pages form, with no keys (nothing here takes one).
		expect(result.printed.at(-1)).toMatch(/^scriptonia main {2,}/u);
	});

	it("reads the roster defensively: another schema, or a missing login, is no roster", () => {
		expect(
			readRoster({ schema: "relay.team.roster/2", team: { slug: "a" }, you: { login: "b", role: "admin" } }),
		).toBe(undefined);
		expect(readRoster({ schema: "relay.team.roster/1", team: { slug: "a" }, you: { role: "admin" } })).toBe(
			undefined,
		);
	});

	it("on no team, says so and how a team starts", async () => {
		const result = await teamRun(pro, 137);
		expect(result.printed).toEqual([
			"This account is on no team: its plan is Pro.",
			"A team: relay upgrade team · an invite from a team's owner arrives on https://relayevals.com/control/team",
		]);
	});

	it("--json", async () => {
		const result = await teamRun(team, 137, undefined, ["--json"]);
		const json = JSON.parse(result.printed.join("\n"));
		expect(json).toMatchObject({
			team: { slug: "scriptonia", name: "Scriptonia" },
			seats: 10,
			sandbox: { used_minutes: 3500, allowance_minutes: 6000 },
			policy: { version: 4, ceilings: { maxTurnsPerTask: 40 } },
			roster: null,
			answer: "server",
		});
	});
});

/* ── relay agents list|add ────────────────────────────────────────────────── */

const AGENT_DIR = join(homedir(), ".relay", "agent");

function agentsPorts(statuses: Record<AgentName, AgentStatus[]>) {
	const calls: string[] = [];
	const seen: Record<AgentName, number> = { claude: 0, codex: 0 };
	const ports: NonNullable<AgentsCommandOptions["ports"]> = {
		async detect(name) {
			const list = statuses[name];
			const status = list[Math.min(seen[name], list.length - 1)] as AgentStatus;
			seen[name] += 1;
			return status;
		},
		async install(name) {
			calls.push(`install ${name}`);
			return { ok: true, ms: 14_000 };
		},
		async login(name) {
			calls.push(`login ${name}`);
		},
		async planUsage(name) {
			return name === "claude"
				? { provider: "claude", fiveHourPct: 12, weekPct: 30, resetsAt: undefined }
				: { provider: "codex", fiveHourPct: 4, weekPct: 18, resetsAt: undefined };
		},
	};
	return { ports, calls };
}

const CLAUDE_READY: AgentStatus = {
	name: "claude",
	installed: true,
	version: "2.1.3",
	signedIn: true,
	plan: "Claude Max",
};
const CODEX_MISSING: AgentStatus = { name: "codex", installed: false, signedIn: false };
const CODEX_INSTALLED: AgentStatus = { name: "codex", installed: true, version: "0.52.0", signedIn: false };
const CODEX_READY: AgentStatus = { ...CODEX_INSTALLED, signedIn: true, plan: "ChatGPT" };
const AIDER: DeclaredAgentStatus = {
	name: "aider",
	label: "Aider",
	source: "settings",
	installed: true,
	signedIn: true,
	version: "0.86.1",
};

describe("relay agents list|add", () => {
	it("lists claude, codex and the CLIs you declared, with plan usage as %", async () => {
		const printed: string[] = [];
		const { ports } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_MISSING] });
		const code = await runAgentsCommand(["list"], {
			agentDir: AGENT_DIR,
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({
				agents: [AIDER],
				problems: ["harness 2 in your settings (meta.harnesses): name is missing"],
			}),
		});
		expect(code).toBe(0);
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/agents-list.txt`);
		const narrow: string[] = [];
		await runAgentsCommand(["list"], {
			agentDir: AGENT_DIR,
			log: (line) => narrow.push(line),
			ports,
			declared: async () => ({ agents: [AIDER], problems: [] }),
			columns: 80,
		});
		await expect(text(narrow)).toMatchFileSnapshot(`${GOLDEN}/agents-list-80.txt`);
		for (const line of narrow) expect(line.length).toBeLessThanOrEqual(80);
	});

	it("says where to declare your own CLI when there is none", async () => {
		const printed: string[] = [];
		const { ports } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_READY] });
		await runAgentsCommand(["list"], {
			agentDir: AGENT_DIR,
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({ agents: [], problems: [] }),
		});
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/agents-list-none-declared.txt`);
	});

	it("--json never carries a login", async () => {
		const printed: string[] = [];
		const { ports } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_MISSING] });
		await runAgentsCommand(["list", "--json"], {
			agentDir: AGENT_DIR,
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({ agents: [AIDER], problems: [] }),
		});
		const json = JSON.parse(printed.join("\n"));
		expect(json.agents).toEqual([
			{
				name: "claude",
				kind: "built-in",
				installed: true,
				version: "2.1.3",
				signed_in: true,
				plan: "Claude Max",
				five_hour_pct: 12,
				week_pct: 30,
			},
			{
				name: "codex",
				kind: "built-in",
				installed: false,
				version: null,
				signed_in: false,
				plan: null,
				five_hour_pct: null,
				week_pct: null,
			},
			{
				name: "aider",
				kind: "declared",
				installed: true,
				version: "0.86.1",
				signed_in: true,
				declared_in: "settings",
			},
		]);
	});

	it("add: installs codex after asking, runs its own login, and looks again", async () => {
		const printed: string[] = [];
		const asked: string[] = [];
		const { ports, calls } = agentsPorts({
			claude: [CLAUDE_READY],
			codex: [CODEX_MISSING, CODEX_INSTALLED, CODEX_READY],
		});
		const code = await runAgentsCommand(["add"], {
			agentDir: AGENT_DIR,
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({ agents: [], problems: [] }),
			interactive: true,
			ask: async (question) => {
				asked.push(question);
				return true;
			},
		});
		expect(code).toBe(0);
		expect(asked).toEqual(["Install codex with npm i -g @openai/codex?"]);
		expect(calls).toEqual(["install codex", "login codex"]);
		await expect(text(printed)).toMatchFileSnapshot(`${GOLDEN}/agents-add-codex.txt`);
	});

	it("add with nobody at the terminal prints the commands and changes nothing", async () => {
		const printed: string[] = [];
		const { ports, calls } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_MISSING] });
		const code = await runAgentsCommand(["add", "codex"], {
			agentDir: AGENT_DIR,
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({ agents: [], problems: [] }),
			interactive: false,
		});
		expect(code).toBe(1);
		expect(calls).toEqual([]);
		expect(printed).toEqual([
			"codex isn't connected. In a terminal, run:",
			"  npm i -g @openai/codex",
			"  codex login",
			"then relay agents list to check, or relay agents add codex to have Relay run these.",
		]);
	});

	it("add on a machine with no npm says it needs Node.js and runs nothing (20 Nov 2026)", async () => {
		const printed: string[] = [];
		const asked: string[] = [];
		const { ports, calls } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_MISSING] });
		const code = await runAgentsCommand(["add", "codex"], {
			log: (line) => printed.push(line),
			ports: { ...ports, npmFound: async () => false },
			declared: async () => ({ agents: [], problems: [] }),
			interactive: true,
			relayModels: () => true,
			ask: async (question) => {
				asked.push(question);
				return true;
			},
		});
		expect(code).toBe(1);
		expect(asked).toEqual([]);
		expect(calls).toEqual([]);
		expect(printed).toEqual([
			"✗ codex needs Node.js to install, and npm isn't on this machine · get Node.js from nodejs.org, then relay agents add codex",
			"Relay's own models need no agent: your tasks run on them meanwhile.",
		]);
		// With nobody at the terminal, Node.js comes first in what to run.
		const steps: string[] = [];
		await runAgentsCommand(["add", "codex"], {
			log: (line) => steps.push(line),
			ports: { ...ports, npmFound: async () => false },
			declared: async () => ({ agents: [], problems: [] }),
			interactive: false,
		});
		expect(steps.slice(0, 3)).toEqual([
			"codex isn't connected. In a terminal, run:",
			"  install Node.js from https://nodejs.org (it comes with npm)",
			"  npm i -g @openai/codex",
		]);
		// npm vanishing mid-install is said the same way, never as "Executable not found".
		const said: string[] = [];
		await runAgentsCommand(["add", "codex"], {
			log: (line) => said.push(line),
			ports: { ...ports, install: async () => ({ ok: false, ms: 0, tail: 'Executable not found in $PATH: "npm"' }) },
			declared: async () => ({ agents: [], problems: [] }),
			interactive: true,
			relayModels: () => false,
			ask: async () => true,
		});
		expect(said).toEqual([
			"✗ codex needs Node.js to install, and npm isn't on this machine · get Node.js from nodejs.org, then relay agents add codex",
		]);
	});

	it("add when both are connected, and a no to the install", async () => {
		const both = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_READY] });
		const printed: string[] = [];
		expect(
			await runAgentsCommand(["add"], { log: (line) => printed.push(line), ports: both.ports, interactive: true }),
		).toBe(0);
		expect(printed).toEqual(["claude and codex are both connected. relay agents list shows them."]);
		const no = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_MISSING] });
		const said: string[] = [];
		expect(
			await runAgentsCommand(["add", "codex"], {
				log: (line) => said.push(line),
				ports: no.ports,
				interactive: true,
				ask: async () => false,
			}),
		).toBe(1);
		expect(no.calls).toEqual([]);
		expect(said).toEqual(["Nothing installed. relay agents add codex asks again."]);
	});

	it("a declared CLI is the person's own: add says what to run", async () => {
		const printed: string[] = [];
		const { ports } = agentsPorts({ claude: [CLAUDE_READY], codex: [CODEX_READY] });
		const code = await runAgentsCommand(["add", "aider"], {
			log: (line) => printed.push(line),
			ports,
			declared: async () => ({ agents: [{ ...AIDER, signedIn: false, signIn: "aider --login" }], problems: [] }),
			interactive: true,
		});
		expect(code).toBe(1);
		expect(printed).toEqual([
			"Aider is your own CLI: Relay never installs it or signs in to it. Sign in with `aider --login`.",
		]);
	});
});

describe("the verbs are in relay help, and relay agents still opens the sessions view", () => {
	it("registers plans, team, agents list and agents add", () => {
		expect(getCommandSpec(["plans"])?.usage).toBe("plans [--json] [--refresh]");
		expect(getCommandSpec(["team"])?.usage).toBe("team [--json] [--refresh]");
		expect(getCommandSpec(["agents", "list"])?.usage).toBe("agents list [--json]");
		expect(getCommandSpec(["agents", "add"])?.usage).toBe("agents add [claude|codex] [--json]");
		expect(getCommandSpec(["agents"])?.summary).toBe("Search and open sessions");
		expect(getCommandSpec(["upgrade"])?.options).toContain(
			"--no-wait  Open the page and end, without waiting for the plan to change",
		);
	});
});
