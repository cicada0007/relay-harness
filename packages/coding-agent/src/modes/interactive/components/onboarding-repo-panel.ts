/**
 * The "Pick a repo" screen (O07): the repositories, the proof commands of the one picked, the run on main as it
 * happens, and green or red with what next. It renders an OnboardingRepoFlow and turns keys into its calls.
 *
 * Keys: ↑↓ or 1–9 pick, enter chooses, s skips (the run, or the whole step), esc goes back (and stops a run, keeping
 * nothing), ctrl+c leaves.
 */

import { type Component, Container, type Focusable, getKeybindings, truncateToWidth } from "@relay/tui";
import {
	type BaselineRowView,
	baselineFootRows,
	baselineRow,
	choiceBox,
	commandColumn,
	firstRunKeys,
	ink,
	mainVerdictRow,
	proofRows,
	repoFoldedRows,
	repoListRows,
	runOnMainRows,
} from "../onboarding-canvas.js";
import {
	type BaselineResult,
	type BaselineRow,
	displayPath,
	formatBaselineRow,
	formatGreenLine,
	formatRedLine,
	formatRepoRow,
	type OnboardingRepoFlow,
} from "../onboarding-repo.js";

export interface OnboardingRepoPanelOptions {
	header: Component;
	flow: OnboardingRepoFlow;
	getRows?: () => number;
	home?: string;
	now?: () => number;
	onBack: () => void;
	/** s while picking: on, in the folder Relay started in. */
	onSkip: () => void;
}

class RepoBody implements Component {
	constructor(private readonly options: OnboardingRepoPanelOptions) {}

	invalidate(): void {}

	render(width: number): string[] {
		const flow = this.options.flow;
		const state = flow.state;
		const lines: string[] = [];
		const now = this.options.now?.() ?? Date.now();
		const rows = this.options.getRows?.() ?? 40;
		if (state.stage === "scanning") {
			lines.push(`${ink.green("●")} ${ink.text("Which repo should Relay work in?")}`);
			lines.push(`    ${ink.dim("Looking under ~/code and the usual folders…")}`);
			return lines;
		}
		if (state.repos.length === 0 && state.stage === "pick") {
			lines.push(
				`${ink.green("●")} ${ink.text("Which repo should Relay work in?")}   ${ink.dim(formatRepoCount(state.repos))}`,
			);
			lines.push(
				"",
				`    ${ink.dim("cd into any repo and run relay there, or press enter to go on in this folder.")}`,
			);
			return lines;
		}
		// The list stays on screen once a repo is picked, with ❯ on it (O07).
		const pickedIndex =
			state.stage === "pick" ? state.selected : Math.max(0, state.repos.indexOf(state.repo as never));
		const visible = Math.max(3, Math.min(state.repos.length, rows - 16));
		const start = Math.max(0, Math.min(pickedIndex - Math.floor(visible / 2), state.repos.length - visible));
		const shown = state.repos.slice(start, start + visible);
		lines.push(
			...repoListRows(
				width,
				shown.map((repo, offset) => ({
					name: repo.name,
					path: displayPath(repo.path, this.options.home),
					detail: `${formatRepoRow(repo, now, start + offset === 0)}${repo.here ? " · this folder" : ""}`,
				})),
				pickedIndex - start,
				"~/code",
			),
		);
		if (state.stage === "pick") return lines;
		lines.push("");
		if (state.commands.length === 0) {
			lines.push(`${ink.green("●")} ${ink.text("Proof commands")}   ${ink.dim("none found")}`);
			lines.push(
				`${"  "}${ink.dim("Relay found no test, lint or type check in this repo's files. On the first task it finds how the repo is tested.")}`,
			);
		} else {
			lines.push(
				...proofRows(
					state.source ?? "the repo's files",
					state.commands.map((command) => ({ command: command.command, what: command.runs ?? command.kind })),
				),
			);
		}
		if (state.error) lines.push("", `  ${ink.amber(`The run on main didn't start: ${state.error}`)}`);
		if (state.commands.length > 0) {
			if (state.stage === "commands") lines.push("", ...runOnMainRows(undefined, state.selected));
			else lines.push("", ...runOnMainRows(undefined, 0, state.skipped ? 1 : 0));
		}
		const column = commandColumn(state.commands.map((command) => command.command));
		if (state.stage === "running") {
			lines.push("");
			for (const row of state.rows) lines.push(baselineRow(baselineView(row), undefined, column));
		}
		if (state.stage === "result") {
			const result = state.result;
			lines.push("");
			if (state.skipped || !result) {
				lines.push(`  ${ink.dim("Skipped: the first task checks main before it starts.")}`);
			} else {
				lines.push(mainVerdictRow(result.green, verdictWords(result)), "");
				for (const row of result.rows) {
					lines.push(baselineRow(baselineView(row), undefined, column));
					if (row.state === "failed") {
						for (const name of row.failing ?? []) lines.push(`        ${ink.dim(`✗ ${name}`)}`);
						if (!row.failing?.length)
							for (const tail of row.tail ?? []) lines.push(truncateToWidth(`        ${ink.dim(tail)}`, width));
					}
				}
				lines.push(
					"",
					...baselineFootRows(result.commit).slice(0, result.green || state.knownFailures.length === 0 ? 3 : 1),
				);
				if (state.knownFailures.length > 0) {
					lines.push(
						`  ${ink.amber(`Marked as known: ${state.knownFailures.join(", ")} · saved with your rules, and listed in every proof that relies on them`)}`,
					);
				}
			}
		}
		const choices = flow.choices();
		if (choices.length > 0 && state.stage !== "commands") {
			lines.push(
				...choiceBox(width, {
					choices: choices.map((choice) => ({
						label: choice.label,
						...(choice.detail ? { detail: choice.detail } : {}),
					})),
					selected: state.selected,
					focused: true,
				}),
			);
		}
		return lines;
	}
}

function baselineView(row: BaselineRow): BaselineRowView {
	const state =
		row.state === "passed"
			? "pass"
			: row.state === "failed"
				? "fail"
				: row.state === "running"
					? "running"
					: "queued";
	return { command: row.command, state, detail: formatBaselineRow(row) };
}

/** "412 tests passed in 38s", or what failed. */
function verdictWords(result: BaselineResult): string {
	return result.green
		? formatGreenLine(result)
				.replace(/^\S+ is green · /u, "")
				.replace(/ · used no AI$/u, "")
		: formatRedLine(result).replace(/^\S+ is red · /u, "");
}

/** The step's folded lines, kept above the rules (O08's top). */
export function repoFolded(flow: OnboardingRepoFlow): string[] {
	const result = flow.state.result;
	if (!result || flow.state.skipped) return [];
	return repoFoldedRows(result.rows.slice(-1).map(baselineView), verdictWords(result), result.green);
}

export class OnboardingRepoPanel extends Container implements Focusable {
	focused = false;

