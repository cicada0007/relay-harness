/**
 * The panel's API (D-54, D-56). Every write goes through the engine call the CLI uses, and is written to the audit log.
 * A control that changes a live run goes through the run's control channel, and the page shows when the run applied it.
 */

import { mkdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import {
	branchBaseOf,
	clonePathFor,
	pauseQueueNow,
	pruneQueueHistory,
	type QueueFile,
	QueueStore,
	readCloneSource,
	readControl,
	type Task,
} from "@relay/supervisor";
import { reposHome } from "../cli/repository-step.js";
import { getSessionsDir } from "../config.js";
import { formatAuthRemoveFailure } from "../core/auth-storage.js";
import {
	forgetClientFact,
	forgetEverything,
	keepClientFact,
	readAboutYouQuietly,
	readClientModel,
	writeClientModel,
} from "../core/client/model.js";
import { clientModelEnabled } from "../core/client/switch.js";
import {
	addQueueTask,
	addSuggestedQueueTask,
	budgetQueueTask,
	cancelQueueTask,
	drainQueue,
	findQueueTask,
	messageQueueTask,
	moveQueueTask,
	openQueueScope,
	pauseAllQueues,
	pausingRefusal,
	type QueueScope,
	quarantineQueue,
	resumeQueue,
	retryQueueTask,
	runQueue,
	setLearningEnabled,
	setOrganizationPolicy,
	setQueuePolicy,
	setQueueTaskPriority,
	splitQueueTask,
	stopAllQueues,
	stopQueue,
	unquarantineQueue,
} from "../core/fleet/actions.js";
import { changeRemote, type RemoteAgentControl } from "../core/fleet/remote.js";
import { forgetProposal, keepProposal } from "../core/learning/proposals.js";
import { takeLearnedNote, takeLearnedNotes } from "../core/meta/router/note.js";
import { metaRouterEnabled } from "../core/meta/router/switch.js";
import type { PushPorts } from "../core/queue/contract.js";
import type { startUnattendedRun } from "../core/queue/control.js";
import { readOrgPolicy } from "../core/queue/policy.js";
import { forgetLearningEntry, restoreLearningSnapshot, snapshotLearning } from "../core/refinement/learning-store.js";
import { getGlobalHarnessStateDir } from "../core/refinement/refinement.js";
import { buildSelfRecord, type SelfMemory } from "../core/self/self-record.js";
import { deleteSharedLessons, setSharing, shareLessons } from "../core/teaching/share.js";
import { teachingEnabled } from "../core/teaching/switch.js";
import { workflowsEnabled } from "../core/workflows/switch.js";
import type {
	ControlCommandView,
	PanelArtifactView,
	PanelAttemptSession,
	PanelAttemptSessionFile,
	PanelBoard,
	PanelEvent,
	PanelLearnedNotes,
	PanelNeedsMark,
	PanelOverview,
	PanelRunPause,
	PanelRunResume,
	PanelRunStart,
	PanelRunsIndex,
	PanelRunTasks,
	PanelSessionEvents,
	PanelSessionText,
	PanelSubagentTree,
	RepoCloneView,
} from "./api-types.js";
import { artifactAnswer, artifactView, type RawAnswer, readArtifact } from "./artifacts.js";
import type { AuditLog } from "./audit.js";
import type { CliJobs, CliJobView } from "./cli-jobs.js";
import { readContract } from "./contract-view.js";
import { readExperiments } from "./experiments.js";
import type { FleetReader } from "./fleet.js";
import type { GitHubHistorySource } from "./github-reader.js";
import {
	HttpError,
	notFound,
	optionalInteger,
	optionalNumber,
	optionalText,
	priorityOf,
	refused,
	refusedAsync,
	text,
} from "./http.js";
import { computeIndicators } from "./indicators.js";
import { learningWrites, queueRepos, readLearningView } from "./learning-view.js";
import { readModels, setTiers } from "./models-view.js";
import { readPolicies } from "./policies-view.js";
import { readPriceSheet } from "./prices.js";
import { reportFiltersOf } from "./report-filters.js";
import type { PanelReports } from "./reports.js";
import type { RepoJobs } from "./repos.js";
import {
	pruneWorktrees,
	repoDetail,
	repoRows,
	taskCheckpoint,
	taskDiff,
	type VerifyJobs,
	writeBlueprintText,
} from "./repos-view.js";
import { readRouterView } from "./router-view.js";
import { commitDiff, commitParam, runCommits, runTaskBranches } from "./run-changes.js";
import { eventsPage, eventsQueryOf } from "./run-events.js";
import { runFiltersOf, runMatches, runsViewOf, sessionMatches, utcDayStart } from "./run-filters.js";
import { daemonScheduledJobs, readSchedules, type ScheduledJobsReader } from "./schedules-view.js";
import {
	containedSessionFile,
	type SessionLogTail,
	sessionEventsPage,
	sessionFileName,
	sessionRecordText,
} from "./session-log.js";
import { listSavedSessions, readSessionPage, sessionAfterOf, sessionsPageOf } from "./sessions-view.js";
import { readPanelPreferences, readSafety, readSettingsView, writePanelPreferences } from "./settings-view.js";
import { type ProviderSignIns, type RelaySignIn, readSetup, type SetupServices, setDefaultModel } from "./setup.js";
import type { PanelState } from "./state.js";
import { type SessionSummaries, subagentSessionFile, subagentTree } from "./subagents.js";
import type { TaskSuggestions } from "./suggestions.js";
import { attemptStates } from "./task-sessions.js";
import { taskUsageOf } from "./timeline.js";
import { computeUsage, usageQuery } from "./usage.js";
import { type WindowServices, windowModelOf, windowRoute } from "./window-routes.js";
import { decideWorkflowChange } from "./workflows-view.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DONE_WINDOW_MS = 7 * DAY_MS;

/** The notes not shown yet: the repository at `path` (the window's project), or every repository's (the Overview). */
async function learnedNotes(services: RouteServices, body: Body): Promise<PanelLearnedNotes> {
	if (!metaRouterEnabled(services.setup.env ?? process.env)) return { notes: [] };
	const path = optionalText(body.path);
	if (path === undefined) {
		return {
			notes: takeLearnedNotes({ agentDir: services.agentDir }).map((note) => ({
				project: note.projectKey,
				text: note.text,
			})),
		};
	}
	if (!isAbsolute(path)) throw new HttpError(400, "Give the repository as an absolute path.");
	const text = await takeLearnedNote({ cwd: path, agentDir: services.agentDir });
	return { notes: text ? [{ project: basename(path), text }] : [] };
}

export interface RouteServices {
	state: PanelState;
	setup: SetupServices;
	agentDir: string;
	audit: AuditLog;
	relaySignIn: RelaySignIn;
	providerSignIns: ProviderSignIns;
	repoJobs: RepoJobs;
	cliJobs: CliJobs;
	github: GitHubHistorySource;
	verifyJobs: VerifyJobs;
	fleet: FleetReader;
	remoteAgent: RemoteAgentControl;
	/** The F4 screen's first tasks (REPO-11). */
	suggestions: TaskSuggestions;
	/** What GitHub last said for Relay's self records, so one built while it is unreachable says when (D-77). */
	self: SelfMemory;
	/** The Report page's reports and the notes against their "Needs you" (DASH-08). */
	reports: PanelReports;
	/** The task sessions a page has opened, read on from where the last read stopped (DASH-11). */
	sessions: SessionLogTail;
	/** What each subagent's session file says, for an attempt's subagent tree (DASH-12). */
	subagents: SessionSummaries;
	/** Whether the person's token can push, for the contract's result (REPO-12); tests stand in for GitHub. */
	push?: PushPorts;
	/** Starts a queue run in the background; tests replace it. */
	startRun?: typeof startUnattendedRun;
	/** Reads the machine's scheduled jobs for the Schedules page (PRO-01); the agent daemons by default. */
	scheduledJobs?: ScheduledJobsReader;
	/** The Relay window's own services (D-82); absent while its switch is off, and so are its routes. */
	window?: WindowServices;
}

export type Body = Record<string, unknown>;

export async function route(services: RouteServices, method: string, url: URL, body: Body): Promise<unknown> {
	const { state, setup, audit } = services;
	const parts = url.pathname.split("/").filter(Boolean).slice(1).map(decodeURIComponent);
	const [area, ...rest] = parts;
	switch (area) {
		case "overview":
			if (method === "GET") return overview(services);
			break;
		case "indicators":
			if (method === "GET") {
				return computeIndicators({
					state,
					github: services.github,
					learningWrites: await learningWrites(state),
					// TEAM-15: the same policy switch the Learning page reads, so the tile and the page agree.
					learningAblation: (await readOrgPolicy(services.agentDir)).learningAblation === true,
				});
			}
			break;
		case "board":
			if (method === "GET") return board(state);
			break;
		case "learned-notes":
			// D-101 (amended 25 Oct 2026): the week's note, shown once wherever the person looks first, so it is a POST that
			// marks what it gives as shown. While the router is off, nothing is read.
			if (rest.length === 0 && method === "POST") return learnedNotes(services, body);
			break;
		case "window":
			if (services.window) return windowRoute(services, services.window, method, rest, body, url);
			break;
		case "self":
			// D-77: Relay's self record for the repository at `path`, read-only. It has no command; Home renders it.
			if (rest.length === 0 && method === "GET") {
				const path = text(url.searchParams.get("path"), "path");
				if (!isAbsolute(path)) throw new HttpError(400, "Give the repository as an absolute path.");
				return refusedAsync(() =>
					buildSelfRecord(path, {
						state,
						agentDir: services.agentDir,
						github: services.github,
						suggestions: services.suggestions,
						memory: services.self,
						...(services.window ? { window: { ...windowModelOf(setup) } } : {}),
					}),
				);
			}
			break;
		case "setup":
			if (rest.length === 0 && method === "GET") return readSetup(setup);
			if (rest[0] === "model" && method === "POST") {
				const model = refused(() => setDefaultModel(setup, text(body.model, "model")));
				await audit.append("model.default", model);
				return readSetup(setup);
			}
			break;
		case "relay":
			if (rest[0] === "sign-out" && method === "POST") {
				const result = await services.relaySignIn.signOut(setup.accountPath);
				await audit.append("relay.sign-out", undefined, { revoked: result.revoked });
				return result;
			}
			if (rest[0] === "sign-in") {
				if (method === "GET") return services.relaySignIn.current();
				if (method === "POST") return services.relaySignIn.start();
				if (method === "DELETE") return services.relaySignIn.cancel();
			}
			break;
		case "providers":
			if (rest.length === 2 && rest[1] === "sign-in" && method === "POST") {
				const view = refused(() => services.providerSignIns.start(rest[0] ?? ""));
				await audit.append("provider.sign-in", rest[0]);
				return view;
			}
			if (rest.length === 2 && rest[1] === "key" && method === "POST") {
				const view = refused(() => services.providerSignIns.saveKey(rest[0] ?? "", text(body.key, "key")));
				// Which provider, never the key: that lives in auth.json only.
				await audit.append("provider.key", rest[0]);
				return view;
			}
			break;
		case "sign-ins": {
			const id = rest[0] ?? "";
			if (rest.length === 1 && method === "GET") return services.providerSignIns.current(id) ?? notFound("sign-in");
			if (rest.length === 2 && rest[1] === "answer" && method === "POST") {
				return refused(() => services.providerSignIns.answer(id, text(body.value, "value", { allowEmpty: true })));
			}
			if (rest.length === 2 && rest[1] === "retest" && method === "POST") {
				return refused(() => services.providerSignIns.retest(id));
			}
			if (rest.length === 1 && method === "DELETE") {
				services.providerSignIns.cancel(id);
				return { ok: true };
			}
			break;
		}
		case "repos":
			if (rest.length === 0 && method === "GET") return repoRows(services);
			if (rest.length === 0 && method === "POST") {
				const job = refused(() => services.repoJobs.start(text(body.path, "path")));
				await audit.append("repo.add", job.path);
				return job;
			}
			if (rest[0] === "clone" && rest.length === 1 && method === "POST") {
				// REPO-04: a public GitHub repository, cloned by `relay init` into the agent directory's repos folder. What was
				// typed is read here first, so a refusal (another host, a local path, credentials, an option) answers at once
				// and starts nothing; the job gets only the owner and name read from it.
				const source = refused(() => readCloneSource(text(body.repo, "repo")));
				await mkdir(services.agentDir, { recursive: true });
				const job = refused(() => services.cliJobs.cloneRepository(source.fullName, services.agentDir));
				await audit.append("repo.clone", source.fullName);
				return {
					...job,
					repo: source.fullName,
					path: clonePathFor(reposHome(services.agentDir), source),
				} satisfies RepoCloneView;
			}
			if (rest[0] === "jobs" && rest.length === 2 && method === "GET") {
				return services.repoJobs.current(rest[1] ?? "") ?? notFound("job");
			}
			if (rest[0] === "jobs" && rest.length === 3 && rest[2] === "retry" && method === "POST") {
				// REPO-03: one setup command, edited, tried again on its own. It runs shell text typed into the page, so
				// RepoJobs.retry holds it to a line this setup showed that did not pass, under that line's own field, and
				// the audit keeps the command as run.
				const field = text(body.field, "field");
				const command = text(body.command, "command");
				const previous = optionalText(body.previous);
				const job = refused(() =>
					services.repoJobs.retry(rest[1] ?? "", { field, command, ...(previous ? { previous } : {}) }),
				);
				await audit.append("blueprint.retry", job.queueKey, { field, command, ...(previous ? { previous } : {}) });
				return job;
			}
			if (rest[0] === "jobs" && rest.length === 3 && rest[2] === "commit" && method === "POST") {
				// REPO-07: the answer to the one offer to commit the blueprint this setup wrote. Yes commits that file alone,
				// on the branch the offer named, and never pushes; either answer is kept so the offer is not made again.
				if (typeof body.commit !== "boolean") {
					throw new HttpError(400, "Say whether to commit it: commit, as true or false.");
				}
				const answer = body.commit;
				const job = await refusedAsync(() => services.repoJobs.answerCommit(rest[1] ?? "", answer));
				await audit.append("blueprint.commit", job.queueKey, {
					answer: answer ? "yes" : "no",
					...(job.commitAnswer?.commit ? { commit: job.commitAnswer.commit } : {}),
				});
				return job;
			}
			if (rest[0] === "verify" && rest.length === 2 && method === "GET") {
				return services.verifyJobs.current(rest[1] ?? "") ?? notFound("verification");
			}
			break;
		case "repo":
			return repoRoute(services, method, rest, body);
		case "jobs":
			if (rest.length === 1 && method === "GET") return services.cliJobs.current(rest[0] ?? "") ?? notFound("job");
			break;
		case "queues":
			return queueRoute(services, method, rest, body, url);
		case "runs":
			if (rest.length === 0 && method === "GET") return runsIndex(services, url.searchParams);
			break;
		case "reports":
			return reportsRoute(services, method, rest, body, url);
		case "sessions": {
			// DASH-09: the person's own sessions, read-only. There is no route here that writes, renames or deletes one.
			const folder = getSessionsDir(services.agentDir);
			if (rest.length === 0 && method === "GET") {
				return listSavedSessions(folder, sessionsPageOf(url.searchParams), await services.fleet.sessions());
			}
			if (rest.length === 1 && method === "GET") {
				return readSessionPage(folder, rest[0] ?? "", sessionAfterOf(url.searchParams));
			}
			break;
		}
		case "usage":
			// DASHBOARD §10: every plan sees it (D-64), since it only reads what this machine's runs already wrote.
			if (rest.length === 0 && method === "GET") {
				return computeUsage(state, usageQuery(url.searchParams), await readPriceSheet(services.agentDir));
			}
			break;
		case "prices":
			if (rest.length === 0 && method === "GET") return readPriceSheet(services.agentDir);
			break;
		case "fleet":
			if (rest.length === 0 && method === "GET") return services.fleet.fleet();
			if (rest[0] === "daemons" && (rest[1] === "restart" || rest[1] === "shutdown") && method === "POST") {
				const socketPath = text(body.socketPath, "socketPath");
				await refusedAsync(() => services.fleet.command(socketPath, rest[1] as "restart" | "shutdown"));
				await audit.append(`daemon.${rest[1]}`, socketPath);
				return { ok: true };
			}
			break;
		case "schedules":
			// PRO-01: this machine's schedules, prompts included, since they are its own; every plan sees them (D-64).
			if (rest.length === 0 && method === "GET") {
				return readSchedules({ state, jobs: services.scheduledJobs ?? daemonScheduledJobs() });
			}
			break;
		case "models":
			if (rest.length === 0 && method === "GET") return readModels(setup, await allTasks(state), services.agentDir);
			if (rest[0] === "tiers" && method === "POST") {
				const tiers = {
					...(optionalText(body.decider) ? { decider: optionalText(body.decider) } : {}),
					...(optionalText(body.strong) ? { strong: optionalText(body.strong) } : {}),
					...(optionalText(body.fast) ? { fast: optionalText(body.fast) } : {}),
				};
				await refusedAsync(() => setTiers(setup, tiers));
				await audit.append("models.tiers", undefined, tiers);
				return readModels(setup, await allTasks(state), services.agentDir);
			}
			break;
		case "router":
			// DASHBOARD §10's GET /api/router (PRO-04). Every plan reads it (D-64); on Free it says every tier is one model.
			if (rest.length === 0 && method === "GET")
				return readRouterView(setup, state, { agentDir: services.agentDir });
			break;
		case "policies":
			if (rest.length === 0 && method === "GET") return readPolicies(state, services.agentDir);
			if (rest[0] === "org" && method === "PUT") {
				const { before, saved } = await setOrganizationPolicy(services.agentDir, body);
				await audit.append("policy.org", undefined, { before: { ...before }, after: { ...saved } });
				return readPolicies(state, services.agentDir);
			}
			break;
		case "learning":
			return learningRoute(services, method, rest, body);
		case "experiments":
			if (method === "GET") return readExperiments((await readPanelPreferences(services.agentDir)).benchDir);
			break;
		case "safety":
			if (method === "GET") return readSafety(setup, state, services.agentDir, services.github);
			break;
		case "settings":
			if (rest.length === 0 && method === "GET") return readSettingsView(setup, state, services.agentDir);
			if (rest[0] === "bench" && method === "PUT") {
				const benchDir = optionalText(body.benchDir);
				if (benchDir && !benchDir.startsWith("/")) {
					throw new HttpError(400, "Give the benchmark folder as an absolute path.");
				}
				await writePanelPreferences(services.agentDir, benchDir ? { benchDir } : {});
				await audit.append("settings.bench", benchDir ?? "(cleared)");
				return readSettingsView(setup, state, services.agentDir);
			}
			if (rest[0] === "remote" && method === "PUT") {
				const change = {
					...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
					...(typeof body.control === "boolean" ? { control: body.control } : {}),
				};
				if (Object.keys(change).length === 0) {
					throw new HttpError(400, "Say what to change: enabled, control, or both, as true or false.");
				}
				const { before, after } = await refusedAsync(() =>
					changeRemote({
						agentDir: services.agentDir,
						change,
						agent: services.remoteAgent,
						...(setup.accountPath ? { accountPath: setup.accountPath } : {}),
					}),
				);
				await audit.append("settings.remote", undefined, {
					before: { enabled: before.enabled, control: before.control },
					after: { enabled: after.enabled, control: after.control },
				});
				return readSettingsView(setup, state, services.agentDir);
			}
			break;
		case "brakes":
			return brakes(services, method, rest[0], body);
		case "audit":
			if (rest.length === 0 && method === "GET") {
				const limit = Number.parseInt(url.searchParams.get("limit") ?? "300", 10);
				return audit.read(Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 5000) : 300);
			}
			break;
	}
	throw new HttpError(404, "Not found.");
}

