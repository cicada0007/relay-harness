/**
 * Settings and the Brakes page's safety view (D-56).
 *
 * The panel's own preference, the benchmark folder, lives in `<agentDir>/panel.json`. Everything else on the page is the
 * engine's: retention is the org policy's `retentionDays`, which `relay queue run` enforces at start and `relay queue
 * prune` applies by hand; learning is the `autoRefine` setting; sync with relayevals.com is `relay remote`'s
 * `remote.json`.
 */

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pruneQueueHistory, resolveGitHubToken } from "@relay/supervisor";
import { readRemoteStatus } from "../core/fleet/remote-files.js";
import { effectivePolicy, readOrgPolicy, readTeamCeilings } from "../core/queue/policy.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";
import {
	cachedPlan,
	describePlan,
	FREE_PLAN,
	type PlanState,
	planPageUrl,
	upgradePageUrl,
} from "../core/relay-account/plan.js";
import { loadRelayAccount } from "../core/relay-account/store.js";
import type { PanelEvent, PanelSafety, PanelSettingsView } from "./api-types.js";
import type { GitHubHistorySource } from "./github-reader.js";
import { listProviders, type SetupServices } from "./setup.js";
import type { PanelState } from "./state.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTONOMY_RANK = { observe: 0, propose: 1, deliver: 2, merge: 3 } as const;

export interface PanelPreferences {
	benchDir?: string;
}

export function panelPreferencesPath(agentDir: string): string {
	return join(agentDir, "panel.json");
}

export async function readPanelPreferences(agentDir: string): Promise<PanelPreferences> {
	try {
		const value: unknown = JSON.parse(await readFile(panelPreferencesPath(agentDir), "utf8"));
		if (!value || typeof value !== "object") return {};
		const benchDir = (value as { benchDir?: unknown }).benchDir;
		return typeof benchDir === "string" && benchDir ? { benchDir } : {};
	} catch {
		return {};
	}
}

