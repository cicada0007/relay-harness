/**
 * `relay agents list` and `relay agents add` (O05's "add it later: relay agents"; 30 Oct 2026): the agent CLIs Relay
 * can race on this machine, and connecting one that is not ready. A bare `relay agents` is older than these and still
 * opens the sessions view, so nothing is taken away; the CLIs live under its two new words.
 *
 *     Agents Relay can race, each signed in as you:
 *       claude    ✓ installed 2.1.3   ✓ signed in · Claude Max   5h 12% · wk 30%
 *       codex     ✗ not installed                                → relay agents add codex
 *       aider     ✓ installed 0.86.1  ✓ signed in                your own CLI · declared in your settings
 *     Relay never reads, stores or proxies these logins. Each agent keeps its own.
 *
 * ONE DETECTION. claude and codex are found, versioned and asked whether they are signed in exactly as first run's
 * Connect agents step does it (`defaultAgentsPorts` in onboarding-agents.ts, #254), and their plan usage is the plan
 * meter's (D-107), as %. The CLIs the person declared (`meta.harnesses`, `arms/declared.ts`) are probed as the router
 * probes them. Nothing here sends a prompt.
 *
 * ADD IS THE SAME STEPS AS FIRST RUN, AT A SHELL. A missing claude or codex is installed with npm after asking, then
 * the vendor's own login runs in this terminal: Relay hands it the terminal and only waits for it to end, so it never
 * sees the login. Then it looks again and says what it found. A declared CLI is the person's own install and login,
 * which Relay never runs, so `add` says what to run instead. With nobody at the terminal it prints the commands and
 * changes nothing.
 */

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	type DeclaredHarness,
	declaredHarnessesPath,
	probeDeclaredHarness,
	readDeclaredHarnesses,
} from "../core/meta/arms/declared.js";
import { relayModelsState } from "../core/relay-models/roster.js";
import { SettingsManager } from "../core/settings-manager.js";
import {
	AGENT_NAMES,
	AGENT_PACKAGES,
	type AgentName,
	type AgentStatus,
	defaultAgentsPorts,
	formatDetectedRow,
	installFailureMessage,
	needsNodeMessage,
	type OnboardingAgentsPorts,
	type PlanUsage,
} from "../modes/interactive/onboarding-agents.js";
import { personAtTerminal } from "./relay-sign-in-here.js";
import { fold, wrap } from "./terminal-choice.js";
import { askInTerminal } from "./terminal-question.js";

/** A CLI the person declared, as `relay agents` shows it. */
export interface DeclaredAgentStatus {
	name: string;
	label: string;
	source: string;
	installed: boolean;
	signedIn: boolean;
	version?: string;
	signIn?: string;
}

/** What `relay agents` reaches outside itself, so a test can stand in for each. */
export interface AgentsCommandOptions {
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	log?: (line: string) => void;
	/** claude and codex: detect, install, the vendor's own login, plan usage. First run's ports unless a test says. */
	ports?: Pick<OnboardingAgentsPorts, "detect" | "install" | "login" | "planUsage" | "npmFound">;
	/** Whether Relay's own models are on for this account (D-119); read from this machine's files unless a test says. */
	relayModels?: () => boolean;
	/** The CLIs the person declared, probed, and why any declaration cannot be used. */
	declared?: () => Promise<{ agents: DeclaredAgentStatus[]; problems: string[] }>;
	interactive?: boolean;
	ask?: (question: string) => Promise<boolean | undefined>;
	columns?: number;
}

interface AgentsList {
	agents: (AgentStatus & { usage?: PlanUsage })[];
	declared: DeclaredAgentStatus[];
	problems: string[];
}

/** Runs `relay agents list [--json]` and `relay agents add [claude|codex] [--json]`. Returns the process exit code. */
export async function runAgentsCommand(args: string[], options: AgentsCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { json: { type: "boolean" } },
	});
	const log = options.log ?? ((line: string) => console.log(line));
	const action = positionals[0] ?? "list";
	if (!["list", "add"].includes(action) || positionals.length > (action === "add" ? 2 : 1)) {
		log(`Usage: ${APP_NAME} agents list|add [claude|codex] [--json]`);
		return 2;
	}
	const env = options.env ?? process.env;
	const agentDir = options.agentDir ?? getAgentDir();
	const ports = options.ports ?? shellAgentsPorts(agentDir, env);
	const declared = options.declared ?? (() => probeDeclared(agentDir, env));
	if (action === "list") {
		const list = await listAgents(ports, declared);
		if (values.json === true) {
			log(JSON.stringify(agentsJson(list), null, 2));
			return 0;
		}
		const columns = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? 137;
		for (const line of agentsLines(list, agentDir, columns)) log(line);
		return 0;
	}
	return addAgent(positionals[1], { ...options, log, ports, declared, json: values.json === true });
}

