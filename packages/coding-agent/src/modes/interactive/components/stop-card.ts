/**
 * THE STOP CARD (C10, T15, P5; wave 2 of the redesign, C-e, 30 Oct 2026; in the TUI craft spec's rewrite 8, 25 Nov
 * 2026). A task stopped without passing Relay's checks, and the card says what failed in plain words, what is kept, and
 * one next step, from the task's structured stop (E6, `TaskView.stop`). It never says whose side a stop is on (§2.2),
 * and the internal words (attempt, sandbox, L1, proven, "not verified") never reach it (§6):
 *
 *   - From 140 columns (Chat UI · full, C10): a box titled "✗ Not done", with What failed, How, Tests and Scope, what
 *     each agent tried (with its branch, and any provider trouble it waited out: "claude waited 8s at 10:42 while
 *     Anthropic was busy · nothing lost"), "To finish it" with the command and what it costs, where the changes are
 *     saved, then "Try #214 again with webkit?" in its own box.
 *   - Below 140 (Terminal wireframes, T15): "✗ Not done: <what failed>." and "The changes are saved on <branch>; main is
 *     untouched.", each agent's row when more than one tried, what of each plan it used, and one key: "r try again with
 *     what failed". Its other keys still work (n not now, b check out the branch, l the command log).
 *   - A stop for a package the person's rules don't allow (P5, `needs-package`), at any width: the bug is real, what was
 *     kept, what it used, the package, and "1. Allow iconv-lite for this task and finish it 2. Try without a new
 *     package 3. Leave it — I'll take it from relay/224".
 *
 * Every choice is a verb the chat already has: the stop's own `next` command when every step of it is a task verb
 * (`relay snapshot --add webkit && relay retry 214`), `/retry`, a branch put in the prompt to check out, or `/stop`. The
 * main-is-red stop is its own card (`red-main-card.ts`, T22).
 */

import type { AssistantMessage } from "@relay/ai";
import { taskRef } from "../../../cli/task-words.js";
import { APP_NAME } from "../../../config.js";
import { providerBlocker } from "../../../core/counts/codes.js";
import { getNotifyHub, type NotifyResult, type TaskTransition } from "../../../core/notify/index.js";
import {
	limitUsdWords,
	planShareShortWords,
	planSharesShortWords,
	planShareWords,
	planTaskRuleShortWords,
} from "../../../core/plan-usage/words.js";
import { PLAN_LABELS } from "../../../core/relay-account/plan.js";
import { isNoTaskLimit } from "../../../core/relay-credits/limits.js";
import type { ArmView, ProviderRetry, TaskView } from "../../../core/tasks/view.js";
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
	taskTook,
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
import { endingWords } from "./loop-words.js";
import { projectChecks } from "./proven-card.js";

/** Values in the flat card fold at this measure, as T15 draws its Cause. */
const MEASURE = 108;

/** Who is told when a card says a task stopped. The chat's notification hub unless a test gives its own. */
let bellOf: () => { notify(transition: TaskTransition): NotifyResult } | undefined = getNotifyHub;

/** Tests: tell this instead of the chat's hub. */
export function setStopBell(bell: typeof bellOf): void {
	bellOf = bell;
}

/** "Claude 8% · ChatGPT 7% of 5h" (§6's short form): what the task used of each plan. */
export function usedWords(arms: readonly ArmView[]): string {
	return planSharesShortWords(
		byUsage(arms).map((arm) => [arm.plan?.provider ?? arm.name, arm.usage5hPct ?? 0] as const),
	);
}

/** Where the work is kept, and that main is untouched (rewrite 8): one sentence. */
export function keptSentence(view: TaskView): string {
	const stop = view.stop;
	const branches = [
		...new Set(
			[
				...view.arms.map((arm) => arm.branch),
				...(stop?.branches ?? []).map((each) => each.branch),
				stop?.branch,
			].filter((branch): branch is string => !!branch),
		),
	];
	if (branches.length === 0) return "Nothing was changed; main is untouched.";
	if (branches.length === 1) return `The changes are saved on ${branches[0]}; main is untouched.`;
	return `The changes are saved on ${branches.slice(0, -1).join(", ")} and ${branches.at(-1)}; main is untouched.`;
}

