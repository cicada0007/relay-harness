/**
 * The "Connect agents" screen (O05, O06): what was found, the one question about each agent that is not ready, the
 * install and the vendor's own login as they happen, then the quick check and how a task runs. It renders the state of
 * an OnboardingAgentsFlow and turns keys into its calls; the flow does everything else.
 *
 * Keys: ↑↓ or 1–3 pick, enter chooses, y/n answer "Install codex?", s skips the agent being asked about, esc goes
 * back a step, enter on the summary continues.
 */

import { type Component, Container, type Focusable, getKeybindings, visibleWidth, wrapTextWithAnsi } from "@relay/tui";
import { metaEnabled } from "../../../core/meta/switch.js";
import {
	AGENT_NAMES,
	AGENT_PACKAGES,
	type AgentName,
	type AgentRow,
	connectedAgents,
	formatCheckLine,
	formatDetectedRow,
	type OnboardingAgentsFlow,
} from "../onboarding-agents.js";
import { firstRunKeysHint } from "../onboarding-stepper.js";
import { theme } from "../theme/theme.js";
import { MenuPanel } from "./menu-panel.js";
import { wrapHanging, wrapKeys, wrapRow } from "./onboarding-wrap.js";

export interface OnboardingAgentsPanelOptions {
	header: Component;
	flow: OnboardingAgentsFlow;
	getRows?: () => number;
	onContinue: () => void;
	onBack: () => void;
	/** s on the summary: on without connecting anything more. */
	onSkip: () => void;
}

/** The screen's lines for a width, styled. Exported for tests through the panel's render. */
class AgentsBody implements Component {
	constructor(
		private readonly flow: OnboardingAgentsFlow,
		private readonly getRows: () => number,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const state = this.flow.state;
		const lines: string[] = [];
		const wrap = (text: string) => lines.push(...wrapTextWithAnsi(text, width));
		wrap(theme.bold(theme.fg("text", "Connect your agents")));
		wrap(
			theme.fg(
				"muted",
				"Relay drives the claude and codex CLIs you already use, signed in as you. Looked on PATH and in Relay's own runtime:",
			),
		);
		lines.push("");
		if (state.stage === "looking") {
			lines.push(theme.fg("muted", "  Looking for claude and codex…"));
			return lines;
		}
		for (const name of AGENT_NAMES) {
			const status = state.rows[name].status;
			if (!status) continue;
			const row = formatDetectedRow(name, status);
			const installed = row.cells[1] as string;
			const signed = row.cells[2] as string;
			const tone = (cell: string) =>
				theme.fg(cell.startsWith("✓") ? "success" : cell.startsWith("✗") ? "warning" : "muted", cell);
			const head = `  ${theme.bold(theme.fg("text", row.cells[0] as string))} ${tone(installed.padEnd(20))} `;
			// Wider than the screen, the row wraps under its cells; it is never cut (first-run fixes, 30 Oct 2026).
			if (visibleWidth(head) + 27 + visibleWidth(row.next) <= width) {
				lines.push(`${head}${tone(signed.padEnd(26))} ${theme.fg("muted", row.next)}`);
			} else {
				lines.push(...wrapRow(head, signed, width, 9, tone));
				lines.push(...wrapRow(" ".repeat(9), row.next, width, 9, (text) => theme.fg("muted", text)));
			}
		}
		lines.push("");
		wrap(
			theme.fg(
				"dim",
				"Relay never reads, stores or proxies these logins. Each agent keeps its own; your plan limits stay the same as using it alone.",
			),
		);
		for (const name of AGENT_NAMES) {
			const row = state.rows[name];
			const said = this.outcome(name, row);
			if (said.length > 0 && !(state.current === name && state.stage === "asking")) {
				lines.push("");
				for (const each of said) wrap(each);
			}
		}
		if (state.stage === "asking" && state.current) {
			lines.push("");
			lines.push(...this.question(state.current, width));
		}
		if (state.stage === "checking" || state.stage === "done") {
			lines.push("");
			wrap(
				`${theme.bold(theme.fg("text", "Quick check"))}${theme.fg("muted", " · one tiny prompt to each agent, to read its model, plan and limits")}`,
			);
			const ready = connectedAgents(state);
			if (ready.length === 0) {
				wrap(theme.fg("muted", "  No agent connected. Relay's own chat still works on the AI you connect next."));
			}
			for (const name of ready) {
				const row = state.rows[name];
				if (!row.check) {
					lines.push(theme.fg("muted", `  ${name} · checking…`));
					continue;
				}
				const text = formatCheckLine(name, row);
				wrap(
					`  ${theme.fg(row.check.ok ? "success" : "warning", text.slice(0, 1))}${theme.fg("text", text.slice(1))}`,
				);
			}
			if (state.stage === "done" && ready.length > 0) {
				if (ready.some((name) => state.rows[name].check?.usage)) {
					wrap(theme.fg("dim", "  check used under 1% of each 5-hour window"));
				}
				if (this.getRows() >= 34) {
					const how = howATaskRuns(metaEnabled());
					lines.push("");
					wrap(theme.bold(theme.fg("text", "How a task runs")));
					wrap(theme.fg("muted", how.lead));
					lines.push("");
					// The drawing only where it fits whole; on a narrower screen the same words, wrapped.
					const fits = how.diagram.every((row) => visibleWidth(row) <= width);
					for (const row of fits ? how.diagram : how.narrow) {
						if (fits) lines.push(theme.fg("muted", row));
						else lines.push(...wrapHanging(theme.fg("muted", row), width, 4));
					}
					lines.push("");
					wrap(theme.fg("muted", how.after));
				}
				if (ready.length === 1 && metaEnabled()) {
					wrap(
						theme.fg(
							"dim",
							"Only one agent connected? Relay still works: it races two attempts of the same agent.",
						),
					);
				}
			}
		}
		return lines;
	}