async function listAgents(
	ports: Pick<OnboardingAgentsPorts, "detect" | "planUsage">,
	declared: () => Promise<{ agents: DeclaredAgentStatus[]; problems: string[] }>,
): Promise<AgentsList> {
	const [agents, own] = await Promise.all([
		Promise.all(
			AGENT_NAMES.map(async (name) => {
				const status = await ports
					.detect(name)
					.catch((): AgentStatus => ({ name, installed: false, signedIn: false }));
				const usage = ready(status) ? await ports.planUsage?.(name).catch(() => undefined) : undefined;
				return { ...status, ...(usage ? { usage } : {}) };
			}),
		),
		declared().catch(() => ({ agents: [], problems: [] })),
	]);
	return { agents, declared: own.agents, problems: own.problems };
}

function ready(status: AgentStatus): boolean {
	return status.installed && status.signedIn && !status.notAccount;
}

/** Every line `relay agents` prints. */
export function agentsLines(list: AgentsList, agentDir: string, width = 137): string[] {
	const rows: { cells: string[]; next: string }[] = [];
	for (const status of list.agents) {
		const { cells } = formatDetectedRow(status.name, status);
		const usage = status.usage
			? [
					status.usage.fiveHourPct === undefined ? undefined : `5h ${Math.round(status.usage.fiveHourPct)}%`,
					status.usage.weekPct === undefined ? undefined : `wk ${Math.round(status.usage.weekPct)}%`,
				]
					.filter((part) => part !== undefined)
					.join(" · ")
			: "";
		rows.push({
			cells,
			next: ready(status) ? usage : `→ ${APP_NAME} agents add ${status.name}`,
		});
	}
	for (const own of list.declared) {
		const installed = own.installed ? `✓ installed${own.version ? ` ${own.version}` : ""}` : "✗ not installed";
		const signed = !own.installed ? "" : own.signedIn ? "✓ signed in" : "✗ not signed in";
		const where = own.source === "settings" ? "your settings" : tildePath(own.source);
		const next = !own.installed
			? `→ install ${own.name} yourself · declared in ${where}`
			: !own.signedIn
				? `→ ${own.signIn ? `run \`${own.signIn}\`` : `sign in with ${own.name}'s own login`}`
				: `your own CLI · declared in ${where}`;
		rows.push({ cells: [own.name.padEnd(8), installed, signed], next });
	}
	const widths = [0, 1, 2].map((index) => Math.max(0, ...rows.map((row) => (row.cells[index] ?? "").length)));
	const lines = ["Agents Relay can run, each signed in as you:"];
	for (const row of rows) {
		const cells = row.cells.map((cell, index) => cell.padEnd(widths[index] ?? 0));
		const whole = `  ${cells.join("   ")}   ${row.next}`.trimEnd();
		// Too wide: what to do next goes under the row rather than wrapping it.
		if (whole.length <= width || !row.next) lines.push(whole);
		else lines.push(`  ${cells.join("   ")}`.trimEnd(), `  ${" ".repeat(widths[0] ?? 0)}   ${row.next}`);
	}
	for (const problem of list.problems) lines.push(...wrap("  ! ", problem, width));
	lines.push(...wrap("", "Relay never reads, stores or proxies these logins. Each agent keeps its own.", width));
	if (list.declared.length === 0) {
		lines.push(
			...wrap(
				"",
				`A CLI of your own: declare it in ${tildePath(declaredHarnessesPath(agentDir))} (docs/queue.md), and Relay can run it too.`,
				width,
			),
		);
	}
	return lines;
}

/** The JSON form: each agent, installed and signed in or not, with its plan usage when known. Never a login. */
export function agentsJson(list: AgentsList): Record<string, unknown> {
	return {
		agents: [
			...list.agents.map((status) => ({
				name: status.name,
				kind: "built-in",
				installed: status.installed,
				version: status.version ?? null,
				signed_in: status.signedIn && !status.notAccount,
				...(status.notAccount ? { not_a_plan_login: true } : {}),
				plan: status.plan ?? null,
				five_hour_pct: status.usage?.fiveHourPct ?? null,
				week_pct: status.usage?.weekPct ?? null,
			})),
			...list.declared.map((own) => ({
				name: own.name,
				kind: "declared",
				installed: own.installed,
				version: own.version ?? null,
				signed_in: own.installed && own.signedIn,
				declared_in: own.source,
			})),
		],
		problems: list.problems,
	};
}

/* ── add ──────────────────────────────────────────────────────────────────── */

async function addAgent(
	requested: string | undefined,
	options: AgentsCommandOptions & {
		log: (line: string) => void;
		ports: Pick<OnboardingAgentsPorts, "detect" | "install" | "login" | "planUsage" | "npmFound">;
		declared: () => Promise<{ agents: DeclaredAgentStatus[]; problems: string[] }>;
		json: boolean;
	},
): Promise<number> {
	const { log, ports } = options;
	const width = options.columns ?? (process.stdout.isTTY ? process.stdout.columns : undefined) ?? 137;
	if (requested !== undefined && !(AGENT_NAMES as readonly string[]).includes(requested)) {
		const own = (await options.declared().catch(() => ({ agents: [], problems: [] }))).agents.find(
			(agent) => agent.name === requested,
		);
		if (own) {
			log(
				`${own.label} is your own CLI: Relay never installs it or signs in to it. ${own.installed ? (own.signedIn ? "It is ready." : own.signIn ? `Sign in with \`${own.signIn}\`.` : `Sign in with ${own.name}'s own login.`) : `Install ${own.name}, then sign in with its own login.`}`,
			);
			return own.installed && own.signedIn ? 0 : 1;
		}
		log(
			`Relay connects claude and codex. Another CLI is declared, not added: see docs/queue.md, "Your own harness".`,
		);
		return 2;
	}
	const statuses = await Promise.all(
		AGENT_NAMES.map((name) =>
			ports.detect(name).catch((): AgentStatus => ({ name, installed: false, signedIn: false })),
		),
	);
	const name: AgentName | undefined =
		(requested as AgentName | undefined) ?? statuses.find((status) => !ready(status))?.name;
	if (name === undefined) {
		if (options.json) log(JSON.stringify({ added: null, ready: [...AGENT_NAMES] }, null, 2));
		else log(`claude and codex are both connected. ${APP_NAME} agents list shows them.`);
		return 0;
	}
	let status = statuses.find((each) => each.name === name) as AgentStatus;
	if (ready(status)) {
		if (options.json) log(JSON.stringify({ added: name, ready: true, already: true }, null, 2));
		else log(`✓ ${name} is already connected${status.plan ? ` · ${status.plan}` : ""}.`);
		return 0;
	}
	const interactive = options.interactive ?? personAtTerminal(options.env ?? process.env);
	// Relay's native build needs no Node.js, so npm may not be here at all: then nothing is offered that would run it.
	const npmMissing = !status.installed && ports.npmFound ? !(await ports.npmFound().catch(() => true)) : false;
	if (!interactive || options.json) {
		// Nobody can answer the install question or a vendor login here, so say what to run and change nothing.
		const steps = [
			...(npmMissing ? ["install Node.js from https://nodejs.org (it comes with npm)"] : []),
			...(status.installed ? [] : [`npm i -g ${AGENT_PACKAGES[name]}`]),
			name === "claude" ? "claude auth login --claudeai" : "codex login",
		];
		if (options.json) log(JSON.stringify({ added: null, agent: name, run: steps }, null, 2));
		else {
			log(`${name} isn't connected. In a terminal, run:`);
			for (const step of steps) log(`  ${step}`);
			log(`then ${APP_NAME} agents list to check, or ${APP_NAME} agents add ${name} to have Relay run these.`);
		}
		return 1;
	}
	if (!status.installed && npmMissing) {
		// Not attempted: there is no npm to run. Said plainly, with the way on.
		log(`✗ ${needsNodeMessage(name)}`);
		if (relayModelsOn(options)) log(`Relay's own models need no agent: your tasks run on them meanwhile.`);
		return 1;
	}
	if (!status.installed) {
		const ask = options.ask ?? ((question: string) => askInTerminal(question));
		const yes = await ask(`Install ${name} with npm i -g ${AGENT_PACKAGES[name]}?`);
		if (yes !== true) {
			log(`Nothing installed. ${APP_NAME} agents add ${name} asks again.`);
			return 1;
		}
		const result = await ports.install(name).catch((error: unknown) => ({
			ok: false,
			ms: 0,
			tail: error instanceof Error ? error.message : String(error),
		}));
		if (!result.ok) {
			log(`✗ ${installFailureMessage(name, result.tail)}`);
			return 1;
		}
		log(`✓ ${name} installed · ${Math.max(1, Math.round(result.ms / 1000))}s`);
		status = await ports.detect(name).catch(() => ({ ...status, installed: true }));
	}
	if (!ready(status)) {
		for (const line of fold(
			"",
			[`${name}'s own login`, `${name}'s screen, as ${name} draws it`, "Relay only waits for it to finish"],
			width,
		))
			log(line);
		try {
			await ports.login(name);
		} catch {
			// What the login said is on the terminal; whether it worked is read next.
		}
		status = await ports.detect(name).catch(() => status);
	}
	if (!ready(status)) {
		log(
			status.notAccount
				? `✗ ${name} is signed in with a key or a cloud login, not your plan · ${APP_NAME} agents add ${name} tries again`
				: `✗ ${name}'s sign-in didn't finish · ${APP_NAME} agents add ${name} tries again`,
		);
		return 1;
	}
	const usage = await ports.planUsage?.(name).catch(() => undefined);
	const pct =
		usage?.fiveHourPct === undefined
			? ""
			: ` · 5h ${Math.round(usage.fiveHourPct)}%${usage.weekPct === undefined ? "" : ` · wk ${Math.round(usage.weekPct)}%`}`;
	for (const line of fold(
		"",
		[`✓ ${name} signed in${status.plan ? ` · ${status.plan}` : ""}${pct}`, 'Relay saw "signed in", never the login'],
		width,
	))
		log(line);
	return 0;
}