async function overview(services: RouteServices): Promise<PanelOverview> {
	const view = await services.state.overview();
	const org = await readOrgPolicy(services.agentDir);
	return {
		...view,
		ceilings: {
			...(org.maxUsdPerDay === undefined ? {} : { dayUsd: org.maxUsdPerDay }),
			...(org.maxUsdPerMonth === undefined ? {} : { monthUsd: org.maxUsdPerMonth }),
		},
	};
}

/** Every task on the machine, for the Queue board: waiting, running, parked, and done in the last seven days. */
async function board(state: PanelState): Promise<PanelBoard> {
	const now = Date.now();
	const repos: PanelBoard["repos"] = [];
	const tasks: PanelBoard["tasks"] = [];
	for (const queue of await state.queues()) {
		repos.push({
			key: queue.key,
			name: queue.name,
			paused: queue.paused !== undefined,
			running: queue.run !== undefined,
			quarantined: queue.quarantined !== undefined,
			...(queue.github ? { github: queue.github } : {}),
			...(queue.startsAttached ? { startsAttached: true } : {}),
		});
		const detail = await state.queueDetail(queue.key);
		for (const task of detail?.tasks ?? []) {
			if (task.status === "removed") continue;
			if (task.status === "verified" && now - (task.finishedAt ?? 0) > DONE_WINDOW_MS) continue;
			tasks.push({ queueKey: queue.key, queueName: queue.name, task });
		}
	}
	return { repos, tasks };
}

