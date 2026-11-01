/**
 * FIRST RUN ENDS ON A FIRST TASK, IN THE CHAT (D-81, amended 24 Oct 2026).
 *
 * Once first run has connected an AI, the chat shows three things Relay could do in this repository, from the same
 * suggester `relay queue suggest` uses (failing tests setup found, small labelled issues, coverage gaps, TODO notes):
 *
 *     Here are three things I can do in acme-api:
 *     1  Fix the failing test in test/login.test.ts
 *     2  Issue #12: dates show in UTC on the invoices page
 *     3  The TODO in src/billing/round.ts
 *     1–3 pick one   or just type what you want
 *
 * An empty folder, or a repository with nothing to build or test yet, gets D-84's one task instead: "Set up the project
 * so I can test every change". The person types a number, or anything else, which is a prompt to the chat as always and
 * puts the offer aside. Nothing here is a mode: the lines are messages in the chat, and the chat keeps everything.
 *
 * A number runs that suggestion as a queue task, in the chat, in design round 1's moments: the plan before anything
 * runs (Enter start, Esc not now), a working line while it runs, and the receipt with its proof when it ends. The task
 * is added to the repository's queue and worked by the queue's own run, started attached to this terminal (D-64), so
 * it is checked by the repository's own tests and stops, handing its attempt back, when Relay closes. A set-up task's
 * run has D-84's switch on (RELAY_FRESH_SETUP), unless the person turned it off.
 *
 * Every outside call (the suggester, git, the queue's run) goes through ports, so it is tested without a model or
 * GitHub.
 *
 * **Amendment, 30 Oct 2026 (O09).** The offer is the last stage of first run's stepper ("✓ Sign in ✓ Connect agents
 * ✓ Pick a repo ● First task · Setup done in 2m 10s"), then "Try a small task first", each starter with its reason and
 * what it is likely to take: minutes, and a % of each connected agent's 5-hour window ("~5 min · claude ~3% · codex ~2%
 * of 5h"). Those are fixed estimates for each kind of starter (STARTER_ESTIMATES) until the plan-usage meter measures
 * real tasks. The plan's budget is a % too (decision 4): "up to 25% of a 5-hour window"; dollars only for a key.
 */

import { execFile } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	defaultBaseBranch,
	describeNothingToSuggest,
	type FirstTaskSuggestions,
	gateCommands,
	loadBlueprint,
	ownCommand,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	resolveRepoIdentity,
	runningSupervisorPid,
	type SuggestFirstTasksOptions,
	type SuggestionKind,
	suggestFirstTasks,
	type Task,
	type TaskSuggestion,
} from "@relay/supervisor";
import {
	type Component,
	type Container,
	type Focusable,
	getKeybindings,
	Spacer,
	Text,
	wrapTextWithAnsi,
} from "@relay/tui";
import { APP_NAME } from "../../config.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../core/plan-usage/budget.js";
import type { UnattendedStart } from "../../core/queue/control.js";
import { FRESH_SETUP_ENV, isFreshProject, SET_UP_TASK } from "../../core/queue/fresh-setup.js";
import type { AgentName } from "./onboarding-agents.js";
import { firstTaskKeysRow, firstTaskRows, stepperRow } from "./onboarding-canvas.js";
import { TASK_FIVE_HOUR_PCT } from "./onboarding-prefs.js";
import { formatSetupTime, formatStepper } from "./onboarding-stepper.js";
import { formatDollars } from "./onboarding-steps.js";
import { theme } from "./theme/theme.js";

const execFileAsync = promisify(execFile);

/** How long the suggestions may take to read before the chat says it found none, rather than wait on GitHub. */
export const FIRST_TASK_READ_MS = 25_000;
/** How often a running first task is looked at. */
export const FIRST_TASK_POLL_MS = 2_000;
/** A run that has not taken the task this long after it started, and is not running, has ended without it. */
const RUN_GONE_MS = 15_000;

const STARTER_WORDS = ["", "one good starter", "two good starters", "three good starters"] as const;

/** What the chat offers as a first task. */
export type FirstTaskFound =
	| {
			kind: "suggestions";
			name: string;
			identity: RepoIdentity;
			suggestions: readonly TaskSuggestion[];
	  }
	/** D-84: an empty folder, or a repository with nothing to build or test yet. `git` says what it still needs. */
	| { kind: "set-up"; name: string; folder: string; git: "none" | "no-commits" | "ready" }
	| { kind: "nothing"; line: string };

export interface FirstTaskReadPorts {
	/** Where every repository's queue lives (`relay queue`'s own folder). */
	supervisorHome: string;
	suggest?: (options: SuggestFirstTasksOptions) => Promise<FirstTaskSuggestions>;
	timeoutMs?: number;
}

