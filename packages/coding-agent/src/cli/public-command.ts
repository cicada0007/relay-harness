import { isPlainOutput } from "@relay/tui";
import chalk from "chalk";
import { APP_NAME, SELF_UPDATE_INTERACTIVE_CHILD_ENV } from "../config.js";
import { AuthStorage } from "../core/auth-storage.js";
import { runMcpManagementCommand } from "../core/mcp/mcp-command.js";
import { SettingsManager } from "../core/settings-manager.js";
import { defaultDaemonSocketPath, normalizeSocketPath } from "../modes/daemon/daemon-socket.js";
import { handlePackageCommand, isSelfUpdateSource } from "../package-manager-cli.js";
import { runAgentsCommand } from "./agents-command.js";
import { runArchCommand } from "./arch-command.js";
import { INTERNAL_RUNTIME_COMMAND_MARKER, parseArgs } from "./args.js";
import { runBlueprintCommand } from "./blueprint-command.js";
import {
	findCommandSuggestion,
	formatCommandHelp,
	formatTopLevelHelp,
	getChildCommandSpecs,
	getCommandSpec,
	isHelpCommandRequest,
	PUBLIC_COMMAND_NAMES,
	REMOVED_COMMAND_NAMES,
} from "./command-registry.js";
import { handleDaemonCommand } from "./daemon-command.js";
import { runPs, runShutdownAll, stopOwnBackgroundServices } from "./daemon-ps.js";
import { type DaemonServiceState, readDaemonServiceState } from "./daemon-service-state.js";
import { promptYesNoWithDefault } from "./daemon-stop-confirm.js";
import { DAEMON_UPDATE_RESTART_COORDINATOR_FLAG } from "./daemon-update-restart.js";
import { runEnvCommand } from "./env-command.js";
import { exportUserData, runExportCommand } from "./export-command.js";
import { runInitCommand } from "./init-command.js";
import { runLearningCommand } from "./learning-command.js";
import { runLoginCommand } from "./login-command.js";
import { runLogoutCommand } from "./logout-command.js";
import { runMcpCli } from "./mcp-add-sign-in.js";
import { runMeCommand } from "./me-command.js";
import { runPanelCommand } from "./panel-command.js";
import { runDowngradeCommand, runPlanCommand, runUpgradeCommand } from "./plan-command.js";
import { runPlansCommand } from "./plans-command.js";
import { runPolicyCommand } from "./policy-command.js";
import { queueSaid, queueStatusLines, runQueueCommand } from "./queue-command.js";
import { personAtTerminal } from "./relay-sign-in-here.js";
import { runRemoteCommand } from "./remote-command.js";
import { runRouterCommand } from "./router-command.js";
import { runSkillsCommand } from "./skills-command.js";
import { queueTaskPorts } from "./task-ports.js";
import { namesTask, runTaskVerb, type TaskVerb } from "./task-verbs.js";
import { runTeamCommand } from "./team-command.js";
import { runTelemetryCommand } from "./telemetry-command.js";
import { runTestCommand } from "./test-command.js";
import { runTopUpCommand } from "./topup-command.js";
import { runTrustCommand } from "./trust-command.js";
import { defaultUninstallContext, runUninstallCommand } from "./uninstall-command.js";
import { runWorkflowCommand } from "./workflow-command.js";

export interface PublicCommandResult {
	handled: boolean;
	args: string[];
	explicitAgentsView: boolean;
	attachAgent?: string;
}

const HANDLED: PublicCommandResult = { handled: true, args: [], explicitAgentsView: false };

