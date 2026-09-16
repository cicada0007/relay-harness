/**
 * The panel's API (D-54, D-56). Every write goes through the engine call the CLI uses, and is written to the audit log.
 * A control that changes a live run goes through the run's control channel, and the page shows when the run applied it.
 */

import {
	type ControlCommand,
	pruneQueueHistory,
	QueueStore,
	readControl,
	runningSupervisor,
	sendControl,
	type Task,
} from "@relay/supervisor";
import { startUnattendedRun, stopQueueRun } from "../core/queue/control.js";
import { checkTaskBudgets, effectivePolicy, readOrgPolicy } from "../core/queue/policy.js";
import { forgetLearningEntry, restoreLearningSnapshot, snapshotLearning } from "../core/refinement/learning-store.js";
import { signOutOfRelay } from "../core/relay-account/sign-out.js";
import type { ControlCommandView, PanelBoard, PanelEvent, PanelOverview, PanelRunsIndex } from "./api-types.js";
import type { AuditLog } from "./audit.js";
import type { CliJobs } from "./cli-jobs.js";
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
	stringList,
	text,
} from "./http.js";
import { computeIndicators } from "./indicators.js";
import { learningWrites, readLearningView } from "./learning-view.js";
import { readModels, setTiers } from "./models-view.js";
import { readPolicies, repoPolicyFrom, saveOrgPolicy } from "./policies-view.js";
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
import { readPanelPreferences, readSafety, readSettingsView, writePanelPreferences } from "./settings-view.js";
import { type ProviderSignIns, type RelaySignIn, readSetup, type SetupServices, setDefaultModel } from "./setup.js";
import type { PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DONE_WINDOW_MS = 7 * DAY_MS;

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
				return computeIndicators({ state, github: services.github, learningWrites: await learningWrites(state) });
			}
			break;
		case "board":
			if (method === "GET") return board(state);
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
				const result = signOutOfRelay(setup.accountPath);
				await audit.append("relay.sign-out");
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
			break;
		case "sign-ins": {
			const id = rest[0] ?? "";
			if (rest.length === 1 && method === "GET") return services.providerSignIns.current(id) ?? notFound("sign-in");
			if (rest.length === 2 && rest[1] === "answer" && method === "POST") {
				return refused(() => services.providerSignIns.answer(id, text(body.value, "value", { allowEmpty: true })));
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
			if (rest[0] === "jobs" && rest.length === 2 && method === "GET") {
				return services.repoJobs.current(rest[1] ?? "") ?? notFound("job");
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
			if (rest.length === 0 && method === "GET") return runsIndex(services);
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
		case "models":
			if (rest.length === 0 && method === "GET") return readModels(setup, await allTasks(state));
			if (rest[0] === "tiers" && method === "POST") {
				const tiers = {
					...(optionalText(body.decider) ? { decider: optionalText(body.decider) } : {}),
					...(optionalText(body.strong) ? { strong: optionalText(body.strong) } : {}),
					...(optionalText(body.fast) ? { fast: optionalText(body.fast) } : {}),
				};
				await refusedAsync(() => setTiers(setup, tiers));
				await audit.append("models.tiers", undefined, tiers);
				return readModels(setup, await allTasks(state));
			}
			break;
		case "policies":
			if (rest.length === 0 && method === "GET") return readPolicies(state, services.agentDir);
			if (rest[0] === "org" && method === "PUT") {
				const before = await readOrgPolicy(services.agentDir);
				const saved = await refusedAsync(() => saveOrgPolicy(services.agentDir, body));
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

async function runsIndex(services: RouteServices): Promise<PanelRunsIndex> {
	const runs = await services.state.allRuns();
	const sessions = await services.fleet.sessions();
	return {
		runs,
		repos: [...new Map(runs.map((run) => [run.queueKey, run.queueName]))].map(([key, name]) => ({ key, name })),
		models: [...new Set(runs.flatMap((run) => run.models))].sort(),
		sessions: sessions.sessions,
		...(sessions.note ? { sessionsNote: sessions.note } : {}),
	};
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
	const dir = state.queueDir(key);
	const file = await state.readQueueFile(key);
	if (!dir || !file) {
		throw new HttpError(404, "No such queue on this machine.");
	}
	const store = new QueueStore(dir);
	const policy = async () => effectivePolicy(await readOrgPolicy(services.agentDir), (await store.read()).policy);
	if (section === undefined && method === "GET") {
		return (await state.queueDetail(key)) ?? notFound("queue");
	}
	switch (section) {
		case "tasks": {
			if (id === undefined && method === "POST") {
				const brief = text(body.text, "text");
				const priority = priorityOf(body.priority);
				const turns = optionalInteger(body.turns, "turns");
				const usd = optionalNumber(body.usd, "usd");
				const budgets = { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) };
				const ceilings = await policy();
				refused(() => checkTaskBudgets(ceilings, budgets));
				const added = await refusedAsync(() =>
					store.addTask({
						title: brief,
						brief,
						...(priority ? { priority } : {}),
						...(Object.keys(budgets).length > 0 ? { budgets } : {}),
					}),
				);
				await audit.append("task.add", `${key} ${added.task.id}`, { title: added.task.title, ...budgets });
				return added.task;
			}
			if (!id) break;
			return taskRoute(services, { key, dir, store, policy }, method, id, action, body);
		}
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
				const paused = await store.pause(typeof body.reason === "string" ? body.reason : "paused from the panel");
				await audit.append("queue.pause", key, { ...(paused.reason ? { reason: paused.reason } : {}) });
				return paused;
			}
			break;
		case "resume":
			if (method === "POST") {
				const resumed = await refusedAsync(() => store.resume());
				await audit.append("queue.resume", key);
				return { resumed };
			}
			break;
		case "stop":
			if (method === "POST") {
				const pid = await stopQueueRun(dir);
				await audit.append("queue.stop", key, { ...(pid ? { pid } : {}) });
				return { pid: pid ?? null };
			}
			break;
		case "quarantine":
			if (method === "POST") return quarantine(services, key, dir, optionalText(body.reason));
			if (method === "DELETE") {
				const lifted = await store.liftQuarantine();
				await audit.append("queue.unquarantine", key);
				return { lifted };
			}
			break;
		case "policy":
			if (method === "PUT") {
				const next = await refusedAsync(() => repoPolicyFrom(services.agentDir, body));
				const before = (await store.read()).policy;
				const saved = await refusedAsync(() => store.setPolicy(next));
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
				const queue = await store.read();
				if (queue.quarantined)
					throw new HttpError(409, "The repository is quarantined. Lift the quarantine first.");
				if (queue.paused) throw new HttpError(409, "The queue is paused. Resume it first.");
				const hours = optionalNumber(body.hours, "hours");
				const spendCapUsd = optionalNumber(body.spendCap, "spendCap");
				const started = await startUnattendedRun({
					repoPath: file.repo.path,
					queueDir: dir,
					...(hours === undefined ? {} : { deadline: Date.now() + hours * 3_600_000 }),
					...(spendCapUsd === undefined ? {} : { spendCapUsd }),
				});
				await audit.append("queue.run", key, {
					...(hours ? { hours } : {}),
					...(spendCapUsd ? { spendCapUsd } : {}),
					...(started.pid ? { pid: started.pid } : {}),
				});
				return started;
			}
			break;
		case "runs":
			if (id && method === "GET") {
				const from = Number.parseInt(url.searchParams.get("from") ?? "0", 10);
				return (await state.runDetail(key, id, Number.isFinite(from) ? from : 0)) ?? notFound("run");
			}
			break;
	}
	throw new HttpError(404, "Not found.");
}

interface QueueScope {
	key: string;
	dir: string;
	store: QueueStore;
	policy: () => Promise<ReturnType<typeof effectivePolicy>>;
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
	const { key, dir, store } = scope;
	const target = `${key} ${id}`;
	const current = async () => {
		const task = (await store.read()).tasks.find((candidate) => candidate.id === id);
		if (!task) throw new HttpError(404, `No task ${id} in this queue.`);
		return task;
	};
	// A run reads only the commands sent after it started, so a command reaches an attempt only while a run works it.
	const live = async (task: Task) => task.status === "running" && (await runningSupervisor(dir)) !== undefined;
	const notLive = (task: Task, what: string) =>
		new HttpError(
			409,
			task.status === "running"
				? `Task ${id} stopped mid-attempt and no run is working it, so ${what} would never arrive. Start the run first.`
				: `Task ${id} is ${task.status}. ${what[0]?.toUpperCase()}${what.slice(1)} reaches only a running task.`,
		);
	if (action === undefined && method === "DELETE") {
		const task = await refusedAsync(() => store.removeTask(id));
		await audit.append("task.remove", target);
		return task;
	}
	if (method === "GET" && action === "diff") {
		const task = await current();
		const queue = await store.read();
		const upstream = task.dependsOn ? queue.tasks.find((candidate) => candidate.id === task.dependsOn) : undefined;
		return taskDiff(queue.repo.path, upstream?.branch ?? queue.baseBranch, task);
	}
	if (method === "GET" && action === "checkpoint") {
		return { checkpoint: taskCheckpoint(await current()) ?? null };
	}
	if (method !== "POST") throw new HttpError(404, "Not found.");
	switch (action) {
		case "retry": {
			const turns = optionalInteger(body.turns, "turns");
			const usd = optionalNumber(body.usd, "usd");
			const note = optionalText(body.note);
			const budgets = { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) };
			const ceilings = await scope.policy();
			refused(() => checkTaskBudgets(ceilings, budgets));
			const task = await refusedAsync(() => store.retryTask(id, { ...(note ? { note } : {}), budgets }));
			await audit.append("task.retry", target, { ...(note ? { note } : {}), ...budgets });
			return task;
		}
		case "priority": {
			const priority = priorityOf(body.priority);
			if (!priority) throw new HttpError(400, "Priority is high, normal or low.");
			const task = await refusedAsync(() => store.setPriority(id, priority));
			await audit.append("task.priority", target, { priority });
			return task;
		}
		case "move": {
			const before = optionalText(body.before);
			const position = body.position === "top" || body.position === "bottom" ? body.position : undefined;
			if (!before && !position)
				throw new HttpError(400, "Say where to move the task: before a task, top or bottom.");
			const task = await refusedAsync(() =>
				store.moveTask(id, before ? { before } : { position: position ?? "top" }),
			);
			await audit.append("task.move", target, before ? { before } : { position });
			return task;
		}
		case "budget": {
			const turns = optionalInteger(body.turns, "turns");
			const usd = optionalNumber(body.usd, "usd");
			if (turns === undefined && usd === undefined) throw new HttpError(400, "Give turns, a spend budget, or both.");
			const budgets = { ...(turns === undefined ? {} : { turns }), ...(usd === undefined ? {} : { usd }) };
			const ceilings = await scope.policy();
			refused(() => checkTaskBudgets(ceilings, budgets));
			const before = await current();
			const task = await refusedAsync(() => store.setBudgets(id, budgets));
			let command: ControlCommand | undefined;
			if (await live(before)) {
				command = await sendControl(dir, { action: "budget", taskId: id, ...budgets });
			}
			await audit.append("task.budget", target, {
				before: { ...before.budgets },
				after: { ...task.budgets },
				...(command ? { command: command.id } : {}),
			});
			return { task, ...(command ? { command } : {}) };
		}
		case "split": {
			const parts = stringList(body.parts, "parts")
				.map((part) => part.trim())
				.filter(Boolean);
			const tasks = await refusedAsync(() => store.splitTask(id, parts));
			await audit.append("task.split", target, { into: tasks.map((task) => task.id) });
			return { tasks };
		}
		case "cancel": {
			const note = optionalText(body.note);
			const task = await current();
			if (task.status === "running") {
				if (!(await live(task))) throw notLive(task, "a cancel");
				const command = await sendControl(dir, { action: "cancel", taskId: id, ...(note ? { note } : {}) });
				await audit.append("task.cancel", target, { live: true, command: command.id, ...(note ? { note } : {}) });
				return { command };
			}
			const cancelled = await refusedAsync(() => store.cancelTask(id, note));
			await audit.append("task.cancel", target, { ...(note ? { note } : {}) });
			return { task: cancelled };
		}
		case "message": {
			const message = text(body.text, "text").trim();
			const task = await current();
			if (!(await live(task))) throw notLive(task, "a message");
			const command = await sendControl(dir, { action: "message", taskId: id, text: message });
			await audit.append("task.message", target, { command: command.id, chars: message.length });
			return { command };
		}
	}
	throw new HttpError(404, "Not found.");
}

/** Every command sent to the queue, newest first, with when a run said it applied it. */
async function controlView(
	services: RouteServices,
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
	const quarantined = await new QueueStore(dir).quarantine(reason);
	const pid = await stopQueueRun(dir);
	await services.audit.append("brake.quarantine", key, {
		...(reason ? { reason } : {}),
		...(pid ? { stopped: pid } : {}),
	});
	return { quarantined, stopped: pid ?? null };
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
			setup.settingsManager.setAutoRefineEnabled(rest[0] === "resume");
			await setup.settingsManager.flush();
			await audit.append(`learning.${rest[0]}`);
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
			for (const key of keys) {
				const dir = state.queueDir(key);
				if (dir) await new QueueStore(dir).pause("paused from the panel: pause all");
			}
			await audit.append("brake.pause-all", undefined, { queues: keys.length });
			return { paused: keys.length };
		}
		case "stop-all": {
			const stopped: number[] = [];
			for (const key of keys) {
				const dir = state.queueDir(key);
				if (!dir) continue;
				await new QueueStore(dir).pause("paused from the panel: stop all");
				const pid = await stopQueueRun(dir);
				if (pid) stopped.push(pid);
			}
			await audit.append("brake.stop-all", undefined, { queues: keys.length, stopped });
			return { paused: keys.length, stopped };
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
			authStorage.logout(provider);
			services.setup.modelRegistry.refresh();
			// Runs that need the provider cannot go on: pause the queues whose latest run used it.
			const paused: string[] = [];
			for (const key of keys) {
				const dir = state.queueDir(key);
				const latest = (await state.runs(key))[0];
				if (!dir || !latest) continue;
				const events: PanelEvent[] = await state.runEvents(key, latest.id);
				const uses = events.some(
					(event) => typeof event.model === "string" && event.model.startsWith(`${provider}/`),
				);
				if (uses) {
					await new QueueStore(dir).pause(`paused from the panel: ${provider} was signed out`);
					paused.push(key);
				}
			}
			await audit.append("brake.sign-out", provider, { paused });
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