	/** What happened to an agent, once its question is answered. */
	private outcome(name: AgentName, row: AgentRow): string[] {
		const lines: string[] = [];
		if (row.picked && row.status && !row.status.installed && row.phase.kind !== "ask") {
			lines.push(
				`${theme.fg("muted", `${name} · not installed · how should ${name} sign in?`)}  ${theme.fg("success", `✓ ${row.picked}`)}`,
			);
		}
		if (row.installed)
			lines.push(theme.fg("success", `✓ ${name} installed · ${Math.round(row.installed.ms / 1000)}s`));
		switch (row.phase.kind) {
			case "installing":
				lines.push(theme.fg("muted", `Installing ${name}: npm i -g ${AGENT_PACKAGES[name]}…`));
				break;
			case "signing-in":
				lines.push(
					theme.fg(
						"muted",
						`${name}'s own sign-in · ${name}'s screen, as ${name} draws it · Relay only waits for it to finish`,
					),
				);
				break;
			case "ready":
				if (row.picked) {
					lines.push(
						row.phase.via === "api-key"
							? theme.fg("success", `✓ ${name} uses ${row.phase.note ?? "an API key"}`)
							: `${theme.fg("success", `✓ ${name} signed in`)}${theme.fg("text", `${row.status?.plan ? ` · ${row.status.plan}` : ""} · Relay saw "signed in", never the login`)}`,
					);
				}
				break;
			case "skipped":
				lines.push(theme.fg("dim", `· ${name} skipped · sign it in any time, and Relay finds it`));
				break;
			default:
				break;
		}
		return lines;
	}

	private question(name: AgentName, width: number): string[] {
		const row = this.flow.state.rows[name];
		const lines: string[] = [];
		const missing = row.status && !row.status.installed;
		const lead = `${name}${missing ? " · not installed" : ""} · how should ${name} sign in?`;
		if (row.phase.kind === "confirm-install") {
			lines.push(`${theme.fg("muted", lead)}  ${theme.fg("success", `✓ ${row.picked ?? ""}`)}`);
			lines.push(
				`${theme.bold(theme.fg("text", `Install ${name} with npm i -g ${AGENT_PACKAGES[name]}?`))}  ${theme.fg("muted", "y yes · n no")}`,
			);
			return lines.flatMap((line) => wrapTextWithAnsi(line, width));
		}
		if (row.phase.kind === "installing" || row.phase.kind === "signing-in") {
			return this.outcome(name, row).flatMap((line) => wrapTextWithAnsi(line, width));
		}
		if (row.phase.kind === "failed") lines.push(theme.fg("warning", `✗ ${row.phase.message}`));
		lines.push(theme.bold(theme.fg("text", lead)));
		const choices = this.flow.choices();
		const labelWidth = Math.max(...choices.map((choice, index) => `${index + 1}. ${choice.label}`.length)) + 3;
		for (const [index, choice] of choices.entries()) {
			const selected = index === this.flow.state.selected;
			const label = `${index + 1}. ${choice.label}`.padEnd(labelWidth);
			const pointer = selected ? theme.fg("accent", "❯ ") : "  ";
			const styledLabel = choice.disabled
				? theme.fg("dim", label)
				: selected
					? theme.bold(theme.fg("accent", label))
					: theme.fg("text", label);
			lines.push(
				...wrapRow(`${pointer}${styledLabel}`, choice.detail, width, labelWidth + 2, (text) =>
					theme.fg(choice.disabled ? "dim" : "muted", text),
				),
			);
		}
		return lines;
	}
}