export async function handlePublicCommand(args: string[]): Promise<PublicCommandResult> {
	try {
		return await runPublicCommand(args);
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}

async function runPublicCommand(args: string[]): Promise<PublicCommandResult> {
	args = normalizeLeadingDaemonSocketOption(args);
	if (args[0] === "help" && args.length === 2 && args[1] === "--all") {
		console.log(formatTopLevelHelp({ all: true }));
		return HANDLED;
	}
	if (args[0] === "help" && isHelpCommandRequest(args.slice(1))) {
		return printRequestedHelp(args.slice(1));
	}

	const command = args[0];
	if (!command) {
		return continueWith(args);
	}

	if (REMOVED_COMMAND_NAMES.has(command)) {
		return rejectRemovedCommand(args);
	}

	if (!PUBLIC_COMMAND_NAMES.has(command)) {
		return continueWith(args);
	}
	if (command === "update" && process.env[SELF_UPDATE_INTERACTIVE_CHILD_ENV] === "1") {
		await handlePackageCommand(args);
		return HANDLED;
	}
	if (command === "update" && args.includes(DAEMON_UPDATE_RESTART_COORDINATOR_FLAG)) {
		await handlePackageCommand(args);
		return HANDLED;
	}

	const separatorIndex = args.indexOf("--");
	const helpIndex = args.findIndex(
		(arg, index) =>
			index > 0 && (separatorIndex === -1 || index < separatorIndex) && (arg === "--help" || arg === "-h"),
	);
	if (helpIndex !== -1) {
		return printRequestedHelp(getCommandPath(args.slice(0, helpIndex)));
	}

	switch (command) {
		case "agents":
			// `agents list` and `agents add` are the agent CLIs (V2); a bare `agents` still opens the sessions view.
			if (args[1] === "list" || args[1] === "add") return finish(await runAgentsCommand(args.slice(1)));
			return { handled: false, args: args.slice(1), explicitAgentsView: true };
		case "list":
			return runInternalAgentCommand("list", args.slice(1));
		case "attach": {
			const rest = args.slice(1);
			// T11, M06: `attach <task>` follows the task; `attach <task> <agent>` opens the agent's own screen.
			if (rest[0] && !rest[0].startsWith("-") && (await namesTaskHere(rest[0]))) {
				if (rest.length === 1) return runTaskCommand("watch", rest);
				const { attachTaskAgent } = await import("./attach-agent.js");
				const attached = await attachTaskAgent(rest[0], rest[1]!, process.cwd());
				if ("refused" in attached) return fail(attached.refused);
				return HANDLED;
			}
			const agent = rest[0];
			const options = rest.slice(1);
			if (!agent || agent.startsWith("-") || hasPositionalArguments(options)) {
				return fail(`Usage: ${APP_NAME} ${getCommandSpec(["attach"])!.usage}`);
			}
			if (hasConflictingAttachOption(options)) {
				return fail("attach cannot be combined with --resume, --continue, or --fork.");
			}
			return {
				handled: false,
				args: ["--resume", agent, ...options],
				explicitAgentsView: false,
				attachAgent: agent,
			};
		}
		case "stop":
			if (!requireOperandCount(args.slice(1), 1, 1, "stop")) return HANDLED;
			// A word that names a task here stops the task (V1); any other word is an agent, as before.
			if (await namesTaskHere(firstOperand(args.slice(1)))) return runTaskCommand("stop", args.slice(1));
			return runInternalAgentCommand("kill", args.slice(1));
		case "resume":
			return runResume(args.slice(1));
		case "log":
		case "why":
		case "watch":
		case "answer":
		case "open":
		case "merge":
		case "diff":
		case "retry":
		case "snapshot":
		case "lessons":
			return runTaskCommand(command, args.slice(1));
		case "rename":
			if (!requireOperandCount(args.slice(1), 2, undefined, "rename")) return HANDLED;
			return runInternalAgentCommand("rename", args.slice(1));
		case "send":
			return runInternalAgentCommand("send", args.slice(1));
		case "schedule":
			return runNestedAgentCommand("schedule", "cron", args.slice(1));
		case "init":
			return finish(await runInitCommand(args.slice(1)));
		case "queue":
			return runQueue(args.slice(1));
		case "blueprint":
			return runBlueprint(args.slice(1));
		case "test":
			return runTest(args.slice(1));
		case "panel":
		case "dashboard":
			return runPanel(args.slice(1));
		case "policy":
			return runPolicy(args.slice(1));
		case "learning":
			return runLearning(args.slice(1));
		case "arch":
			return finish(await runArchCommand(args.slice(1)));
		case "skills":
			return finish(await runSkillsCommand(args.slice(1)));
		case "me":
			return finish(await runMeCommand(args.slice(1)));
		case "workflow":
			return finish(await runWorkflowCommand(args.slice(1)));
		case "router":
			return finish(await runRouterCommand(args.slice(1)));
		case "plan":
			return runPlan(args.slice(1));
		case "plans":
			return finish(await runPlansCommand(args.slice(1)));
		case "team":
			return finish(await runTeamCommand(args.slice(1)));
		case "upgrade":
			return runUpgrade(args.slice(1));
		case "downgrade":
			return runDowngrade(args.slice(1));
		case "topup":
			return finish(await runTopUpCommand(args.slice(1)));
		case "login":
			return runLogin(args.slice(1));
		case "logout":
			return runLogout(args.slice(1));
		case "remote":
			return runRemote(args.slice(1));
		case "status":
			return runTaskCommand("status", args.slice(1));
		case "service":
			return runService(args.slice(1));
		case "doctor":
			return runDoctor(args.slice(1));
		case "shutdown":
			return runShutdown(args.slice(1));
		case "package":
			return runPackage(args.slice(1));
		case "mcp":
			return runMcp(args.slice(1));
		case "env":
			return finish(await runEnvCommand(args.slice(1)));
		case "trust":
			return finish(await runTrustCommand(args.slice(1)));
		case "export":
			return finish(await runExportCommand(args.slice(1)));
		case "telemetry":
			return finish(await runTelemetryCommand(args.slice(1)));
		case "uninstall":
			return finish(
				await runUninstallCommand(
					args.slice(1),
					defaultUninstallContext({
						stopBackgroundService: async () => {
							const { stopped, failed } = await stopOwnBackgroundServices();
							return { stopped: stopped.length, failed: failed.map((entry) => entry.reason) };
						},
						exportHistory: async (dir) => {
							const { archivePath } = await exportUserData({ output: dir, projectDir: process.cwd() });
							return archivePath;
						},
						ask: promptYesNoWithDefault,
					}),
				),
			);
		case "update": {
			const rest = args.slice(1);
			const hasLegacySelfTarget = rest.some((arg) => arg === "--self" || isSelfUpdateSource(arg));
			const hasLegacyPackageTarget = rest.some(
				(arg) =>
					arg === "--extensions" || arg === "--extension" || (!arg.startsWith("-") && !isSelfUpdateSource(arg)),
			);
			if (hasLegacySelfTarget && hasLegacyPackageTarget) {
				return fail(
					"Relay and package updates are now separate.",
					`Run "${APP_NAME} update [--force]" and "${APP_NAME} package update [source]" separately.`,
				);
			}
			if (hasLegacySelfTarget) {
				return fail("An update target is no longer needed.", `Use "${APP_NAME} update [--force]".`);
			}
			if (hasLegacyPackageTarget) {
				return fail("Package updates moved to the package command.", `Use "${APP_NAME} package update [source]".`);
			}
			const options = parseBooleanOptions(rest, new Set(["--force"]), "update");
			if (!options) return HANDLED;
			await handlePackageCommand(["update", "--self", ...options]);
			return HANDLED;
		}
		case "model":
			return rewriteNestedCommand("model", "list", "--list-models", args.slice(1));
		case "session":
			return rewriteNestedCommand("session", "export", "--export", args.slice(1));
		case "config":
			if (!requireArgumentCount(args.slice(1), 0, "config")) return HANDLED;
			return continueWith(args);
		default:
			return continueWith(args);
	}
}

function normalizeLeadingDaemonSocketOption(args: string[]): string[] {
	const option = args[0];
	if (option !== "--daemon-socket") {
		return args;
	}
	const socketPath = args[1];
	const command = args[2];
	if (socketPath === undefined || (command !== "stop" && command !== "rename")) {
		return args;
	}
	return [command, ...args.slice(3), option, socketPath];
}

function continueWith(args: string[]): PublicCommandResult {
	return { handled: false, args, explicitAgentsView: false };
}

function printRequestedHelp(path: string[]): PublicCommandResult {
	if (path.length === 0) {
		console.log(formatTopLevelHelp());
		return HANDLED;
	}
	if (REMOVED_COMMAND_NAMES.has(path[0]!)) {
		return rejectRemovedCommand(path);
	}
	const help = formatCommandHelp(path);
	if (help) {
		console.log(help);
		return HANDLED;
	}
	const parent = path.slice(0, -1);
	const candidates = getChildCommandSpecs(parent).map((spec) => spec.path.at(-1)!);
	const suggestion = findCommandSuggestion(path.at(-1)!, candidates);
	return fail(
		`Unknown command: ${path.join(" ")}`,
		suggestion ? `Did you mean "${APP_NAME} help ${[...parent, suggestion].join(" ")}"?` : undefined,
	);
}

function getCommandPath(args: string[]): string[] {
	const path: string[] = [];
	for (const arg of args) {
		if (!getCommandSpec([...path, arg])) {
			break;
		}
		path.push(arg);
	}
	return path;
}

function rejectRemovedCommand(args: string[]): PublicCommandResult {
	const [command, subcommand] = args;
	let replacement: string | undefined;
	if (command === "daemon") {
		replacement = `Run "${APP_NAME} help" to see the agent commands.`;
	} else if (command === "app" && subcommand === "update") {
		replacement = `Use "${APP_NAME} update".`;
	} else if (command === "install") {
		replacement = `Use "${APP_NAME} package install".`;
	} else if (command === "remove") {
		replacement = `Use "${APP_NAME} package remove".`;
	} else if (command === "manage") {
		replacement = `Use "${APP_NAME} agents".`;
	}
	return fail(`Unknown command: ${args.slice(0, 2).join(" ")}`, replacement);
}

async function runInternalAgentCommand(command: string, args: string[]): Promise<PublicCommandResult> {
	await handleDaemonCommand(["daemon", command, ...args]);
	return HANDLED;
}

async function runNestedAgentCommand(
	parent: string,
	internalCommand: string,
	args: string[],
): Promise<PublicCommandResult> {
	const subcommand = args[0];
	const children = getChildCommandSpecs([parent]).map((spec) => spec.path.at(-1)!);
	if (!subcommand || !children.includes(subcommand)) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown ${parent} command: ${subcommand}` : `Missing ${parent} command.`,
			suggestion
				? `Did you mean "${APP_NAME} ${parent} ${suggestion}"?`
				: `Run "${APP_NAME} help ${parent}" for usage.`,
		);
	}
	if (parent === "schedule" && !validateScheduleArgs(args)) {
		return HANDLED;
	}
	await handleDaemonCommand(["daemon", internalCommand, ...args]);
	return HANDLED;
}

/** A task's text rather than a queue command: words with spaces, or an issue (`#219`). */
export function isQueuedTaskText(word: string): boolean {
	return /\s/u.test(word.trim()) || /^#\d+$/u.test(word.trim());
}

async function runQueue(args: string[]): Promise<PublicCommandResult> {
	const subcommand = args[0];
	const children = getChildCommandSpecs(["queue"]).map((spec) => spec.path.at(-1)!);
	// T11: `relay queue "remove the 4 dependencies knip reports as unused"` and `relay queue "#219"` add a task. A
	// sentence or an issue is a task; one unknown word is still a mistyped command.
	if (subcommand && !children.includes(subcommand) && isQueuedTaskText(subcommand)) {
		// Said as the canvas's "Queued …" row (T11).
		const code = await queueSaid(args);
		if (code !== 0) process.exitCode = code;
		return HANDLED;
	}
	if (!subcommand || !children.includes(subcommand)) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown queue command: ${subcommand}` : "Missing queue command.",
			suggestion ? `Did you mean "${APP_NAME} queue ${suggestion}"?` : `Run "${APP_NAME} help queue" for usage.`,
		);
	}
	const code = await runQueueCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

/** `relay blueprint` alone shows the file; a word after it must be one of its commands (REPO-07). */
async function runBlueprint(args: string[]): Promise<PublicCommandResult> {
	const subcommand = args[0];
	const children = getChildCommandSpecs(["blueprint"]).map((spec) => spec.path.at(-1)!);
	if (subcommand !== undefined && !children.includes(subcommand)) {
		const suggestion = findCommandSuggestion(subcommand, children);
		return fail(
			`Unknown blueprint command: ${subcommand}`,
			suggestion
				? `Did you mean "${APP_NAME} blueprint ${suggestion}"?`
				: `Run "${APP_NAME} help blueprint" for usage.`,
		);
	}
	return finish(await runBlueprintCommand(args));
}

async function runPanel(args: string[]): Promise<PublicCommandResult> {
	const code = await runPanelCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

async function runPolicy(args: string[]): Promise<PublicCommandResult> {
	const code = await runPolicyCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

async function runLearning(args: string[]): Promise<PublicCommandResult> {
	const subcommand = args[0];
	const children = getChildCommandSpecs(["learning"]).map((spec) => spec.path.at(-1)!);
	if (!subcommand || !children.includes(subcommand)) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown learning command: ${subcommand}` : "Missing learning command.",
			suggestion
				? `Did you mean "${APP_NAME} learning ${suggestion}"?`
				: `Run "${APP_NAME} help learning" for usage.`,
		);
	}
	const code = await runLearningCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

/* The four plans (D-63). Each of these is one call and an exit code: the
   commands themselves say what they print, and none of them takes a payment. */
async function runPlan(args: string[]): Promise<PublicCommandResult> {
	return finish(await runPlanCommand(args));
}

async function runUpgrade(args: string[]): Promise<PublicCommandResult> {
	return finish(await runUpgradeCommand(args));
}

async function runDowngrade(args: string[]): Promise<PublicCommandResult> {
	return finish(await runDowngradeCommand(args));
}

/* Relay's sign-in, the one `/account login` runs. The model's sign-in is /login inside the
   agent; before this was a command, `relay login` went to the agent as a prompt. */
async function runLogin(args: string[]): Promise<PublicCommandResult> {
	return finish(await runLoginCommand(args));
}

/* Relay's sign-out, the one `/account logout` runs. Providers are signed out
   inside the agent with /logout, and this never touches them. */
async function runLogout(args: string[]): Promise<PublicCommandResult> {
	return finish(await runLogoutCommand(args));
}

function finish(code: number): PublicCommandResult {
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

async function runRemote(args: string[]): Promise<PublicCommandResult> {
	const subcommand = args[0];
	// `run` is the background agent's own entry point, so it is accepted without being listed in help.
	const children = getChildCommandSpecs(["remote"]).map((spec) => spec.path.at(-1)!);
	if (!subcommand || (subcommand !== "run" && !children.includes(subcommand))) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown remote command: ${subcommand}` : "Missing remote command.",
			suggestion ? `Did you mean "${APP_NAME} remote ${suggestion}"?` : `Run "${APP_NAME} help remote" for usage.`,
		);
	}
	const code = await runRemoteCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

async function runTest(args: string[]): Promise<PublicCommandResult> {
	const [group, subcommand] = args;
	const groups = getChildCommandSpecs(["test"]).map((spec) => spec.path.at(-1)!);
	if (!group || !groups.includes(group)) {
		const suggestion = group ? findCommandSuggestion(group, groups) : undefined;
		return fail(
			group ? `Unknown test command: ${group}` : "Missing test command.",
			suggestion ? `Did you mean "${APP_NAME} test ${suggestion}"?` : `Run "${APP_NAME} help test" for usage.`,
		);
	}
	const children = getChildCommandSpecs(["test", group]).map((spec) => spec.path.at(-1)!);
	if (!subcommand || !children.includes(subcommand)) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown test ${group} command: ${subcommand}` : `Missing test ${group} command.`,
			suggestion
				? `Did you mean "${APP_NAME} test ${group} ${suggestion}"?`
				: `Run "${APP_NAME} help test ${group}" for usage.`,
		);
	}
	const code = await runTestCommand(args);
	if (code !== 0) {
		process.exitCode = code;
	}
	return HANDLED;
}

