/**
 * What `relay remote` sends to relayevals.com (D-57): this machine's queues, runs, spend, ceilings, indicators, models,
 * learning and experiments, as titles and numbers only. It is read through the same modules as `relay panel`, then held
 * to the wire format's limits here, because the server refuses a body that breaks one rather than trimming it.
 *
 * Never sent: a task's brief, a run's log lines, a diff, a file path, a blueprint command, report text, a prompt, or what
 * a learning entry says. A parked or pause reason is sent as one line, with anything that looks like a path, a key or an
 * email replaced by "…". Where a list is longer than the format allows, the newest items are kept. With the person's
 * `--share-chats`, the chat list goes too (`sessions.ts`): each chat's title, at most its first prompt's first line, and
 * numbers.
 */

import type { Task } from "@relay/supervisor";
import { type DaemonInfo, discoverDaemons } from "../../cli/daemon-ps.js";
import { SECRET_PATTERNS } from "../../cli/export-command.js";
import { getSessionsDir, VERSION } from "../../config.js";
import type { IndicatorTile, PanelRunRow, PanelSpend, PanelTask } from "../../panel/api-types.js";
import { readExperiments } from "../../panel/experiments.js";
import { FleetReader } from "../../panel/fleet.js";
import type { GitHubHistorySource } from "../../panel/github-reader.js";
import { computeIndicators } from "../../panel/indicators.js";
import { readLearningView } from "../../panel/learning-view.js";
import { readModels } from "../../panel/models-view.js";
import { repoRows, VerifyJobs } from "../../panel/repos-view.js";
import { daemonScheduledJobs, readSchedules, type ScheduledJobsReader } from "../../panel/schedules-view.js";
import { readPanelPreferences } from "../../panel/settings-view.js";
import type { SetupServices } from "../../panel/setup.js";
import { computeSpend, PanelState } from "../../panel/state.js";
import { type FleetConnections, readFleetConnections } from "../connections/snapshot.js";
import { type FleetGitHub, readFleetGitHub } from "../meta/github/snapshot.js";
import { githubTasksEnabled } from "../meta/github/switch.js";
import { effectivePolicy, type OrgPolicy, readOrgPolicy, readTeamCeilings } from "../queue/policy.js";
import { type FleetRouter, fleetRouter } from "./router.js";
import { type FleetSandbox, fleetSandbox, sandboxOfKeptQueues } from "./sandbox.js";
import { type FleetSchedules, fitScheduleFires, toFleetSchedules } from "./schedules.js";
import { ChatFiles, type FleetSessions, readFleetSessions } from "./sessions.js";
import { type FleetPricing, type FleetRunUsage, type FleetUsage, fleetRunUsage, fleetUsageBlocks } from "./usage.js";

export const FLEET_SNAPSHOT_SCHEMA = "relay.fleet.snapshot/1";
/** The server takes up to 512 KB; the margin covers the headers' share of what a proxy counts. */
export const MAX_SNAPSHOT_BYTES = 500 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const FINISHED_WINDOW_MS = 30 * DAY_MS;

export const FLEET_LIMITS = {
	queues: 50,
	tasks: 300,
	runs: 50,
	runModels: 10,
	mapKeys: 50,
	daily: 31,
	indicators: 4,
	series: 31,
	breakdown: 10,
	providers: 30,
	scoreboard: 30,
	experiments: 20,
	arms: 10,
	acks: 100,
} as const;

const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const TASK_ID = /^t\d{4,}$/;
const RUN_ID = /^[A-Za-z0-9-]+$/;
const COMMAND_ID = /^fc_[0-9a-f]{24}$/;
/** An MCP server's current address as a reply shows it (`shownMcpAddress`): origin, then `/mcp` or `/…/mcp`. */
const SHOWN_MCP_ADDRESS = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/(?:…\/)?mcp$/u;
const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/;

export type FleetAutonomy = "observe" | "propose" | "deliver" | "merge";
export type FleetTaskStatus = "queued" | "running" | "verified" | "parked" | "removed";
export type FleetOutcome =
	| "verified"
	| "gate_failed"
	| "scope_failed"
	| "no_changes"
	| "blocked"
	| "stuck"
	| "error"
	| "interrupted";

export interface FleetAck {
	id: string;
	status: "applied" | "refused";
	message?: string;
	at: number;
	/**
	 * Words of the message that look like paths but are not, kept as they are when it is cleaned: the `owner/name` of a
	 * repository an environment variable was saved for. Kept on this machine only; never sent.
	 */
	keep?: string[];
}