async function allTasks(state: PanelState): Promise<Task[]> {
	const tasks: Task[] = [];
	for (const key of await state.queueKeys()) {
		tasks.push(...((await state.readQueueFile(key))?.tasks ?? []));
	}
	return tasks;
}

/**
 * Every run, narrowed by the filters the query names (repo, state, model, window, from, to, bound) by the rule the Runs
 * page uses. The repositories and models offered as filters come from every run, so a filter never hides its own options.
 */
async function runsIndex(services: RouteServices, params: URLSearchParams): Promise<PanelRunsIndex> {
	const all = await services.state.allRuns();
	const filters = runFiltersOf(params);
	const now = Date.now();
	const runs = all.filter((run) => runMatches(run, filters, now));
	const sessions = await services.fleet.sessions();
	// DASH-09: a row per task session only when the page asks for that view, since it is one row per attempt.
	const taskSessions =
		runsViewOf(params) === "sessions"
			? (await services.state.taskSessions(runs, { justListed: true })).filter((session) =>
					sessionMatches(session, filters),
				)
			: undefined;
	return {
		runs,
		repos: [...new Map(all.map((run) => [run.queueKey, run.queueName]))].map(([key, name]) => ({ key, name })),
		models: [...new Set(all.flatMap((run) => [...run.models, ...run.spentOn]))].sort(),
		sessions: sessions.sessions,
		...(sessions.note ? { sessionsNote: sessions.note } : {}),
		...(taskSessions ? { taskSessions } : {}),
	};
}