/** The task verbs (V1): `relay status`, `why`, `log`, `watch`, … on this repository's tasks. */
async function runTaskCommand(verb: TaskVerb, args: string[]): Promise<PublicCommandResult> {
	const ports = queueTaskPorts(process.cwd(), {
		...(process.stdout.isTTY && process.stdout.columns ? { width: process.stdout.columns } : {}),
		// M01: not a TTY, TERM=dumb or CI: plain log lines.
		...(isPlainOutput() ? { plain: true } : {}),
	});
	const code = await runTaskVerb(verb, args, ports);
	if (verb === "status" && !args.includes("--json")) {
		// The background service is named only when it is down (§2: only if it must be named).
		const state = await readDaemonServiceState(normalizeSocketPath(defaultDaemonSocketPath())).catch(() => undefined);
		const line = state ? backgroundServiceLine(state) : undefined;
		if (line) console.log(`\n${line}`);
	}
	return finish(code);
}

/**
 * What `relay status` says of Relay's background service: nothing while it answers, or while it is simply not started
 * (the next chat starts it); one line and its fix when it holds its lock and does not answer.
 */
export function backgroundServiceLine(state: DaemonServiceState): string | undefined {
	return state.kind === "stuck" || state.kind === "locked"
		? `Relay's background service isn't answering · ${APP_NAME} doctor --fix`
		: undefined;
}

