/**
 * `relay doctor`: the one place that shows how Relay is set up on this machine, and `--fix` repairs what it safely can
 * (1 Nov 2026, decisions 21 and 22).
 *
 * It used to print every socket file of every Relay setup on the machine (other HOMEs, test runs) and nothing about
 * the one that mattered; the founder's stuck service was not even in the list. Now it shows, for this Relay: the
 * installs, the background service and who holds its lock, both versions, the sign-ins and where the logs are; each
 * problem is one sentence with the command that fixes it. `--fix` does only what cannot lose work: end a service that
 * holds the lock but serves nothing, remove a dead socket, restart an older idle service with this version, remove a
 * second npm copy with npm, and the old orphan cleanup.
 */

import { homedir } from "node:os";
import { sep } from "node:path";
import chalk from "chalk";
import { APP_NAME, getAgentDir, getClientErrorLogPath, getDaemonLogPath, VERSION } from "../config.js";
import { loadExpiredRelaySignIn, loadRelayAccount } from "../core/relay-account/store.js";
import {
	defaultDaemonSocketPath,
	normalizeSocketPath,
	prepareDaemonSocketPath,
} from "../modes/daemon/daemon-socket.js";
import type { DaemonSupervisorOwnerInfo } from "../modes/daemon/daemon-supervisor-ownership.js";
import type { AgentStatus } from "../modes/interactive/onboarding-agents.js";
import {
	ensureInteractiveDaemonRunning,
	isNewerThanClient,
	isSessionBusy,
	probeDaemonVersion,
	probeRunningDaemonSessions,
	shutdownDaemonAndWait,
} from "./daemon-launch.js";
import { type ReapResult, reapDaemonsInScope } from "./daemon-ps.js";
import {
	type DaemonServiceState,
	defaultDaemonServiceProbeDeps,
	readDaemonServiceState,
	recoverStuckDaemonOwner,
} from "./daemon-service-state.js";
import { promptYesNoWithDefault } from "./daemon-stop-confirm.js";
import {
	describeInstall,
	findRelayInstalls,
	installToKeep,
	type RelayInstall,
	removeCommandFor,
	removeNpmInstall,
} from "./relay-installs.js";

export interface DoctorService {
	socketPath: string;
	state: DaemonServiceState["kind"];
	/** The service's version and pid when it answers. */
	version?: string;
	pid?: number;
	sessions?: number;
	busy?: number;
	/** Whoever holds the socket lock, from the owner registry. */
	owner?: DaemonSupervisorOwnerInfo;
}

export interface DoctorFacts {
	clientVersion: string;
	installs: RelayInstall[];
	service: DoctorService;
	account: { state: "signed-in"; login: string | null } | { state: "expired" } | { state: "signed-out" };
	agents: AgentStatus[];
	logs: { client: string; daemon: string };
}

export type DoctorProblemId =
	| "stuck-service"
	| "stale-socket"
	| "older-service"
	| "newer-service"
	| "locked"
	| "second-install"
	| "signed-out";

export interface DoctorProblem {
	id: DoctorProblemId;
	/** One sentence: what is wrong and what it does to the person. */
	sentence: string;
	/** What `--fix` does about it; undefined when only the person can. */
	fix?: string;
	/** The command for the person when `--fix` cannot do it. */
	command?: string;
}

function tilde(path: string): string {
	const home = homedir();
	return path === home || path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;
}

/** Every problem the facts show, worst first. Pure. */
export function diagnose(facts: DoctorFacts): DoctorProblem[] {
	const problems: DoctorProblem[] = [];
	const { service } = facts;
	if (service.state === "stuck" && service.owner) {
		problems.push({
			id: "stuck-service",
			sentence: `The background service v${service.owner.appVersion} (pid ${service.owner.pid}) holds its lock but no longer answers, so every chat runs without it.`,
			fix: `end pid ${service.owner.pid} so a new service can start`,
		});
	}
	if (service.state === "locked") {
		problems.push({
			id: "locked",
			sentence: `Something holds the background service's lock (${tilde(service.socketPath)}.lock) but no Relay process is recorded as its owner.`,
			command: `${APP_NAME} shutdown --force`,
		});
	}
	if (service.state === "stale-socket") {
		problems.push({
			id: "stale-socket",
			sentence: "A socket from a background service that crashed is still on disk.",
			fix: "remove it",
		});
	}
	if (service.state === "listening" && service.version && service.version !== facts.clientVersion) {
		if (isNewerThanClient(service.version, facts.clientVersion)) {
			const newer = installToKeep(facts.installs.filter((install) => install.version === service.version));
			problems.push({
				id: "newer-service",
				sentence: `The background service is a newer Relay (v${service.version}) than this one (v${facts.clientVersion}).`,
				command: newer ? tilde(newer.command) : `${APP_NAME} update`,
			});
		} else {
			problems.push({
				id: "older-service",
				sentence: `The background service is still v${service.version}, older than this v${facts.clientVersion}.`,
				...((service.busy ?? 0) > 0
					? { command: `${APP_NAME} shutdown` }
					: { fix: `restart it with v${facts.clientVersion}` }),
			});
		}
	}
	const keep = installToKeep(facts.installs);
	for (const install of facts.installs) {
		if (install === keep) continue;
		problems.push({
			id: "second-install",
			sentence: `A second copy of Relay is installed: ${describeInstall(install)}. Both use one background service and stop each other's chats.`,
			...(install.kind === "npm"
				? { fix: `remove it (${removeCommandFor(install)})`, command: removeCommandFor(install) }
				: { command: `rm ${tilde(install.command)}` }),
		});
	}
	if (facts.account.state !== "signed-in") {
		problems.push({
			id: "signed-out",
			sentence:
				facts.account.state === "expired"
					? "Your Relay sign-in expired."
					: "This machine is not signed in to Relay.",
			command: `${APP_NAME} login`,
		});
	}
	return problems;
}