/**
 * DASH-08: `GET reports` lists every report (DASHBOARD §10's `repo` and `since`, and `kind` and `window` as the page
 * filters), `GET reports/<kind>/<owner>/<name>/<id>` renders one, and `POST …/needs-you/<key>/done` ticks one of its
 * items, or unticks it with `{"done": false}`. A tick is a note beside the run; the audit keeps its item's key and
 * whether it is done, never the item's words or the note's.
 */
async function reportsRoute(
	services: RouteServices,
	method: string,
	rest: string[],
	body: Body,
	url: URL,
): Promise<unknown> {
	const { reports, audit } = services;
	if (rest.length === 0 && method === "GET") {
		const filters = reportFiltersOf(url.searchParams);
		if (filters.kind && filters.kind !== "run" && filters.kind !== "task") {
			throw new HttpError(400, "kind is run or task.");
		}
		if (filters.since && utcDayStart(filters.since) === undefined) {
			throw new HttpError(400, "since is a UTC day, as YYYY-MM-DD.");
		}
		return reports.list(filters);
	}
	const [kind = "", owner, name, id = "", section, item = "", action] = rest;
	const key = `${owner}/${name}`;
	if (rest.length === 4 && method === "GET") return reports.read(kind, key, id);
	if (rest.length === 7 && section === "needs-you" && action === "done" && method === "POST") {
		const done = body.done ?? true;
		if (typeof done !== "boolean") throw new HttpError(400, "done is true or false.");
		if (body.text !== undefined && typeof body.text !== "string") throw new HttpError(400, "text is text.");
		const note = optionalText(body.text);
		const { mark, runId }: { mark: PanelNeedsMark; runId: string } = await reports.mark(kind, key, id, item, {
			done,
			...(note ? { text: note } : {}),
		});
		await audit.append("report.needs-you", `${key} ${runId}`, {
			item,
			done,
			...(kind === "task" ? { task: id } : {}),
		});
		return mark;
	}
	throw new HttpError(404, "Not found.");
}

async function repoRoute(services: RouteServices, method: string, rest: string[], body: Body): Promise<unknown> {
	const [owner, name, section, action] = rest;
	const key = `${owner}/${name}`;
	const dir = services.state.queueDir(key);
	const file = await services.state.readQueueFile(key);
	if (!dir || !file) throw new HttpError(404, "No such repository on this machine.");
	if (section === undefined && method === "GET") {
		return (await repoDetail(services, key)) ?? notFound("repository");
	}
	if (section === "blueprint" && method === "PUT") {
		const content = text(body.text, "text");
		await refusedAsync(() => writeBlueprintText(file.repo.path, content));
		await services.audit.append("blueprint.write", key, { bytes: content.length });
		return (await repoDetail(services, key)) ?? notFound("repository");
	}
	if (section === "verify" && method === "POST") {
		const job = refused(() =>
			services.verifyJobs.start({ key, repoPath: file.repo.path, baseBranch: file.baseBranch, queueDir: dir }),
		);
		await services.audit.append("blueprint.verify", key);
		return job;
	}
	if (section === "worktrees" && action === "prune" && method === "POST") {
		await refusedAsync(() => pruneWorktrees(file.repo.path));
		await services.audit.append("worktrees.prune", key);
		return (await repoDetail(services, key)) ?? notFound("repository");
	}
	throw new HttpError(404, "Not found.");
}