async function namesTaskHere(ref: string | undefined): Promise<boolean> {
	return ref !== undefined && (await namesTask(queueTaskPorts(process.cwd()), ref));
}

function firstOperand(args: string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--socket" || arg === "--daemon-socket") {
			index++;
			continue;
		}
		if (!arg.startsWith("-")) return arg;
	}
	return undefined;
}

/** `relay resume <agent>`: starts a stopped agent again in the background, from its saved chat. */
async function runResume(args: string[]): Promise<PublicCommandResult> {
	if (!requireOperandCount(args, 1, 1, "resume")) return HANDLED;
	const agent = firstOperand(args)!;
	if (await namesTaskHere(agent)) {
		return fail(
			`${agent} is a task, and tasks do not resume one at a time yet.`,
			`A stopped task runs again with ${APP_NAME} retry ${agent}.`,
		);
	}
	const rest = args.filter((arg) => arg !== agent);
	return runInternalAgentCommand("create", ["--resume", agent, ...rest]);
}

/** `relay service status`: what `relay status` showed before it showed the tasks. */
async function runService(args: string[]): Promise<PublicCommandResult> {
	const [subcommand, ...rest] = args;
	if (subcommand !== "status") {
		return fail(
			subcommand ? `Unknown service command: ${subcommand}` : "Missing service command.",
			`Run "${APP_NAME} help service" for usage.`,
		);
	}
	return runStatus(rest);
}

