/**
 * THE HONEST STOP CARD (C10, T15, P5; wave 2 of the redesign, C-e, 30 Oct 2026; drawn as the canvas draws it, 30 Oct
 * 2026). A task stopped without a proven attempt, and the card says why, whose side it is on, what each agent tried, and
 * the one thing that gets it proven, from the task's structured stop (E6, `TaskView.stop`):
 *
 *   - From 140 columns (Chat UI · full, C10): a red box with Cause, Level, How, Tests, Not verified, Scope and Log, what
 *     each agent tried (with its branch, and any provider error it rode out: "claude also hit Anthropic overloaded (529)
 *     at 10:42 · … · attempt 2/10 worked · nothing lost"), "To get this proven" with the command and what it costs, then
 *     "Retry #214 with WebKit?" in its own box.
 *   - Below 140 (Terminal wireframes, T15): flat rows (Cause and Whose, each agent, Used, Kept, Next), the one line the
 *     notification said ("Sent once, bell: relay · #214 stopped (codex, claude): "couldn't reproduce, no WebKit"" —
 *     decision 11: the bell only, until phone push exists), and "? Add WebKit and retry now?   Y yes …   n no   b check
 *     out the closest branch".
 *   - A stop for a package the person's rules don't allow (P5, `needs-package`), at any width: the bug is real, what was
 *     kept, what it used, the package, and "1. Allow iconv-lite for this task and finish it 2. Try without a new
 *     package 3. Leave it — I'll take it from relay/224".
 *
 * Every choice is a verb the chat already has: the stop's own `next` command when every step of it is a task verb
 * (`relay snapshot --add webkit && relay retry 214`), `/retry`, a branch put in the prompt to check out, or `/stop`. The
 * main-is-red stop is its own card (`red-main-card.ts`, T22).
 */

import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { getNotifyHub, type NotifyResult, type TaskTransition } from "../../../core/notify/index.js";
import { PLAN_LABELS } from "../../../core/relay-account/plan.js";
import { isNoTaskLimit } from "../../../core/relay-credits/limits.js";
import type { ArmView, StopWhose, TaskView } from "../../../core/tasks/view.js";
import { theme } from "../theme/theme.js";
import {
	agentChip,
	BOX_RULE,
	box,
	boxed,
	CHOICE_BOX_MIN_COLUMNS,
	files,
	labelled,
	pad,
	planWord,
	taskTook,
	usageName,
} from "./card-frame.js";
import {
	type CardChoice,
	type CardContext,
	type CardMenu,
	ChatCard,
	clockWords,
	cutCells,
	stepsOfCommand,
} from "./chat-card.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { projectChecks } from "./proven-card.js";

/** C10 "Cause … · Relay's setup, not the agents' code or a provider": whose side, in the box's short words. */
export const WHOSE_SHORT: Readonly<Record<StopWhose, string>> = {
	relay: "Relay's setup, not the agents' code or a provider",
	agents: "the agents' changes, not Relay's setup or a provider",
	provider: "the provider's, not yours, the agents' or Relay's",
	repo: "your main, before any agent ran · not the agents' or Relay's",
	you: "not an agent or Relay error",
};

/** T15 "Whose": the side the stop is on, as a sentence. */
export const WHOSE_WORDS: Readonly<Record<StopWhose, string>> = {
	relay: "Relay's snapshot setup, not your code, the agents or the providers.",
	agents: "the agents' changes, which didn't pass Relay's checks. Not Relay or a provider.",
	provider: "the model provider's, not yours, the agents' or Relay's.",
	repo: "your repository's main, before any agent ran. Not the agents' or Relay's.",
	you: "your rules or your choice. Not an agent or Relay error.",
};

/** Values in the flat card fold at this measure, as T15 draws its Cause. */
const MEASURE = 108;

/** Who is told when a card says a task stopped. The chat's notification hub unless a test gives its own. */
let bellOf: () => { notify(transition: TaskTransition): NotifyResult } | undefined = getNotifyHub;

/** Tests: tell this instead of the chat's hub. */
export function setStopBell(bell: typeof bellOf): void {
	bellOf = bell;
}