async function queueRoute(
	services: RouteServices,
	method: string,
	rest: string[],
	body: Body,
	url: URL,
): Promise<unknown> {
	const { state, audit } = services;
	if (rest.length === 0 && method === "GET") {
		return state.queues();
	}
	const [owner, name, section, id, action] = rest;
	const key = `${owner}/${name}`;
	const scope = await openQueueScope(state, services.agentDir, key);
	const { dir, file } = scope;
	if (section === undefined && method === "GET") {
		return (await state.queueDetail(key)) ?? notFound("queue");
	}
	switch (section) {
		case "tasks": {
			if (id === undefined && method === "POST") {
				const issue = issueNumber(body.text);
				if (issue !== undefined) return importIssue(services, scope, issue, body);
				// D-84: the window's plan adds a new project's tasks after its set-up task, as `queue add --after` does.
				const after = typeof body.after === "string" && body.after ? { dependsOn: body.after } : {};
				const { task, budgets } = await addQueueTask(scope, body, after);
				await audit.append("task.add", `${key} ${task.id}`, { title: task.title, ...budgets });
				return task;
			}
			if (!id) break;
			return taskRoute(services, scope, method, id, action, body);
		}
		case "suggestions": {
			// REPO-11: three things Relay could do first here. Choosing one only adds it to the queue; nothing starts.
			if (id !== undefined) break;
			if (method === "GET") return services.suggestions.view(scope);
			if (method === "POST") {
				const suggestion = await services.suggestions.find(scope, text(body.id, "id"));
				if (!suggestion) {
					throw new HttpError(
						409,
						"That suggestion is no longer offered. Reload the suggestions and choose again.",
					);
				}
				const { task, created } = await addSuggestedQueueTask(scope, suggestion.task);
				if (created) {
					await audit.append("task.add", `${key} ${task.id}`, { title: task.title, suggestion: suggestion.kind });
				}
				return task;
			}
			break;
		}
		case "contract":
			// REPO-12: what the queue's first task is held to and what comes back, before a run starts it.
			if (id === undefined && method === "GET") {
				return readContract({
					scope,
					...(url.searchParams.get("task") ? { taskId: url.searchParams.get("task") ?? "" } : {}),
					...(services.push ? { push: services.push } : {}),
				});
			}
			break;
		case "control":
			if (method === "GET") return controlView(services, key, dir);
			break;
		case "plan":
			if (method === "POST") {
				const job = await refusedAsync(() => services.cliJobs.plan(file.repo.path, text(body.text, "text")));
				await audit.append("queue.plan", key);
				return job;
			}
			break;
		case "import":
			if (method === "POST") {
				if (!file.repo.github)
					throw new HttpError(400, "This repository has no GitHub origin, so there are no issues to import.");
				const label = text(body.label, "label");
				const job = refused(() => services.cliJobs.importLabel(file.repo.path, label));
				await audit.append("queue.import", key, { label });
				return job;
			}
			break;
		case "pause":
			if (method === "POST") {
				// DASH-10: the queue page's Drain. The attempts a run is working finish; only the run page's Pause stops
				// them at the end of their turn.
				const paused = await drainQueue(
					scope,
					typeof body.reason === "string" ? body.reason : "paused from the panel",
				);
				await audit.append("queue.pause", key, { ...(paused.reason ? { reason: paused.reason } : {}) });
				return paused;
			}
			break;
		case "resume":
			if (method === "POST") {
				const { resumed, commands } = await resumeQueue(scope);
				const carriedOn = commands.map((command) => command.taskId);
				await audit.append("queue.resume", key, carriedOn.length > 0 ? { carriedOn } : undefined);
				return { resumed, ...(carriedOn.length > 0 ? { carriedOn } : {}) };
			}
			break;
		case "stop":
			if (method === "POST") {
				const pid = await stopQueue(scope);
				await audit.append("queue.stop", key, { ...(pid ? { pid } : {}) });
				return { pid: pid ?? null };
			}
			break;
		case "quarantine":
			if (method === "POST") return quarantine(services, key, dir, optionalText(body.reason));
			if (method === "DELETE") {
				const lifted = await unquarantineQueue(scope);
				await audit.append("queue.unquarantine", key);
				return { lifted };
			}
			break;
		case "policy":
			if (method === "PUT") {
				const { before, saved } = await setQueuePolicy(scope, body);
				await audit.append("policy.repo", key, { before: { ...before }, after: { ...saved } });
				return { policy: saved ?? {} };
			}
			break;
		case "prune":
			if (method === "POST") {
				const days = optionalNumber(body.days, "days") ?? (await readOrgPolicy(services.agentDir)).retentionDays;
				if (days === undefined) {
					throw new HttpError(400, "Set a retention period in Budgets and policies, or give the days to keep.");
				}
				const dryRun = body.dryRun === true;
				const result = await refusedAsync(() => pruneQueueHistory(dir, { olderThanMs: days * DAY_MS, dryRun }));
				if (!dryRun) await audit.append("queue.prune", key, { days, ...result });
				return result;
			}
			break;
		case "run":
			if (method === "POST") {
				const hours = optionalNumber(body.hours, "hours");
				const spendCapUsd = optionalNumber(body.spendCap, "spendCap");
				// On Free the run is attached to this panel, and stops when it closes (D-64). `attached: true` is the page
				// saying it told the person so, and they confirmed.
				const started: PanelRunStart = await runQueue(
					scope,
					{
						...(hours === undefined ? {} : { hours }),
						...(spendCapUsd === undefined ? {} : { spendCapUsd }),
						...(body.attached === true ? { confirmedAttached: true } : {}),
					},
					"panel",
					{ attached: state.attachedRuns, ...(services.startRun ? { start: services.startRun } : {}) },
				);
				await audit.append("queue.run", key, {
					...(hours ? { hours } : {}),
					...(spendCapUsd ? { spendCapUsd } : {}),
					...(started.pid ? { pid: started.pid } : {}),
					...(started.attached ? { attached: true } : {}),
				});
				return started;
			}
			break;
		case "runs":
			if (!id) break;
			// DASH-10: the run header's controls.
			if (action && method === "POST") return runControl(services, scope, id, action, body);
			if (method !== "GET") break;
			if (action === undefined) {
				const from = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
				return (await state.runDetail(key, id, Number.isFinite(from) ? from : 0)) ?? notFound("run");
			}
			if (rest.length === 5 && (action === "events" || action === "tasks")) {
				// DASH-05: pages of the records the panel already holds for the run, and each task's use of it.
				const query = action === "events" ? eventsQueryOf(url.searchParams) : undefined;
				const log = await state.runLog(key, id);
				if (!log || log.events.length === 0) return notFound("run");
				return query ? eventsPage(log, query) : ({ tasks: taskUsageOf(log.events) } satisfies PanelRunTasks);
			}
			if (action === "sessions" && (rest.length === 7 || rest.length === 8)) {
				// DASH-11: an attempt's session files, a page of one's lines, and the rest of a line cut to fit.
				return attemptSessionRoute(services, key, dir, file, id, rest.slice(5), url.searchParams);
			}
			if (action === "artifacts" && (rest.length === 6 || (rest.length === 7 && rest[6] === "view"))) {
				// DASH-12: a file a check kept, by its digest: the viewer's JSON, the file, or its download.
				return artifactRoute(services, key, dir, id, rest[5] ?? "", rest.length === 7, url.searchParams);
			}
			if (action === "commits" || action === "diff") {
				// DASH-09: the run's task branches and their commits, and one commit's diff.
				return runChanges(services, key, file, id, action, url.searchParams);
			}
			break;
	}
	throw new HttpError(404, "Not found.");
}

/**
 * DASH-09: a run's task branches with their commits, or one commit's diff (`diff?commit=<sha>`). The branches are the
 * ones the run's own log names, so a commit none of them reaches is refused. The sha is checked before git sees it.
 */
async function runChanges(
	services: RouteServices,
	key: string,
	file: QueueFile,
	runId: string,
	action: "commits" | "diff",
	params: URLSearchParams,
): Promise<unknown> {
	const sha = action === "diff" ? commitParam(params.get("commit")) : undefined;
	const log = await services.state.runLog(key, runId);
	if (!log || log.events.length === 0) notFound("run");
	const branches = runTaskBranches(log.events, file);
	if (sha !== undefined) return commitDiff(file.repo.path, branches, sha);
	return runCommits(file.repo.path, branches, new Map(file.tasks.map((task) => [task.id, task.title])));
}

/**
 * ── A RUN'S ARTIFACTS BY DIGEST (DASHBOARD §10, DASH-12) ──
 *
 * `GET queues/<key>/runs/<id>/artifacts/<digest>` is the file a check kept (a text as text/plain, cut to fit; anything
 * else, or `?download=1`, as a download), and `…/view` what the page's viewer shows of it. Only a digest the run's own
 * log names, at the path its record gives, inside the run's folder, and only while its bytes still match
 * (`artifacts.ts`).
 */
async function artifactRoute(
	services: RouteServices,
	key: string,
	dir: string,
	runId: string,
	digest: string,
	view: boolean,
	params: URLSearchParams,
): Promise<RawAnswer | PanelArtifactView> {
	const log = await services.state.runLog(key, runId);
	if (!log || log.events.length === 0) notFound("run");
	const file = await readArtifact(join(dir, "runs", runId), log.events, digest);
	return view ? artifactView(file) : artifactAnswer(file, params.get("download") === "1");
}