function serviceLine(facts: DoctorFacts): string {
	const { service } = facts;
	switch (service.state) {
		case "listening": {
			const sessions =
				service.sessions === undefined
					? ""
					: ` · ${service.sessions} chat${service.sessions === 1 ? "" : "s"}${service.busy ? `, ${service.busy} busy` : ""}`;
			return `running v${service.version ?? "?"}${service.pid ? ` (pid ${service.pid})` : ""}${sessions}`;
		}
		case "absent":
			return `not running · it starts when you run ${APP_NAME}`;
		case "stale-socket":
			return "not running · a dead socket is left on disk";
		case "starting":
			return `starting${service.owner ? ` (pid ${service.owner.pid})` : ""}`;
		case "stuck":
			return `stuck · v${service.owner?.appVersion ?? "?"} (pid ${service.owner?.pid ?? "?"}) holds the lock and does not answer`;
		case "locked":
			return "locked by a process Relay does not know";
	}
}

function lockLine(service: DoctorService): string {
	if (!service.owner) return service.state === "locked" ? "held, owner unknown" : "free";
	const owner = service.owner;
	return `held by pid ${owner.pid} · v${owner.appVersion} · ${owner.phase} since ${owner.updatedAt.replace("T", " ").slice(0, 16)} UTC`;
}

function agentLine(status: AgentStatus): string {
	if (!status.installed) return `${status.name} not installed`;
	if (!status.signedIn) return `${status.name} signed out`;
	return `${status.name} ✓${status.plan ? ` ${status.plan}` : ""}`;
}

/** The report, as printed. Pure. */
export function formatDoctor(facts: DoctorFacts, problems: readonly DoctorProblem[]): string[] {
	const label = (text: string) => chalk.dim(text.padEnd(10));
	const lines: string[] = [];
	const installs = facts.installs.length > 0 ? facts.installs : [];
	if (installs.length === 0) {
		lines.push(`${label("installs")}v${facts.clientVersion} (this one; not on PATH)`);
	}
	installs.forEach((install, index) => {
		lines.push(
			`${label(index === 0 ? "installs" : "")}${describeInstall(install)}${install.current ? " · this one" : ""}${install.pathRank === 0 ? " · runs as relay" : ""}`,
		);
	});
	lines.push(`${label("service")}${serviceLine(facts)}`);
	lines.push(`${label("socket")}${tilde(facts.service.socketPath)}`);
	lines.push(`${label("lock")}${lockLine(facts.service)}`);
	lines.push(
		`${label("versions")}this relay v${facts.clientVersion}${facts.service.version ? ` · service v${facts.service.version}` : ""}`,
	);
	const account =
		facts.account.state === "signed-in"
			? `Relay ✓${facts.account.login ? ` ${facts.account.login}` : ""}`
			: facts.account.state === "expired"
				? "Relay sign-in expired"
				: "Relay signed out";
	lines.push(`${label("sign-ins")}${[account, ...facts.agents.map(agentLine)].join(" · ")}`);
	lines.push(`${label("logs")}${tilde(facts.logs.client)}`);
	lines.push(`${label("")}${tilde(facts.logs.daemon)}`);
	lines.push("");
	if (problems.length === 0) {
		lines.push(chalk.green("✓ Nothing to fix."));
		return lines;
	}
	for (const problem of problems) {
		const how = problem.fix ? `${APP_NAME} doctor --fix will ${problem.fix}.` : `Run ${problem.command}.`;
		lines.push(`${chalk.yellow("!")} ${problem.sentence} ${chalk.dim(how)}`);
	}
	const fixable = problems.filter((problem) => problem.fix).length;
	if (fixable > 0) {
		lines.push("");
		lines.push(
			`Run ${APP_NAME} doctor --fix to fix ${problems.length === 1 ? "it" : fixable === problems.length ? "them" : `${fixable} of them`}.`,
		);
	}
	return lines;
}