async function runStatus(args: string[]): Promise<PublicCommandResult> {
	const options = parseBooleanOptions(args, new Set(["--json"]), "service status");
	if (!options) return HANDLED;
	await runPs(options.has("--json"));
	// D-15, D-36: the queue section is text only; `relay queue list --json` is the machine-readable queue.
	if (!options.has("--json")) {
		const queue = await queueStatusLines();
		if (queue.length > 0) {
			console.log(`\n${queue.join("\n")}`);
		}
	}
	return HANDLED;
}

async function runDoctor(args: string[]): Promise<PublicCommandResult> {
	const options = parseBooleanOptions(args, new Set(["--all", "--fix", "--json", "--verbose"]), "doctor");
	if (!options) return HANDLED;
	const { runDoctorCommand } = await import("./doctor-command.js");
	process.exitCode = await runDoctorCommand({
		fix: options.has("--fix"),
		all: options.has("--all"),
		json: options.has("--json"),
		verbose: options.has("--verbose"),
	});
	return HANDLED;
}

async function runShutdown(args: string[]): Promise<PublicCommandResult> {
	const options = parseBooleanOptions(args, new Set(["--all", "--force", "--json"]), "shutdown");
	if (!options) return HANDLED;
	await runShutdownAll(options.has("--json"), options.has("--force"), options.has("--all"));
	return HANDLED;
}

