/**
 * FIRST RUN, AS THE CANVAS DRAWS IT (O03–O09; 30 Oct 2026, "match the canvas exactly").
 *
 * First run is drawn the way the design draws it: flush left with a two-column gutter, full width, the newest lines at
 * the bottom of the screen and the keys on the last row ("enter continue · esc back · ctrl+c quit (nothing half-done
 * is kept)" on the left, where Relay is on the right: "~ · relay 0.6.122", "~/code/scriptonia · main"). What a step
 * asked stays on screen above the next one, collapsed to its answer ("✓ 1. Your ChatGPT plan (Plus/Pro)"); a finished
 * stage folds to the few lines worth keeping, in dim ("✓ main is green · 412 tests passed in 38s · used no AI").
 *
 * Every function here is a pure function of the data it is given, the words and numbers a step really found, and
 * returns styled rows; the panels (components/onboarding-*.ts) put them together. Words that are labels, symbols, key
 * hints and their order are the canvas's; data words come from real state.
 *
 * Three things the canvas draws are left out, by the founder's decisions (DECISIONS.md):
 * - 9: signing in to Relay is required, so the sign-in step has no "s skip · Use without an account" row and no s key;
 * - 11: no phone yet, so "Tell me" has no phone choice, no pairing code and no QR until phone push is built.
 */

import { truncateToWidth, visibleWidth } from "@relay/tui";
import chalk from "chalk";
import { APP_NAME } from "../../config.js";
import { wrapHanging, wrapRow } from "./components/onboarding-wrap.js";
import { ink } from "./components/repo-screen-parts.js";
import { BANNER_FRAMES, FIRST_RUN_STAGES, type FirstRunStage, type MotionMode } from "./onboarding-stepper.js";
import { OWN_AI_PRIVACY, RELAY_MODELS_PRIVACY } from "./onboarding-steps.js";
import { relayWelcomeOn } from "./relay-welcome.js";
import { theme } from "./theme/theme.js";

export { ink };

/** `text` to `width` columns, and at least `gap` spaces after it when it is as wide or wider (a long name or command). */
const pad = (text: string, width: number, gap = 0) => text + " ".repeat(Math.max(gap, width - visibleWidth(text)));
const G2 = "  ";

/* ── frame: the keys row, boxes, the stepper ──────────────────────────── */

/** The last row: keys on the left, where Relay is on the right, the right part ending at the last column. */
export function keysRow(width: number, keys: string, right: string): string {
	const gap = width - visibleWidth(keys) - visibleWidth(right);
	// Too narrow for both: the keys alone (where Relay is is also in the title and the prompt).
	if (gap < 2) return ink.dim(keys);
	return ink.dim(`${keys}${" ".repeat(gap)}${right}`);
}

/** First run's keys, as drawn (O03–O07); signing in has no "s skip" (decision 9). */
export function firstRunKeys(canSkip: boolean, enter = "continue"): string {
	return `enter ${enter} · esc back${canSkip ? " · s skip" : ""} · ctrl+c quit (nothing half-done is kept)`;
}

/** Where Relay is, as the keys row says it: "~ · relay 0.6.122", or "~/code/scriptonia · main" once a repo is picked. */
export function whereLabel(input: { place: string; version?: string; branch?: string }): string {
	return input.branch ? `${input.place} · ${input.branch}` : `${input.place} · relay ${input.version ?? ""}`.trim();
}

/** The room inside a box `width` wide: "│ " and " │" take four columns. */
const boxInner = (width: number) => Math.max(1, width - 4);

/**
 * A box `width` wide, `indent` in: each content row is one line inside "│ … │". A row wider than the inside wraps onto
 * rows of its own, under its text (20 Nov 2026: at 120 columns a long choice ran past the box, so its right border
 * landed mid-line), so the borders stay whole at any width.
 */