export class OnboardingAgentsPanel extends Container implements Focusable {
	focused = false;

	constructor(private readonly options: OnboardingAgentsPanelOptions) {
		super();
		const panel = new MenuPanel({ title: "" });
		this.addChild(panel);
		panel.addChild(options.header);
		panel.addChild(new AgentsBody(options.flow, options.getRows ?? (() => 40)));
		panel.addChild(new HintLine(() => this.hint()));
	}

	private hint(): string {
		const state = this.options.flow.state;
		if (state.stage === "done") return "enter continue · esc back · ctrl+c quit (nothing half-done is kept)";
		if (state.current && state.rows[state.current].phase.kind === "confirm-install") {
			return "y install · n back · ctrl+c quit (nothing half-done is kept)";
		}
		return firstRunKeysHint(true);
	}

	handleInput(data: string): void {
		const kb = getKeybindings();
		const flow = this.options.flow;
		const state = flow.state;
		if (kb.matches(data, "tui.select.cancel")) {
			this.options.onBack();
			return;
		}
		if (state.stage === "done") {
			if (kb.matches(data, "tui.select.confirm")) this.options.onContinue();
			else if (data === "s" || data === "S") this.options.onSkip();
			return;
		}
		if (state.stage !== "asking" || !state.current) return;
		const phase = state.rows[state.current].phase.kind;
		if (phase === "confirm-install") {
			if (data === "y" || data === "Y" || kb.matches(data, "tui.select.confirm")) void flow.confirmInstall(true);
			else if (data === "n" || data === "N") void flow.confirmInstall(false);
			return;
		}
		if (phase === "installing" || phase === "signing-in") return;
		if (kb.matches(data, "tui.select.up")) flow.move(-1);
		else if (kb.matches(data, "tui.select.down")) flow.move(1);
		else if (kb.matches(data, "tui.select.confirm")) void flow.choose();
		else if (/^[1-3]$/u.test(data)) void flow.choose(Number(data) - 1);
		else if (data === "s" || data === "S") flow.skipCurrent();
	}
}

/** The keys line under the screen. */
class HintLine implements Component {
	constructor(private readonly text: () => string) {}
	invalidate(): void {}
	render(width: number): string[] {
		return ["", ...wrapKeys(this.text(), width, (line) => theme.fg("dim", line))];
	}
}

/**
 * "How a task runs", as the setting in force makes it true (first-run fixes, 30 Oct 2026): claude and codex race each
 * task only while the meta-harness is on (RELAY_META); off, Relay's own agent works it on the AI the chat is
 * connected to. `narrow` is the same in words, for a screen the drawing does not fit.
 */
export function howATaskRuns(meta: boolean): { lead: string; diagram: string[]; narrow: string[]; after: string } {
	if (meta) {
		return {
			lead: "Each task can race both. The better proven result wins.",
			diagram: [
				"  task ─┬─ claude  works in its own copy ─┐",
				"        │                                 ├─ your tests run on both ─→ proven ✓ or failed ✗",
				"        └─ codex   works in its own copy ─┘",
			],
			narrow: [
				"  · claude and codex each work in their own copy",
				"  · Relay runs your tests on both: proven ✓ or proof failed ✗",
			],
			after: 'An agent saying "done" counts for nothing until your tests pass. If both are proven, you see both and why one won; the winner becomes the PR.',
		};
	}
	return {
		lead: "Relay's own agent works each task on the AI the chat is connected to.",
		diagram: ["  task ── Relay's agent works in its own copy ── your tests run ─→ proven ✓ or failed ✗"],
		narrow: ["  · Relay's agent works in its own copy", "  · Relay runs your tests: proven ✓ or proof failed ✗"],
		after: 'An agent saying "done" counts for nothing until your tests pass. The proven change becomes the PR.',
	};
}