/** What there is to offer in `cwd`: three suggestions, the set-up task, or one line saying why there is nothing. */
export async function readFirstTasks(cwd: string, ports: FirstTaskReadPorts): Promise<FirstTaskFound> {
	const identity = await resolveRepoIdentity(cwd).catch(() => undefined);
	if (!identity) {
		if (folderIsEmpty(cwd)) return { kind: "set-up", name: folderName(cwd), folder: cwd, git: "none" };
		return {
			kind: "nothing",
			line: `This folder isn't saved with git, so I can't run a task in it yet. Type what you want, or start ${APP_NAME} in a project folder.`,
		};
	}
	// A repository with no GitHub origin is called by its folder, as a person does; its queue's name carries a hash.
	const name = identity.github ?? folderName(identity.path);
	if (!(await hasCommit(identity.path))) {
		if (folderIsEmpty(identity.path)) {
			return { kind: "set-up", name, folder: identity.path, git: "no-commits" };
		}
		return {
			kind: "nothing",
			line: `${name} has no commits yet. Commit your files and I can suggest a first task, or just type what you want.`,
		};
	}
	const base = await defaultBaseBranch(identity.path).catch(() => undefined);
	if (base && (await isFreshProject(identity.path, base).catch(() => false))) {
		return { kind: "set-up", name, folder: identity.path, git: "ready" };
	}
	const queueDir = queueDirFor(ports.supervisorHome, identity);
	const store = new QueueStore(queueDir);
	const existing = (await store.exists()) ? (await store.read()).tasks : [];
	const suggest = ports.suggest ?? suggestFirstTasks;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const found = await Promise.race([
		suggest({
			repo: identity.path,
			queueDir,
			...(identity.github ? { github: identity.github } : {}),
			existing,
		}).catch(() => undefined),
		new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), ports.timeoutMs ?? FIRST_TASK_READ_MS);
		}),
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
	const suggestions = (found?.suggestions ?? []).slice(0, 3);
	if (suggestions.length === 0) {
		const why = found ? describeNothingToSuggest(name, found.excluded) : `I couldn't find a first task in ${name}.`;
		return { kind: "nothing", line: `${why} Type what you want me to do.` };
	}
	return { kind: "suggestions", name, identity, suggestions };
}

/**
 * What a starter of each kind is likely to take: minutes, and a % of each agent's 5-hour window. Fixed estimates, a
 * small task's, until the plan-usage meter measures real ones.
 */
export const STARTER_ESTIMATES: Record<SuggestionKind | "set-up", { minutes: number; claude: number; codex: number }> =
	{
		"failing-tests": { minutes: 6, claude: 4, codex: 3 },
		issue: { minutes: 8, claude: 4, codex: 3 },
		lint: { minutes: 4, claude: 2, codex: 2 },
		coverage: { minutes: 5, claude: 3, codex: 2 },
		todo: { minutes: 6, claude: 3, codex: 2 },
		"set-up": { minutes: 10, claude: 5, codex: 4 },
	};

/** "~5 min · claude ~3% · codex ~2% of 5h", for the agents connected (none: minutes only). */
export function formatStarterEstimate(kind: SuggestionKind | "set-up", agents: readonly AgentName[] = []): string {
	const estimate = STARTER_ESTIMATES[kind];
	const shares = agents.map((agent) => `${agent} ~${estimate[agent]}%`);
	return `~${estimate.minutes} min${shares.length > 0 ? ` · ${shares.join(" · ")} of 5h` : ""}`;
}

/** What first run hands the offer: the agents connected, how long setup took, and whether the plan % is known. */
export interface FirstTaskOfferContext {
	agents?: readonly AgentName[];
	setupMs?: number;
	/** The status line shows plan usage from now on: say so once (O09). */
	planUsageShown?: boolean;
	/**
	 * The proof commands first run found in the repo and, when it ran them, whether main was green with them (first-run
	 * fixes, 30 Oct 2026): the plan names them instead of saying it will find out how the repo is tested.
	 */
	proof?: { commands: readonly string[]; green?: boolean };
	/** What first run's last step kept on screen ("Look …", "✓ Saved to .relay/config …"), above the offer (O09). */
	foldedAbove?: readonly string[];
}

/** The lead's "~3% of your Claude 5-hour window", for the first agent connected. */
function leadShare(kind: SuggestionKind | "set-up", agents: readonly AgentName[]): string {
	const agent = agents[0];
	if (!agent) return "";
	return ` · ~${STARTER_ESTIMATES[kind][agent]}% of your ${agent === "claude" ? "Claude" : "ChatGPT"} 5-hour window`;
}