/** What a provider was doing when an agent waited it out, in the past tense: "Anthropic was busy". Never its raw text. */
function retryTrouble(retry: ProviderRetry): string {
	const code = providerBlocker({
		stopReason: "error",
		errorMessage: `${retry.provider} ${retry.error}`,
	} as AssistantMessage);
	switch (code) {
		case "PROVIDER_RATE_LIMIT":
			return `${retry.provider} was limiting requests`;
		case "PROVIDER_OVERLOADED":
			return `${retry.provider} was busy`;
		case "PROVIDER_NETWORK":
			return `${retry.provider} couldn't be reached`;
		default:
			return `${retry.provider} had a problem answering`;
	}
}

/** "claude waited 8s at 10:42 while Anthropic was busy · nothing lost" (C10): a provider's trouble an agent waited out. */
export function retryWords(arm: ArmView, retry: ProviderRetry): string {
	return `${arm.name} waited ${Math.round(retry.waitMs / 1000)}s at ${clockWords(retry.at)} while ${retryTrouble(retry)} · nothing lost`;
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
	return found ? limitUsdWords(Number(found[1])) : undefined;
}

/** The try-again choice's words: a plan's window for a plan's task, the credits for a task on Relay's models. */
function againWords(view: TaskView, missing: string | undefined): { label: string; detail: string } {
	const credits = creditStop(view);
	if (credits === "out-of-credits")
		return { label: "Top up and go on", detail: "on your Relay credits, its work kept" };
	if (credits === "spend-limit") {
		const limit = raisedLimit(view);
		return limit
			? { label: `Go on with a ${limit} limit`, detail: `on your Relay credits · a ${limit} limit for this task` }
			: { label: "Go on", detail: "on your Relay credits, from where it stopped" };
	}
	return {
		label: missing ? `Install ${missing} and try again` : "Try again with what failed",
		detail: planTaskRuleShortWords(),
	};
}

/** "$5", "$0.50": a limit as the stop's keys say it (§6's money words). */
const shortDollars = limitUsdWords;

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

/** One agent's end, as C10's row says it: "✗ checks failed" and why, never "not verified" or the engine's enum. */
function verdictOf(arm: ArmView, credits?: "spend-limit" | "out-of-credits"): { verdict: string; failed: boolean } {
	const ended = arm.ended;
	if (!ended) return { verdict: "stopped with the task", failed: false };
	// Stopped at the limit or at zero credits: its checks ran on unfinished work, so that is no failed check.
	if (credits && ended.proven !== true) {
		return {
			verdict: credits === "spend-limit" ? "stopped at the spend limit" : "paused, out of credits",
			failed: false,
		};
	}
	if (ended.proven === false) return { verdict: "✗ checks failed", failed: true };
	if (ended.proven === true) return { verdict: "✓ tests pass", failed: false };
	return { verdict: endingWords(ended.ending), failed: false };
}

/** A verdict with only its glyph coloured (§1.1): "✗" red or "✓" green, the words quiet. */
function verdictCell(verdict: string, failed: boolean): string {
	const marked = /^([✓✗]) (.*)$/u.exec(verdict);
	if (!marked) return theme.fg("muted", verdict);
	return `${theme.fg(failed ? "error" : "success", marked[1] ?? "")} ${theme.fg("muted", marked[2] ?? "")}`;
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

/** "~2 min to set up · then ~10 min · Claude ~10% of 5h". */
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
			: planShareShortWords(estimate.provider, estimate.pct, { about: true }),
	]
		.filter((word): word is string => !!word)
		.join(" · ");
}

