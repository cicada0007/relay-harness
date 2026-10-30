/**
 * The "Pick a repo" screen (O07): the repositories, the proof commands of the one picked, the run on main as it
 * happens, and green or red with what next. It renders an OnboardingRepoFlow and turns keys into its calls.
 *
 * Keys: ↑↓ or 1–9 pick, enter chooses, s skips (the run, or the whole step), esc goes back (and stops a run, keeping
 * nothing), ctrl+c leaves.
 */

import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	truncateToWidth,
	wrapTextWithAnsi,
} from "@relay/tui";
import {
	type BaselineRow,
	displayPath,
	formatBaselineRow,
	formatGreenLine,
	formatRedLine,
	formatRepoRow,
	type OnboardingRepoFlow,
} from "../onboarding-repo.js";
import { firstRunKeysHint } from "../onboarding-stepper.js";
import { theme } from "../theme/theme.js";
import { MenuPanel } from "./menu-panel.js";
import { wrapHanging, wrapKeys, wrapRow } from "./onboarding-wrap.js";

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
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		const now = this.options.now?.() ?? Date.now();
		const rows = this.options.getRows?.() ?? 40;
		if (state.stage === "scanning") {
			wrap(`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", "Which repo should Relay work in?"))}`);
			lines.push(theme.fg("muted", "  Looking under ~/code and the usual folders…"));
			return lines;
		}
		if (state.stage === "pick") {
			const note = formatRepoCount(state.repos);
			wrap(
				`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", "Which repo should Relay work in?"))}   ${theme.fg("muted", note)}`,
			);
			lines.push("");
			if (state.repos.length === 0) {
				wrap(theme.fg("muted", "  cd into any repo and run relay there, or press enter to go on in this folder."));
				return lines;
			}
			const visible = Math.max(3, Math.min(state.repos.length, rows - 16));
			const start = Math.max(0, Math.min(state.selected - Math.floor(visible / 2), state.repos.length - visible));
			const nameWidth = Math.min(18, Math.max(...state.repos.map((repo) => repo.name.length)) + 2);
			const pathWidth = Math.min(
				28,
				Math.max(...state.repos.map((repo) => displayPath(repo.path, this.options.home).length)) + 2,
			);
			for (const [offset, repo] of state.repos.slice(start, start + visible).entries()) {
				const index = start + offset;
				const selected = index === state.selected;
				const pointer = selected ? theme.fg("accent", "❯ ") : "  ";
				const name = selected
					? theme.bold(theme.fg("accent", repo.name.padEnd(nameWidth)))
					: theme.fg("text", repo.name.padEnd(nameWidth));
				const where = theme.fg("dim", displayPath(repo.path, this.options.home).padEnd(pathWidth));
				const detail = `${formatRepoRow(repo, now, index === 0)}${repo.here ? " · this folder" : ""}`;
				lines.push(
					...wrapRow(`  ${pointer}${name}${where}`, detail, width, 4 + nameWidth, (text) =>
						theme.fg("muted", text),
					),
				);
			}
			lines.push(theme.fg("dim", "    ↑↓ move · enter pick · or cd into any repo and run relay there"));
			return lines;
		}
		const repo = state.repo;
		if (repo) {
			wrap(
				`${theme.fg("success", "✓")} ${theme.fg("text", repo.name)}${theme.fg("muted", ` · ${displayPath(repo.path, this.options.home)} · ${formatRepoRow(repo, now)}`)}`,
			);
			lines.push("");
		}
		if (state.commands.length === 0) {
			wrap(
				`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", "Proof commands"))}   ${theme.fg("muted", "none found")}`,
			);
			wrap(
				theme.fg(
					"muted",
					"  Relay found no test, lint or type check in this repo's files. On the first task it finds how the repo is tested, then every change must pass that.",
				),
			);
		} else {
			wrap(
				`${theme.fg("accent", "●")} ${theme.bold(theme.fg("text", "Proof commands"))}   ${theme.fg("muted", `found in ${state.source ?? "the repo's files"} · Relay runs these itself, never an agent`)}`,
			);
			lines.push("");
			const commandWidth = Math.max(...state.commands.map((command) => command.command.length)) + 3;
			for (const command of state.commands) {
				const row = state.rows.find((each) => each.command === command.command);
				lines.push(...wrapHanging(this.commandLine(command.command, command.kind, row, commandWidth), width, 6));
			}
		}
		if (state.error) {
			lines.push("");
			wrap(theme.fg("warning", `The run on main didn't start: ${state.error}`));
		}
		if (state.stage === "commands" && state.commands.length > 0) {
			lines.push("");
			wrap(
				`  ${theme.fg("text", "Run them once on main to check they pass?")}   ${theme.fg("muted", "in a clean copy · uses no AI")}`,
			);
		}
		if (state.stage === "running") {
			lines.push("");
			wrap(
				theme.fg(
					"dim",
					"  on the default branch, in a clean copy, not your working tree · esc stops it and keeps nothing",
				),
			);
		}
		if (state.stage === "result") {
			lines.push("");
			const result = state.result;
			if (state.skipped || !result) {
				wrap(theme.fg("muted", "Skipped: the first task checks main before it starts."));
			} else if (result.green) {
				wrap(`${theme.fg("success", "✓")} ${theme.fg("text", formatGreenLine(result))}`);
				wrap(theme.fg("dim", `  ${result.base} @ ${result.commit} · ran in a clean copy, not your working tree`));
			} else {
				wrap(`${theme.fg("error", "✗")} ${theme.bold(theme.fg("text", formatRedLine(result)))}`);
				for (const row of result.rows.filter((each) => each.state === "failed")) {
					for (const name of row.failing ?? []) wrap(theme.fg("muted", `    ✗ ${name}`));
					if (!row.failing?.length)
						for (const tail of row.tail ?? []) lines.push(truncateToWidth(theme.fg("dim", `    ${tail}`), width));
				}
				wrap(theme.fg("dim", `  ${result.base} @ ${result.commit} · ran in a clean copy, not your working tree`));
				if (state.knownFailures.length > 0) {
					wrap(
						theme.fg(
							"warning",
							`  Marked as known: ${state.knownFailures.join(", ")} · saved with your rules, and listed in every proof that relies on them`,
						),
					);
				} else {
					wrap(
						theme.fg(
							"muted",
							"  If main is red, Relay says which tests fail and why, and stops here. It can't prove changes on a red main: fix it first, or mark the known failures (they're listed in the proof of every PR that relies on them).",
						),
					);
				}
			}
		}
		const choices = flow.choices();
		if (choices.length > 0) {
			lines.push("");
			const labelWidth = Math.max(...choices.map((choice, index) => `${index + 1}. ${choice.label}`.length)) + 3;
			for (const [index, choice] of choices.entries()) {
				const selected = index === state.selected;
				const pointer = selected ? theme.fg("accent", "❯ ") : "  ";
				const label = `${index + 1}. ${choice.label}`.padEnd(labelWidth);
				lines.push(
					...wrapRow(
						`${pointer}${selected ? theme.bold(theme.fg("accent", label)) : theme.fg("text", label)}`,
						choice.detail ?? "",
						width,
						labelWidth + 2,
						(text) => theme.fg("muted", text),
					),
				);
			}
		}
		return lines;
	}

	private commandLine(command: string, kind: string, row: BaselineRow | undefined, width: number): string {
		const name = theme.fg("text", command.padEnd(width));
		if (!row) return `    ${theme.fg("dim", "·")} ${name}${theme.fg("muted", kind)}`;
		const mark =
			row.state === "passed"
				? theme.fg("success", "✓")
				: row.state === "failed"
					? theme.fg("error", "✗")
					: theme.fg("accent", "●");
		return `    ${mark} ${name}${theme.fg(row.state === "failed" ? "warning" : "muted", formatBaselineRow(row))}`;
	}
}

export class OnboardingRepoPanel extends Container implements Focusable {
	focused = false;

	constructor(private readonly options: OnboardingRepoPanelOptions) {
		super();
		const panel = new MenuPanel({ title: "" });
		this.addChild(panel);
		panel.addChild(options.header);
		panel.addChild(new RepoBody(options));
		panel.addChild({
			invalidate() {},
			render: (width: number) => ["", ...wrapKeys(this.hint(), width, (line) => theme.fg("dim", line))],
		});
	}

	private hint(): string {
		const stage = this.options.flow.state.stage;
		if (stage === "running") return "esc stop the run (keeps nothing) · ctrl+c quit (nothing half-done is kept)";
		return firstRunKeysHint(true);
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