/** The offer, as the chat shows it (O09): the stepper's last stage, the starters with their estimates, how to choose. */
export function formatFirstTaskOffer(found: FirstTaskFound, context: FirstTaskOfferContext = {}): string[] {
	const agents = context.agents ?? [];
	const stepper =
		context.setupMs !== undefined
			? (() => {
					const line = formatStepper(3, `Setup done in ${formatSetupTime(context.setupMs)}`);
					return [`${line.stages}   ${line.note}`];
				})()
			: [];
	const prompt = "› describe a task, or type the number to pick one · @ to mention a file";
	const usage = context.planUsageShown ? ["new: your plan usage lives here from now on ↘"] : [];
	switch (found.kind) {
		case "nothing":
			return [...stepper, found.line];
		case "set-up":
			return [
				...stepper,
				`● Try a small task first   ${formatStarterEstimate("set-up")}${leadShare("set-up", agents)} · proven by your tests, like every task`,
				found.git === "ready"
					? `${found.name} has nothing to build or test yet. I can start it:`
					: "This folder is empty. I can start a project in it:",
				`1. ${SET_UP_TASK.title}   ${formatStarterEstimate("set-up", agents)}`,
				'Or type what you want to build. Picking it shows what "done" means and what it will use, before anything runs.',
				prompt.replace("the number", "1"),
				...usage,
			];
		case "suggestions": {
			const count = found.suggestions.length;
			const first = found.suggestions[0]?.kind ?? "todo";
			const lines = [
				...stepper,
				`● Try a small task first   ${formatStarterEstimate(first)}${leadShare(first, agents)} · proven by your tests, like every task`,
				`Relay read ${shortName(found.name)} and found ${STARTER_WORDS[count]}:`,
			];
			for (const [index, suggestion] of found.suggestions.entries()) {
				const words = starterWords(suggestion);
				lines.push(`${index + 1}. ${words.title}   ${formatStarterEstimate(suggestion.kind, agents)}`);
				lines.push(`   ${words.why}`);
			}
			lines.push(
				'Or type your own. Picking one shows what "done" means and what it will use, before anything runs.',
				prompt.replace("the number", count === 1 ? "1" : `1–${count}`),
				...usage,
			);
			return lines;
		}
	}
}

/** The number a person typed to pick one of what was offered, or undefined when they typed something else. */
export function readFirstTaskPick(text: string, found: FirstTaskFound | undefined): number | undefined {
	if (!found || found.kind === "nothing") return undefined;
	const count = found.kind === "set-up" ? 1 : found.suggestions.length;
	const match = /^\s*([1-9])\s*$/u.exec(text);
	if (!match) return undefined;
	const number = Number(match[1]);
	return number >= 1 && number <= count ? number : undefined;
}

/* ── the plan, the work and the receipt ─────────────────────────────────── */

export interface FirstTaskRun {
	identity: RepoIdentity;
	queueDir: string;
	task: Task;
	/** The run's environment, when it differs from this process's (a set-up task turns D-84 on). */
	env?: NodeJS.ProcessEnv;
}

/** The plan's rows: what the task is, how it is proven, what it may spend, and where it runs. */
export function formatFirstTaskPlan(input: {
	title: string;
	checks: readonly string[];
	setUp: boolean;
	name: string;
	perTaskUsd: number | undefined;
	/** Added 30 Oct 2026 (D-107): the chat runs on a Claude or ChatGPT plan, so the budget is a share of it. */
	onPlan?: boolean;
	/** True when `checks` are what first run found and ran green on main (first-run fixes, 30 Oct 2026). */
	checksGreen?: boolean;
}): string[][] {
	const proof = input.setUp
		? "Relay's setup must find a test that passes on what I make, before it counts"
		: input.checks.length > 0
			? `your own checks must pass: ${input.checks.join(", ")}${input.checksGreen ? " (green on main just now)" : ""}`
			: `I find how ${shortName(input.name)} is tested first, then the change must pass those checks`;
	return [
		["Here's the plan."],
		[
			`Task      ${input.title}`,
			`Proof     ${proof}`,
			`At most   ${input.onPlan ? `${PLAN_TASK_SHARE_PCT}% of your 5-hour window, keeping ${PLAN_WEEK_RESERVE_PCT}% of the week` : input.perTaskUsd === undefined ? `up to ${TASK_FIVE_HOUR_PCT}% of a 5-hour window, then it pauses` : `${formatDollars(input.perTaskUsd)} a task`} · it works while this terminal is open`,
		],
		["[Enter] start   [Esc] not now"],
	];
}

/** The line while it works. */
export function formatFirstTaskWorking(task: Pick<Task, "title" | "status" | "attempts">, elapsedMs: number): string {
	const what = task.status === "queued" ? "Getting ready" : "Working";
	const attempt = task.attempts > 0 ? ` · attempt ${task.attempts + 1}` : "";
	return `● ${what}: ${task.title} · ${formatElapsed(elapsedMs)}${attempt}`;
}

/**
 * The receipt once the task ends: what changed, the proof, the cost and time, and what was not done.
 *
 * **Amendment, 1 Nov 2026 (design spec H1, decision 4).** On a Claude or ChatGPT plan the receipt says no dollars: AI
 * usage is plan limits, never dollars. The cost follows only on an API key (`onPlan` false or unknown).
 */