/**
 * ── AN ATTEMPT'S SESSION (DASHBOARD §4 Runs and §7, DASH-11) ──
 *
 * `GET queues/<key>/runs/<id>/sessions/<task>/<attempt>` lists the session files the attempt wrote; `…/events?file=`
 * pages one file's lines as the run timeline pages its records; `…/record?file=&at=&part=` is the rest of one line.
 * The files are the ones the run's own log names for that attempt, or, in a log older than that link, the task's
 * latest session in the queue file. The page names a file by its place in that list, never by its path, and every
 * file is checked to be inside this queue's sessions folder, or the configured one, before it is opened.
 *
 * DASH-12: `…/tree?file=` is that file's subagent tree, and `events` and `record` take `agent=sub-…/sub-…` to read a
 * subagent's own session instead: found below the file, and held to its parent's folder at every step
 * (`subagents.ts`).
 */
async function attemptSessionRoute(
	services: RouteServices,
	key: string,
	dir: string,
	file: QueueFile,
	runId: string,
	[taskId = "", attemptText = "", sub]: string[],
	params: URLSearchParams,
): Promise<PanelAttemptSession | PanelSessionEvents | PanelSessionText | PanelSubagentTree> {
	const { state } = services;
	const attempt = /^\d{1,6}$/u.test(attemptText) ? Number(attemptText) : 0;
	const log = await state.runLog(key, runId);
	if (!log || log.events.length === 0) notFound("run");
	const sessions = state.attemptsFor(key, runId, log);
	const position = sessions.findIndex((session) => session.taskId === taskId && session.attempt === attempt);
	const session = sessions[position];
	if (!session) throw new HttpError(404, "This run has no such attempt.");
	const task = file.tasks.find((candidate) => candidate.id === taskId);
	const linked = session.sessionFiles;
	const paths = linked.length > 0 ? linked : task?.sessionFile ? [task.sessionFile] : [];
	const folders = [join(dir, "sessions"), getSessionsDir(services.agentDir)];
	const running = async () =>
		attemptStates(sessions, (await state.runStatus(key, runId))?.state === "running")[position] ?? "stopped";
	if (sub === undefined) {
		const files = await Promise.all(
			paths.map(async (path, n): Promise<PanelAttemptSessionFile> => {
				try {
					const real = await containedSessionFile(path, folders);
					return { n, name: sessionFileName(path), bytes: (await stat(real)).size, readable: true };
				} catch (error) {
					return { n, name: sessionFileName(path), readable: false, note: errorText(error) };
				}
			}),
		);
		return {
			queueKey: key,
			queueName: file.repo.github ?? basename(file.repo.path),
			runId,
			taskId,
			...(task ? { title: task.title } : {}),
			attempt,
			...(session.branch ? { branch: session.branch } : {}),
			...(session.model ? { model: session.model } : {}),
			state: await running(),
			...(session.outcome ? { outcome: session.outcome } : {}),
			...(session.turns === undefined ? {} : { turns: session.turns }),
			...(session.costUsd === undefined ? {} : { costUsd: session.costUsd }),
			files,
			source: linked.length > 0 ? "log" : paths.length > 0 ? "task" : "none",
		};
	}
	const fileText = params.get("file");
	const n = fileText === null ? paths.length - 1 : /^\d{1,3}$/u.test(fileText) ? Number(fileText) : -1;
	const path = paths[n];
	if (path === undefined) throw new HttpError(404, "This attempt has no such session file.");
	const contained = await containedSessionFile(path, folders);
	if (sub === "tree") return subagentTree(contained, services.subagents);
	const agent = params.get("agent");
	const real = agent === null || agent === "" ? contained : await subagentSessionFile(contained, agent);
	if (sub === "events") {
		const query = eventsQueryOf(params);
		const page = sessionEventsPage(await services.sessions.read(real), query, attempt);
		// Followed while the attempt works and this is the file it writes now.
		return { ...page, live: n === paths.length - 1 && linked.length > 0 && (await running()) === "running" };
	}
	if (sub === "record") {
		const at = params.get("at") ?? "";
		const part = params.get("part") ?? "0";
		if (!/^\d{1,15}$/u.test(at) || !/^\d{1,4}$/u.test(part)) {
			throw new HttpError(400, "at is the byte a record starts at, and part which of its lines.");
		}
		return sessionRecordText(real, Number(at), Number(part));
	}
	throw new HttpError(404, "Not found.");
}

/** Why a session file cannot be opened, in the panel's words: a system error's message would name its path. */
function errorText(error: unknown): string {
	return error instanceof HttpError ? error.message : "The session file could not be read.";
}

/**
 * ── A RUN'S HEADER CONTROLS (DASHBOARD §7 and §10, DASH-10) ──
 *
 * `POST queues/<key>/runs/<id>/pause | resume | message | stop`. Each is the queue's own control, held to the run the
 * page shows, so none can do what the queue page or `relay queue` cannot:
 * - pause is pause now (`pauseQueueNow`): it pauses the queue, and each attempt the run is working stops at the end of
 *   its turn and resumes on the next run (D-64: a pause on the control channel). The queue page's Drain lets them
 *   finish instead. Only a live run can be paused;
 * - resume lifts the queue's pause, however it was paused, and an attempt still finishing the turn it was asked to
 *   pause at goes on. It says whether a run is working the queue, so the page can offer to start one;
 * - message is the drawer's message to one of the run's attempts, sent through the control channel;
 * - stop is the queue's stop: the run ends and its attempts go back to the queue.
 */
async function runControl(
	services: RouteServices,
	scope: QueueScope,
	runId: string,
	action: string,
	body: Body,
): Promise<unknown> {
	const { state, audit } = services;
	const status = await state.runStatus(scope.key, runId);
	if (!status) return notFound("run");
	const { controls } = status;
	const live = status.state === "running";
	const target = `${scope.key} ${runId}`;
	const ended = "This run is not working now. Use the queue page for its queue.";
	switch (action) {
		case "pause": {
			if (!live) throw new HttpError(409, ended);
			const { paused, commands } = await pauseQueueNow(
				scope.store,
				optionalText(body.reason) ?? "paused from the panel",
			);
			const pausing = commands.map((command) => command.taskId);
			await audit.append("run.pause", target, {
				...(paused.reason ? { reason: paused.reason } : {}),
				...(pausing.length > 0 ? { pausing } : {}),
			});
			const answer: PanelRunPause = { paused: { ...paused }, pausing };
			return answer;
		}
		case "resume": {
			const { resumed, commands } = await resumeQueue(scope);
			const carriedOn = commands.map((command) => command.taskId);
			await audit.append("run.resume", target, {
				resumed,
				...(carriedOn.length > 0 ? { carriedOn } : {}),
			});
			const after = await state.runStatus(scope.key, runId);
			const answer: PanelRunResume = {
				resumed,
				carriedOn,
				idle: after?.controls.idle ?? controls.idle,
				queued: after?.controls.queued ?? controls.queued,
			};
			return answer;
		}
		case "message": {
			if (!live) throw new HttpError(409, ended);
			const named = optionalText(body.taskId);
			const only = controls.working.length === 1 ? controls.working[0]?.taskId : undefined;
			const taskId = named ?? only;
			if (!taskId) throw new HttpError(400, "Say which of the run's tasks the message is for: taskId.");
			const attempt = controls.working.find((each) => each.taskId === taskId);
			if (!attempt) {
				throw new HttpError(409, `This run is not working ${taskId}, so the message would not reach it.`);
			}
			// The session stops at the end of this turn, and a message read then would be held for a session this run may
			// never start.
			if (attempt.pausing) throw pausingRefusal(taskId);
			const command = await messageQueueTask(scope, taskId, body);
			await audit.append("run.message", `${scope.key} ${taskId}`, {
				run: runId,
				command: command.id,
				chars: command.action === "message" ? command.text.length : 0,
			});
			return { command };
		}
		case "stop": {
			if (!live) throw new HttpError(409, ended);
			const pid = await stopQueue(scope);
			await audit.append("run.stop", target, { ...(pid ? { pid } : {}) });
			return { pid: pid ?? null };
		}
	}
	throw new HttpError(404, "Not found.");
}