export function boxRows(
	width: number,
	content: readonly string[],
	paint: (text: string) => string,
	indent = 0,
): string[] {
	const inner = boxInner(width);
	const lead = " ".repeat(indent);
	const fitted = content.flatMap((row) => {
		if (visibleWidth(row) <= inner) return [row];
		const own = /^ */u.exec(row.replace(/\x1b\[[0-9;]*m/gu, ""))?.[0].length ?? 0;
		return wrapHanging(row, inner, Math.min(own + 2, Math.floor(inner / 3))).map((line) =>
			visibleWidth(line) <= inner ? line : truncateToWidth(line, inner, ""),
		);
	});
	return [
		`${lead}${paint(`╭${"─".repeat(Math.max(0, width - 2))}╮`)}`,
		...fitted.map((row) => `${lead}${paint("│")} ${pad(row, inner)} ${paint("│")}`),
		`${lead}${paint(`╰${"─".repeat(Math.max(0, width - 2))}╯`)}`,
	];
}

export interface Choice {
	label: string;
	detail?: string;
}

/**
 * A numbered choice in a box, the full width: "❯ 1. Your Claude plan (Pro/Max)   runs claude's own sign-in…". The
 * selected row is green; details are dim and start together, `gap` after the longest label.
 */
export function choiceBox(
	width: number,
	options: {
		title?: string;
		choices: readonly Choice[];
		selected: number;
		focused: boolean;
		gap?: number;
		detailColumn?: number;
	},
): string[] {
	const labels = options.choices.map((choice, index) => `${index + 1}. ${choice.label}`);
	const labelWidth =
		options.detailColumn ?? Math.max(...labels.map((label) => visibleWidth(label))) + (options.gap ?? 3);
	const rows: string[] = [];
	if (options.title) rows.push(options.title);
	const inner = boxInner(width);
	// A detail too long for the box goes on under itself, in the detail column; a box too narrow for that column puts
	// it under the label instead.
	const detailAt = 2 + labelWidth;
	const indent = detailAt <= inner - 24 ? detailAt : 5;
	options.choices.forEach((choice, index) => {
		const label = labels[index];
		const head =
			index === options.selected
				? ink.green(`❯ ${pad(label, labelWidth)}`)
				: `  ${ink.text(pad(label, labelWidth))}`;
		rows.push(...(choice.detail ? wrapRow(head, choice.detail, inner, indent, ink.dim) : [head]));
	});
	return boxRows(width, rows, options.focused ? ink.green : ink.faint);
}

/**
 * The stepper: "  ✓ Sign in   ● Connect agents   ○ Pick a repo   ○ First task        step 2 of 4 · about 1 min".
 * Done stages are a green ✓ and a dim name, the one now a bold ●, the ones ahead dim. On the repo pages (stage 2 on)
 * the note sits two columns further out, as drawn.
 */
export function stepperRow(stage: number, note: string, options: { noteGreen?: boolean; gap?: number } = {}): string {
	const parts = FIRST_RUN_STAGES.map((label, index) => {
		if (index < stage) return `${ink.green("✓")} ${ink.dim(label)}`;
		if (index === stage) return ink.white(`● ${label}`);
		return ink.dim(`○ ${label}`);
	});
	const gap = options.gap ?? (stage >= 2 ? 10 : 8);
	return `${G2}${parts.join(ink.dim("   "))}${" ".repeat(gap)}${options.noteGreen ? ink.green(note) : ink.dim(note)}`;
}

/** What each stage says is left: the stepper's note. */
export function stepperNote(stage: FirstRunStage, extra?: string): string {
	if (stage === 0) return "step 1 of 4 · about 2 min";
	if (stage === 1) return "step 2 of 4 · about 1 min";
	if (stage === 2)
		return extra === "rules" ? "step 3 of 4 · your rules · about 30s left" : "step 3 of 4 · about 1 min left";
	return extra ?? "step 4 of 4";
}

/* ── O03 · the welcome ────────────────────────────────────────────────── */

/**
 * The master logo (K23: the install's capsule, O01, is the reference): 25 columns by 5 rows. The installer draws the
 * same rows (install.sh `relay_capsule_seg`).
 */
export const LOGO = [
	"   ▄▄▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▄▄   ",
	" ▄▀                   ▀▄ ",
	" █                     █ ",
	" ▀▄        ▄▄▄        ▄▀ ",
	"   ▀▀▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▀▀   ",
];

/** Relay's own violets (Foundations §4a): the brand word, the arrows, the arrows' trail. Only the logo and its title. */
export const brand = {
	title: (text: string) => chalk.bold.hex("#8B7CF6")(text),
	arrow: (text: string) => chalk.bold.hex("#6E56CF")(text),
	trail: (text: string) => chalk.hex("#463A8A")(text),
};

/** The capsule's violets, top row to bottom row: lit from above (12 Nov 2026, "make it tasteful"). */
const CAPSULE_SHADES = ["#B9ADFF", "#A193FB", "#8B7CF6", "#7A66E0", "#6E56CF"];

/** One row of the capsule in its shade. */
export function capsuleInk(row: number, text: string): string {
	return chalk.hex(CAPSULE_SHADES[Math.max(0, Math.min(CAPSULE_SHADES.length - 1, row))])(text);
}

/** Where the baton rests inside the capsule: over the notch. */
export const BATON_REST = 12;

/**
 * The logo as Relay shows it at rest: the capsule in its violets with the baton inside ("· · →"), 25 columns by 5
 * rows. `baton` is the arrow's column (2 to 22); the banner at the top of the chat slides it in once.
 */
export function capsuleRows(baton: number = BATON_REST): string[] {
	return LOGO.map((row, index) => {
		if (index !== 2) return capsuleInk(index, row);
		const at = Math.max(2, Math.min(22, baton));
		const cells = [...row];
		const paint = cells.map((cell) => (cell === " " ? " " : capsuleInk(index, cell)));
		for (const column of [at - 4, at - 2]) if (column >= 2) paint[column] = brand.trail("·");
		paint[at] = ink.white("→");
		return paint.join("");
	});
}

/**
 * The welcome banner (O03): the capsule on a grid of dots, 11 rows. While it plays (15 frames at 10 a second, full
 * motion only) arrows slide two columns a frame, each with the master logo's two-dot trail behind it (O01), and are
 * handed across the capsule; settled, nothing moves.
 */
export function welcomeBanner(frame: number, motion: MotionMode): string[] {
	const W = 60;
	const ROWS = 11;
	const L0 = 18;
	const TOP = 3;
	const inset = [6, 2, 0, 0, 0, 0, 0, 0, 0, 2, 6];
	const t = motion === "full" ? Math.min(frame, BANNER_FRAMES) : BANNER_FRAMES;
	const playing = motion === "full" && t < BANNER_FRAMES;
	const batons = [
		{ r: 0, s: 8 },
		{ r: 2, s: -4 },
		{ r: 4, s: 4 },
		{ r: 6, s: -8 },
		{ r: 8, s: 22 },
		{ r: 10, s: 30 },
	];
	const out: string[] = [];
	for (let r = 0; r < ROWS; r++) {
		const kind: Array<"" | "dot" | "logo" | "arrow" | "trail" | "baton"> = Array(W).fill("");
		const chars: string[] = Array(W).fill(" ");
		for (let c = inset[r]; c < W - inset[r]; c++) {
			const onGrid = c % 4 === (r % 2 ? 2 : 0);
			const inLogo = r >= TOP && r < TOP + 5 && c >= L0 - 2 && c <= L0 + 25;
			if (onGrid && !inLogo) {
				chars[c] = "·";
				kind[c] = "dot";
			}
		}
		if (r >= TOP && r < TOP + 5) {
			const row = LOGO[r - TOP];
			for (let i = 0; i < row.length; i++) {
				if (row[i] !== " ") {
					chars[L0 + i] = row[i];
					kind[L0 + i] = "logo";
				}
			}
		}
		// Settled, the baton rests inside the capsule: the logo as every later start shows it.
		if (!playing && r === TOP + 2) {
			for (const [c, ch, k] of [
				[L0 + BATON_REST - 4, "·", "trail"],
				[L0 + BATON_REST - 2, "·", "trail"],
				[L0 + BATON_REST, "→", "baton"],
			] as const) {
				chars[c] = ch;
				kind[c] = k;
			}
		}
		if (playing) {
			for (const baton of batons) {
				if (baton.r !== r) continue;
				let p = baton.s + 2 * t;
				if (r >= TOP && r < TOP + 5 && p >= L0 - 2) p += 28;
				for (const [c, ch, k] of [
					[p - 4, "·", "trail"],
					[p - 2, "·", "trail"],
					[p, "→", "arrow"],
				] as const) {
					if (c >= 0 && c < W && kind[c] !== "logo") {
						chars[c] = ch;
						kind[c] = k;
					}
				}
			}
		}
		let line = "";
		let run = "";
		let runKind: string = "";
		const flush = () => {
			if (run === "") return;
			line +=
				runKind === "dot"
					? ink.faint(run)
					: runKind === "logo"
						? capsuleInk(r - TOP, run)
						: runKind === "baton"
							? ink.white(run)
							: runKind === "arrow"
								? brand.arrow(run)
								: runKind === "trail"
									? brand.trail(run)
									: run;
			run = "";
		};
		const last = chars.map((ch) => ch !== " ").lastIndexOf(true);
		for (let c = 0; c <= last; c++) {
			const k = chars[c] === " " ? "" : kind[c];
			if (k !== runKind && chars[c] !== " ") {
				flush();
				runKind = k;
			}
			run += chars[c];
		}
		flush();
		out.push(last < 0 ? "" : `${G2}${line}`);
	}
	return out;
}

/**
 * "Welcome to Relay" and what it does, under the banner (O03). Amended 18 Nov 2026 (D-119): while Relay's models are
 * known to be on, Relay works on them with nothing to set up, and uses Claude Code or Codex too when the person has
 * them; otherwise the words are as before.
 */
export function welcomeRows(version: string, playing: boolean, relayOn = relayWelcomeOn()): string[] {
	return [
		`${G2}${brand.title("Welcome to Relay")}  ${ink.dim(playing ? "any key skips" : `v${version}`)}`,
		"",
		...(relayOn
			? [
					`${G2}${ink.white("Give it a task.")} ${ink.text("It does the work with Relay's own models,")}`,
					`${G2}${ink.text("proves the result with your tests, and opens a PR.")}`,
					`${G2}${ink.dim("Nothing to set up. It uses Claude Code or Codex too, if you have them.")}`,
				]
			: [
					// 20 Nov 2026: Relay's own models are launched, so the welcome names them even before the site has said so.
					`${G2}${ink.white("Give it a task.")} ${ink.text("It works with Relay's own models or your claude or codex,")}`,
					`${G2}${ink.text("proves the result with your tests, and opens a PR.")}`,
					`${G2}${ink.dim("You can walk away.")}`,
				]),
	];
}

/** One way to sign in, as the first screen lists it. */
export interface SignInChoiceView {
	label: string;
}

/** The list's width: wide enough for the longest way in, narrow enough for 80 columns. */
const SIGN_IN_BOX = 46;

/**
 * O03's last block (12 Nov 2026, "make it tasteful"): the ways in, in the terminal, one row each. ↑↓ or the row's
 * number picks, Enter opens the browser on that way.
 */
export function signInChoiceRows(
	choices: readonly SignInChoiceView[],
	selected: number,
	relayOn = relayWelcomeOn(),
): string[] {
	const rows = choices.map((choice, index) => {
		const label = `${index + 1}. ${choice.label}`;
		return index === selected ? ink.green(`❯ ${label}`) : `  ${ink.text(label)}`;
	});
	return [
		`${G2}${ink.white("Sign in to start.")} ${ink.dim("It's free.")}`,
		...boxRows(SIGN_IN_BOX, rows, ink.green, 2),
		// D-119: no Claude or ChatGPT login comes next on Relay's models, unless the person has them.
		`${G2}${ink.dim(relayOn ? "Opens relayevals.com in your browser." : "Opens relayevals.com in your browser. Claude and ChatGPT logins stay yours.")}`,
		// 20 Nov 2026: it said "Relay never sees your code, prompts or files", which is not so on Relay's models.
		`${G2}${ink.dim(OWN_AI_PRIVACY)}`,
		`${G2}${ink.dim(RELAY_MODELS_PRIVACY)}`,
	];
}

/** The keys while the browser has the sign-in: what Enter and Esc do here, in their own words. */
export function signInWaitingKeys(): string {
	return "enter open again · c copy link · esc cancel · ctrl+c quit";
}

/** The keys under the ways in: nothing to go back to, and no skip (decision 9). */
export function signInChoiceKeys(): string {
	return "↑↓ choose · enter continue · ctrl+c quit";
}

/* ── O04 · signing in to Relay ────────────────────────────────────────── */

/** What the Relay account holds, and that it is not the Claude or ChatGPT login. */
export function signInIntroRows(): string[] {
	return [
		`${G2}${ink.white("Sign in to Relay")}`,
		`${G2}${ink.text("Your Relay account holds your plan, the web inbox, phone pings and the GitHub app.")}`,
		`${G2}${ink.text("It's separate from your Claude and ChatGPT logins.")} ${ink.text("Those stay with claude and codex (next step),")}`,
		`${G2}${ink.dim("and Relay never sees them.")}`,
	];
}

export interface DeviceCodeView {
	/** The page to approve on, without the scheme: "relayevals.com/activate". */
	page: string;
	code: string;
	/** Whether the browser was opened here; on a machine with none, the page is named for another device. */
	opened: boolean;
	/** Ways in the page offers. */
	ways?: string;
	/** The way picked in the terminal ("Google"): the page opens on it. */
	way?: string;
}

/** The device code, in its box, and the keys for it (O04). There is no "s skip" (decision 9). */
export function deviceCodeRows(view: DeviceCodeView): string[] {
	const ways = view.ways ?? "GitHub · Google · Agent ID";
	// 69 wide as drawn; a longer code widens the box rather than breaking it.
	const boxWidth = Math.max(69, 14 + visibleWidth(view.code) + 3 + 39 + 4);
	return [
		// 24 Nov 2026: with no browser here, "Open relayevals.com/device in a browser" left the founder asking "where to
		// approve, in Brave or somewhere?". Any browser on any device works, and the terminal goes on by itself.
		`${G2}${ink.text(view.opened ? "Opening " : "Open ")}${ink.text(view.page)} ${ink.text(view.opened ? "in your browser…" : "in any browser, on this computer or your phone")}`,
		...boxRows(
			boxWidth,
			[
				`${ink.dim(pad("code", 14))}${ink.white(view.code)}   ${ink.dim("check it matches the page, then approve")}`,
				view.way
					? `${ink.dim(pad("with", 14))}${ink.text(view.way)} ${ink.dim("· or pick another way on the page")}`
					: `${ink.dim(pad("on the page", 14))}${ink.text(ways)} ${ink.dim("· SSO for teams")}`,
			],
			ink.faint,
			2,
		),
		`${G2}${ink.dim("c copy link · enter open again")}`,
		view.opened
			? `${G2}${ink.dim(`browser on another machine? open ${view.page} there and type the code`)}`
			: `${G2}${ink.dim("sign in on that page, type the code and approve; this terminal goes on by itself")}`,
	];
}

/** "⠼ Waiting for approval in the browser 41s · code good for 14 more min · esc cancel". */
export function waitingRow(spinner: string, seconds: number, minutesLeft: number): string {
	return `${G2}${ink.white(spinner)} ${ink.text("Waiting for approval in the browser")} ${ink.white(`${seconds}s`)} ${ink.dim(`· code good for ${minutesLeft} more min · esc cancel`)}`;
}

export interface SignedInView {
	/** "sathwik@…". */
	who: string;
	/** "Free plan", when the account said. */
	plan?: string;
	/** A trial the account started: its length in days and when it ends ("Nov 10"). */
	trial?: { days: number; ends: string };
}

/** The signed-in lines (O04), and the one line a later screen keeps (O05). */
export function signedInRows(view: SignedInView, full = true): string[] {
	const head = `${G2}${ink.green("✓")} ${ink.white(`Signed in as ${view.who}`)}${view.plan ? ` ${ink.dim("·")} ${ink.text(view.plan)}` : ""}${
		view.trial
			? ` ${ink.dim("·")} ${ink.text(`${view.trial.days}-day Pro trial started`)} ${ink.dim("(no card)")}`
			: ""
	}`;
	if (!full) return [head];
	return [
		head,
		...(view.trial
			? [
					`    ${ink.dim(`trial ends ${view.trial.ends}, then back to Free unless you choose a plan · see it any time: relay plan`)}`,
				]
			: [`    ${ink.dim("see your plan any time: relay plan")}`]),
		`    ${ink.dim("this machine is linked to your account · unlink: relay logout")}`,
	];
}

/* ── O05/O06 · connecting claude and codex ────────────────────────────── */

export interface AgentRowView {
	name: string;
	installed: boolean;
	version?: string;
	signedIn: boolean;
	/** What is next for it: "sign in with claude's own login", "install it: npm i -g @openai/codex (asks first)". */
	next?: string;
	/** A signed-in agent's plan: "Claude Max". */
	plan?: string;
}

export function agentsIntroRows(relayReady = false): string[] {
	// D-119: Relay's own models are ready, so this step asks for nothing; claude and codex are extras.
	if (relayReady) {
		return [
			`${G2}${ink.white("Ready to work")}`,
			`${G2}${ink.text("Relay can start on your tasks right away. Nothing to install, nothing to paste.")}`,
		];
	}
	return [
		`${G2}${ink.white("Connect your agents")}`,
		`${G2}${ink.text("Relay drives the claude and codex CLIs you already use, signed in as you.")} ${ink.dim("Looked on PATH and in npm globals:")}`,
	];
}

/** "claude   ✓ installed 2.1.x   ✗ not signed in      → sign in with claude's own login". */
export function agentDetectedRow(view: AgentRowView): string {
	const install = view.installed
		? `${ink.green("✓")} ${ink.text(`installed ${view.version ?? ""}`.trim())}`
		: ink.amber("✗ not installed");
	const signed = !view.installed
		? ""
		: view.signedIn
			? `${ink.green("✓")} ${ink.text(`signed in${view.plan ? ` · ${view.plan}` : ""}`)}`
			: ink.amber("✗ not signed in");
	const next = view.next ?? (view.installed && view.signedIn ? "ready" : "");
	return `${G2}${ink.text(pad(view.name, 9, 2))}${pad(install, 20, 2)}${signed ? pad(signed, 21, 2) : " ".repeat(21)}${next ? ink.dim(`→ ${next}`) : ""}`.replace(
		/\s+$/u,
		"",
	);
}

/** D-119: "Relay's models   ✓ ready   · runs on your Relay credits": the one row a person with nothing else needs. */
export function relayModelsReadyRow(): string {
	return `${G2}${ink.text(pad("Relay's models", 18, 2))}${ink.green("✓")} ${ink.text("ready")}   ${ink.dim("· runs on your Relay credits")}`;
}

/**
 * Relay's models are on for the account, but there are no credits yet (20 Nov 2026): offered beside claude and codex,
 * never hidden: "Relay's models   ✗ no credits yet   → no key needed · add credits: relay topup".
 */
export function relayModelsNeedCreditsRow(): string {
	return `${G2}${ink.text(pad("Relay's models", 18, 2))}${ink.amber("✗ no credits yet")}   ${ink.dim(`→ no key needed · add credits: ${APP_NAME} topup`)}`;
}

/** The same, folded above the next step. */
export function relayModelsNeedCreditsFolded(): string {
	return ink.dim(`✗ Relay's models · no key needed · add credits: ${APP_NAME} topup`);
}

/** D-119: claude or codex not connected, when Relay's models are ready: "Also works with codex, if you use it …". */
export function agentsOptionalRow(missing: readonly string[] = ["claude", "codex"]): string {
	const names = missing.join(" and ");
	const them = missing.length > 1 ? "them" : "it";
	return `${G2}${ink.dim(`Also works with ${names}, if you use ${them}. Add ${them} any time: ${APP_NAME} agents`)}`;
}

/** D-119: how a task runs on Relay's models, in plain words. */
export function relayHowTaskRunsRows(): string[] {
	return [
		`${G2}${ink.white("How a task runs")}`,
		`${G2}${ink.text("Relay picks the right model for each task by itself. If a first attempt fails Relay's checks, another tries next.")}`,
		`${G2}${ink.text('An agent saying "done" counts for nothing until your tests pass.')} ${ink.dim("Each task stops at its spend limit, with its work kept.")}`,
	];
}

export function agentsPromiseRow(): string {
	return `${G2}${ink.white("Relay never reads, stores or proxies these logins.")} ${ink.dim("Each agent keeps its own; your plan limits stay the same as using it alone.")}`;
}

/** The title row of an agent's question box: "claude · how should claude sign in?". */
export function agentQuestionTitle(name: string, installed: boolean): string {
	return `${ink.white(name)} ${ink.dim(`·${installed ? "" : " not installed ·"} how should ${name} sign in?`)}`;
}

/** The question, once answered: one dim line and the answer after a green ✓. */
export function answeredRow(question: string, answer: string): string {
	return `${G2}${ink.dim(question)}  ${ink.green("✓")} ${ink.text(answer)}`;
}

/** "Install codex with npm i -g @openai/codex?  ✓ yes". */
export function installAnsweredRow(name: string, command: string): string {
	return `${G2}${ink.dim(`Install ${name} with `)}${ink.text(command)}${ink.dim("?")}  ${ink.green("✓")} ${ink.text("yes")}`;
}

export function doneRow(text: string, meta?: string): string {
	return `${G2}${ink.green("✓")} ${ink.text(text)}${meta ? ` ${ink.dim(`· ${meta}`)}` : ""}`;
}

/** "claude's own sign-in · claude's screen, as claude draws it · Relay only waits for it to finish". */
export function vendorLoginHead(name: string, title: string, note: string): string {
	return `${G2}${ink.white(`${name}'s ${title}`)} ${ink.dim(`· ${name}'s screen, as ${name} draws it · ${note}`)}`;
}

/** A line of the vendor's own screen, under a faint bar. */
export function vendorLine(text: string): string {
	return `${G2}${ink.faint("│")} ${text}`;
}

/** "✓ claude signed in · Claude Max · Relay saw "signed in", never the login". */
export function agentSignedInRow(name: string, plan: string | undefined): string {
	return `${G2}${ink.green("✓")} ${ink.text(`${name} signed in`)}${plan ? ` ${ink.dim("·")} ${ink.text(plan)}` : ""} ${ink.dim('· Relay saw "signed in", never the login')}`;
}

export interface CheckView {
	name: string;
	ok: boolean;
	model?: string;
	plan?: string;
	fiveHourPct?: number;
	weekPct?: number;
	seconds: number;
	error?: string;
}

function checkWords(view: CheckView): string[] {
	const words = [pad(view.name, 6)];
	if (view.model) words.push(view.model);
	if (view.plan) words.push(view.plan);
	if (view.fiveHourPct !== undefined) words.push(`5h ${view.fiveHourPct}%`);
	if (view.weekPct !== undefined) words.push(`wk ${view.weekPct}%`);
	words.push(view.ok ? `answered in ${view.seconds.toFixed(1)}s` : (view.error ?? "did not answer"));
	return words;
}

/** "✓ claude · opus-5.5 · Claude Max · 5h 12% · wk 30% · answered in 1.2s". */
export function checkRow(view: CheckView): string {
	const words = checkWords(view);
	return `${G2}${view.ok ? ink.green("✓") : ink.red("✗")} ${words.map((word) => ink.text(word)).join(ink.dim(" · "))}`;
}

export function quickCheckHead(): string {
	return `${G2}${ink.white("Quick check")} ${ink.dim("· one tiny prompt to each agent, to read its model, plan and limits")}`;
}

export function checkFootRow(): string {
	return `${G2}${ink.dim("check used under 1% of each 5-hour window")}`;
}

/**
 * How a task runs. **Amendment, 17 Nov 2026 (D-116):** a task starts one agent, and the other tries only if the first
 * fails Relay's checks; racing both at once is the `meta.race` setting. The words say so, not "race" (decision 10's
 * "race by default" no longer holds).
 */
export function howTaskRunsRows(agents: readonly string[]): string[] {
	if (agents.length >= 2) {
		const [a, b] = agents;
		return [
			`${G2}${ink.white("How a task runs")}`,
			`${G2}${ink.text("Each task starts with one of them. If it fails Relay's checks, the other tries next.")}`,
			"",
			`    ${ink.text(`task ─┬─ ${pad(a, 8)}`)}${ink.dim("works in its own copy")} ${ink.text("─┐")}`,
			`          ${ink.text("│                                 ├─ Relay runs your tests on each ─→ ")}${ink.green("proven ✓")} ${ink.text("or")} ${ink.red("proof failed ✗")}`,
			`          ${ink.text(`└─ ${pad(b, 8)}`)}${ink.dim("works in its own copy")} ${ink.text("─┘")}`,
			"",
			`${G2}${ink.text('An agent saying "done" counts for nothing until your tests pass.')} ${ink.dim("The first proven result becomes the PR;")}`,
			`${G2}${ink.dim("racing both at once is a setting (meta.race). Each agent spends its own plan's limits, never more than your task budget.")}`,
			"",
			`${G2}${ink.dim(`Only one agent connected? Relay still works: a second attempt of the same agent tries if the first fails. Add the other any time: ${APP_NAME} agents`)}`,
		];
	}
	const only = agents[0] ?? "Relay's agent";
	return [
		`${G2}${ink.white("How a task runs")}`,
		`${G2}${ink.text("Each task starts with one attempt. If it fails Relay's checks, a second tries next.")}`,
		"",
		`    ${ink.text(`task ─┬─ ${pad(only, 8)}`)}${ink.dim("works in its own copy")} ${ink.text("─┐")}`,
		`          ${ink.text("│                                 ├─ Relay runs your tests on each ─→ ")}${ink.green("proven ✓")} ${ink.text("or")} ${ink.red("proof failed ✗")}`,
		`          ${ink.text(`└─ ${pad(only, 8)}`)}${ink.dim("works in its own copy")} ${ink.text("─┘")}`,
		"",
		`${G2}${ink.text('An agent saying "done" counts for nothing until your tests pass.')} ${ink.dim("The first proven result becomes the PR;")}`,
		`${G2}${ink.dim("racing both at once is a setting (meta.race). Each agent spends its own plan's limits, never more than your task budget.")}`,
		"",
		`${G2}${ink.dim(`Only one agent connected? Relay still works: a second attempt of the same agent tries if the first fails. Add the other any time: ${APP_NAME} agents`)}`,
	];
}

/** Connect agents, folded once it is done (O07's top): the checks and the race, in dim, flush left. */
export function agentsFoldedRows(checks: readonly CheckView[], agents: readonly string[]): string[] {
	return [
		...checks.map((check) => ink.dim(`${check.ok ? "✓" : "✗"} ${checkWords(check).join(" · ")}`)),
		ink.dim(
			agents.length >= 2
				? "Each task starts with one of them. If it fails Relay's checks, the other tries next."
				: "Each task starts with one attempt. If it fails Relay's checks, a second tries next.",
		),
	];
}

/* ── O07 · the repo, its proof commands, main is green ────────────────── */

export interface RepoRowView {
	name: string;
	/** "~/code/scriptonia". */
	path: string;
	/** "main · clean · last commit 2h ago · TypeScript · pnpm". */
	detail: string;
}

/** "● Which repo should Relay work in?   4 git repos under ~/code, most recent first" and the repos. */
export function repoListRows(
	width: number,
	repos: readonly RepoRowView[],
	selected: number,
	where: string,
	options: { active?: boolean } = {},
): string[] {
	const count = `${repos.length} git repo${repos.length === 1 ? "" : "s"} under ${where}, most recent first`;
	const rows = [`${ink.green("●")} ${ink.text("Which repo should Relay work in?")}   ${ink.dim(count)}`, ""];
	// 22 columns as drawn, wider for a longer path, so a path never runs into its branch (20 Nov 2026:
	// "/private/tmp/e2e-u3/code/demo-calcmain · clean").
	const pathColumn = Math.max(22, ...repos.map((repo) => visibleWidth(repo.path) + 2));
	const nameColumn = Math.max(15, ...repos.map((repo) => visibleWidth(repo.name) + 2));
	repos.forEach((repo, index) => {
		if (index === selected && options.active !== false) {
			const words = repo.detail.split(" ");
			const detail = words.map((word) => (word === "·" ? ink.dim(word) : ink.dim(word))).join(" ");
			const line = `  ${ink.green("❯")} ${ink.white(pad(repo.name, nameColumn))}${ink.text(pad(repo.path, pathColumn))}${detail}`;
			rows.push(theme.bg("selectedBg", pad(line, Math.max(visibleWidth(line), width - 25))));
		} else {
			rows.push(
				`    ${ink.text(pad(repo.name, nameColumn))}${ink.dim(`${pad(repo.path, pathColumn)}${repo.detail}`)}`,
			);
		}
	});
	rows.push(`    ${ink.dim("↑↓ move · enter pick · or cd into any repo and run relay there")}`);
	return rows;
}

export interface ProofCommandView {
	command: string;
	/** What it runs: "vitest · 64 test files", "eslint". */
	what: string;
}

/** "● Proof commands   found in package.json · Relay runs these itself, never an agent" and the commands. */
export function proofRows(source: string, commands: readonly ProofCommandView[]): string[] {
	const column = commandColumn(commands.map((command) => command.command));
	return [
		`${ink.green("●")} ${ink.text("Proof commands")}   ${ink.dim(`found in ${source} · Relay runs these itself, never an agent`)}`,
		"",
		...commands.map((command) => `    ${ink.white(pad(command.command, column))}${ink.dim(command.what)}`),
	];
}

/**
 * The width of the commands' column in O07's two lists: 17 as drawn ("pnpm typecheck" and three spaces), wider when a
 * command is longer, so what each one runs, and its result, still start together.
 */
export function commandColumn(commands: readonly string[]): number {
	return Math.max(17, ...commands.map((command) => visibleWidth(command) + 3));
}

/** "Run them once on main to check they pass?   ~40s · uses no AI" and its two choices on one line. */
export function runOnMainRows(estimate: string | undefined, selected: number, answered?: number): string[] {
	const first = "1. Run them now";
	const second = "2. Skip, check on the first task";
	// Answered, the choice stays as drawn, with the one taken marked (O07: "› 1. Run them now     2. Skip, …").
	const at = answered ?? selected;
	const choices =
		at === 0
			? `${G2}${ink.white(`› ${first}`)}     ${ink.dim(second)}`
			: `${G2}${ink.dim(`  ${first}`)}     ${ink.white(`› ${second}`)}`;
	return [
		`${G2}${ink.text("Run them once on main to check they pass?")}   ${ink.dim(`${estimate ? `${estimate} · ` : ""}uses no AI`)}`,
		choices,
	];
}

export interface BaselineRowView {
	command: string;
	state: "pass" | "fail" | "running" | "queued";
	/** "exit 0 · 0 problems · 4.1s". */
	detail: string;
}

/** One proof command's run on main. */
export function baselineRow(view: BaselineRowView, spinner = "⠋", column = 17): string {
	const mark =
		view.state === "pass"
			? ink.green("✓")
			: view.state === "fail"
				? ink.red("✗")
				: view.state === "running"
					? ink.white(spinner)
					: ink.dim("○");
	return `    ${mark} ${ink.text(pad(view.command, column, 3))}${ink.dim(view.detail)}`;
}

/** "✓ main is green · 412 tests passed in 38s · used no AI", or red. */
export function mainVerdictRow(green: boolean, words: string): string {
	return green
		? `${ink.green("✓")} ${ink.white(`main is green · ${words} · used no AI`)}`
		: `${ink.red("✗")} ${ink.white(`main is red · ${words}`)}`;
}

/** Where the run was, and what a red main means. */
export function baselineFootRows(commit: string): string[] {
	return [
		`${G2}${ink.dim(`main @ ${commit} · ran in a clean copy, not your working tree · full output: relay log baseline`)}`,
		`${G2}${ink.dim("If main is red, Relay says which tests fail and why, and stops here. It can't prove changes on a red main:")}`,
		`${G2}${ink.dim("fix it first, or mark the known failures (they're listed in the proof of every PR that relies on them).")}`,
	];
}

export const REPO_NEXT_CHOICES: readonly Choice[] = [
	{ label: "Continue — your rules and preferences", detail: "about 30s" },
	{ label: "Pick another repo" },
];

/** The repo stage, folded once its rules are next (O08's top): the runs and the verdict, dim. */
export function repoFoldedRows(runs: readonly BaselineRowView[], verdict: string, green: boolean): string[] {
	return [
		...runs.map(
			(run) => `    ${ink.dim(`${run.state === "pass" ? "✓" : "✗"} ${pad(run.command, 17, 3)}${run.detail}`)}`,
		),
		"",
		ink.dim(green ? `✓ main is green · ${verdict} · used no AI` : `✗ main is red · ${verdict}`),
	];
}

/* ── O08 · your rules, notifications, the one telemetry question ──────── */

export interface RulesView {
	repoName: string;
	allowed: readonly string[];
	never: readonly string[];
	taskPct: number;
	/**
	 * D-119: the task runs on Relay's models: its limit in dollars on the plan ("$0.50 on Free") and the estimate over
	 * which it asks first, in place of the plan windows of Claude Code and Codex.
	 */
	relay?: { limitUsd: number; plan: string; askOverUsd: number };
	weekPct: number;
	bell: boolean;
	desktop: boolean;
	motion: MotionMode;
}

const label = (text: string) => ink.dim(pad(text, 10));

/**
 * The rules rows (O08), as the board writes them: one block, a blank row between groups only. Without the phone
 * (decision 11) the "Tell me" group is its first two lines.
 *
 * **Amendment, 1 Nov 2026 (the written spec).** The rows no longer keep blank rows "beside the pairing code": those
 * came from the match kit sampling the board at the QR's 17 px line pitch, not from the board, and with no QR drawn
 * they only broke the block apart.
 */
export function rulesRows(view: RulesView): string[] {
	const tick = (on: boolean) => (on ? ink.green("✓") : ink.dim("○"));
	return [
		`${ink.green("●")} ${ink.text(`Your rules for ${view.repoName}. Safe defaults; change any line now, or later with `)}${ink.white("relay config")}${ink.text(".")}`,
		"",
		`${G2}${label("Allowed")}${ink.text(view.allowed.join(" · "))}`,
		`${G2}${label("Never")}${ink.text(view.never.join(" · "))}`,
		`${G2}${" ".repeat(10)}${ink.dim("each agent works in its own sandboxed copy, with its own port and env")}`,
		"",
		...budgetRows(view),
		"",
		`${G2}${label("Tell me")}${ink.text("when a task is proven, stopped, has a question, or hits a limit")}`,
		`${G2}${" ".repeat(10)}${tick(view.bell)} ${ink.text("this terminal")} ${ink.dim("(bell)")}   ${tick(view.desktop)} ${ink.text("desktop")}`,
		"",
		`${G2}${label("Look")}${ink.text(`theme auto · motion ${view.motion} · inline`)}`,
		`${G2}${" ".repeat(10)}${ink.dim(`follows your terminal · one spinner, /motion reduced or off · your scrollback stays`)}`,
	];
}

/** The Budget rows: the plan windows on Claude Code and Codex, the task's spend limit on Relay's models (D-119). */
function budgetRows(view: RulesView): string[] {
	const usd = (amount: number) => `$${amount.toFixed(2)}`;
	if (view.relay) {
		return [
			`${G2}${label("Budget")}${ink.text("each task stops at ")}${ink.white(usd(view.relay.limitUsd))}${ink.text(` on ${view.relay.plan}, with its work kept`)}`,
			`${G2}${" ".repeat(10)}${ink.text("a task likely to cost more than ")}${ink.white(usd(view.relay.askOverUsd))}${ink.text(" asks first")}`,
			`${G2}${" ".repeat(10)}${ink.dim("paid from your Relay credits · nothing is charged past the limit")}`,
		];
	}
	return [
		`${G2}${label("Budget")}${ink.text("a task may use up to ")}${ink.white(`${view.taskPct}%`)}${ink.text(" of a 5-hour window, then it pauses")}`,
		`${G2}${" ".repeat(10)}${ink.text("keep ")}${ink.white(`${view.weekPct}%`)}${ink.text(" of each weekly limit for your own work")}`,
		`${G2}${" ".repeat(10)}${ink.dim("never buy extra usage or fall back to a weaker model without asking")}`,
	];
}

/** "✓ Saved to .relay/config — commit it to share with your team". */
export function savedRow(kept = false): string {
	return kept
		? `${ink.green("✓")} ${ink.white("Kept your .relay/config")} ${ink.dim("— first run never overwrites it")}`
		: `${ink.green("✓")} ${ink.white("Saved to .relay/config")} ${ink.dim("— commit it to share with your team")}`;
}

/** The one telemetry question (decision 6: nothing is sent before it). */
export function telemetryRows(): string[] {
	return [
		`${ink.green("●")} ${ink.text("One question, asked once: share anonymous usage with Relay?")}   ${ink.dim("nothing has been sent so far")}`,
		`${G2}${ink.dim(pad("Sent only", 12))}${ink.text("counts and timings of tasks, versions, errors · never code, paths, prompts or logins")}`,
		`${G2}${" ".repeat(12)}${ink.dim("see exactly what's sent: relay telemetry show · kept for you on this machine, not in the repo")}`,
	];
}

export const TELEMETRY_CHOICES: readonly Choice[] = [
	{ label: "Share anonymous usage (helps us fix things)" },
	{ label: "Don't share", detail: "Relay works the same either way · change it any time: relay telemetry" },
];

/** The rules, folded once first run goes on (O09's top). */
export function rulesFoldedRows(motion: MotionMode, kept = false): string[] {
	return [
		`${G2}${ink.dim(`${pad("Look", 10)}theme auto · motion ${motion} · inline`)}`,
		"",
		ink.dim(
			kept
				? "✓ Kept your .relay/config — first run never overwrites it"
				: "✓ Saved to .relay/config — commit it to share with your team",
		),
	];
}

/* ── O09 · the first task ─────────────────────────────────────────────── */

export interface StarterView {
	title: string;
	/** "~5 min". */
	minutes?: string;
	/** "claude ~3% · codex ~2% of 5h". */
	usage?: string;
	/** Why it was found: "untested file · 6 exported functions, 0 tests · imported by 14 files". */
	why: string;
}

/** "● Try a small task first   ~5 min · ~3% of your Claude 5-hour window · proven by your tests, like every task". */
export function firstTaskRows(
	width: number,
	input: { repoName: string; estimate?: string; starters: readonly StarterView[]; selected: number },
): string[] {
	const count = ["no", "one", "two", "three", "four", "five"][input.starters.length] ?? String(input.starters.length);
	const rows = [
		`${ink.green("●")} ${ink.text("Try a small task first")}   ${ink.dim(`${input.estimate ? `${input.estimate} · ` : ""}proven by your tests, like every task`)}`,
		`${G2}${ink.dim(`Relay read ${input.repoName} and found ${count} good starter${input.starters.length === 1 ? "" : "s"}:`)}`,
		"",
	];
	const titleWidth = 66;
	input.starters.forEach((starter, index) => {
		const title = `${index + 1}. ${starter.title}`;
		const cost = starter.minutes ? `${pad(title, titleWidth)}${starter.minutes}` : title;
		const usage = starter.usage ? ` ${ink.dim(`· ${starter.usage}`)}` : "";
		if (index === input.selected) {
			const line = `  ${ink.green("❯")} ${ink.white(pad(title, titleWidth))}${starter.minutes ? ink.text(starter.minutes) : ""}${usage}`;
			rows.push(theme.bg("selectedBg", pad(line, Math.max(visibleWidth(line), width - 29))));
		} else {
			rows.push(`    ${ink.white(cost)}${usage}`);
		}
		rows.push(`       ${ink.dim(starter.why)}`);
		if (index < input.starters.length - 1) rows.push("");
	});
	rows.push("");
	rows.push(
		`${G2}${ink.dim('Or type your own. Picking one shows what "done" means and what it will use, before anything runs.')}`,
	);
	return rows;
}

/** The prompt's placeholder on the first task, as drawn: "type 1–3"; one starter is "type 1", never "1–1". */
export function firstTaskPlaceholder(count: number): string {
	if (count <= 0) return "describe a task · @ to mention a file";
	const range = count === 1 ? "1" : `1–${count}`;
	return `describe a task, or type ${range} to pick one · @ to mention a file`;
}

/** The first task's prompt box (O09), with the cursor at the start of the placeholder. */
export function promptBoxRows(width: number, placeholder: string): string[] {
	return boxRows(width, [`${ink.white("›")} ${ink.inverse(" ")}${ink.dim(placeholder)}`], ink.faint);
}

/** O09's keys row: the prompt's keys, and where plan usage lives from now on. */
export function firstTaskKeysRow(width: number): string {
	return keysRow(
		width,
		"enter send · ctrl+j newline · ctrl+g editor · esc back · ctrl+c quit",
		"new: your plan usage lives here from now on ↘",
	);
}