/** Whether Relay's own models are on for this account (D-119), so a task needs no agent at all. */
function relayModelsOn(options: AgentsCommandOptions): boolean {
	if (options.relayModels) return options.relayModels();
	try {
		return relayModelsState({ agentDir: options.agentDir ?? getAgentDir(), env: options.env ?? process.env }).on;
	} catch {
		return false;
	}
}

/* ── the real ports ───────────────────────────────────────────────────────── */

/** First run's agent ports at a shell: the vendor login runs on this terminal, inherited, and Relay waits. */
function shellAgentsPorts(agentDir: string, env: NodeJS.ProcessEnv): OnboardingAgentsPorts {
	let npmCommand: string[] | undefined;
	try {
		npmCommand = SettingsManager.create(process.cwd(), agentDir).getNpmCommand();
	} catch {
		npmCommand = undefined;
	}
	return defaultAgentsPorts({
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
}

/** The CLIs the person declared, each probed as the router probes it. */
async function probeDeclared(
	agentDir: string,
	env: NodeJS.ProcessEnv,
): Promise<{ agents: DeclaredAgentStatus[]; problems: string[] }> {
	let settings: unknown[] = [];
	try {
		settings = SettingsManager.create(process.cwd(), agentDir).getMetaHarnesses();
	} catch {
		settings = [];
	}
	const { harnesses, problems } = readDeclaredHarnesses({ agentDir, settings });
	const agents = await Promise.all(
		harnesses.map(async (harness: DeclaredHarness): Promise<DeclaredAgentStatus> => {
			const probe = await probeDeclaredHarness(harness, env, { version: true }).catch(() => ({
				installed: false,
				signedIn: false,
			}));
			return {
				name: harness.name,
				label: harness.label,
				source: harness.source,
				installed: probe.installed,
				signedIn: probe.signedIn,
				...("version" in probe && probe.version ? { version: probe.version } : {}),
				...(harness.signedIn?.signIn ? { signIn: harness.signedIn.signIn } : {}),
			};
		}),
	);
	return { agents, problems };
}

/** "~/.relay/agent/meta/harnesses.json": a path under the home folder, written the short way. */
function tildePath(path: string): string {
	const home = homedir();
	return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