export interface DoctorDeps {
	socketPath: string;
	installs(): RelayInstall[];
	serviceState(socketPath: string): Promise<DaemonServiceState>;
	agents(): Promise<AgentStatus[]>;
}

/** Everything the report needs, read without changing anything (a probe of the socket at most). */
export async function gatherDoctorFacts(deps: DoctorDeps): Promise<DoctorFacts> {
	const socketPath = deps.socketPath;
	const state = await deps.serviceState(socketPath);
	const service: DoctorService = { socketPath, state: state.kind };
	if (state.kind === "stuck" || state.kind === "starting") service.owner = state.owner;
	if (state.kind === "listening") {
		const probe = await probeDaemonVersion(socketPath);
		if (probe.status !== "absent" && probe.hello) {
			service.version = probe.hello.appVersion;
			if (probe.hello.supervisorPid) service.pid = probe.hello.supervisorPid;
		}
		const sessions = await probeRunningDaemonSessions(socketPath);
		if (sessions.reachable && sessions.activeSessions) {
			service.sessions = sessions.activeSessions.length;
			service.busy =
				sessions.activeSessions.filter(isSessionBusy).length + (sessions.busyClientOwnedSessionCount ?? 0);
		}
		service.owner = defaultDaemonServiceProbeDeps.owners(socketPath).find((owner) => owner.alive);
	}
	const account = loadRelayAccount();
	const [agents] = await Promise.all([deps.agents().catch(() => [] as AgentStatus[])]);
	return {
		clientVersion: VERSION,
		installs: deps.installs(),
		service,
		account: account
			? { state: "signed-in", login: account.githubLogin }
			: loadExpiredRelaySignIn()
				? { state: "expired" }
				: { state: "signed-out" },
		agents,
		logs: { client: getClientErrorLogPath(), daemon: getDaemonLogPath(socketPath) },
	};
}

/** What `--fix` did, one line each. */
export interface DoctorFixResult {
	done: string[];
	/** The orphan cleanup's own record (what `relay doctor --fix --json` printed before, as `cleanup`). */
	cleanup?: ReapResult;
}

export async function applyDoctorFixes(
	facts: DoctorFacts,
	problems: readonly DoctorProblem[],
	options: { all?: boolean; confirm?: (question: string) => Promise<boolean> } = {},
): Promise<DoctorFixResult> {
	const done: string[] = [];
	const { socketPath } = facts.service;
	for (const problem of problems) {
		if (!problem.fix) continue;
		switch (problem.id) {
			case "stuck-service": {
				const recovery = await recoverStuckDaemonOwner(socketPath);
				done.push(
					recovery.kind === "ended"
						? `Ended the stuck background service (pid ${recovery.owner.pid}).`
						: recovery.kind === "failed"
							? `Could not end pid ${recovery.owner.pid} (${recovery.reason}). Run: kill -9 ${recovery.owner.pid}`
							: "The background service is no longer stuck.",
				);
				break;
			}
			case "stale-socket":
				try {
					await prepareDaemonSocketPath(socketPath);
					done.push("Removed the dead socket.");
				} catch (error) {
					done.push(`Could not remove the dead socket: ${error instanceof Error ? error.message : String(error)}`);
				}
				break;
			case "older-service": {
				const stopped = await shutdownDaemonAndWait(socketPath);
				done.push(
					stopped
						? `Stopped the v${facts.service.version} background service; v${facts.clientVersion} starts in its place.`
						: `The v${facts.service.version} background service would not stop. Run: ${APP_NAME} shutdown`,
				);
				break;
			}
			case "second-install": {
				const install = facts.installs.find(
					(candidate) => problem.command === removeCommandFor(candidate) && candidate.kind === "npm",
				);
				if (!install) break;
				// Removing software is asked at a terminal, every time; a script (--json, no terminal) is told the command.
				if (!options.confirm) {
					done.push(
						`Left ${describeInstall(install)} installed (no one to ask). Remove it with: ${removeCommandFor(install)}`,
					);
					break;
				}
				if (!(await options.confirm(`Remove ${describeInstall(install)} with "${removeCommandFor(install)}"?`))) {
					done.push(
						`Left ${describeInstall(install)} installed. Remove it later with: ${removeCommandFor(install)}`,
					);
					break;
				}
				const result = await removeNpmInstall(install);
				done.push(
					result.removed
						? `Removed ${describeInstall(install)}.`
						: `Could not remove ${describeInstall(install)}: npm failed. Run: ${result.command}`,
				);
				break;
			}
			default:
				break;
		}
	}
	const reap = await reapDaemonsInScope(false, options.all === true).catch(() => undefined);
	if (reap && reap.reaped.length > 0) {
		done.push(
			`Cleaned up ${reap.reaped.length} leftover background service file${reap.reaped.length === 1 ? "" : "s"}.`,
		);
	}
	// After a fix the service should be back: start it, so the report below shows it running.
	if (
		done.length > 0 &&
		problems.some((problem) => ["stuck-service", "older-service", "stale-socket"].includes(problem.id))
	) {
		await ensureInteractiveDaemonRunning(socketPath).catch(() => undefined);
	}
	return { done, ...(reap ? { cleanup: reap } : {}) };
}