async function runMcp(args: string[]): Promise<PublicCommandResult> {
	const settingsManager = SettingsManager.create(process.cwd());
	const authStorage = AuthStorage.create();
	return finish(
		await runMcpCli(args, {
			manage: (argv) => runMcpManagementCommand(argv, settingsManager, authStorage),
			servers: () => settingsManager.getGlobalMcpServers(),
			authStorage,
			interactive: personAtTerminal(),
		}),
	);
}

async function runPackage(args: string[]): Promise<PublicCommandResult> {
	const subcommand = args[0];
	if (subcommand === "uninstall") {
		return fail("Unknown package command: uninstall", `Use "${APP_NAME} package remove".`);
	}
	const children = getChildCommandSpecs(["package"]).map((spec) => spec.path.at(-1)!);
	if (!subcommand || !children.includes(subcommand)) {
		const suggestion = subcommand ? findCommandSuggestion(subcommand, children) : undefined;
		return fail(
			subcommand ? `Unknown package command: ${subcommand}` : "Missing package command.",
			suggestion ? `Did you mean "${APP_NAME} package ${suggestion}"?` : `Run "${APP_NAME} help package" for usage.`,
		);
	}
	const rest = args.slice(1);
	if (subcommand === "list" && rest.length > 0) {
		return fail(`Usage: ${APP_NAME} package list`);
	}
	if (subcommand === "update") {
		if (
			rest.some((arg) => arg === "--self" || arg === "--extensions" || arg === "--extension" || arg === "--force")
		) {
			return fail(
				`Package updates accept only an optional source. Use "${APP_NAME} update --force" to update Relay.`,
			);
		}
		if (rest.length > 1) {
			return fail(`Usage: ${APP_NAME} package update [source]`);
		}
		if (rest[0] && isSelfUpdateSource(rest[0])) {
			return fail(`Use "${APP_NAME} update" to update Relay.`);
		}
		await handlePackageCommand(["update", ...(rest.length === 0 ? ["--extensions"] : rest)]);
		return HANDLED;
	}
	await handlePackageCommand([subcommand, ...rest]);
	return HANDLED;
}