/** "used Claude 8% · codex 7% of a 5h window (task budget 25%)": what the task used of each plan. */
export function usedWords(arms: readonly ArmView[]): string {
	const used = byUsage(arms).map((arm) => `${usageName(arm.name)} ${arm.usage5hPct}%`);
	return used.length > 0 ? `used ${used.join(" · ")} of a 5h window (task budget 25%)` : "";
}

/** The agents that used some of their plan, the most first. */
function byUsage(arms: readonly ArmView[]): ArmView[] {
	return arms
		.filter((arm) => arm.usage5hPct !== undefined)
		.sort((left, right) => (right.usage5hPct ?? 0) - (left.usage5hPct ?? 0));
}

/** How long a task took, from its first agent to its end. */
export function tookWords(view: TaskView): string | undefined {
	const { finishedAt, updatedAt } = view.times;
	return taskTook(view, finishedAt ?? updatedAt);
}

/**
 * A stop on Relay's credits (D-118): at the task's spend limit, or out of credits. Its words are about money and the
 * limit, never a plan's 5-hour window, and an agent cut off there did not fail its proof: it was stopped (20 Nov 2026).
 */
export function creditStop(view: TaskView): "spend-limit" | "out-of-credits" | undefined {
	const kind = view.stop?.kind;
	return kind === "spend-limit" || kind === "out-of-credits" ? kind : undefined;
}

/** The limit a spend-limit stop goes on with, from its `next` (`relay retry t0003 --limit 1.50`), when it raises one. */
function raisedLimit(view: TaskView): string | undefined {
	const found = /--limit\s+\$?(\d+(?:\.\d+)?)/u.exec(view.stop?.next ?? "");
	return found ? `$${Number(found[1]).toFixed(2)}` : undefined;
}

/** The retry choice's words: a plan's window for a plan's task, the credits for a task on Relay's models. */
function retryWords(view: TaskView, missing: string | undefined): { label: string; detail: string } {
	const credits = creditStop(view);
	if (credits === "out-of-credits")
		return { label: "Top up and go on", detail: "on your Relay credits, its work kept" };
	if (credits === "spend-limit") {
		const limit = raisedLimit(view);
		return limit
			? { label: `Go on with a ${limit} limit`, detail: `on your Relay credits · ${limit} a task from now on` }
			: { label: "Go on", detail: "on your Relay credits, from where it stopped" };
	}
	return { label: missing ? `Add ${missing} and retry` : "Retry", detail: "up to 25% of a 5-hour window again" };
}