export interface FleetSnapshot {
	schema: typeof FLEET_SNAPSHOT_SCHEMA;
	sentAt: number;
	machine: {
		relayVersion: string;
		platform: string;
		label?: string;
		controlEnabled: boolean;
		daemons: number;
		queueRunsLive: number;
	};
	queues: FleetQueue[];
	spend: {
		todayUsd: number;
		weekUsd: number;
		monthUsd: number;
		byRepo: Record<string, number>;
		byModel: Record<string, number>;
		daily: Array<{ day: string; usd: number }>;
	};
	ceilings: {
		orgTurnsPerTask?: number;
		orgUsdPerTask?: number;
		dayUsd?: number;
		monthUsd?: number;
		orgAutonomy?: FleetAutonomy;
		retentionDays?: number;
	};
	indicators: FleetIndicator[];
	models: {
		defaultModel?: string;
		tiers: { decider?: string; strong?: string; fast?: string };
		providers: Array<{
			id: string;
			name: string;
			connected: boolean;
			via?: "subscription" | "key" | "environment" | "other";
		}>;
		scoreboard: Array<{
			model: string;
			tasks: number;
			verified: number;
			resolvedRate?: number;
			costUsd: number;
			costPerResolvedUsd?: number;
			medianTurns?: number;
		}>;
	};
	learning: {
		enabled: boolean;
		entries: number;
		byKind: Record<string, number>;
		snapshots: number;
		writes30d: number;
	};
	experiments: FleetExperiment[];
	acks: FleetAck[];
	/** The last 30 days as `relay panel`'s Usage page counts them (PRO-05). Optional: see `SNAPSHOT_EXTENSIONS`. */
	usage?: FleetUsage;
	/** The price sheet this machine's spend was worked out with (PRO-05). Optional: see `SNAPSHOT_EXTENSIONS`. */
	pricing?: FleetPricing;
	/** Each queue's current sandbox template key and where its checks ran (PRO-03). Optional: see `SNAPSHOT_EXTENSIONS`. */
	sandbox?: FleetSandbox;
	/** PRO-01: numbers, and a label its person typed. Optional on relayevals.com, which may not take it yet. */
	schedules?: FleetSchedules;
	/** The router's tiers and spend by role (PRO-04). Optional: see `SNAPSHOT_EXTENSIONS`. */
	router?: FleetRouter;
	/** This machine's chats, titles and numbers only, when its person shares them (`sessions.ts`). An extension too. */
	sessions?: FleetSessions;
	/**
	 * Its AI providers, MCP servers and environment variables, as names and statuses only (`connections/snapshot.ts`).
	 * Sent whenever sync is on; the signed connections key only while control is on. An extension too.
	 */
	connections?: FleetConnections;
	/**
	 * Where each GitHub task relayevals.com handed this machine stands (D-102, `meta/github/snapshot.ts`). Sent only
	 * while `RELAY_GITHUB_TASKS` is on, and its being there says this machine takes them. An extension too.
	 */
	github?: FleetGitHub;
}

export interface FleetIndicator {
	id: IndicatorTile["id"];
	title: string;
	status: IndicatorTile["status"];
	/** The units relayevals.com's closed schema takes. The task horizon's minutes are not among them yet. */
	unit: "usd" | "share";
	value?: number;
	change?: number;
	series: Array<number | null>;
	note: string;
	improving: string;
	counter: { title: string; unit: "usd" | "share" | "count"; value?: number; note: string };
	breakdown?: Array<{ label: string; value: number; resolved: number }>;
}

export interface FleetExperiment {
	id: string;
	tasks: number;
	startedAt?: number;
	finishedAt?: number;
	arms: Array<{
		arm: string;
		runs: number;
		scored: number;
		resolved: number;
		rate?: number;
		low?: number;
		high?: number;
		costUsd: number;
		costPerResolvedUsd?: number;
	}>;
	separated: Array<[string, string]>;
}

export interface FleetQueue {
	key: string;
	name: string;
	github?: string;
	paused?: { at: number; reason?: string };
	quarantined?: { at: number; reason?: string };
	run?: { heartbeatAt: number; responding: boolean; runId?: string; startedAt?: number; until?: number };
	counts: { queued: number; running: number; verified: number; parked: number; removed: number };
	blueprint: "verified" | "stale" | "missing" | "unchecked";
	blueprintVerifiedAt?: number;
	policy: { maxTurnsPerTask?: number; maxUsdPerTask?: number; maxUsdPerDay?: number; autonomy?: FleetAutonomy };
	effective: {
		turns?: number;
		usdPerTask?: number;
		usdPerDay?: number;
		autonomy: FleetAutonomy;
		/** Which layer set the autonomy level. "team" since D-64 (C13). */
		autonomyFrom: "team" | "org" | "repo" | "default";
	};
	openPullRequests: number;
	monthUsd: number;
	tasks: FleetTask[];
	runs: FleetRun[];
}

export interface FleetTask {
	id: string;
	title: string;
	status: FleetTaskStatus;
	priority: "high" | "normal" | "low";
	attempts: number;
	maxAttempts: number;
	budgets: { turns: number; usd?: number };
	costUsd: number;
	turns: number;
	route?: { tier: string; model: string };
	pullRequest?: string;
	parkedReason?: string;
	lastOutcome?: FleetOutcome;
	source: "text" | "issue";
	issueNumber?: number;
	dependsOn?: string;
	splitFrom?: string;
	stopped?: boolean;
	progress?: { turn: number; costUsd: number; at: number };
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	finishedAt?: number;
}

export interface FleetRun {
	id: string;
	state: "running" | "finished" | "stopped";
	startedAt: number;
	finishedAt?: number;
	stopReason?: string;
	verified?: number;
	parked?: number;
	cancelled?: number;
	costUsd: number;
	models: string[];
	taskCount: number;
	/** Turns, the budgets that bound and tokens, from its attempt records (PRO-05). See `SNAPSHOT_EXTENSIONS`. */
	usage?: FleetRunUsage;
}

