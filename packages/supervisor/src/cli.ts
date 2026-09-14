#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, openSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AgentTaskRunner, DEFAULT_AGENT_LIMITS } from "./agent-runner.js";
import { currentBranch, repoRoot, resolveSupervisorPaths, type SupervisorPaths } from "./git.js";
import { harnessHome, loadConfig, resolveGitHubToken } from "./onboarding/config.js";
import { connectGitHub, disconnectGitHub, onboard } from "./onboarding/onboard.js";
import { PromptCancelled } from "./onboarding/prompts.js";
import { GitHubPublisher } from "./onboarding/publish.js";
import { acquireSupervisorLock, findTask, QueueStore } from "./store.js";
import { runSupervisor } from "./supervisor.js";
import type { QueueFile, Task } from "./types.js";

const USAGE = `relay-supervisor: give a GitHub repository a queue of coding tasks and get pull requests back

Start:
  relay-supervisor                          first run sets up GitHub, a repository, a model and its checks
  relay-supervisor onboard [--repo owner/name] [--yes]

Work:
  relay-supervisor add <prompt> [--gate <cmd>]... [--max-attempts <n>]
  relay-supervisor add --file <tasks.md>    one task per blank-line separated block
  relay-supervisor run [--watch] [--hours <h>] [--budget-usd <n>] [--concurrency <n>] [--detach]
                       [--model <provider/id>] [--max-turns <n>] [--max-tokens <n>] [--max-cost-usd <n>]
                       [--attempt-minutes <n>]
  relay-supervisor status [--json]
  relay-supervisor show <task-id>
  relay-supervisor requeue <task-id>
  relay-supervisor stop                     stop a background supervisor; running attempts return to the queue

GitHub:
  relay-supervisor login | logout           models use relay's own sign-in

Local repositories without onboarding:
  relay-supervisor init [--gate <cmd>]... [--base <branch>]

Every task runs in its own git worktree on branch supervisor/<id>, in an agent session that is
resumed on retry. Each attempt is committed, and the task is done only when all its gates exit 0
in a clean checkout of that commit; onboarded repositories then get a pull request. Nothing is
ever merged. --hours and --budget-usd stop new attempts; --attempt-minutes and --max-cost-usd
stop a single attempt.

Which repository: --repo owner/name, -C <dir>, the current git repository, or the last onboarded one.
  --state-dir <dir>      queue location (default: <git-dir>/relay-supervisor)
  --worktrees-dir <dir>  task worktrees (default: ../.<repo>-supervisor)`;

const options = {
	C: { type: "string" },
	repo: { type: "string" },
	"state-dir": { type: "string" },
	"worktrees-dir": { type: "string" },
	gate: { type: "string", multiple: true },
	base: { type: "string" },
	file: { type: "string" },
	"max-attempts": { type: "string" },
	concurrency: { type: "string" },
	watch: { type: "boolean" },
	detach: { type: "boolean" },
	hours: { type: "string" },
	"budget-usd": { type: "string" },
	model: { type: "string" },
	"max-turns": { type: "string" },
	"max-tokens": { type: "string" },
	"max-cost-usd": { type: "string" },
	"attempt-minutes": { type: "string" },
	json: { type: "boolean" },
	yes: { type: "boolean", short: "y" },
	help: { type: "boolean", short: "h" },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof options; allowPositionals: true }>>["values"];

const FORWARDED_RUN_FLAGS = [
	"hours",
	"budget-usd",
	"concurrency",
	"model",
	"max-turns",
	"max-tokens",
	"max-cost-usd",
	"attempt-minutes",
	"state-dir",
	"worktrees-dir",
] as const;