export class StopCard extends ChatCard {
	constructor(host: ChatSurfaceHost, view: TaskView, board: Parameters<ChatCard["update"]>[1]) {
		super(host, view, board);
		const short = view.stop?.short ?? view.stop?.cause ?? "stopped";
		const agents = view.arms.map((arm) => arm.name).join(", ");
		// Told now, or already told by the run in this chat (the hub says each transition once). The card does not say so:
		// that a notification went out is housekeeping (§6).
		bellOf()?.notify({
			kind: "stopped",
			task: view.name,
			...(agents ? { agent: agents } : {}),
			detail: short,
		});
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
						...(cost ? { detail: `${cost} · same checks, then your CI` } : {}),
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
						...againWords(view, missing),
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
			// Rewrite 8: one next step, "→ r try again with what failed". n (not now), b (check out the closest branch)
			// and l (the command log) still work.
			return {
				style: "keys",
				choices: [
					{
						label: missing ? `install ${missing} and try again` : "try again with what failed",
						key: "r",
						action: retry,
						done: stop?.next ? `→ ${stop.next}` : `→ ${APP_NAME} retry ${ref}`,
					},
				],
				extra: [
					{ key: "n", action: { kind: "later" } },
					...(closest ? [{ key: "b", action: checkout }] : []),
					{ key: "l", action: { kind: "verbs", steps: [{ verb: "log", args: ref }] } },
				],
			};
		}
		const words = againWords(view, missing);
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
				label: `Check out ${closest} and take it from here`,
				action: checkout,
				done: "Press enter to check it out.",
			});
		}
		if (view.name.startsWith("#")) {
			choices.push({
				label: "Close it: say on the issue that Relay can't take this one",
				action: { kind: "verbs", steps: [{ verb: "stop", args: ref }] },
			});
		}
		return {
			style: "box",
			title: creditStop(view)
				? `Go on with ${view.name}?`
				: missing
					? `Try ${view.name} again with ${missing}?`
					: `Try ${view.name} again?`,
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

	/** C10: the red box, titled "✗ Not done" (rewrite 8). */
	private boxedRows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const proof = view.proof;
		const title = [
			theme.bold(`${theme.fg("error", "✗")} ${theme.fg("text", "Not done")}`),
			theme.fg("text", ` · ${view.name}`),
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
		field("What failed", stop?.cause ?? "Relay did not say why", "error");
		const how = this.howWords();
		if (how) field("How", how);
		if (proof?.testsTouched !== undefined)
			field("Tests", `${proof.testsTouched} existing tests changed, skipped or deleted`);
		const scope = this.scopeWords();
		if (scope) field("Scope", scope);
		const tried = view.arms.filter((arm) => arm.ended || arm.branch || arm.summary);
		if (tried.length > 0) {
			rows.push(BOX_RULE, theme.bold(theme.fg("text", "What each agent tried")));
			const column = Math.max(0, ...tried.map((arm) => (arm.summary ?? "").length)) + 5;
			for (const arm of tried) {
				const { verdict, failed } = verdictOf(arm, creditStop(view));
				const branch = arm.branch ?? stop?.branches?.find((each) => each.arm === arm.name)?.branch;
				const rest = [arm.ended?.why, branch].filter((word) => word).join(" · ");
				rows.push(
					` ${pad(agentChip(arm.name), 10)}${arm.summary ? theme.fg("text", pad(arm.summary, column)) : ""}${verdictCell(verdict, failed)}${rest ? theme.fg("muted", ` · ${rest}`) : ""}`,
				);
			}
			for (const arm of view.arms) {
				for (const retry of arm.retries ?? []) rows.push(theme.fg("muted", retryWords(arm, retry)));
			}
			for (const sentence of stop?.explain ?? []) rows.push(theme.fg("muted", sentence));
		}
		if (stop?.next) {
			rows.push(BOX_RULE, theme.bold(theme.fg("text", creditStop(view) ? "To go on" : "To finish it")));
			if (stop.missing)
				rows.push(
					theme.fg(
						"text",
						`Install ${stop.missing} in the task's setup, then try again with the same requirements:`,
					),
				);
			const cost = costWords(view);
			const line = `  ${theme.fg("text", pad(stop.next, Math.max(34, stop.next.length + 6)))}${cost ? theme.fg("muted", cost) : ""}`;
			rows.push("", theme.getSelectionBackgroundColor()(pad(line, Math.min(100, context.width - 4))), "");
		}
		const issue = view.name.startsWith("#") ? " The same explanation is on the issue on GitHub." : "";
		rows.push(theme.fg("muted", `${keptSentence(view)}${issue}`));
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

	/**
	 * T15, in rewrite 8's words: "✗ Not done: <what failed>." and where the changes are saved, then each agent's row when
	 * more than one tried, and what of each plan the task used.
	 */
	private flatRows(context: CardContext): string[] {
		const view = this.view;
		const width = context.width;
		const measure = Math.min(MEASURE, width) - 2;
		const cause = (view.stop?.cause ?? "Relay did not say why").replace(/[.\s]+$/u, "");
		// Rewrite 8 reads on after the colon: "Not done: 2 tests still fail …", so a sentence's capital goes (not a name's).
		const lead = /^(?:The|A|An|Every|Each|Both|Neither|No|None|Nothing|It|Its|This|All)\b/u.test(cause)
			? `${cause.charAt(0).toLowerCase()}${cause.slice(1)}`
			: cause;
		const head = fold(`Not done: ${lead}.`, measure - 2);
		const lines = [
			"",
			...head.map((part, index) =>
				cutCells(
					index === 0 ? `${theme.fg("error", "✗")} ${theme.fg("text", part)}` : `  ${theme.fg("text", part)}`,
					width,
				),
			),
			...fold(keptSentence(view), measure - 2).map((part) => cutCells(`  ${theme.fg("muted", part)}`, width)),
		];
		const tried = view.arms.filter((arm) => arm.ended || arm.branch);
		// "Say try only when more than one try matters" (§6): one agent's row would only repeat the sentences above.
		if (tried.length > 1) {
			lines.push("");
			const column = Math.max(0, ...tried.map((arm) => (arm.summary ?? "").length));
			for (const arm of tried) {
				const { verdict, failed } = verdictOf(arm, creditStop(view));
				const branch = arm.branch ?? view.stop?.branches?.find((each) => each.arm === arm.name)?.branch;
				// The glyph alone carries the colour (§1.1): "✗ checks failed · could not reproduce R1 · relay/214-codex".
				const rest = [arm.ended?.why, branch].filter((word): word is string => !!word);
				lines.push(
					cutCells(
						`  ${theme.fg("text", pad(arm.name, 15))}${arm.summary ? theme.fg("text", `${pad(arm.summary, column)}  `) : ""}${verdictCell(verdict, failed)}${rest.length > 0 ? theme.fg("muted", ` · ${rest.join(" · ")}`) : ""}`,
						width,
					),
				);
			}
		}
		const used = usedWords(view.arms);
		if (used) lines.push("", cutCells(`  ${labelled("Used", 10, theme.fg("text", used))}`, width));
		const took = tookWords(view);
		if (took) lines.push(cutCells(`  ${labelled("Took", 10, theme.fg("text", took))}`, width));
		return lines;
	}

	/** P5: a package the person's rules don't allow. */
	private packageRows(context: CardContext): string[] {
		const view = this.view;
		const stop = view.stop;
		const width = context.width;
		const finished = view.times.finishedAt;
		const words = [finished === undefined ? undefined : clockWords(finished), stop?.cause].filter(
			(word): word is string => !!word,
		);
		const name = stop?.package?.name;
		const lines = [
			"",
			cutCells(
				`${theme.fg("error", "✗")} ${theme.bold(theme.fg("text", `${view.name} ${view.title}`))} ${theme.fg("text", "stopped")}${theme.fg("muted", words.map((word) => ` · ${word}`).join(""))}`,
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
		field("Kept", theme.fg("text", `${stop?.kept ?? "the work"} on ${branch} · main is untouched`));
		const arm = view.arms.find((each) => each.usage5hPct !== undefined && each.plan);
		if (arm?.plan) field("Used", theme.fg("text", planShareWords(arm.plan.provider, arm.usage5hPct ?? 0)));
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