function rewriteNestedCommand(parent: string, subcommand: string, flag: string, args: string[]): PublicCommandResult {
	if (args[0] !== subcommand) {
		const candidate = args[0];
		const suggestion = candidate ? findCommandSuggestion(candidate, [subcommand]) : undefined;
		return fail(
			candidate ? `Unknown ${parent} command: ${candidate}` : `Missing ${parent} command.`,
			suggestion
				? `Did you mean "${APP_NAME} ${parent} ${suggestion}"?`
				: `Run "${APP_NAME} help ${parent}" for usage.`,
		);
	}
	const splitArgs = splitOperandsAndOptions(args.slice(1));
	if (!splitArgs) {
		return fail(`Usage: ${APP_NAME} ${getCommandSpec([parent, subcommand])?.usage ?? `${parent} ${subcommand}`}`);
	}
	const { operands, options } = splitArgs;
	const validCount = parent === "model" ? operands.length <= 1 : operands.length >= 1 && operands.length <= 2;
	if (!validCount) {
		return fail(`Usage: ${APP_NAME} ${getCommandSpec([parent, subcommand])?.usage ?? `${parent} ${subcommand}`}`);
	}
	return continueWith([INTERNAL_RUNTIME_COMMAND_MARKER, flag, ...operands, ...options]);
}