async function main(argv: string[]): Promise<number> {
	const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
	const [command, ...rest] = positionals;
	if (values.help) {
		console.log(USAGE);
		return 0;
	}
	const home = harnessHome();

	if (!command) {
		const config = await loadConfig(home);
		if (!config.github || !config.lastRepo) {
			return onboardCommand(home, values);
		}
		const code = await statusCommand(await targetPaths(values, home), values);
		console.log(
			'\nNext: relay-supervisor add "<task>"  ·  relay-supervisor run --detach  ·  relay-supervisor onboard',
		);
		return code;
	}

	switch (command) {
		case "onboard":
			return onboardCommand(home, values);
		case "login":
			await connectGitHub(home, await loadConfig(home), { yes: values.yes });
			return 0;
		case "logout": {
			const source = await disconnectGitHub(home);
			console.log(source ? "Logged out of GitHub." : "No GitHub login was saved.");
			if (source === "gh") console.log("GitHub CLI itself is still logged in; `gh auth logout` removes that.");
			return 0;
		}
		case "init": {
			const paths = await targetPaths(values, home);
			const store = await QueueStore.init(paths.stateDir, {
				baseBranch: values.base ?? (await currentBranch(paths.repo)),
				defaultGates: values.gate,
			});
			const queue = await store.mutate((current) => {
				if (values.gate) current.defaultGates = [...values.gate];
				if (values.base) current.baseBranch = values.base;
				return current;
			});
			console.log(`queue ${store.file}`);
			console.log(`base branch ${queue.baseBranch}`);
			console.log(`default gates ${queue.defaultGates.length ? queue.defaultGates.join(" && ") : "(none)"}`);
			return 0;
		}
		case "add": {
			const store = await openStore((await targetPaths(values, home)).stateDir);
			const prompts = values.file ? splitTaskFile(await readFile(resolve(values.file), "utf8")) : [rest.join(" ")];
			const maxAttempts = values["max-attempts"] ? positiveInt(values["max-attempts"], "--max-attempts") : undefined;
			for (const prompt of prompts) {
				const task = await store.addTask({ prompt, gates: values.gate, maxAttempts });
				console.log(`${task.id} ${firstLine(task.prompt)}`);
			}
			return 0;
		}
		case "run":
			return run(await targetPaths(values, home), values, home);
		case "status":
			return statusCommand(await targetPaths(values, home), values);
		case "show": {
			const queue = await (await openStore((await targetPaths(values, home)).stateDir)).read();
			console.log(JSON.stringify(findTask(queue, requiredArg(rest, "task id")), null, 2));
			return 0;
		}
		case "requeue": {
			const store = await openStore((await targetPaths(values, home)).stateDir);
			const task = await store.requeue(requiredArg(rest, "task id"));
			console.log(`${task.id} pending`);
			return 0;
		}
		case "stop": {
			const paths = await targetPaths(values, home);
			const pid = await runningSupervisor(paths.stateDir);
			if (!pid) {
				console.log("No supervisor is running for this repository.");
				return 0;
			}
			process.kill(pid, "SIGTERM");
			console.log(`Stopping the supervisor (pid ${pid}); running attempts go back to the queue.`);
			return 0;
		}
		default:
			console.error(`Unknown command: ${command}\n\n${USAGE}`);
			return 1;
	}
}

async function onboardCommand(home: string, values: Values): Promise<number> {
	const result = await onboard({ home, repo: values.repo, yes: values.yes });
	const paths = await resolveSupervisorPaths(result.repoPath, pathOverrides(values));
	if (result.start === "now") {
		return run(paths, values, home);
	}
	if (result.start === "detach") {
		return detach(paths, values);
	}
	console.log(`\n${result.fullName} is ready.`);
	console.log('  add a task       relay-supervisor add "<what to do>"');
	console.log("  work the queue   relay-supervisor run --detach");
	return 0;
}