/** "$5", "$0.50": a limit as the stop's keys say it. */
function shortDollars(usd: number): string {
	return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

/**
 * A stop at the task's spend limit on Relay's models (23 Nov 2026): one row of keys at every width, each one key.
 *
 *     ? Go on with fix-login?   G go on at $5   r raise to $10   o no limit   n not now
 *
 * On a paid plan, G goes on with the same limit (each try has its own, D-120), r gives this task twice it and o takes
 * this task's limit off (`relay retry --limit`, `--no-limit`: this task only). On Free the limit stays $0.50: G goes on
 * for another $0.50, and the row says Pro and Team can raise it. The cause above says the person's own plan runs it for
 * nothing.
 */
export function spendLimitMenu(view: TaskView): CardMenu {
	const ref = taskRef(view);
	const stop = view.stop;
	const retry = (args: string): CardChoice["action"] => ({ kind: "verbs", steps: [{ verb: "retry", args }] });
	const limit = stop?.limit?.usd ?? Number(/its \$(\d+(?:\.\d+)?)/u.exec(stop?.cause ?? "")?.[1] ?? Number.NaN);
	const adjustable = stop?.limit?.adjustable ?? /--limit\s/u.test(stop?.next ?? "");
	const at = Number.isFinite(limit) && !isNoTaskLimit(limit) ? shortDollars(limit) : undefined;
	const raised = raisedLimit(view);
	const raisedShort = raised ? shortDollars(Number(raised.slice(1))) : undefined;
	const choices: CardChoice[] = [
		{
			key: "G",
			label: adjustable ? (at ? `go on at ${at}` : "go on") : at ? `go on for another ${at}` : "go on",
			action: retry(ref),
			done: `→ ${APP_NAME} retry ${ref}`,
		},
	];
	if (adjustable && raised && raisedShort) {
		choices.push({
			key: "r",
			label: `raise to ${raisedShort}`,
			action: retry(`${ref} --limit ${Number(raised.slice(1)).toFixed(2)}`),
			done: `→ ${APP_NAME} retry ${ref} --limit ${Number(raised.slice(1)).toFixed(2)}`,
		});
	}
	if (adjustable && at) {
		choices.push({
			key: "o",
			label: "no limit",
			action: retry(`${ref} --no-limit`),
			done: `→ ${APP_NAME} retry ${ref} --no-limit`,
		});
	}
	choices.push({
		key: "n",
		label: "not now",
		action: { kind: "later" },
		done: "Left as it is. It stays in Needs you.",
	});
	return {
		style: "keys",
		title: `Go on with ${view.name}?`,
		choices,
		...(adjustable
			? {}
			: {
					trailer: `${PLAN_LABELS.free} stops each task at ${at ?? "$0.50"}; Pro and Team can raise it or take it off`,
				}),
	};
}

/** One agent's end, as C10's row says it: "proof failed ✗" and why. */
function verdictOf(arm: ArmView, credits?: "spend-limit" | "out-of-credits"): { verdict: string; failed: boolean } {
	const ended = arm.ended;
	if (!ended) return { verdict: "not verified · stopped with the task", failed: false };
	// Stopped at the limit or at zero credits: its checks ran on unfinished work, so that is no failed proof.
	if (credits && ended.proven !== true) {
		return {
			verdict:
				credits === "spend-limit"
					? "stopped at the spend limit · not verified"
					: "paused, out of credits · not verified",
			failed: false,
		};
	}
	if (ended.proven === false) return { verdict: "proof failed ✗", failed: true };
	if (ended.proven === true) return { verdict: "proven ✓", failed: false };
	return { verdict: ended.ending === "superseded" ? "stopped" : `${ended.ending} · not verified`, failed: false };
}

/** Words folded at `measure` columns. */
function fold(text: string, measure: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of text.split(/\s+/u).filter((each) => each)) {
		if (line && line.length + 1 + word.length > measure) {
			lines.push(line);
			line = word;
		} else line = line ? `${line} ${word}` : word;
	}
	if (line) lines.push(line);
	return lines;
}

/** "~2 min to set up · then ~10 min · ~10% of Claude". */
function costWords(view: TaskView): string | undefined {
	const estimate = view.stop?.estimate;
	if (!estimate) return undefined;
	return [
		estimate.setupMin === undefined ? undefined : `~${estimate.setupMin} min to set up`,
		estimate.runMin === undefined
			? undefined
			: `${estimate.setupMin === undefined ? "" : "then "}~${estimate.runMin} min`,
		estimate.pct === undefined || !estimate.provider
			? undefined
			: `~${estimate.pct}% of ${planWord(estimate.provider)}`,
	]
		.filter((word): word is string => !!word)
		.join(" · ");
}

export class StopCard extends ChatCard {
	/** What the bell said for this stop, when it was told (T15's "Sent once"). */
	private told: string | undefined;

	constructor(host: ChatSurfaceHost, view: TaskView, board: Parameters<ChatCard["update"]>[1]) {
		super(host, view, board);
		const short = view.stop?.short ?? view.stop?.cause ?? "stopped";
		const agents = view.arms.map((arm) => arm.name).join(", ");
		const result = bellOf()?.notify({
			kind: "stopped",
			task: view.name,
			...(agents ? { agent: agents } : {}),
			detail: short,
		});
		// Told now, or already told by the run in this chat (the hub says each transition once).
		if (result) this.told = `${APP_NAME} · ${view.name} stopped${agents ? ` (${agents})` : ""}: "${short}"`;
	}

	protected override fits(view: TaskView): boolean {
		return view.state === "stopped";
	}

	/** T15: "#214 stopped" on the status line while this card is the last thing in the chat. */
	override statusWords(): string | undefined {
		if (this.isFrozen() || this.view.state !== "stopped") return undefined;
		return `${this.view.name} stopped`;
	}