export interface FleetSyncReply {
	commands: FleetCommand[];
	nextSyncSeconds: number;
	/**
	 * The version of the team policy this machine's person is subject to, or
	 * null when nothing from a team restricts it (D-64, C13).
	 *
	 * A NUMBER, NEVER THE DOCUMENT. It tells the machine whether the copy it
	 * holds is current, which is all a thirty-second sync needs to know about a
	 * document that changes once a quarter; the document itself is pulled from
	 * GET /api/policy at start and hourly. Absent from a site older than the
	 * field, which changes nothing: the hourly pull still happens.
	 */
	teamPolicyVersion?: number | null;
}

export const FLEET_ACTIONS = [
	"queue.pause",
	"queue.resume",
	"queue.stop",
	"queue.run",
	"queue.quarantine",
	"queue.unquarantine",
	"queue.add",
	"task.retry",
	"task.priority",
	"task.move",
	"task.budget",
	"task.split",
	"task.cancel",
	"task.message",
	"policy.repo",
	"policy.org",
	"learning.pause",
	"learning.resume",
	"fleet.pause-all",
	"fleet.stop-all",
	// PRO-02: schedules and the router's tiers, changed from relayevals.com.
	"schedule.add",
	"schedule.edit",
	"schedule.cancel",
	"models.tiers",
	// Connections (founder decision of 3 Oct 2026): keys, MCP servers and environment variables, changed from
	// relayevals.com. A secret arrives sealed to this machine (`connections/seal.ts`).
	"connection.key.set",
	"connection.key.remove",
	"connection.signin",
	"mcp.add",
	"mcp.signin",
	"mcp.remove",
	"env.set",
	"env.remove",
	// D-102: an issue relayevals.com's GitHub App hands this machine. Only the site sends it, never a person.
	"github.issue",
	// D-102, 25 Oct 2026: a follow-up on a pull request Relay opened, and "stop: another machine has it". Site only too.
	"github.pull_request",
	"github.stop",
	// 30 Oct 2026: a reply on the issue corrects the requirements of a task this machine works. Site only too.
	"github.requirements",
] as const;

export type FleetAction = (typeof FLEET_ACTIONS)[number];

export interface FleetCommand {
	id: string;
	createdAt: number;
	createdBy: string;
	queueKey?: string;
	taskId?: string;
	action: FleetAction;
	args: Record<string, unknown>;
}

/** What building a snapshot reads with. The panel's own services, plus GitHub and the daemon list. */
export interface FleetSnapshotServices extends Omit<SetupServices, "state"> {
	github: GitHubHistorySource;
	/** Kept across syncs, so a run log that did not change is not read again. */
	state?: PanelState;
	discoverDaemons?: () => Promise<DaemonInfo[]>;
	/** Reads the machine's scheduled jobs; the agent daemons by default (PRO-01). */
	scheduledJobs?: ScheduledJobsReader;
	/** Kept across syncs, so a chat's session file is read on from where the last sync stopped (`sessions.ts`). */
	chatFiles?: ChatFiles;
}

export interface FleetSnapshotInput {
	agentDir: string;
	/** The supervisor home the queues live under. */
	home: string;
	services: FleetSnapshotServices;
	/** Results of commands applied since the last sync. */
	acks: readonly FleetAck[];
	/** What the person chose in `remote.json`. */
	machine: { label?: string; controlEnabled: boolean };
	/** Whether to list this machine's chats (`relay remote on --share-chats`). Off unless the person turned it on. */
	shareChats?: boolean;
	now?: number;
}