export function formatFirstTaskReceipt(task: Task, options: { onPlan?: boolean } = {}): string[] {
	const startedAt = task.startedAt ?? task.history[0]?.startedAt ?? task.createdAt;
	const elapsed = formatElapsed((task.finishedAt ?? task.updatedAt) - startedAt);
	const spent = task.history.reduce((sum, record) => sum + (record.costUsd ?? 0), 0);
	const cost = spent > 0 && options.onPlan !== true ? ` · $${spent.toFixed(2)}` : "";
	const last = task.history.at(-1);
	if (task.status === "verified") {
		const diff = last?.diff;
		const passed = (last?.gates ?? []).filter((gate) => gate.exitCode === 0 && !gate.timedOut);
		const setUp = task.setUpChecks;
		const proof =
			passed.length > 0
				? passed.map((gate) => `✓ ${ownCommand(gate.command)}`).join("  ")
				: setUp
					? `✓ Relay's setup found the project's own test passing`
					: "✓ checked by the queue";
		const where = task.pullRequest
			? `Pull request  #${task.pullRequest.number} ${task.pullRequest.url}`
			: `Branch    ${task.branch}`;
		return [
			`✓ Done: ${task.title}  in ${elapsed}${cost}`,
			...(diff
				? [`  Changed   ${diff.files} file${diff.files === 1 ? "" : "s"} +${diff.added} -${diff.deleted}`]
				: []),
			`  Proof     ${proof}`,
			`  ${where}`,
			`  Not done  ${task.publishError ? `the pull request: ${task.publishError}` : "nothing"}`,
			"",
			"That's your first proven change. Next time, hand me something bigger.",
		];
	}
	if (task.status === "removed") {
		return [`■ ${task.title} was taken off the queue${task.removedReason ? `: ${task.removedReason}` : "."}`];
	}
	return [
		`■ Not done yet: ${task.title}  in ${elapsed}${cost}`,
		`  Why       ${task.parkedReason ?? task.lastFailure ?? "no attempt passed the checks"}`,
		`  Kept on   branch ${task.branch}`,
		`  ${APP_NAME} queue retry ${task.id} tries again.`,
	];
}

/* ── the controller ─────────────────────────────────────────────────────── */

export interface FirstTaskHost {
	/** Where the offer, the plan and the receipt go: the chat. */
	container: Container;
	requestRender(): void;
	focus(component: Component & Focusable): void;
	focusEditor(): void;
	/** Hands a key the plan stepped aside for to the editor. */
	typeIntoEditor(key: string): void;
	cwd: string;
	supervisorHome: string;
	/** The per-task cap in force (policies.json), for the plan. */
	perTaskUsd: () => Promise<number | undefined>;
	/** Added 30 Oct 2026 (D-107). The chat runs on a Claude or ChatGPT plan: the budget is a share of it, not dollars. */
	onPlan?: () => boolean;
	/**
	 * Starts the queue's run for the repository, attached to this process (D-64), on the chat's model (`model`, the
	 * chat's `provider/id`) so the first task runs on what the chat is connected to.
	 */
	startRun: (input: {
		repoPath: string;
		queueDir: string;
		env?: NodeJS.ProcessEnv;
		model?: string;
	}) => Promise<UnattendedStart>;
	/** The chat's model as `provider/id`, when it has one. Added 30 Oct 2026 (first-run fixes). */
	chatModel?: () => string | undefined;
	/**
	 * Gets Python ready for the task (the worker's tool is ipython), saying each step it takes. Resolves once it is
	 * ready; rejects with why it could not be. Added 30 Oct 2026 (first-run fixes).
	 */
	preparePython?: (onProgress: (step: string) => void) => Promise<void>;
	/**
	 * Added 30 Oct 2026 (the canvas stack's wiring, O09): told when the offer of starters opens (`count` of them) and
	 * when it is put aside, so the chat's prompt says "describe a task, or type 1–3 to pick one · @ to mention a file"
	 * and the keys row points at where plan usage lives from now on.
	 */
	onOffer?: (open: boolean, count: number) => void;
	suggest?: (options: SuggestFirstTasksOptions) => Promise<FirstTaskSuggestions>;
	env?: NodeJS.ProcessEnv;
	now?: () => number;
	pollMs?: number;
	/** First run's agents, setup time and plan usage, for the offer's stepper and estimates (O09). */
	context?: FirstTaskOfferContext;
}

/** The plan before anything runs: Enter starts it, Esc leaves it queued, any other key goes back to typing. */
class FirstTaskPlanComponent implements Component, Focusable {
	focused = false;

	private settled = false;

	constructor(
		private readonly groups: string[][],
		private readonly onAction: (action: "start" | "not-now" | "type", key?: string) => void,
	) {}

	invalidate(): void {}

	/** The plan stays in the chat as it was answered: its keys give way to what was chosen. */
	settle(answer: string): void {
		this.settled = true;
		this.groups[this.groups.length - 1] = [answer];
	}

