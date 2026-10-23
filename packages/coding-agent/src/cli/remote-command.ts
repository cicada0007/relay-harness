/**
 * `relay remote` (D-57): opt-in sync between this machine and relayevals.com's control room. `on` starts a background
 * agent that sends titles and numbers every half minute; with `--control` it also applies the commands sent from there,
 * through the same checks as `relay panel`, and with `--share-chats` it lists this machine's chats there, titles and
 * numbers only. `off` stops it, `off --share-chats` stops only the chat list, and `--forget` asks relayevals.com to
 * delete what it holds. `run` is the agent itself, and is left out of help.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	changeRemote,
	claimRemotePid,
	forgetRemoteMachine,
	type RemoteAgentControl,
	type RemoteLoopOptions,
	releasePid,
	remoteAgent,
	runRemoteLoop,
} from "../core/fleet/remote.js";
import { clearRemoteState, readRemoteStatus, remoteLogPath } from "../core/fleet/remote-files.js";
import { loadRelayAccount, relayAccountPath } from "../core/relay-account/store.js";
import { panelAuditFile } from "../panel/audit.js";

export interface RemoteCommandOptions {
	agentDir?: string;
	/** Starts and stops the background agent; tests replace it. */
	agent?: RemoteAgentControl;
	fetch?: typeof globalThis.fetch;
	/** For `run`: what the loop reads with, for tests. */
	loop?: Pick<RemoteLoopOptions, "services" | "sleep" | "home">;
	now?: () => number;
}

const SENT =
	"task titles, statuses, budgets, spend, run outcomes, a one-line reason for each task set aside, indicators, and which AI providers, MCP servers and environment variables it has, by name and status. Never a brief, a log, a diff, a file path, a command, a report, a prompt, a key or a value.";
/** What `--share-chats` adds, in the words of the privacy copy (docs/remote.md). */
const CHATS_SENT =
	"each chat's title (from its name or first line), folder name, model, status, cost and times. Messages, tool output, code, diffs and paths never are.";