/** `#123` on its own, as `relay queue add` reads it: an issue to import, not a task's text. */
function issueNumber(value: unknown): number | undefined {
	const digits = typeof value === "string" ? value.trim().match(/^#(\d+)$/u)?.[1] : undefined;
	return digits === undefined ? undefined : Number(digits);
}

/**
 * D-28: an issue becomes a task with its title, body and link. The panel gets there by running
 * `relay queue add '#123'`, so the import, and the plan's gate in front of it, are the terminal's own.
 */
async function importIssue(services: RouteServices, scope: QueueScope, issue: number, body: Body): Promise<CliJobView> {
	const { repo } = scope.file;
	if (!repo.github) {
		throw new HttpError(
			400,
			"This repository has no GitHub origin, so issues cannot be imported. Add the task as text instead.",
		);
	}
	const priority = priorityOf(body.priority);
	const turns = optionalInteger(body.turns, "turns");
	const usd = optionalNumber(body.usd, "usd");
	const job = refused(() =>
		services.cliJobs.importIssue(repo.path, issue, {
			...(priority ? { priority } : {}),
			...(turns === undefined ? {} : { turns }),
			...(usd === undefined ? {} : { usd }),
		}),
	);
	await services.audit.append("queue.import", scope.key, { issue });
	return job;
}

async function taskRoute(
	services: RouteServices,
	scope: QueueScope,
	method: string,
	id: string,
	action: string | undefined,
	body: Body,
): Promise<unknown> {
	const { audit } = services;
	const { key, store } = scope;
	const target = `${key} ${id}`;
	if (action === undefined && method === "DELETE") {
		const task = await refusedAsync(() => store.removeTask(id));
		await audit.append("task.remove", target);
		return task;
	}
	if (method === "GET" && action === "diff") {
		const task = await findQueueTask(scope, id);
		const queue = await store.read();
		return taskDiff(queue.repo.path, branchBaseOf(queue, task), task);
	}
	if (method === "GET" && action === "checkpoint") {
		return { checkpoint: taskCheckpoint(await findQueueTask(scope, id)) ?? null };
	}
	if (method !== "POST") throw new HttpError(404, "Not found.");
	switch (action) {
		case "retry": {
			const { task, budgets, note } = await retryQueueTask(scope, id, body);
			await audit.append("task.retry", target, { ...(note ? { note } : {}), ...budgets });
			return task;
		}
		case "priority": {
			const { task, priority } = await setQueueTaskPriority(scope, id, body);
			await audit.append("task.priority", target, { priority });
			return task;
		}
		case "move": {
			const { task, to } = await moveQueueTask(scope, id, body);
			await audit.append("task.move", target, { ...to });
			return task;
		}
		case "brief": {
			// REPO-12: the contract's Edit, before the task first runs. The audit keeps its length, not its words.
			const task = await refusedAsync(() => store.setBrief(id, text(body.brief, "brief")));
			await audit.append("task.brief", target, { chars: task.brief.length });
			return task;
		}
		case "budget": {
			const { task, before, command } = await budgetQueueTask(scope, id, body);
			await audit.append("task.budget", target, {
				before: { ...before.budgets },
				after: { ...task.budgets },
				...(command ? { command: command.id } : {}),
			});
			return { task, ...(command ? { command } : {}) };
		}
		case "split": {
			const tasks = await splitQueueTask(scope, id, body);
			await audit.append("task.split", target, { into: tasks.map((task) => task.id) });
			return { tasks };
		}
		case "cancel": {
			const result = await cancelQueueTask(scope, id, body);
			const note = result.note ? { note: result.note } : {};
			if ("command" in result) {
				await audit.append("task.cancel", target, { live: true, command: result.command.id, ...note });
				return { command: result.command };
			}
			await audit.append("task.cancel", target, note);
			return { task: result.task };
		}
		case "message": {
			const command = await messageQueueTask(scope, id, body);
			await audit.append("task.message", target, {
				command: command.id,
				chars: command.action === "message" ? command.text.length : 0,
			});
			return { command };
		}
	}
	throw new HttpError(404, "Not found.");
}

/** Every command sent to the queue, newest first, with when a run said it applied it. Its stream sends the same. */
export async function controlView(
	services: Pick<RouteServices, "state">,
	key: string,
	dir: string,
): Promise<{ commands: ControlCommandView[] }> {
	const commands = await readControl(dir);
	const applied = new Map<string, number>();
	const recent = (await services.state.runs(key)).slice(0, 5);
	for (const run of recent) {
		for (const event of await services.state.runEvents(key, run.id)) {
			if (event.type === "control.applied" && typeof event.commandId === "string") {
				applied.set(event.commandId, Date.parse(event.ts));
			}
		}
	}
	return {
		commands: commands
			// T10's stop of one agent is the terminal's; the panel lists what it can send itself.
			.filter((command): command is Exclude<typeof command, { action: "stop-arm" }> => command.action !== "stop-arm")
			.map((command) => {
				const appliedAt = applied.get(command.id);
				return {
					id: command.id,
					at: command.at,
					action: command.action,
					taskId: command.taskId,
					...(command.action === "message" ? { text: command.text } : {}),
					...(command.action === "budget"
						? {
								...(command.turns === undefined ? {} : { turns: command.turns }),
								...(command.usd === undefined ? {} : { usd: command.usd }),
							}
						: {}),
					...(command.action === "cancel" && command.note ? { note: command.note } : {}),
					...(command.action === "pause" && command.reason ? { reason: command.reason } : {}),
					...(appliedAt !== undefined && Number.isFinite(appliedAt) ? { appliedAt } : {}),
				};
			})
			.reverse()
			.slice(0, 100),
	};
}

async function quarantine(
	services: RouteServices,
	key: string,
	dir: string,
	reason: string | undefined,
): Promise<unknown> {
	const { quarantined, stopped } = await quarantineQueue(dir, reason);
	await services.audit.append("brake.quarantine", key, {
		...(reason ? { reason } : {}),
		...(stopped ? { stopped } : {}),
	});
	return { quarantined, stopped: stopped ?? null };
}

async function learningRoute(services: RouteServices, method: string, rest: string[], body: Body): Promise<unknown> {
	const { state, setup, agentDir, audit } = services;
	const view = () => readLearningView(state, setup.settingsManager, agentDir);
	if (rest.length === 0 && method === "GET") return view();
	if (method !== "POST") throw new HttpError(404, "Not found.");
	switch (rest[0]) {
		case "snapshot": {
			const snapshot = await snapshotLearning(agentDir, optionalText(body.label));
			await audit.append("learning.snapshot", snapshot.id, { entries: snapshot.entries });
			return view();
		}
		case "restore": {
			const id = text(body.id, "id");
			const result = await refusedAsync(() => restoreLearningSnapshot(id, agentDir));
			await audit.append("learning.restore", id, { backup: result.backup.id });
			return view();
		}
		case "forget": {
			const kind = text(body.kind, "kind");
			const id = text(body.id, "id");
			if (kind !== "prompt" && kind !== "memory" && kind !== "skill" && kind !== "subagent") {
				throw new HttpError(400, "kind is prompt, memory, skill or subagent.");
			}
			const backup = await snapshotLearning(agentDir, `before forgetting ${kind} ${id}`);
			await refusedAsync(() => forgetLearningEntry(kind, id, agentDir));
			await audit.append("learning.forget", `${kind} ${id}`, { backup: backup.id });
			return view();
		}
		case "pause":
		case "resume": {
			await setLearningEnabled(setup.settingsManager, rest[0] === "resume");
			await audit.append(`learning.${rest[0]}`);
			return view();
		}
		// D-90: Keep and Forget on one line of "What Relay learned".
		case "keep":
		case "forget-lesson": {
			const id = text(body.id, "id");
			const harnessDir = getGlobalHarnessStateDir(agentDir);
			const lesson = await refusedAsync(async () =>
				rest[0] === "keep" ? keepProposal(harnessDir, id) : forgetProposal(harnessDir, id),
			);
			await audit.append(`learning.${rest[0]}`, id, { key: lesson.key, status: lesson.status });
			return view();
		}
		// D-96: Keep and Forget on "What Relay knows about you", and Forget everything. The audit log names ids, never words.
		case "client-keep":
		case "client-forget":
		case "client-forget-all": {
			if (!clientModelEnabled()) throw new HttpError(404, "Not found.");
			if (rest[0] === "client-forget-all") {
				forgetEverything(agentDir);
				await audit.append("client.forget-all");
				return view();
			}
			const id = text(body.id, "id");
			await refusedAsync(async () => {
				const model = readClientModel(agentDir);
				if (rest[0] === "client-keep") keepClientFact(model, id, Date.now());
				else forgetClientFact(model, id, readAboutYouQuietly(agentDir));
				writeClientModel(agentDir, model);
			});
			await audit.append(rest[0] === "client-keep" ? "client.keep" : "client.forget", id);
			return view();
		}
		// D-97: Keep and Forget on one line of a change Relay proposes to a saved workflow. Only while they are switched on.
		case "keep-workflow":
		case "forget-workflow": {
			if (!workflowsEnabled()) throw new HttpError(404, "Not found.");
			const key = text(body.queue, "queue");
			const id = text(body.id, "id");
			const dir = state.queueDir(key);
			const file = dir ? await state.readQueueFile(key) : undefined;
			if (!dir || !file?.repo?.path) throw new HttpError(404, "No such queue.");
			const decided = await refusedAsync(async () =>
				decideWorkflowChange(agentDir, dir, file, id, rest[0] === "keep-workflow"),
			);
			await audit.append(`learning.${rest[0]}`, id, { queue: key, workflow: decided.workflow, kind: decided.kind });
			return view();
		}
		// D-94: "Share what Relay learned". Only while teaching is switched on; the person's own yes, a send, a delete.
		case "share":
		case "share-now":
		case "share-delete": {
			if (!teachingEnabled()) throw new HttpError(404, "Not found.");
			if (rest[0] === "share") {
				if (typeof body.on !== "boolean") throw new HttpError(400, "on is true or false.");
				setSharing(agentDir, body.on);
				await audit.append("learning.share", body.on ? "on" : "off");
			} else if (rest[0] === "share-now") {
				const result = await shareLessons(agentDir, { repos: await queueRepos(state) });
				await audit.append("learning.share-now", undefined, { sent: result.sent, refused: result.refused });
			} else {
				const result = await deleteSharedLessons(agentDir);
				await audit.append("learning.share-delete", undefined, { deleted: result.deleted });
			}
			return view();
		}
	}
	throw new HttpError(404, "Not found.");
}

async function brakes(
	services: RouteServices,
	method: string,
	which: string | undefined,
	body: Body,
): Promise<unknown> {
	const { state, audit } = services;
	if (method !== "POST") throw new HttpError(404, "Not found.");
	const keys = await state.queueKeys();
	switch (which) {
		case "pause-all": {
			// A drain on every queue: running attempts finish (DASH-10).
			const paused = await pauseAllQueues(state, "paused from the panel: pause all");
			await audit.append("brake.pause-all", undefined, { queues: paused.length });
			return { paused: paused.length };
		}
		case "stop-all": {
			const { keys: paused, stopped } = await stopAllQueues(state, "paused from the panel: stop all");
			await audit.append("brake.stop-all", undefined, { queues: paused.length, stopped });
			return { paused: paused.length, stopped };
		}
		case "quarantine": {
			const key = text(body.key, "key");
			const dir = state.queueDir(key);
			if (!dir || !(await state.readQueueFile(key))) throw new HttpError(404, "No such repository on this machine.");
			return quarantine(services, key, dir, optionalText(body.reason));
		}
		case "sign-out": {
			const provider = text(body.provider, "provider");
			const { authStorage } = services.setup;
			if (!authStorage.has(provider)) {
				throw new HttpError(400, `${provider} has no stored sign-in or key on this machine.`);
			}
			const removed = authStorage.logout(provider);
			services.setup.modelRegistry.refresh();
			// Runs that need the provider cannot go on: pause the queues whose latest run used it.
			const paused: string[] = [];
			for (const key of keys) {
				const dir = state.queueDir(key);
				const latest = (await state.runs(key))[0];
				if (!dir || !latest) continue;
				const events: readonly PanelEvent[] = await state.runEvents(key, latest.id);
				const uses = events.some(
					(event) => typeof event.model === "string" && event.model.startsWith(`${provider}/`),
				);
				if (uses) {
					await new QueueStore(dir).pause(`paused from the panel: ${provider} was signed out`);
					paused.push(key);
				}
			}
			await audit.append("brake.sign-out", provider, { paused });
			// The queues are paused either way; a sign-in still on disk is said, not reported as signed out.
			if (!removed.saved) throw new HttpError(500, formatAuthRemoveFailure(removed.error));
			return { provider, paused };
		}
	}
	throw new HttpError(404, "Not found.");
}

export function auditCsv(
	entries: ReadonlyArray<{
		at: string;
		actor: string;
		action: string;
		target?: string;
		detail?: Record<string, unknown>;
		hash: string;
	}>,
): string {
	const cell = (value: string) => (/[",\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
	const lines = ["at,actor,action,target,detail,hash"];
	for (const entry of entries) {
		lines.push(
			[
				entry.at,
				entry.actor,
				entry.action,
				entry.target ?? "",
				entry.detail ? JSON.stringify(entry.detail) : "",
				entry.hash,
			]
				.map(cell)
				.join(","),
		);
	}
	return `${lines.join("\n")}\n`;
}

export function auditFileName(format: "csv" | "jsonl", now = new Date()): string {
	return `relay-audit-${now.toISOString().slice(0, 10)}.${format}`;
}