async function run(paths: SupervisorPaths, values: Values, home: string): Promise<number> {
	if (values.detach) {
		return detach(paths, values);
	}
	const store = await openStore(paths.stateDir);
	const release = await acquireSupervisorLock(paths.stateDir);
	const controller = new AbortController();
	let signals = 0;
	const onSignal = () => {
		signals++;
		if (signals === 1) {
			log("stopping: interrupting running attempts and returning them to the queue (signal again to force)");
			controller.abort();
			return;
		}
		process.exit(130);
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	try {
		const attemptMinutes = values["attempt-minutes"]
			? positiveInt(values["attempt-minutes"], "--attempt-minutes")
			: undefined;
		const agentTimeoutMs = attemptMinutes ? attemptMinutes * 60 * 1000 : DEFAULT_AGENT_LIMITS.timeoutMs;
		const maxCostUsd = values["max-cost-usd"] ? positiveNumber(values["max-cost-usd"], "--max-cost-usd") : undefined;
		const budgetUsd = values["budget-usd"] ? positiveNumber(values["budget-usd"], "--budget-usd") : undefined;
		const hours = values.hours ? positiveNumber(values.hours, "--hours") : undefined;
		const runner = new AgentTaskRunner({
			sessionDir: join(paths.stateDir, "sessions"),
			model: values.model,
			limits: {
				...(values["max-turns"] ? { maxTurns: positiveInt(values["max-turns"], "--max-turns") } : {}),
				...(values["max-tokens"] ? { maxTokens: positiveInt(values["max-tokens"], "--max-tokens") } : {}),
				...(maxCostUsd ? { maxCostUsd } : {}),
				timeoutMs: agentTimeoutMs,
			},
			log,
		});
		log(`model ${await runner.preflight(paths.repo)}`);
		const queue = await store.read();
		const publisher = await publisherFor(paths, queue, home);
		if (publisher) {
			log(`done tasks open pull requests on ${queue.githubRepo}`);
		}
		const summary = await runSupervisor({
			repo: paths.repo,
			store,
			runner,
			publisher,
			worktreesDir: paths.worktreesDir,
			// The session checks its own time limit only between turns, so a run gets 10 more minutes to wrap up
			// before the supervisor stops it.
			attemptTimeoutMs: agentTimeoutMs + 10 * 60 * 1000,
			budgetUsd,
			concurrency: values.concurrency ? positiveInt(values.concurrency, "--concurrency") : 1,
			watch: values.watch,
			deadline: hours === undefined ? undefined : Date.now() + hours * 60 * 60 * 1000,
			signal: controller.signal,
			log,
		});
		log(
			`finished: ${summary.done} done, ${summary.blocked} blocked, ${summary.retried} retries, ${summary.interrupted} interrupted, ${formatUsd(summary.costUsd)} spent`,
		);
		return summary.blocked > 0 ? 2 : 0;
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await release();
	}
}

async function detach(paths: SupervisorPaths, values: Values): Promise<number> {
	const running = await runningSupervisor(paths.stateDir);
	if (running) {
		console.log(`A supervisor is already running for this repository (pid ${running}).`);
		return 0;
	}
	const forwarded = FORWARDED_RUN_FLAGS.flatMap((name) => {
		const value = values[name];
		return value ? [`--${name}`, value] : [];
	});
	const logFile = join(paths.stateDir, "supervisor.log");
	const output = openSync(logFile, "a");
	const child = spawn(
		process.execPath,
		[...process.execArgv, process.argv[1], "-C", paths.repo, "run", "--watch", ...forwarded],
		{ detached: true, stdio: ["ignore", output, output], env: process.env },
	);
	child.unref();
	console.log(`Supervisor running in the background (pid ${child.pid}).`);
	console.log("  progress   relay-supervisor status");
	console.log(`  log        ${logFile}`);
	console.log("  stop       relay-supervisor stop");
	return 0;
}

async function publisherFor(
	paths: SupervisorPaths,
	queue: QueueFile,
	home: string,
): Promise<GitHubPublisher | undefined> {
	if (!queue.githubRepo) {
		return undefined;
	}
	const source = (await loadConfig(home)).github?.source;
	if (!source) {
		log(
			"no GitHub login saved, so done tasks are committed but not opened as pull requests (relay-supervisor login)",
		);
		return undefined;
	}
	return new GitHubPublisher({
		repo: paths.repo,
		fullName: queue.githubRepo,
		baseBranch: queue.baseBranch,
		token: async () => {
			const token = await resolveGitHubToken(home, source);
			if (!token) throw new Error("the GitHub login is no longer available; run relay-supervisor login");
			return token;
		},
	});
}

async function statusCommand(paths: SupervisorPaths, values: Values): Promise<number> {
	const queue = await (await openStore(paths.stateDir)).read();
	if (values.json) {
		console.log(JSON.stringify(queue, null, 2));
		return 0;
	}
	const pid = await runningSupervisor(paths.stateDir);
	console.log(
		`${queue.githubRepo ?? paths.repo}  ·  ${pid ? `supervisor running (pid ${pid})` : "supervisor not running"}`,
	);
	for (const task of queue.tasks) {
		console.log(formatStatusLine(task));
	}
	const counts = countBy(queue.tasks.map((task) => task.status));
	const spent = queue.tasks.reduce(
		(total, task) => total + task.history.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0),
		0,
	);
	console.log(
		`\n${queue.tasks.length} tasks${queue.tasks.length ? ": " : ""}${Object.entries(counts)
			.map(([status, count]) => `${count} ${status}`)
			.join(", ")}${spent > 0 ? `  ·  ${formatUsd(spent)} spent` : ""}`,
	);
	return 0;
}