	handleInput(data: string): void {
		if (this.settled) return;
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.confirm")) this.onAction("start");
		else if (kb.matches(data, "tui.select.cancel")) this.onAction("not-now");
		else this.onAction("type", data);
	}

	render(width: number): string[] {
		const inner = Math.max(4, width - 4);
		const lines: string[] = [""];
		for (const [index, group] of this.groups.entries()) {
			if (index > 0) lines.push("");
			for (const row of group) {
				const styled =
					index === 0
						? theme.bold(theme.fg("text", row))
						: index === this.groups.length - 1
							? theme.fg("muted", row)
							: theme.fg("text", row);
				for (const line of wrapTextWithAnsi(styled, inner)) lines.push(`  ${line}`);
			}
		}
		return lines;
	}
}

/**
 * The first task in the chat: the offer, the pick, the plan, the run and the receipt. One per first run; it lives as
 * long as the chat.
 */
export class FirstTaskController {
	private found: FirstTaskFound | undefined;
	private offerOpen = false;
	private plan: FirstTaskPlanComponent | undefined;
	private working: Component[] | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(private readonly host: FirstTaskHost) {}

	/** Reads what to offer and shows it in the chat. Never throws: a failure is one line, and the chat goes on. */
	async offer(): Promise<void> {
		const looking = this.say(theme.fg("dim", "Looking for a first task here…"));
		let found: FirstTaskFound;
		try {
			found = await readFirstTasks(this.host.cwd, {
				supervisorHome: this.host.supervisorHome,
				...(this.host.suggest ? { suggest: this.host.suggest } : {}),
			});
		} catch {
			found = { kind: "nothing", line: "Type what you want me to do." };
		}
		if (this.disposed) return;
		for (const component of looking) this.host.container.removeChild(component);
		this.found = found;
		this.offerOpen = found.kind !== "nothing";
		this.host.onOffer?.(found.kind === "suggestions", found.kind === "suggestions" ? found.suggestions.length : 0);
		if (found.kind === "suggestions" || this.host.context?.setupMs !== undefined) {
			// As drawn (O09): the stepper's last stage, then the starters with their estimates, flush left.
			this.host.container.addChild(new Spacer(1));
			this.host.container.addChild(new FirstTaskOfferBlock(found, this.host.context ?? {}));
			this.host.requestRender();
			return;
		}
		const lines = formatFirstTaskOffer(found, this.host.context);
		for (const [index, line] of lines.entries()) this.say(styleOfferLine(line), index === 0 ? 1 : 0);
		this.host.requestRender();
	}

	/** Whether what was submitted picks one of the offer's numbers. Anything else puts the offer aside. */
	isPick(text: string): boolean {
		if (!this.offerOpen) return false;
		if (readFirstTaskPick(text, this.found) !== undefined) return true;
		this.closeOffer();
		return false;
	}

	/** Adds the picked task to the queue and shows its plan. */
	async pick(text: string): Promise<void> {
		const number = readFirstTaskPick(text, this.found);
		const found = this.found;
		if (number === undefined || !found || found.kind === "nothing" || !this.offerOpen) return;
		this.closeOffer();
		try {
			const prepared = await this.prepare(found, number);
			if (this.disposed) return;
			this.showPlan(prepared);
		} catch (error) {
			this.say(
				theme.fg("warning", `I couldn't start that: ${error instanceof Error ? error.message : String(error)}`),
			);
		}
	}