/** A report line as the chat's /doctor shows it: the fix is "/doctor --fix" there, not the shell's command. */
export function chatDoctorLine(line: string): string {
	return line.split(`${APP_NAME} doctor --fix`).join("/doctor --fix");
}

export function defaultDoctorDeps(): DoctorDeps {
	return {
		socketPath: normalizeSocketPath(defaultDaemonSocketPath()),
		installs: () => findRelayInstalls(),
		serviceState: (socketPath) => readDaemonServiceState(socketPath),
		agents: async () => {
			const { defaultAgentsPorts, AGENT_NAMES } = await import("../modes/interactive/onboarding-agents.js");
			const ports = defaultAgentsPorts({
				agentDir: getAgentDir(),
				env: process.env,
				runInTerminal: async () => null,
				runOnTerminal: async () => null,
			});
			return Promise.all(
				AGENT_NAMES.map((name) =>
					ports.detect(name).catch((): AgentStatus => ({ name, installed: false, signedIn: false })),
				),
			);
		},
	};
}

/**
 * `relay doctor [--fix] [--all] [--json] [--verbose]`. Exit code 0 when nothing on the machine is left to fix. `/doctor`
 * in the chat calls this with its own `log`, so the chat shows the same lines. `--verbose` adds every background-service
 * socket on the machine (the old raw table).
 */
export async function runDoctorCommand(
	options: {
		fix: boolean;
		all: boolean;
		json: boolean;
		verbose?: boolean;
		/**
		 * Who is asked before software is removed. The terminal's own y/n prompt unless given; the chat passes its own
		 * question (it owns the keyboard, so a second reader on stdin would steal its keys).
		 */
		confirm?: (question: string) => Promise<boolean>;
	},
	deps: DoctorDeps = defaultDoctorDeps(),
	log: (line: string) => void = (line) => console.log(line),
): Promise<number> {
	let facts = await gatherDoctorFacts(deps);
	let problems = diagnose(facts);
	let done: string[] = [];
	let cleanup: ReapResult | undefined;
	if (options.fix) {
		const confirm =
			options.confirm ??
			(!options.json && process.stdin.isTTY === true
				? (question: string) => promptYesNoWithDefault(question, true)
				: undefined);
		({ done, cleanup } = await applyDoctorFixes(facts, problems, {
			all: options.all,
			...(confirm ? { confirm } : {}),
		}));
		facts = await gatherDoctorFacts(deps);
		problems = diagnose(facts);
	}
	// Sign-in is said, but only the machine's own problems fail the command (a script runs it without an account).
	const failing = problems.some((problem) => problem.id !== "signed-out");
	if (options.json) {
		log(
			JSON.stringify(
				{ ...facts, problems, ...(options.fix ? { fixed: done, ...(cleanup ? { cleanup } : {}) } : {}) },
				null,
				2,
			),
		);
		return failing ? 1 : 0;
	}
	for (const line of done) log(`${chalk.green("✓")} ${line}`);
	const others = cleanup?.others ?? 0;
	if (others > 0) {
		log(
			chalk.dim(
				`Left ${others} background service${others === 1 ? "" : "s"} from other Relay setups alone. Add --all to check ${others === 1 ? "it" : "them"} too.`,
			),
		);
	}
	if (done.length > 0 || others > 0) log("");
	for (const line of formatDoctor(facts, problems)) log(line);
	if (options.verbose) {
		const { discoverDaemons } = await import("./daemon-ps.js");
		const { formatDaemonListTable } = await import("./daemon-ps-format.js");
		const daemons = await discoverDaemons().catch(() => []);
		log("");
		log(chalk.dim("Every background service on this machine:"));
		log(daemons.length > 0 ? formatDaemonListTable(daemons) : chalk.dim("none"));
	}
	return failing ? 1 : 0;
}