/** Runs `relay remote <on|off|status|run>`. Returns the process exit code. */
export async function runRemoteCommand(args: string[], options: RemoteCommandOptions = {}): Promise<number> {
	const [subcommand, ...rest] = args;
	const agentDir = options.agentDir ?? getAgentDir();
	const agent = options.agent ?? remoteAgent;
	switch (subcommand) {
		case "on": {
			const { values } = parseArgs({
				args: rest,
				strict: true,
				allowPositionals: false,
				options: { control: { type: "boolean" }, "share-chats": { type: "boolean" }, label: { type: "string" } },
			});
			const { after, started } = await changeRemote({
				agentDir,
				agent,
				change: {
					enabled: true,
					control: values.control === true,
					// Absent keeps the choice: running `on` again for a label never starts or stops the chat list.
					...(values["share-chats"] ? { shareChats: true } : {}),
					...(values.label === undefined ? {} : { label: values.label }),
				},
			});
			const status = await readRemoteStatus(agentDir);
			console.log(
				`Remote sync is on${after.label ? ` for "${after.label}"` : ""}. About every 30 seconds this machine sends ${status.server} its ${SENT}`,
			);
			console.log(
				after.control
					? `Control is on: commands sent from ${status.server} are applied here through the same checks as ${APP_NAME} panel, and each is written to ${panelAuditFile(agentDir)}.`
					: `Control is off: ${status.server} shows this machine and nothing it sends is applied. Turn control on with ${APP_NAME} remote on --control.`,
			);
			console.log(
				after.shareChats
					? `Chats are shared: ${status.server} lists ${CHATS_SENT} Stop with ${APP_NAME} remote off --share-chats.`
					: `Chats are not shared. List them on ${status.server}, titles only, with ${APP_NAME} remote on --share-chats.`,
			);
			if (started?.alreadyRunning) console.log(`  agent   already running (pid ${started.alreadyRunning})`);
			else if (started?.pid) console.log(`  agent   started (pid ${started.pid})`);
			console.log(`  log     ${started?.logFile ?? remoteLogPath(agentDir)}`);
			console.log(`  status  ${APP_NAME} remote status`);
			console.log(`  stop    ${APP_NAME} remote off`);
			return 0;
		}
		case "off": {
			const { values } = parseArgs({
				args: rest,
				strict: true,
				allowPositionals: false,
				options: { forget: { type: "boolean" }, "share-chats": { type: "boolean" } },
			});
			if (values["share-chats"]) {
				if (values.forget) {
					throw new Error(
						`--forget forgets the whole machine on relayevals.com. Run ${APP_NAME} remote off --share-chats to stop listing chats, or ${APP_NAME} remote off --forget on its own.`,
					);
				}
				const { before, after } = await changeRemote({ agentDir, agent, change: { shareChats: false } });
				console.log(
					!before.shareChats
						? "Chats were not shared."
						: after.enabled
							? "Chats are no longer shared. Sync stays on; the next snapshot goes without them, and relayevals.com drops the list it had."
							: "Chats are no longer shared.",
				);
				return 0;
			}
			const { before, stopped } = await changeRemote({ agentDir, agent, change: { enabled: false } });
			console.log(
				before.enabled
					? `Remote sync is off${stopped ? `; the agent (pid ${stopped}) stopped` : ""}. Nothing more is sent.`
					: "Remote sync was already off.",
			);
			if (!values.forget) {
				console.log(
					`What relayevals.com already has stays there until you remove it; ${APP_NAME} remote off --forget asks it to.`,
				);
				return 0;
			}
			await clearRemoteState(agentDir);
			const account = loadRelayAccount(relayAccountPath(agentDir));
			if (!account) {
				console.log(
					"This machine is not signed in to Relay, so it cannot ask relayevals.com to forget it. Remove it from the control room on relayevals.com instead.",
				);
				return 0;
			}
			const outcome = await forgetRemoteMachine(account, options.fetch);
			if (outcome.kind === "failed") {
				console.error(
					`relayevals.com did not forget this machine: ${outcome.reason}. Try again, or remove it from the control room on relayevals.com.`,
				);
				return 1;
			}
			console.log("relayevals.com deleted this machine's snapshot and commands.");
			return 0;
		}
		case "status": {
			parseArgs({ args: rest, strict: true, allowPositionals: false, options: {} });
			const status = await readRemoteStatus(agentDir);
			const account = loadRelayAccount(relayAccountPath(agentDir));
			const now = options.now?.() ?? Date.now();
			const row = (label: string, value: string) => console.log(`${label.padEnd(12)}${value}`);
			row(
				"sync",
				status.enabled
					? `on, control ${status.control ? "on" : "off"}${status.label ? `, label "${status.label}"` : ""}`
					: "off",
			);
			row("chats", status.shareChats ? "shared (titles only)" : "not shared");
			row(
				"account",
				account
					? `${account.githubLogin ?? "signed in"} on ${status.server}`
					: `not signed in (start ${APP_NAME} and run /account login)`,
			);
			row("agent", status.running ? `running (pid ${status.pid})` : "not running");
			row("last sync", status.lastSyncAt === undefined ? "never" : describeTime(status.lastSyncAt, now));
			if (status.lastError) {
				row(
					"last error",
					`${status.lastError}${status.lastAttemptAt ? ` (${ago(status.lastAttemptAt, now)})` : ""}`,
				);
			}
			row(
				"to send",
				status.pendingAcks === 0
					? "nothing"
					: `${status.pendingAcks} command ${status.pendingAcks === 1 ? "result" : "results"}`,
			);
			if (status.enabled && !status.running) {
				console.log(
					`\nThe agent starts with the next ${APP_NAME} panel or ${APP_NAME} queue run, or ${APP_NAME} remote on.`,
				);
			}
			return 0;
		}
		case "run": {
			parseArgs({ args: rest, strict: true, allowPositionals: false, options: {} });
			return runAgent(agentDir, options);
		}
		default:
			throw new Error(subcommand ? `Unknown remote command: ${subcommand}` : "Missing remote command.");
	}
}

/** The background agent: one per agent folder, until it is stopped, sync is turned off, or the sign-in is gone. */
async function runAgent(agentDir: string, options: RemoteCommandOptions): Promise<number> {
	const claim = await claimRemotePid(agentDir);
	if (!claim.claimed) {
		console.log(`A remote agent is already running (pid ${claim.pid}).`);
		return 0;
	}
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
	log(`remote agent started (pid ${process.pid})`);
	try {
		const end = await runRemoteLoop({
			signal: controller.signal,
			agentDir,
			log,
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.now ? { now: options.now } : {}),
			...options.loop,
		});
		log(`remote agent stopped (${end})`);
		return end === "revoked" || end === "signed-out" ? 1 : 0;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		await releasePid(agentDir);
	}
}

function describeTime(at: number, now: number): string {
	return `${new Date(at).toISOString().replace("T", " ").slice(0, 19)} UTC (${ago(at, now)})`;
}

function ago(at: number, now: number): string {
	const seconds = Math.max(0, Math.round((now - at) / 1000));
	if (seconds < 60) return `${seconds} s ago`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
}