export async function writePanelPreferences(agentDir: string, preferences: PanelPreferences): Promise<void> {
	const path = panelPreferencesPath(agentDir);
	await mkdir(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
	await writeFile(temporary, `${JSON.stringify(preferences, null, "\t")}\n`, { mode: 0o600 });
	await rename(temporary, path);
}

export async function readSettingsView(
	services: Omit<SetupServices, "state">,
	state: PanelState,
	agentDir: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<PanelSettingsView> {
	const org = await readOrgPolicy(agentDir);
	const preferences = await readPanelPreferences(agentDir);
	const prunable: PanelSettingsView["prunable"] = [];
	if (org.retentionDays !== undefined) {
		for (const queue of await state.queues()) {
			const dir = state.queueDir(queue.key);
			if (!dir || queue.run) continue;
			const result = await pruneQueueHistory(dir, {
				olderThanMs: org.retentionDays * DAY_MS,
				dryRun: true,
			}).catch(() => undefined);
			if (result && result.runs + result.reports + result.sessions > 0) {
				prunable.push({ key: queue.key, name: queue.name, ...result });
			}
		}
	}
	const token = await resolveGitHubToken().catch(() => undefined);
	const account = loadRelayAccount(services.accountPath);
	// The plan from this machine's copy, never the network (D-63: nothing waits on it). Signed out is Free.
	const planState: PlanState = account ? cachedPlan(agentDir) : { plan: FREE_PLAN, freshness: "signed-out" };
	const origin = account?.server || relayServerOrigin(services.env ?? env);
	return {
		agentDir,
		...(preferences.benchDir ? { benchDir: preferences.benchDir } : {}),
		...(org.retentionDays === undefined ? {} : { retentionDays: org.retentionDays }),
		prunable,
		integrations: [
			{
				name: "GitHub",
				state: token ? "connected" : "missing",
				detail: token
					? `A token from ${token.source === "gh" ? "the gh CLI" : "the environment"} opens pull requests and reads merges.`
					: "No token. Set GH_TOKEN or GITHUB_TOKEN, or run `gh auth login`. Without one, verified tasks keep their branches and no pull requests are opened.",
			},
			{
				name: "Sandboxed checks",
				state: services.settingsManager.getSandboxChecks() && account ? "connected" : "missing",
				detail: account
					? services.settingsManager.getSandboxChecks()
						? "Queue checks run in Relay's sandboxes."
						: "Queue checks run on this machine. Turn sandboxChecks on in settings to run them in Relay's sandboxes."
					: "Needs the Relay account. Queue checks run on this machine.",
			},
			{
				name: "Environment keys",
				state: env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY ? "connected" : "missing",
				detail:
					env.OPENAI_API_KEY || env.ANTHROPIC_API_KEY
						? "A provider key is set in the environment that started the panel. Models use it before a stored sign-in."
						: "No provider key in the environment. Models use stored sign-ins.",
			},
		],
		plan: {
			plan: planState.plan.plan,
			label: describePlan(planState),
			unknown: planState.freshness === "offline",
			upgradeUrl: upgradePageUrl(origin),
			planUrl: planPageUrl(origin),
		},
		relay: {
			signedIn: account !== undefined,
			server: account?.server || "https://relayevals.com",
			...(account?.githubLogin ? { githubLogin: account.githubLogin } : {}),
			...(account?.linkedAt ? { since: account.linkedAt } : {}),
		},
		notifications: [
			{
				name: "Morning report",
				available: true,
				detail: "Written to each queue's reports folder when a run ends, and shown on the run's Report tab.",
			},
			{ name: "Report to a GitHub issue, email or Slack", available: false, detail: "Not built." },
			{
				name: "Alerts (spend at 80%, a parked run, a revert, a brake)",
				available: false,
				detail: "Not built. The Overview and Brakes pages show these as they happen.",
			},
		],
		autoRefine: services.settingsManager.getAutoRefineSettings().enabled,
		remote: await readRemoteStatus(agentDir, {
			...(services.accountPath ? { accountPath: services.accountPath } : {}),
			env: services.env ?? env,
		}),
	};
}

export async function readSafety(
	services: Omit<SetupServices, "state">,
	state: PanelState,
	agentDir: string,
	github: GitHubHistorySource,
	now = Date.now(),
): Promise<PanelSafety> {
	const org = await readOrgPolicy(agentDir);
	// D-64, C13: the team's policy can lower a repository's autonomy, never raise it.
	const team = readTeamCeilings(agentDir);
	const highestAutonomy: PanelSafety["highestAutonomy"] = [];
	const quarantined: PanelSafety["quarantined"] = [];
	const reverts: PanelSafety["reverts"] = [];
	const policyBlocks: PanelSafety["policyBlocks"] = [];
	const stuck: PanelSafety["stuck"] = [];
	const problems: string[] = [];
	const since = now - DAY_MS;
	for (const queue of await state.queues()) {
		const file = await state.readQueueFile(queue.key);
		if (!file) continue;
		const effective = effectivePolicy(org, file.policy, team);
		highestAutonomy.push({
			key: queue.key,
			name: queue.name,
			level: effective.autonomy.value,
			from: effective.autonomy.from === "default" ? "the default" : `the ${effective.autonomy.from} policy`,
			...(effective.autonomy.from === "org" && org.updatedAt ? { setAt: org.updatedAt } : {}),
		});
		if (file.quarantined) quarantined.push({ key: queue.key, name: queue.name, ...file.quarantined });
		for (const run of await state.runs(queue.key)) {
			if ((run.finishedAt ?? now) < since) continue;
			for (const event of await state.runEvents(queue.key, run.id)) {
				const at = Date.parse(event.ts);
				if (!Number.isFinite(at) || at < since) continue;
				if (event.type === "policy.block")
					policyBlocks.push({ queueName: queue.name, at, what: blockWords(event) });
				if (event.type === "attempt.stuck" && event.taskId) {
					const task = file.tasks.find((candidate) => candidate.id === event.taskId);
					stuck.push({
						queueKey: queue.key,
						queueName: queue.name,
						taskId: event.taskId,
						title: task?.title ?? event.taskId,
						at,
						why: typeof event.detail === "string" ? event.detail : "looked stuck",
					});
				}
			}
		}
		for (const task of file.tasks) {
			if (task.status === "parked" && (task.finishedAt ?? 0) >= since) {
				stuck.push({
					queueKey: queue.key,
					queueName: queue.name,
					taskId: task.id,
					title: task.title,
					at: task.finishedAt ?? now,
					why: `parked: ${task.parkedReason ?? "no reason recorded"}`,
				});
			}
		}
		if (queue.github) {
			const history = await github.history(queue.github, now - 30 * DAY_MS);
			if (!history.ok) {
				problems.push(`${queue.name}: ${history.reason}`);
				continue;
			}
			for (const task of file.tasks) {
				const pull =
					task.pullRequest && history.merged.find((merged) => merged.number === task.pullRequest?.number);
				if (!pull) continue;
				const revert = history.reverts.find(
					(candidate) => candidate.reverts.includes(pull.mergeSha) || candidate.reverts.includes(pull.headSha),
				);
				if (revert)
					reverts.push({ queueName: queue.name, url: pull.url, title: pull.title, revertedAt: revert.date });
			}
		}
	}
	highestAutonomy.sort((left, right) => AUTONOMY_RANK[right.level] - AUTONOMY_RANK[left.level]);
	stuck.sort((left, right) => right.at - left.at);
	return {
		highestAutonomy,
		reverts,
		...(problems.length > 0 ? { revertsNote: problems.join(" ") } : {}),
		policyBlocks: policyBlocks.sort((left, right) => right.at - left.at),
		stuck,
		quarantined,
		providers: listProviders(services).filter((provider) => provider.connected),
	};
}

function blockWords(event: PanelEvent): string {
	const command = typeof event.command === "string" ? event.command : undefined;
	const reason = typeof event.reason === "string" ? event.reason : "a policy refused an action";
	return command ? `${reason}: ${command}` : reason;
}

export function benchDirIsValid(path: string): boolean {
	return path.startsWith("/") && existsSync(path);
}