	dispose(): void {
		if (this.offerOpen) this.closeOffer();
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** The offer is put aside: the prompt says what it always says again. */
	private closeOffer(): void {
		this.offerOpen = false;
		this.host.onOffer?.(false, 0);
	}

	private async prepare(
		found: Exclude<FirstTaskFound, { kind: "nothing" }>,
		number: number,
	): Promise<FirstTaskRun & { checks: string[]; checksGreen?: boolean; setUp: boolean; name: string }> {
		if (found.kind === "set-up") {
			await startGit(found.folder, found.git);
			const identity = await resolveRepoIdentity(found.folder);
			const queueDir = queueDirFor(this.host.supervisorHome, identity);
			const store = await QueueStore.init(queueDir, {
				repo: identity,
				baseBranch: await defaultBaseBranch(identity.path),
			});
			const { task } = await store.addTask({ ...SET_UP_TASK });
			const env = this.host.env ?? process.env;
			const fresh = env[FRESH_SETUP_ENV]?.trim() === "0" ? {} : { env: { ...env, [FRESH_SETUP_ENV]: "1" } };
			return { identity, queueDir, task, ...fresh, checks: [], setUp: true, name: found.name };
		}
		const suggestion = found.suggestions[number - 1];
		if (!suggestion) throw new Error(`there is no suggestion ${number}`);
		const queueDir = queueDirFor(this.host.supervisorHome, found.identity);
		const store = await QueueStore.init(queueDir, {
			repo: found.identity,
			baseBranch: await defaultBaseBranch(found.identity.path),
		});
		const { task } = await store.addTask(suggestion.task);
		const blueprint = await loadBlueprint(found.identity.path).catch(() => undefined);
		// No blueprint yet: the commands first run found and ran on main are the proof, not a search still to come.
		const proof = this.host.context?.proof;
		const fromFirstRun = !blueprint && proof !== undefined && proof.commands.length > 0;
		return {
			identity: found.identity,
			queueDir,
			task,
			checks: blueprint ? gateCommands(blueprint).map(ownCommand) : fromFirstRun ? [...proof.commands] : [],
			...(fromFirstRun && proof.green ? { checksGreen: true } : {}),
			setUp: false,
			name: found.name,
		};
	}

	private showPlan(
		prepared: FirstTaskRun & { checks: string[]; checksGreen?: boolean; setUp: boolean; name: string },
	): void {
		void this.host.perTaskUsd().then((perTaskUsd) => {
			if (this.disposed) return;
			const groups = formatFirstTaskPlan({
				title: prepared.task.title,
				checks: prepared.checks,
				...(prepared.checksGreen ? { checksGreen: true } : {}),
				setUp: prepared.setUp,
				name: prepared.name,
				perTaskUsd,
				onPlan: this.host.onPlan?.() === true,
			});
			const plan = new FirstTaskPlanComponent(groups, (action, key) => {
				if (action === "start") {
					this.closePlan("Started.");
					void this.start(prepared);
					return;
				}
				// Esc, or any other key (the person going back to typing): the task stays queued, and the key reaches the
				// editor.
				this.closePlan("Not now.");
				this.say(
					theme.fg(
						"muted",
						`It's in your queue, not started. ${APP_NAME} queue run starts it, or just type what you want.`,
					),
				);
				if (action === "type" && key !== undefined) this.host.typeIntoEditor(key);
			});
			this.plan = plan;
			this.host.container.addChild(plan);
			this.host.focus(plan);
			this.host.requestRender();
		});
	}

	private closePlan(answer: string): void {
		this.plan?.settle(answer);
		this.plan = undefined;
		this.host.focusEditor();
		this.host.requestRender();
	}

	private async start(run: FirstTaskRun): Promise<void> {
		const now = () => this.host.now?.() ?? Date.now();
		if (!(await this.waitForPython(now))) return;
		const startedAt = now();
		const logFile = join(run.queueDir, "runs", "unattended.log");
		// Where this run's lines start in the log, so the cause of an early stop is this run's, not an earlier one's.
		const logStart = fileSize(logFile);
		try {
			const model = this.host.chatModel?.();
			const started = await this.host.startRun({
				repoPath: run.identity.path,
				queueDir: run.queueDir,
				...(run.env ? { env: run.env } : {}),
				...(model ? { model } : {}),
			});
			if (started.alreadyRunning) {
				this.say(theme.fg("muted", "A run is already working this queue; your task is in it."));
			}
		} catch (error) {
			this.say(
				theme.fg("warning", `I couldn't start it: ${error instanceof Error ? error.message : String(error)}`),
			);
			return;
		}
		const working = new Text(theme.fg("success", formatFirstTaskWorking(run.task, 0)), 1, 0);
		this.working = [new Spacer(1), working];
		for (const component of this.working) this.host.container.addChild(component);
		this.host.requestRender();
		const store = new QueueStore(run.queueDir);
		let looking = false;
		const look = async () => {
			if (looking || this.disposed) return;
			looking = true;
			try {
				const task = (await store.read()).tasks.find((each) => each.id === run.task.id);
				if (!task) return;
				if (task.status === "verified" || task.status === "parked" || task.status === "removed") {
					this.finish(task);
					return;
				}
				working.setText(theme.fg("success", formatFirstTaskWorking(task, now() - startedAt)));
				if (
					task.status === "queued" &&
					now() - startedAt > RUN_GONE_MS &&
					(await runningSupervisorPid(run.queueDir)) === undefined
				) {
					this.stopWatching();
					working.setText(theme.fg("warning", formatRunStopped(readRunCause(logFile, logStart))));
				}
				this.host.requestRender();
			} catch {
				// A queue file mid-write reads again next time.
			} finally {
				looking = false;
			}
		};
		this.timer = setInterval(() => void look(), this.host.pollMs ?? FIRST_TASK_POLL_MS);
		this.timer.unref?.();
	}

	/**
	 * The worker's only tool is ipython, so the task waits for Python, with a line saying what it is doing and how long
	 * it has taken (first-run fixes, 30 Oct 2026). Ready already, it says nothing. False when it could not be made ready:
	 * the line says why, and the task stays queued.
	 */
	private async waitForPython(now: () => number): Promise<boolean> {
		const prepare = this.host.preparePython;
		if (!prepare) return true;
		const startedAt = now();
		let step = "checking";
		let line: Text | undefined;
		const show = () => {
			line ??= (() => {
				const text = new Text("", 1, 0);
				this.host.container.addChild(new Spacer(1));
				this.host.container.addChild(text);
				return text;
			})();
			line.setText(theme.fg("muted", formatPythonWait(step, now() - startedAt)));
			this.host.requestRender();
		};
		// Said only when it takes a moment: a Python that is ready answers at once.
		const timer = setInterval(show, 1000);
		timer.unref?.();
		try {
			await prepare((next) => {
				step = next;
				show();
			});
			if (line)
				line.setText(theme.fg("success", `✓ Python ready for your task · ${formatElapsed(now() - startedAt)}`));
			this.host.requestRender();
			return true;
		} catch (error) {
			const why = error instanceof Error ? error.message.split("\n")[0] : String(error);
			this.say(
				theme.fg(
					"warning",
					`Your task needs Python, and it couldn't be set up: ${why} It's in your queue, not started; ${APP_NAME} queue run starts it once Python works.`,
				),
			);
			return false;
		} finally {
			clearInterval(timer);
		}
	}

	private finish(task: Task): void {
		this.stopWatching();
		for (const component of this.working ?? []) this.host.container.removeChild(component);
		this.working = undefined;
		const [lead, ...rest] = formatFirstTaskReceipt(task, { onPlan: this.host.onPlan?.() === true });
		const good = task.status === "verified";
		this.say(good ? theme.fg("success", lead ?? "") : theme.fg("warning", lead ?? ""));
		for (const line of rest) this.say(theme.fg(line.startsWith("That's") ? "muted" : "text", line), 0);
		this.host.requestRender();
	}

	private stopWatching(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** One line in the chat, after a blank one unless `gap` is 0. */
	private say(text: string, gap = 1): Component[] {
		const added: Component[] = [...(gap > 0 ? [new Spacer(gap)] : []), new Text(text, 1, 0)];
		for (const component of added) this.host.container.addChild(component);
		this.host.requestRender();
		return added;
	}
}

/**
 * O09's keys row, between the prompt and the status line while the offer is open: the prompt's keys, then "new: your
 * plan usage lives here from now on ↘" pointing at the status line's meter.
 */
export class FirstTaskKeysHint implements Component {
	invalidate(): void {}

	render(width: number): string[] {
		return [firstTaskKeysRow(width)];
	}
}

/** The offer of starters as the canvas draws it (O09), from onboarding-canvas.ts. */
export class FirstTaskOfferBlock implements Component {
	constructor(
		private readonly found: FirstTaskFound,
		private readonly context: FirstTaskOfferContext,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const agents = this.context.agents ?? [];
		const found = this.found;
		const rows: string[] = [];
		if (this.context.foldedAbove?.length) rows.push(...this.context.foldedAbove, "");
		if (this.context.setupMs !== undefined) {
			rows.push(stepperRow(3, `Setup done in ${formatSetupTime(this.context.setupMs)}`, { noteGreen: true }), "");
		}
		if (found.kind !== "suggestions") {
			// Nothing found, or an empty folder: what the offer says, under the stepper (O09's frame).
			for (const line of formatFirstTaskOffer(found, { ...this.context, setupMs: undefined })) {
				rows.push(...wrapTextWithAnsi(styleOfferLine(line), Math.max(20, width - 2)).map((row) => `  ${row}`));
			}
			return rows;
		}
		const first = found.suggestions[0]?.kind ?? "todo";
		rows.push(
			...firstTaskRows(width, {
				repoName: shortName(found.name),
				estimate: `${formatStarterEstimate(first)}${leadShare(first, agents)}`.replace(/^ · /u, ""),
				selected: 0,
				starters: found.suggestions.map((suggestion) => {
					const [minutes, ...usage] = formatStarterEstimate(suggestion.kind, agents).split(" · ");
					return {
						...starterWords(suggestion),
						minutes,
						...(usage.length > 0 ? { usage: usage.join(" · ") } : {}),
					};
				}),
			}),
		);
		return rows;
	}
}

/**
 * A starter's two lines as O09 words them. A file's one TODO or FIXME is named where it is and quoted: "Finish the TODO
 * in src/api/export.ts:88" over "\"TODO: stream rows instead of buffering the whole file\"". Every other starter keeps
 * the suggester's own words.
 */
export function starterWords(suggestion: TaskSuggestion): { title: string; why: string } {
	const note = suggestion.kind === "todo" ? suggestion.note : undefined;
	if (!note) return { title: suggestion.title, why: suggestion.why };
	const at = suggestion.files[0];
	return {
		title: `Finish the ${note.marker} in ${at}:${note.line}`,
		why: `"${note.marker}${note.text ? `: ${note.text}` : ""}"`,
	};
}

/** One line of the offer, styled by what it is: the stepper, the lead, a starter, its reason, the keys. */
function styleOfferLine(line: string): string {
	if (/^[✓●○] Sign in/u.test(line)) {
		return line
			.split("   ")
			.map((part) =>
				part.startsWith("✓")
					? theme.fg("success", part)
					: part.startsWith("●")
						? theme.bold(theme.fg("accent", part))
						: theme.fg("muted", part),
			)
			.join("   ");
	}
	if (line.startsWith("● ")) {
		const [lead, rest] = [line.slice(0, line.indexOf("   ")), line.slice(line.indexOf("   "))];
		return `${theme.fg("accent", "●")}${theme.bold(theme.fg("text", lead.slice(1)))}${theme.fg("muted", rest)}`;
	}
	if (/^\d\. /u.test(line)) {
		const cut = line.lastIndexOf("   ");
		return `  ${theme.fg("text", line.slice(0, cut))}${theme.fg("muted", line.slice(cut))}`;
	}
	if (line.startsWith("   ")) return `  ${theme.fg("dim", line)}`;
	if (line.startsWith("›")) return theme.fg("muted", line);
	if (line.startsWith("new: ")) return theme.fg("dim", line);
	return theme.fg("text", line);
}

/** git for the empty folder: a repository, and a first commit the queue can branch from. */
async function startGit(folder: string, state: "none" | "no-commits" | "ready"): Promise<void> {
	if (state === "ready") return;
	const git = (args: string[]) =>
		execFileAsync("git", args, { cwd: folder, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
	if (state === "none") await git(["init", "-q", "-b", "main"]);
	const named = await git(["config", "user.email"]).then(
		({ stdout }) => stdout.trim() !== "",
		() => false,
	);
	await git([
		...(named ? [] : ["-c", "user.name=Relay", "-c", "user.email=relay@localhost"]),
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-q",
		"--allow-empty",
		"-m",
		"Start the project",
	]);
}

async function hasCommit(repo: string): Promise<boolean> {
	try {
		await execFileAsync("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo });
		return true;
	} catch {
		return false;
	}
}

/** Nothing in it but git's own folder and the Mac's .DS_Store. */
function folderIsEmpty(folder: string): boolean {
	try {
		return readdirSync(folder).every((entry) => entry === ".git" || entry === ".DS_Store");
	} catch {
		return false;
	}
}

function folderName(folder: string): string {
	return folder.split(/[\\/]/u).filter(Boolean).at(-1) ?? folder;
}

/** "acme/api" reads as "api" in the offer's sentence, as the mockup names the repository. */
function shortName(name: string): string {
	return name.split("/").at(-1) ?? name;
}

/**
 * The line while the task waits for Python (first-run fixes, 30 Oct 2026): the one-time size, the step it is on, and
 * the time so far. "about 230 MB" is the environment on disk once ready (Python 3.11 and the packages the worker's
 * cells use), measured on macOS arm64.
 */
export function formatPythonWait(step: string, elapsedMs: number): string {
	return `● Getting Python ready for your task (one-time, about ${PYTHON_SETUP_MB} MB) · ${step.replace(/^›\s*/u, "").replace(/…$/u, "")} · ${formatElapsed(elapsedMs)}`;
}

/** The one-time Python environment's size on disk, in MB. */
export const PYTHON_SETUP_MB = 230;

/**
 * Why the run ended before it took the task, from the lines it wrote to its log since it started: the last line that
 * says something went wrong, without its timestamp, "Error: " or a stack trace. Undefined when the log says nothing.
 */
export function runStopCause(logText: string): string | undefined {
	const lines = logText
		.split("\n")
		.map((line) => line.trim())
		.filter(
			(line) =>
				line !== "" &&
				!line.startsWith("at ") &&
				!/^Queue for /u.test(line) &&
				!/^last run report/u.test(line) &&
				!/^\^+$/u.test(line),
		)
		.map((line) => line.replace(/^\[[^\]]+\]\s*/u, "").replace(/^(?:Error|error):\s*/u, ""));
	const wrong = lines.filter((line) =>
		/\b(no model|not|cannot|can't|couldn't|failed|error|refused|unknown|off)\b/iu.test(line),
	);
	return (wrong.at(-1) ?? lines.at(-1))?.slice(0, 300);
}

/** The line when the run ended without the task: the cause, then how to start it again. */
export function formatRunStopped(cause: string | undefined): string {
	const again = `${APP_NAME} queue run starts it again; ${APP_NAME} queue list shows where it is.`;
	if (!cause) return `The run stopped before it took your task. ${again}`;
	return `The run stopped before it took your task: ${cause.replace(/\.$/u, "")}. Your task is still queued; ${again}`;
}

function readRunCause(logFile: string, from: number): string | undefined {
	try {
		return runStopCause(readFileSync(logFile).subarray(from).toString("utf8"));
	} catch {
		return undefined;
	}
}

function fileSize(file: string): number {
	try {
		return statSync(file).size;
	} catch {
		return 0;
	}
}

function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	if (minutes === 0) return `${seconds}s`;
	return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}