	constructor(private readonly options: OnboardingRepoPanelOptions) {
		super();
		this.addChild(options.header);
		this.addChild(new RepoBody(options));
	}

	/** The keys row's words, for the screen's last row. */
	keys(): string {
		const stage = this.options.flow.state.stage;
		if (stage === "running") return "esc stop the run (keeps nothing) · ctrl+c quit (nothing half-done is kept)";
		return firstRunKeys(true);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const flow = this.options.flow;
		const stage = flow.state.stage;
		if (stage === "running") {
			if (kb.matches(data, "tui.select.cancel")) flow.cancelRun();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			if (stage === "pick" || stage === "scanning") this.options.onBack();
			else {
				flow.state.stage = "pick";
				flow.state.selected = Math.max(0, flow.state.repos.indexOf(flow.state.repo as never));
				flow.move(0);
			}
			return;
		}
		if (stage === "scanning") return;
		if (kb.matches(data, "tui.select.up")) flow.move(-1);
		else if (kb.matches(data, "tui.select.down")) flow.move(1);
		else if (kb.matches(data, "tui.select.confirm")) void flow.choose();
		else if (/^[1-9]$/u.test(data)) void flow.choose(Number(data) - 1);
		else if (data === "s" || data === "S") {
			if (stage === "pick") this.options.onSkip();
			else if (stage === "commands" && flow.state.commands.length > 0) void flow.choose(1);
		}
	}
}

/**
 * What the repo list counts (first-run fixes, 30 Oct 2026): every repo it shows, this folder included. It used to count
 * only the others, so a lone repo here read "0 git repos under ~/code" above the one repo listed.
 */
export function formatRepoCount(repos: readonly { here?: boolean }[]): string {
	if (repos.length === 0) return "no git repos here or under ~/code";
	const here = repos.some((repo) => repo.here);
	const others = repos.length - (here ? 1 : 0);
	if (here && others === 0) return "1 git repo: this folder · none other under ~/code and the usual folders";
	const total = `${repos.length} git repo${repos.length === 1 ? "" : "s"}`;
	return here
		? `${total}: this folder, then ~/code and the usual folders, most recent first`
		: `${total} under ~/code and the usual folders, most recent first`;
}