	protected override endWords(view: TaskView): string | undefined {
		return view.state === "queued" || view.state === "running" ? `${view.name} is back in the queue.` : undefined;
	}

	private closest(): string | undefined {
		return (
			this.view.stop?.branch ??
			this.view.stop?.branches?.[0]?.branch ??
			this.view.arms.find((arm) => arm.branch)?.branch
		);
	}

	override menu(): CardMenu | undefined {
		const view = this.view;
		const stop = view.stop;
		const ref = taskRef(view);
		const steps = stop?.next ? stepsOfCommand(stop.next) : undefined;
		const retry: CardChoice["action"] = steps
			? { kind: "verbs", steps }
			: { kind: "verbs", steps: [{ verb: "retry", args: ref }] };
		const closest = this.closest();
		const checkout: CardChoice["action"] = { kind: "prefill", text: `!git switch ${closest ?? view.branch}` };
		if (stop?.kind === "spend-limit") return spendLimitMenu(view);
		if (stop?.kind === "needs-package" && stop.package) {
			const cost = costWords(view);
			return {
				style: "box",
				tone: "accent",
				choices: [
					{
						label: `Allow ${stop.package.name} for this task and finish it`,
						...(cost ? { detail: `${cost} · same proof, then your CI` } : {}),
						action: retry,
						done: stop.next ? `→ ${stop.next}` : `→ ${APP_NAME} retry ${ref}`,
					},
					{
						label: "Try without a new package",
						action: { kind: "verbs", steps: [{ verb: "retry", args: ref }] },
						done: `→ ${APP_NAME} retry ${ref}`,
					},
					{
						label: `Leave it — I'll take it from ${closest ?? view.branch}`,
						action: { kind: "later" },
						done: `Left on ${closest ?? view.branch}.`,
					},
				],
				hint: "enter choose · esc decide later",
			};
		}
		const missing = stop?.missing;
		// P5 at 139 columns: the flat card, its choices in the accent box (round 2b); T15 at 137 asks in one row of keys.
		if (!boxed(this.width()) && this.width() >= CHOICE_BOX_MIN_COLUMNS) {
			return {
				style: "box",
				tone: "accent",
				choices: [
					{
						...retryWords(view, missing),
						action: retry,
						done: stop?.next ? `→ ${stop.next}` : `→ ${APP_NAME} retry ${ref}`,
					},
					...(closest
						? [
								{
									label: `Leave it — I'll take it from ${closest}`,
									action: checkout,
									done: "Press enter to check it out.",
								},
							]
						: []),
				],
				hint: "enter choose · esc decide later",
			};
		}
		if (!boxed(this.width())) {
			const setup = stop?.estimate?.setupMin;
			return {
				style: "keys",
				title: missing ? `Add ${missing} and retry now?` : `Retry ${view.name} now?`,
				choices: [
					{
						label: setup === undefined ? "yes" : `yes, ~${setup} min to rebuild the snapshot`,
						key: "Y",
						action: retry,
						done: stop?.next ? `→ ${stop.next}` : `→ ${APP_NAME} retry ${ref}`,
					},
					{ label: "no", key: "n", action: { kind: "later" }, done: "Left as it is. It stays in Needs you." },
					...(closest
						? [
								{
									label: "check out the closest branch",
									key: "b",
									action: checkout,
									done: "Press enter to check it out.",
								},
							]
						: []),
				],
			};
		}
		const words = retryWords(view, missing);
		const choices: CardChoice[] = [
			{
				label: `Yes, ${words.label.charAt(0).toLowerCase()}${words.label.slice(1)}`,
				detail: words.detail,
				action: retry,
				done: stop?.next ? `→ ${stop.next}` : `→ ${APP_NAME} retry ${ref}`,
			},
		];
		if (closest) {
			choices.push({
				label: `Check out the closest branch (${closest}) and take it from here`,
				action: checkout,
				done: "Press enter to check it out.",
			});
		}
		if (view.name.startsWith("#")) {
			choices.push({
				label: "Close it: reply on the issue that Relay can't take this one",
				action: { kind: "verbs", steps: [{ verb: "stop", args: ref }] },
			});
		}
		return {
			style: "box",
			title: creditStop(view)
				? `Go on with ${view.name}?`
				: missing
					? `Retry ${view.name} with ${missing}?`
					: `Retry ${view.name}?`,
			choices,
			hint: "↑↓ choose · enter confirm · l command log · esc back to chat",
			extra: [{ key: "l", action: { kind: "verbs", steps: [{ verb: "log", args: ref }] } }],
		};
	}