export async function buildFleetSnapshot(input: FleetSnapshotInput): Promise<FleetSnapshot> {
	const now = input.now ?? Date.now();
	const { agentDir, services } = input;
	const state = services.state ?? new PanelState(input.home);
	const fleet = new FleetReader(state, agentDir, services.discoverDaemons ?? discoverDaemons);
	const org = await readOrgPolicy(agentDir);
	const queueRuns = await fleet.queueRuns(now);
	const daemons = await fleet.runningDaemons();
	const learning = await readLearningView(state, services.settingsManager, agentDir, now);
	const writes30d = learning.queueLearning.reduce((sum, row) => sum + row.writes, 0);

	const snapshot: FleetSnapshot = {
		schema: FLEET_SNAPSHOT_SCHEMA,
		sentAt: now,
		machine: {
			relayVersion: cleanText(VERSION, 40),
			platform: cleanText(`${process.platform}-${process.arch}`, 40),
			...optionalText("label", input.machine.label, 60),
			controlEnabled: input.machine.controlEnabled,
			daemons: count(daemons),
			queueRunsLive: queueRuns.length,
		},
		queues: await fleetQueues(state, services.github, agentDir, org, queueRuns, now),
		spend: fleetSpend(computeSpend(await state.eventsSince(now - 31 * DAY_MS), now)),
		ceilings: {
			...optionalNumber("orgTurnsPerTask", org.maxTurnsPerTask),
			...optionalNumber("orgUsdPerTask", org.maxUsdPerTask),
			...optionalNumber("dayUsd", org.maxUsdPerDay),
			...optionalNumber("monthUsd", org.maxUsdPerMonth),
			...(org.autonomy ? { orgAutonomy: org.autonomy } : {}),
			...optionalNumber("retentionDays", org.retentionDays),
		},
		indicators: (
			await computeIndicators({
				state,
				github: services.github,
				learningWrites: writes30d,
				// TEAM-15: the same policy switch the Learning page reads, so the tile and the page agree.
				learningAblation: org.learningAblation === true,
				now,
			})
		).tiles
			.slice(0, FLEET_LIMITS.indicators)
			.map(fleetIndicator),
		models: await fleetModels(services, state),
		learning: {
			enabled: learning.enabled,
			entries: learning.entries.length,
			byKind: countBy(learning.entries.map((entry) => entry.kind)),
			snapshots: learning.snapshots.length,
			writes30d: count(writes30d),
		},
		experiments: await fleetExperiments(agentDir),
		acks: fleetAcks(input.acks),
		...(await fleetUsageBlocks(state, services.modelRegistry, agentDir, now)),
		schedules: await fleetSchedules(state, services, now),
		router: await fleetRouter(services, state, agentDir, now),
	};
	// PRO-03: the sandbox numbers of the queues above, read from this machine's git and run logs only.
	snapshot.sandbox = await fleetSandbox(
		state,
		snapshot.queues.map((queue) => queue.key),
		now,
	);
	if (input.shareChats) {
		const sessions = await fleetSessions(fleet, services, agentDir, now);
		if (sessions) snapshot.sessions = sessions;
	}
	const connections = await fleetConnections(services, agentDir, input.machine.controlEnabled, now);
	if (connections) snapshot.connections = connections;
	// D-102: only while this machine takes GitHub tasks; with the switch off the snapshot is as it was.
	if (githubTasksEnabled(services.env ?? process.env))
		snapshot.github = await readFleetGitHub(agentDir, sanitizeLine, input.home);
	return fitSnapshot(fitScheduleFires(snapshot, MAX_SNAPSHOT_BYTES), MAX_SNAPSHOT_BYTES);
}

/**
 * The machine's schedules, as numbers (PRO-01). A read that fails says the list may be incomplete rather than failing
 * the whole sync or claiming there are none.
 */
async function fleetSchedules(
	state: PanelState,
	services: FleetSnapshotServices,
	now: number,
): Promise<FleetSchedules> {
	try {
		const jobs = services.scheduledJobs ?? daemonScheduledJobs(services.discoverDaemons ?? discoverDaemons);
		return toFleetSchedules(await readSchedules({ state, jobs, now }), now);
	} catch {
		return { listed: "partial", total: 0, entries: [] };
	}
}

/** One `ChatFiles` per process when a caller keeps none: the remote agent's sync after sync. */
let sharedChatFiles: ChatFiles | undefined;

/**
 * The machine's chats (`sessions.ts`). A read that fails leaves the block out of this sync rather than failing it; the
 * next sync tries again.
 */
async function fleetSessions(
	fleet: FleetReader,
	services: FleetSnapshotServices,
	agentDir: string,
	now: number,
): Promise<FleetSessions | undefined> {
	try {
		sharedChatFiles ??= new ChatFiles();
		return await readFleetSessions({
			folder: getSessionsDir(agentDir),
			live: (await fleet.liveSessions()).sessions,
			files: services.chatFiles ?? sharedChatFiles,
			now,
		});
	} catch {
		return undefined;
	}
}

/**
 * The machine's connections (`connections/snapshot.ts`). A read that fails leaves the block out of this sync rather than
 * failing it, so a site is never told "nothing is connected" because a file could not be read.
 */
async function fleetConnections(
	services: FleetSnapshotServices,
	agentDir: string,
	controlEnabled: boolean,
	now: number,
): Promise<FleetConnections | undefined> {
	try {
		return await readFleetConnections({
			agentDir,
			services,
			controlEnabled,
			...(services.env ? { env: services.env } : {}),
			now,
		});
	} catch {
		return undefined;
	}
}

/**
 * One line of text with path-like tokens, credentials and email addresses replaced by "…", cut to `max` characters. A
 * token is path-like when it holds a slash or a backslash, or starts with `~` (`src/a.ts`, `/srv/x`, `./x`,
 * `C:\work`, `~/notes`). A bare file name is not a path and is kept: "Update SECURITY.md" stays as written, since
 * it says which file and not where anything is on this machine. A credential is anything `relay export` blanks,
 * a JSON Web Token, a value after `password=`, `token=`, `api_key:` and the like, or any unbroken run of 32 token
 * characters; no word of a title is that long, and every key is.
 */