function parseBooleanOptions(args: string[], allowed: ReadonlySet<string>, command: string): Set<string> | undefined {
	const options = new Set<string>();
	for (const arg of args) {
		if (!allowed.has(arg)) {
			fail(`Unknown option for ${command}: ${arg}`, `Run "${APP_NAME} help ${command}" for usage.`);
			return undefined;
		}
		options.add(arg);
	}
	return options;
}

function requireArgumentCount(args: string[], count: number, command: string): boolean {
	if (args.length === count) {
		return true;
	}
	fail(`Usage: ${APP_NAME} ${getCommandSpec([command])?.usage ?? command}`);
	return false;
}

function hasPositionalArguments(args: string[]): boolean {
	const parsed = parseArgs(args);
	return parsed.messages.length > 0 || parsed.fileArgs.length > 0;
}

function hasConflictingAttachOption(args: string[]): boolean {
	return args.some(
		(arg) =>
			arg === "--resume" ||
			arg === "-r" ||
			arg.startsWith("--resume=") ||
			arg === "--continue" ||
			arg === "-c" ||
			arg === "--fork",
	);
}

function splitOperandsAndOptions(args: string[]): { operands: string[]; options: string[] } | undefined {
	const optionsStart = args.findIndex((arg) => arg.startsWith("-"));
	if (optionsStart === -1) {
		return { operands: args, options: [] };
	}
	const options = args.slice(optionsStart);
	if (hasPositionalArguments(options)) {
		return undefined;
	}
	return { operands: args.slice(0, optionsStart), options };
}

function requireOperandCount(args: string[], minimum: number, maximum: number | undefined, command: string): boolean {
	const operands: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--json") {
			continue;
		}
		if (arg === "--socket" || arg === "--daemon-socket") {
			index++;
			continue;
		}
		if (arg.startsWith("-")) {
			fail(`Usage: ${APP_NAME} ${getCommandSpec([command])?.usage ?? command}`);
			return false;
		}
		operands.push(arg);
	}
	if (operands.length >= minimum && (maximum === undefined || operands.length <= maximum)) {
		return true;
	}
	fail(`Usage: ${APP_NAME} ${getCommandSpec([command])?.usage ?? command}`);
	return false;
}

function validateScheduleArgs(args: string[]): boolean {
	const subcommand = args[0];
	if (subcommand === "list") {
		let agentCount = 0;
		for (const arg of args.slice(1)) {
			if (arg === "--all" || arg === "-a" || arg === "--json") {
				continue;
			}
			if (arg.startsWith("-") || ++agentCount > 1) {
				fail(`Usage: ${APP_NAME} schedule list [--all] [agent] [--json]`);
				return false;
			}
		}
		return true;
	}
	if (subcommand === "cancel") {
		const operands = args.slice(1).filter((arg) => arg !== "--json");
		if (operands.length === 1 && !operands[0]!.startsWith("-")) {
			return true;
		}
		fail(`Usage: ${APP_NAME} ${getCommandSpec(["schedule", "cancel"])!.usage}`);
		return false;
	}
	if (subcommand === "edit") {
		const words = args.slice(1).filter((arg) => arg !== "--json");
		const operands = words.filter(
			(arg, index) => !arg.startsWith("--label") && words[index - 1] !== "--label" && !arg.startsWith("-"),
		);
		if (operands.length === 1 && words.some((arg) => arg === "--label" || arg.startsWith("--label="))) {
			return true;
		}
		fail(`Usage: ${APP_NAME} ${getCommandSpec(["schedule", "edit"])!.usage}`);
		return false;
	}
	return true;
}

function fail(message: string, hint?: string): PublicCommandResult {
	console.error(chalk.red(`Error: ${message}`));
	if (hint) {
		console.error(chalk.dim(hint));
	}
	process.exitCode = 1;
	return HANDLED;
}