	protected rows(context: CardContext): string[] {
		// P5 is a package the person's rules don't allow (`stop.package`). A package missing from Relay's own sandbox
		// (`stop.missing`, C10's WebKit) is C10's red box at 140 columns, as its menu already is (round 2, 31 Oct 2026).
		const stop = this.view.stop;
		if (stop?.kind === "needs-package" && stop.package) return this.packageRows(context);
		return boxed(context.width) ? this.boxedRows(context) : this.flatRows(context);
	}

	/** C10: the red box. */
	private boxedRows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const proof = view.proof;
		const title = [
			theme.bold(theme.fg("error", "✗ Stopped")),
			theme.fg("text", ` ${view.name}`),
			theme.fg(
				"muted",
				[tookWords(view), usedWords(view.arms)]
					.filter((word): word is string => !!word)
					.map((word) => ` · ${word}`)
					.join(""),
			),
		].join("");
		const rows: string[] = [];
		const field = (label: string, value: string, colour: "muted" | "warning" | "error" = "muted") =>
			rows.push(`${theme.fg(colour, pad(label, 14))}${theme.fg("text", value)}`);
		const cause = [stop?.cause ?? "Relay did not say why", stop?.whose ? WHOSE_SHORT[stop.whose] : undefined]
			.filter((word) => word)
			.join(" · ");
		field("Cause", cause, "error");
		if (!proof?.level) {
			const became =
				view.arms.length === 1
					? "no pull request was opened"
					: view.arms.length === 2
						? "neither attempt became a pull request"
						: "no attempt became a pull request";
			field("Level", `none · nothing reached L1, so ${became}`);
		}
		const how = this.howWords();
		if (how) field("How", how);
		if (proof?.testsTouched !== undefined)
			field("Tests", `${proof.testsTouched} existing tests changed, skipped or deleted`);
		if (proof && proof.notVerified.length > 0) field("Not verified", proof.notVerified.join(" · "), "warning");
		const scope = this.scopeWords();
		if (scope) field("Scope", scope);
		field(
			"Log",
			`every command, by ${view.arms.length === 2 ? "both agents" : "the agents"} and by Relay: ${APP_NAME} log ${taskRef(view)}`,
		);
		const tried = view.arms.filter((arm) => arm.ended || arm.branch || arm.summary);
		if (tried.length > 0) {
			rows.push(BOX_RULE, theme.bold(theme.fg("text", "What each agent tried")));
			const column = Math.max(0, ...tried.map((arm) => (arm.summary ?? "").length)) + 5;
			for (const arm of tried) {
				const { verdict, failed } = verdictOf(arm, creditStop(view));
				const branch = arm.branch ?? stop?.branches?.find((each) => each.arm === arm.name)?.branch;
				const rest = [arm.ended?.why, branch].filter((word) => word).join(" · ");
				rows.push(
					` ${pad(agentChip(arm.name), 10)}${arm.summary ? theme.fg("text", pad(arm.summary, column)) : ""}${theme.fg(failed ? "error" : "muted", verdict)}${rest ? theme.fg("muted", ` · ${rest}`) : ""}`,
				);
			}
			for (const arm of view.arms) {
				for (const retry of arm.retries ?? []) {
					rows.push(
						`${theme.fg("muted", `${arm.name} also hit `)}${theme.fg("text", `${retry.provider} ${retry.error}`)}${theme.fg(
							"muted",
							` at ${clockWords(retry.at)} · the provider's, not yours · retried in ${Math.round(retry.waitMs / 1000)}s · attempt ${retry.attempt}/${retry.of} worked · nothing lost`,
						)}`,
					);
				}
			}
			for (const sentence of stop?.explain ?? []) rows.push(theme.fg("muted", sentence));
		}
		if (stop?.next) {
			rows.push(BOX_RULE, theme.bold(theme.fg("text", creditStop(view) ? "To go on" : "To get this proven")));
			if (stop.missing)
				rows.push(theme.fg("text", `Add ${stop.missing} to the sandbox, then retry with the same requirements:`));
			const cost = costWords(view);
			const line = `  ${theme.fg("text", pad(stop.next, Math.max(34, stop.next.length + 6)))}${cost ? theme.fg("muted", cost) : ""}`;
			rows.push("", theme.getSelectionBackgroundColor()(pad(line, Math.min(100, context.width - 4))), "");
		}
		const issue = view.name.startsWith("#") ? "The same explanation is on the issue on GitHub. " : "";
		rows.push(theme.fg("muted", `${issue}Nothing was merged or pushed to main.`));
		return box(context.width, "stopped", title, rows);
	}

	/** C10's How: what Relay ran, on whose commits, after how many repairs, and what came of it. */
	private howWords(): string | undefined {
		const view = this.view;
		const checks = view.proof?.checks ?? [];
		const ran = projectChecks(checks);
		if (!ran) return undefined;
		const both =
			view.arms.length === 2
				? "both final commits"
				: view.arms.length > 2
					? "every final commit"
					: "its final commit";
		const repairs =
			view.arms.length > 0 && view.arms.every((arm) => arm.repairs === 1)
				? `, after one repair${view.arms.length > 1 ? " each" : ""}`
				: "";
		const project = checks.filter((check) => check.kind === "project");
		const exit = project.every((check) => check.passed) ? "exit 0" : "exit 1";
		const reproduce = checks.find((check) => check.kind === "reproduce" && check.passed === false);
		const unreproduced = reproduce?.requirement ?? view.requirements[0]?.id;
		const but = reproduce && unreproduced ? `, but ${unreproduced} never had a failing test` : "";
		return `Relay ran ${ran} on ${both} in a clean copy${repairs} · ${exit}${but}`;
	}

	/** C10's Scope: each agent's files, then what the plan allowed. */
	private scopeWords(): string | undefined {
		const view = this.view;
		const scope = view.proof?.scope;
		const each = view.arms.filter((arm) => arm.change).map((arm) => `${arm.name} ${files(arm.change?.files ?? 0)}`);
		const parts = [
			...each,
			scope?.allInPlan ? "all in the plan" : undefined,
			scope?.newPackages === 0 ? "no new packages" : undefined,
		].filter((word): word is string => !!word);
		return parts.length > 0 ? parts.join(" · ") : undefined;
	}

	/** T15: flat rows. */
	private flatRows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const width = context.width;
		const repaired = view.arms.length > 0 && view.arms.every((arm) => arm.repairs === 1) ? " after one repair" : "";
		const took = tookWords(view);
		const lines = [
			"",
			`${theme.fg("error", "✗ stopped")}${theme.fg("text", ` · nothing was proven${repaired}`)}${took ? theme.fg("muted", ` · ${took}`) : ""}`,
			"",
		];
		const field = (label: string, value: string, quiet = false) => {
			// T00 rule 7: at 80 columns a value folds at the terminal's edge rather than being cut.
			const folded = fold(value, Math.min(MEASURE, width) - 12);
			folded.forEach((part, index) => {
				const text = quiet ? theme.fg("muted", part) : theme.fg("text", part);
				lines.push(cutCells(`  ${index === 0 ? labelled(label, 10, text) : `${" ".repeat(10)}${text}`}`, width));
			});
		};
		field("Cause", stop?.cause ?? "Relay did not say why");
		if (stop?.whose) {
			const normally =
				stop.whose === "relay" && view.arms.every((arm) => (arm.retries ?? []).length === 0)
					? ` ${view.arms.length === 2 ? "Both CLIs" : "The agents"} ran normally.`
					: "";
			field("Whose", `${WHOSE_WORDS[stop.whose]}${normally}`);
		}
		const tried = view.arms.filter((arm) => arm.ended || arm.branch);
		if (tried.length > 0) {
			lines.push("");
			const column = Math.max(0, ...tried.map((arm) => (arm.summary ?? "").length));
			for (const arm of tried) {
				const branch = arm.branch ?? stop?.branches?.find((each) => each.arm === arm.name)?.branch;
				const proven = arm.ended?.proven === true;
				const words = [
					"said done",
					proven ? "proven" : "not verified",
					arm.ended?.why,
					arm.summary ? pad(arm.summary, column) : undefined,
				].filter((word): word is string => !!word);
				lines.push(
					cutCells(
						`  ${theme.fg("text", pad(arm.name, 15))}${theme.fg(proven ? "success" : "error", proven ? "✓" : "✗")} ${theme.fg("muted", `${words.join(" · ")}${branch ? " · kept on " : ""}`)}${branch ? theme.fg("text", branch) : ""}`,
						width,
					),
				);
			}
		}
		lines.push("");
		const used = byUsage(view.arms).map((arm) => `${arm.name} ${arm.usage5hPct}%`);
		if (used.length > 0) {
			lines.push(
				cutCells(
					`  ${labelled("Used", 10, `${theme.fg("text", `${used.join(" · ")} of their 5-hour windows`)}${theme.fg("muted", " (under the 25% task budget) · sandboxes removed")}`)}`,
					width,
				),
			);
		}
		const branches = view.arms.filter((arm) => arm.branch).length;
		const kept = [
			branches === 2 ? "both branches" : branches === 1 ? "its branch" : undefined,
			`every command in ${APP_NAME} log ${taskRef(view)}`,
		]
			.filter((word) => word)
			.join(" · ");
		field("Kept", kept);
		if (stop?.next) {
			if (stop.missing)
				field("Next", `add ${stop.missing} to the snapshot blueprint, then retry with the same requirements`);
			lines.push(
				cutCells(
					`  ${stop.missing ? " ".repeat(10) : theme.fg("muted", pad("Next", 10))}${theme.fg("text", stop.next)}`,
					width,
				),
			);
		}
		if (this.told) {
			const issue = view.name.startsWith("#") ? " Same sentence on the issue." : "";
			lines.push("", cutCells(`  ${theme.fg("muted", `Sent once, bell: ${this.told}.${issue}`)}`, width));
		}
		return lines;
	}

	/** P5: a package the person's rules don't allow. */
	private packageRows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const width = context.width;
		const finished = view.times.finishedAt;
		const words = [
			finished === undefined ? undefined : clockWords(finished),
			stop?.cause ? `cause: ${stop.cause}` : undefined,
			stop?.whose ? WHOSE_SHORT[stop.whose] : undefined,
		].filter((word): word is string => !!word);
		const name = stop?.package?.name;
		const lines = [
			"",
			cutCells(
				`${theme.fg("error", "✗")} ${theme.bold(theme.fg("text", `${view.name} ${view.title}`))} ${theme.fg("error", "stopped")}${theme.fg("muted", words.map((word) => ` · ${word}`).join(""))}`,
				width,
			),
			"",
		];
		for (const sentence of stop?.explain ?? []) {
			const parts = name ? sentence.split(name) : [sentence];
			lines.push(
				cutCells(`  ${parts.map((part) => theme.fg("text", part)).join(theme.fg("text", name ?? ""))}`, width),
			);
		}
		if ((stop?.explain ?? []).length > 0) lines.push("");
		const field = (label: string, value: string) => lines.push(cutCells(`  ${labelled(label, 11, value)}`, width));
		const branch = this.closest() ?? view.branch;
		field(
			"Kept",
			theme.fg(
				"text",
				`${stop?.kept ?? "the work"} on ${branch} · every command in ${APP_NAME} log ${taskRef(view)}`,
			),
		);
		const arm = view.arms.find((each) => each.usage5hPct !== undefined && each.plan);
		if (arm?.plan) {
			field(
				"Used",
				`${theme.fg("text", `${arm.usage5hPct}% of your ${planWord(arm.plan.provider)} 5-hour window`)}${theme.fg("muted", " (under the 25% task budget)")}`,
			);
		}
		if (stop?.package) {
			field(
				"Package",
				`${theme.fg("text", stop.package.name)}${stop.package.facts ? theme.fg("muted", ` · ${stop.package.facts}`) : ""}`,
			);
		}
		lines.push("");
		return lines;
	}
}