export function sanitizeLine(text: string, max: number, keep: readonly string[] = []): string {
	const line = redactCredentials(oneLine(text))
		.split(" ")
		.map((token) => {
			const lead = /^[("'`[{<]*/u.exec(token)?.[0] ?? "";
			const rest = token.slice(lead.length);
			const trail = /[)"'`\]}>,;:.!?]*$/u.exec(rest)?.[0] ?? "";
			const core = rest.slice(0, rest.length - trail.length);
			return core && isPathLike(core) && !keep.includes(core) ? `${lead}…${trail}` : token;
		})
		.join(" ");
	return cap(line, max);
}

/** A path: anything with a separator (a drive letter's path has one too), or a home-folder path. */
function isPathLike(token: string): boolean {
	return token.includes("/") || token.includes("\\") || token.startsWith("~");
}

/** Credential shapes and email addresses, as a line of text can hold them. */
const LINE_SECRETS: readonly RegExp[] = [
	...SECRET_PATTERNS,
	/eyJ[\w-]*\.[\w-]*\.[\w-]*/g,
	/\b((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\s*=\s*|(?:password|passwd|secret|api[_-]?key)\s*:\s*)[^\s,;]+/gi,
	/[A-Za-z0-9_-]{32,}/g,
	/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
];

/** One line with credentials and email addresses replaced by "…", cut to `max`: for a name, which is not a path. */
export function redactedText(text: string, max: number): string {
	return cap(redactCredentials(oneLine(text)), max);
}

/** `text` with each credential and email address replaced by "…"; a `key=` before a value is kept. */
function redactCredentials(text: string): string {
	let result = text;
	for (const pattern of LINE_SECRETS) {
		result = result.replace(pattern, (match: string, prefix?: unknown) =>
			typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}…` : "…",
		);
	}
	return result;
}

/** Control characters out, whitespace runs to one space. */
function oneLine(text: string): string {
	return text
		.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

/** At most `max` UTF-16 units, as the server counts them, never splitting a character. */
function cap(text: string, max: number): string {
	if (text.length <= max) return text;
	let cut = text.slice(0, max - 1);
	if (/[\ud800-\udbff]$/u.test(cut)) cut = cut.slice(0, -1);
	return `${cut}…`;
}

function cleanText(text: string, max: number): string {
	return cap(oneLine(text), max);
}

/** The first line of a title, with path-like tokens replaced: a title may name a file, and no path leaves the machine. */
function titleLine(text: string, max: number): string {
	return sanitizeLine(text.split(/\r?\n/u, 1)[0] ?? "", max);
}

function optionalText<K extends string>(key: K, value: string | undefined, max: number): Partial<Record<K, string>> {
	const text = value === undefined ? "" : cleanText(value, max);
	return text ? ({ [key]: text } as Partial<Record<K, string>>) : {};
}

function optionalNumber<K extends string>(key: K, value: number | undefined): Partial<Record<K, number>> {
	return typeof value === "number" && Number.isFinite(value) ? ({ [key]: value } as Partial<Record<K, number>>) : {};
}

function money(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function count(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

function countBy(values: readonly string[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const value of values) {
		const key = cleanText(value, 40);
		counts[key] = (counts[key] ?? 0) + 1;
	}
	return counts;
}

/** The largest entries, their keys cleaned; keys that clean to the same text are summed. */
function topEntries(values: Readonly<Record<string, number>>): Record<string, number> {
	const merged = new Map<string, number>();
	for (const [key, value] of Object.entries(values)) {
		const clean = cleanText(key, 120) || "unknown";
		merged.set(clean, (merged.get(clean) ?? 0) + money(value));
	}
	return Object.fromEntries(
		[...merged].sort((left, right) => right[1] - left[1]).slice(0, FLEET_LIMITS.mapKeys),
	) as Record<string, number>;
}

function fleetSpend(spend: PanelSpend): FleetSnapshot["spend"] {
	return {
		todayUsd: money(spend.todayUsd),
		weekUsd: money(spend.weekUsd),
		monthUsd: money(spend.monthUsd),
		byRepo: topEntries(spend.byRepo),
		byModel: topEntries(spend.byModel),
		daily: spend.daily
			.filter((entry) => /^\d{4}-\d{2}-\d{2}$/u.test(entry.day))
			.slice(-FLEET_LIMITS.daily)
			.map((entry) => ({ day: entry.day, usd: money(entry.usd) })),
	};
}

async function fleetQueues(
	state: PanelState,
	github: GitHubHistorySource,
	agentDir: string,
	org: OrgPolicy,
	queueRuns: Awaited<ReturnType<FleetReader["queueRuns"]>>,
	now: number,
): Promise<FleetQueue[]> {
	const rows = await repoRows({ state, github, agentDir, verifyJobs: new VerifyJobs(), now });
	// D-64, C13: what the team's policy already lowered is what the site is told.
	const team = readTeamCeilings(agentDir);
	const runsByQueue = new Map<string, PanelRunRow[]>();
	for (const run of await state.allRuns()) {
		runsByQueue.set(run.queueKey, [...(runsByQueue.get(run.queueKey) ?? []), run]);
	}
	const queues: Array<{ queue: FleetQueue; activeAt: number }> = [];
	for (const row of rows) {
		if (!QUEUE_KEY.test(row.key) || row.key.length > 120) continue;
		const file = await state.readQueueFile(row.key);
		const detail = await state.queueDetail(row.key);
		if (!file || !detail) continue;
		const live = queueRuns.find((run) => run.queueKey === row.key);
		const runs = (runsByQueue.get(row.key) ?? []).slice(0, FLEET_LIMITS.runs);
		const effective = effectivePolicy(org, file.policy, team);
		const policy = file.policy ?? {};
		const activeAt = Math.max(0, runs[0]?.startedAt ?? 0, ...detail.tasks.map((task) => task.updatedAt));
		queues.push({
			activeAt,
			queue: {
				key: row.key,
				name: cleanText(row.name, 120) || row.key,
				...(row.github && QUEUE_KEY.test(row.github) ? optionalText("github", row.github, 120) : {}),
				...(row.paused ? { paused: reasonAt(row.paused) } : {}),
				...(row.quarantined ? { quarantined: reasonAt(row.quarantined) } : {}),
				...(live
					? {
							run: {
								heartbeatAt: live.heartbeatAt,
								responding: live.responding,
								...(live.runId && RUN_ID.test(live.runId) && live.runId.length <= 40
									? { runId: live.runId }
									: {}),
								...optionalNumber("startedAt", live.startedAt),
								...optionalNumber("until", live.until),
							},
						}
					: {}),
				counts: {
					queued: count(row.counts.queued),
					running: count(row.counts.running),
					verified: count(row.counts.verified),
					parked: count(row.counts.parked),
					removed: count(row.counts.removed),
				},
				blueprint: row.blueprint.state,
				...optionalNumber("blueprintVerifiedAt", row.blueprint.lastVerifiedAt),
				policy: {
					...optionalNumber("maxTurnsPerTask", policy.maxTurnsPerTask),
					...optionalNumber("maxUsdPerTask", policy.maxUsdPerTask),
					...optionalNumber("maxUsdPerDay", policy.maxUsdPerDay),
					...(policy.autonomy ? { autonomy: policy.autonomy } : {}),
				},
				effective: {
					...optionalNumber("turns", effective.maxTurnsPerTask?.value),
					...optionalNumber("usdPerTask", effective.maxUsdPerTask?.value),
					...optionalNumber("usdPerDay", effective.maxUsdPerDay?.value),
					autonomy: effective.autonomy.value,
					autonomyFrom: effective.autonomy.from,
				},
				openPullRequests: row.openPullRequests.length,
				monthUsd: money(row.monthUsd),
				tasks: selectTasks(detail.tasks, now).flatMap((task) => fleetTask(task) ?? []),
				runs: runs.flatMap((run) => fleetRun(run) ?? []),
			},
		});
	}
	return queues
		.sort((left, right) => right.activeAt - left.activeAt)
		.slice(0, FLEET_LIMITS.queues)
		.map((entry) => entry.queue);
}

function reasonAt(value: { at: number; reason?: string }): { at: number; reason?: string } {
	const reason = value.reason === undefined ? "" : sanitizeLine(value.reason, 120);
	return { at: value.at, ...(reason ? { reason } : {}) };
}

/** Every waiting, running and parked task, then those finished in the last 30 days, newest first in each. */
function selectTasks(tasks: readonly PanelTask[], now: number): PanelTask[] {
	const open = tasks
		.filter((task) => task.status === "queued" || task.status === "running" || task.status === "parked")
		.sort((left, right) => right.updatedAt - left.updatedAt);
	const finished = tasks
		.filter(
			(task) =>
				(task.status === "verified" || task.status === "removed") &&
				now - (task.finishedAt ?? task.updatedAt) <= FINISHED_WINDOW_MS,
		)
		.sort((left, right) => (right.finishedAt ?? right.updatedAt) - (left.finishedAt ?? left.updatedAt));
	return [...open, ...finished].slice(0, FLEET_LIMITS.tasks);
}

const STATUSES: ReadonlySet<string> = new Set<FleetTaskStatus>(["queued", "running", "verified", "parked", "removed"]);
const PRIORITIES: ReadonlySet<string> = new Set(["high", "normal", "low"]);
const OUTCOMES: ReadonlySet<string> = new Set<FleetOutcome>([
	"verified",
	"gate_failed",
	"scope_failed",
	"no_changes",
	"blocked",
	"stuck",
	"error",
	"interrupted",
]);

function isOutcome(value: string | undefined): value is FleetOutcome {
	return value !== undefined && OUTCOMES.has(value);
}

function taskRef(id: string | undefined): string | undefined {
	return id !== undefined && TASK_ID.test(id) && id.length <= 20 ? id : undefined;
}

/** A task as titles and numbers. Its brief, branch, failure output and failing command stay on the machine. */
function fleetTask(task: PanelTask): FleetTask | undefined {
	if (!taskRef(task.id) || !STATUSES.has(task.status)) return undefined;
	// D-97: the website's task keeps one upstream, the first a task names, which its pull request targets.
	const dependsOn = taskRef(task.dependsOn?.[0]);
	const splitFrom = taskRef(task.splitFrom);
	const parkedReason = task.parkedReason === undefined ? "" : sanitizeLine(task.parkedReason, 200);
	const issueNumber = task.source.kind === "issue" ? task.source.number : undefined;
	return {
		id: task.id,
		title: titleLine(task.title, 200),
		status: task.status,
		priority: PRIORITIES.has(task.priority) ? task.priority : "normal",
		attempts: count(task.attempts),
		maxAttempts: count(task.maxAttempts),
		budgets: {
			turns: count(task.budgets.turns),
			...(task.budgets.usd === undefined ? {} : { usd: money(task.budgets.usd) }),
		},
		costUsd: money(task.costUsd),
		turns: count(task.turns),
		...(task.route
			? { route: { tier: cleanText(task.route.tier, 20), model: cleanText(task.route.model, 120) } }
			: {}),
		...(task.pullRequest && task.pullRequest.length <= 300 && PULL_REQUEST.test(task.pullRequest)
			? { pullRequest: task.pullRequest }
			: {}),
		...(parkedReason ? { parkedReason } : {}),
		...(isOutcome(task.lastOutcome) ? { lastOutcome: task.lastOutcome } : {}),
		source: task.source.kind === "issue" ? "issue" : "text",
		...(typeof issueNumber === "number" && Number.isInteger(issueNumber) && issueNumber > 0 ? { issueNumber } : {}),
		...(dependsOn ? { dependsOn } : {}),
		...(splitFrom ? { splitFrom } : {}),
		...(task.stopped ? { stopped: true } : {}),
		...(task.progress
			? {
					progress: {
						turn: count(task.progress.turn),
						costUsd: money(task.progress.costUsd),
						at: count(task.progress.at),
					},
				}
			: {}),
		createdAt: task.createdAt,
		updatedAt: task.updatedAt,
		...optionalNumber("startedAt", task.startedAt),
		...optionalNumber("finishedAt", task.finishedAt),
	};
}

function fleetRun(run: PanelRunRow): FleetRun | undefined {
	if (!RUN_ID.test(run.id) || run.id.length > 40) return undefined;
	const stopReason = run.stopReason === undefined ? "" : cleanText(run.stopReason, 40);
	return {
		id: run.id,
		state: run.state,
		startedAt: run.startedAt,
		...optionalNumber("finishedAt", run.finishedAt),
		...(stopReason ? { stopReason } : {}),
		...optionalNumber("verified", run.verified),
		...optionalNumber("parked", run.parked),
		...optionalNumber("cancelled", run.cancelled),
		costUsd: money(run.costUsd),
		models: run.models.slice(0, FLEET_LIMITS.runModels).map((model) => cleanText(model, 120)),
		taskCount: run.taskIds.length,
		usage: fleetRunUsage(run),
	};
}

export function fleetIndicator(tile: IndicatorTile): FleetIndicator {
	if (tile.unit === "minutes") return fleetHorizon(tile);
	return {
		id: tile.id,
		title: cleanText(tile.title, 60),
		status: tile.status,
		unit: tile.unit,
		...optionalNumber("value", tile.value),
		...optionalNumber("change", tile.change),
		series: tile.series
			.slice(-FLEET_LIMITS.series)
			.map((point) => (typeof point === "number" && Number.isFinite(point) ? point : null)),
		note: cleanText(tile.note, 400),
		improving: cleanText(tile.improving, 200),
		counter: {
			title: cleanText(tile.counter.title, 60),
			unit: tile.counter.unit,
			...optionalNumber("value", tile.counter.value),
			note: cleanText(tile.counter.note, 200),
		},
		...(tile.breakdown
			? {
					breakdown: tile.breakdown.slice(0, FLEET_LIMITS.breakdown).map((row) => ({
						label: cleanText(row.label, 120),
						value: money(row.value),
						resolved: count(row.resolved),
					})),
				}
			: {}),
	};
}

/**
 * The task horizon, without its number (TEAM-14). relayevals.com's schema is closed and knows no unit of minutes, so a
 * snapshot with one would be refused whole. Until the site takes it, the tile goes as it did before it was measured: its
 * status, words and counter, and no value. The horizon's own figures stay in this machine's panel.
 */
function fleetHorizon(tile: IndicatorTile): FleetIndicator {
	const measured = tile.status === "measured";
	return {
		id: tile.id,
		title: cleanText(tile.title, 60),
		status: measured ? "unavailable" : tile.status,
		unit: "share",
		series: [],
		note: measured
			? "Measured in this machine's panel. relayevals.com does not show the task horizon yet."
			: cleanText(tile.note, 400),
		improving: cleanText(tile.improving, 200),
		counter: {
			title: cleanText(tile.counter.title, 60),
			unit: tile.counter.unit,
			...optionalNumber("value", tile.counter.value),
			note: cleanText(tile.counter.note, 200),
		},
	};
}

async function fleetModels(services: FleetSnapshotServices, state: PanelState): Promise<FleetSnapshot["models"]> {
	const tasks: Task[] = [];
	for (const key of await state.queueKeys()) {
		tasks.push(...((await state.readQueueFile(key))?.tasks ?? []));
	}
	const models = await readModels(services, tasks);
	return {
		...optionalText("defaultModel", models.defaultModel, 120),
		tiers: {
			...optionalText("decider", models.tiers.decider, 120),
			...optionalText("strong", models.tiers.strong, 120),
			...optionalText("fast", models.tiers.fast, 120),
		},
		providers: models.providers.slice(0, FLEET_LIMITS.providers).map((provider) => ({
			id: cleanText(provider.id, 40),
			name: cleanText(provider.name, 60),
			connected: provider.connected,
			...(provider.via ? { via: provider.via } : {}),
		})),
		scoreboard: models.scoreboard.slice(0, FLEET_LIMITS.scoreboard).map((row) => ({
			model: cleanText(row.model, 120),
			tasks: count(row.tasks),
			verified: count(row.verified),
			...optionalNumber("resolvedRate", row.resolvedRate),
			costUsd: money(row.costUsd),
			...optionalNumber("costPerResolvedUsd", row.costPerResolvedUsd),
			...optionalNumber("medianTurns", row.medianTurns),
		})),
	};
}

/** Each study's arms and rates. The study's folder and its re-run command stay on the machine. */
async function fleetExperiments(agentDir: string): Promise<FleetExperiment[]> {
	const { studies } = await readExperiments((await readPanelPreferences(agentDir)).benchDir);
	return studies.slice(0, FLEET_LIMITS.experiments).map((study) => {
		const arms = study.arms.slice(0, FLEET_LIMITS.arms).map((arm) => ({
			arm: cleanText(arm.arm, 60),
			runs: count(arm.runs),
			scored: count(arm.scored),
			resolved: count(arm.resolved),
			...optionalNumber("rate", arm.rate),
			...optionalNumber("low", arm.low),
			...optionalNumber("high", arm.high),
			costUsd: money(arm.costUsd),
			...optionalNumber("costPerResolvedUsd", arm.costPerResolvedUsd),
		}));
		const kept = new Set(study.arms.slice(0, FLEET_LIMITS.arms).map((arm) => arm.arm));
		return {
			id: cleanText(study.id, 120),
			tasks: count(study.tasks),
			...optionalNumber("startedAt", study.startedAt),
			...optionalNumber("finishedAt", study.finishedAt),
			arms,
			separated: study.separated
				.filter(([left, right]) => kept.has(left) && kept.has(right))
				.map(([left, right]): [string, string] => [cleanText(left, 60), cleanText(right, 60)]),
		};
	});
}

/** The newest acks, each with a well-formed id; a message is one line of Relay's words, without paths. */
export function fleetAcks(acks: readonly FleetAck[]): FleetAck[] {
	return acks
		.filter((ack) => COMMAND_ID.test(ack.id))
		.sort((left, right) => left.at - right.at)
		.slice(-FLEET_LIMITS.acks)
		.map((ack) => {
			// Only what is safe whatever the machine says: a repository's owner/name, the shape the command's own scope
			// was checked against, and an MCP server's current address as the ack names it (its origin and /mcp, never
			// another path or a query), with the older address's "…/sse".
			const keep = (ack.keep ?? []).filter(
				(word) => word.length <= 120 && (QUEUE_KEY.test(word) || SHOWN_MCP_ADDRESS.test(word) || word === "…/sse"),
			);
			const message = ack.message === undefined ? "" : sanitizeLine(ack.message, 300, keep);
			return { id: ack.id, status: ack.status, ...(message ? { message } : {}), at: ack.at };
		});
}

/**
 * Holds the body under `maxBytes`: finished tasks go first, oldest first, then runs, then waiting tasks, then whole
 * queues from the least recently active. Counts are kept, so the page still says how many there are.
 */
export function fitSnapshot(snapshot: FleetSnapshot, maxBytes: number): FleetSnapshot {
	const size = () => Buffer.byteLength(JSON.stringify(snapshot));
	if (size() <= maxBytes) return snapshot;
	const finished: Array<{ queue: FleetQueue; task: FleetTask; at: number }> = [];
	const open: Array<{ queue: FleetQueue; task: FleetTask; at: number }> = [];
	const runs: Array<{ queue: FleetQueue; run: FleetRun; at: number }> = [];
	for (const queue of snapshot.queues) {
		for (const task of queue.tasks) {
			const done = task.status === "verified" || task.status === "removed";
			(done ? finished : open).push({ queue, task, at: task.finishedAt ?? task.updatedAt });
		}
		for (const run of queue.runs) runs.push({ queue, run, at: run.startedAt });
	}
	const oldestFirst = <T extends { at: number }>(items: T[]) => items.sort((left, right) => left.at - right.at);
	const shed = <T>(items: T[], weigh: (item: T) => number, drop: (items: T[]) => void) => {
		let index = 0;
		let current = size();
		while (current > maxBytes && index < items.length) {
			const batch: T[] = [];
			let freed = 0;
			while (index < items.length && freed < current - maxBytes) {
				const item = items[index++] as T;
				batch.push(item);
				freed += weigh(item) + 1;
			}
			drop(batch);
			current = size();
		}
	};
	const dropTasks = (batch: Array<{ queue: FleetQueue; task: FleetTask }>) => {
		const gone = new Set(batch.map((item) => item.task));
		for (const queue of new Set(batch.map((item) => item.queue))) {
			queue.tasks = queue.tasks.filter((task) => !gone.has(task));
		}
	};
	const weighTask = (item: { task: FleetTask }) => Buffer.byteLength(JSON.stringify(item.task));
	shed(oldestFirst(finished), weighTask, dropTasks);
	shed(
		oldestFirst(runs),
		(item) => Buffer.byteLength(JSON.stringify(item.run)),
		(batch) => {
			const gone = new Set(batch.map((item) => item.run));
			for (const queue of new Set(batch.map((item) => item.queue))) {
				queue.runs = queue.runs.filter((run) => !gone.has(run));
			}
		},
	);
	shed(oldestFirst(open), weighTask, dropTasks);
	shed(
		[...snapshot.queues].reverse(),
		(queue) => Buffer.byteLength(JSON.stringify(queue)),
		(batch) => {
			const gone = new Set(batch);
			snapshot.queues = snapshot.queues.filter((queue) => !gone.has(queue));
		},
	);
	if (snapshot.sandbox) {
		// PRO-03: a queue dropped to fit takes its sandbox entry with it.
		snapshot.sandbox = sandboxOfKeptQueues(
			snapshot.sandbox,
			snapshot.queues.map((queue) => queue.key),
		);
	}
	return snapshot;
}