async function targetPaths(values: Values, home: string): Promise<SupervisorPaths> {
	const overrides = pathOverrides(values);
	if (values.C) {
		return resolveSupervisorPaths(resolve(values.C), overrides);
	}
	const config = await loadConfig(home);
	if (values.repo) {
		const repo = config.repos[values.repo];
		if (!repo) {
			throw new Error(`${values.repo} is not set up yet. Run: relay-supervisor onboard --repo ${values.repo}`);
		}
		return resolveSupervisorPaths(repo.path, overrides);
	}
	const insideRepo = await repoRoot(process.cwd()).then(
		() => true,
		() => false,
	);
	if (insideRepo) {
		return resolveSupervisorPaths(process.cwd(), overrides);
	}
	const last = config.lastRepo ? config.repos[config.lastRepo] : undefined;
	if (last) {
		return resolveSupervisorPaths(last.path, overrides);
	}
	throw new Error("Not inside a git repository and nothing is set up yet. Run `relay-supervisor` to get started.");
}

function pathOverrides(values: Values): Partial<Omit<SupervisorPaths, "repo">> {
	return {
		stateDir: values["state-dir"] && resolve(values["state-dir"]),
		worktreesDir: values["worktrees-dir"] && resolve(values["worktrees-dir"]),
	};
}

async function runningSupervisor(stateDir: string): Promise<number | undefined> {
	try {
		const pid = Number.parseInt(await readFile(join(stateDir, "supervisor.pid"), "utf8"), 10);
		process.kill(pid, 0);
		return pid;
	} catch {
		return undefined;
	}
}

async function openStore(stateDir: string): Promise<QueueStore> {
	const store = new QueueStore(stateDir);
	if (!existsSync(store.file)) {
		throw new Error("No queue here yet. Run `relay-supervisor onboard`, or `relay-supervisor init --gate <cmd>`.");
	}
	return store;
}

function splitTaskFile(text: string): string[] {
	const prompts = text
		.split(/\n\s*\n/)
		.map((block) => block.trim())
		.filter(Boolean);
	if (prompts.length === 0) {
		throw new Error("Task file has no tasks.");
	}
	return prompts;
}

function formatStatusLine(task: Task): string {
	const detail =
		task.status === "done"
			? (task.pullRequest?.url ??
				`${task.commit?.slice(0, 10) ?? "no changes"}${task.publishError ? " (PR failed)" : ""}`)
			: task.status === "blocked"
				? firstLine(task.lastFailure ?? "")
				: "";
	return [
		task.id,
		task.status.padEnd(7),
		`${task.attempts}/${task.maxAttempts}`.padEnd(5),
		firstLine(task.prompt).slice(0, 60).padEnd(60),
		detail,
	]
		.join("  ")
		.trimEnd();
}

function countBy(items: string[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const item of items) {
		counts[item] = (counts[item] ?? 0) + 1;
	}
	return counts;
}

function firstLine(text: string): string {
	return text.split("\n", 1)[0].trim();
}

function positiveInt(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`${flag} must be a positive integer.`);
	}
	return parsed;
}

function positiveNumber(value: string, flag: string): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${flag} must be a positive number.`);
	}
	return parsed;
}

function formatUsd(value: number): string {
	return `$${value.toFixed(2)}`;
}

function requiredArg(args: string[], name: string): string {
	if (!args[0]) {
		throw new Error(`Missing ${name}.`);
	}
	return args[0];
}

function log(line: string): void {
	console.error(`[${new Date().toISOString()}] ${line}`);
}

main(process.argv.slice(2)).then(
	(code) => {
		process.exitCode = code;
	},
	(error: unknown) => {
		if (error instanceof PromptCancelled) {
			console.error("\nStopped. Finished steps are saved; run `relay-supervisor onboard` to continue.");
			process.exitCode = 130;
			return;
		}
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	},
);
