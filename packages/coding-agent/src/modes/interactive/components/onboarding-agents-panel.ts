/**
 * The "Connect agents" screen (O05, O06): what was found, the one question about each agent that is not ready, the
 * install and the vendor's own login as they happen, then the quick check and how a task runs. It renders the state of
 * an OnboardingAgentsFlow and turns keys into its calls; the flow does everything else.
 *
 * Keys: ↑↓ or 1–3 pick, enter chooses, y/n answer "Install codex?", s skips the agent being asked about, esc goes
 * back a step, enter on the summary continues.
 */

import { type Component, Container, type Focusable, getKeybindings } from "@relay/tui";
import { APP_NAME } from "../../../config.js";
import {
	AGENT_NAMES,
	AGENT_PACKAGES,
	type AgentName,
	type AgentRow,
	type AgentStatus,
	type AgentsState,
	connectedAgents,
	formatDetectedRow,
	type OnboardingAgentsFlow,
} from "../onboarding-agents.js";
import {
	agentDetectedRow,
	agentQuestionTitle,
	agentSignedInRow,
	agentsFoldedRows,
	agentsIntroRows,
	agentsOptionalRow,
	agentsPromiseRow,
	answeredRow,
	type CheckView,
	checkFootRow,
	checkRow,
	choiceBox,
	doneRow,
	firstRunKeys,
	howTaskRunsRows,
	ink,
	installAnsweredRow,
	quickCheckHead,
	relayHowTaskRunsRows,
	relayModelsNeedCreditsFolded,
	relayModelsNeedCreditsRow,
	relayModelsReadyRow,
	stepperRow,
	vendorLoginHead,
} from "../onboarding-canvas.js";

export interface OnboardingAgentsPanelOptions {
	header: Component;
	flow: OnboardingAgentsFlow;
	getRows?: () => number;
	onContinue: () => void;
	onBack: () => void;
	/** s on the summary: on without connecting anything more. */
	onSkip: () => void;
}

/** The screen's lines for a width, styled, as the canvas draws them (onboarding-canvas.ts). */
class AgentsBody implements Component {
	/** Each agent as looking first found it. */
	private readonly found = new Map<AgentName, AgentStatus>();

	constructor(
		private readonly flow: OnboardingAgentsFlow,
		private readonly getRows: () => number,
	) {}

	invalidate(): void {}

	render(width: number): string[] {
		const state = this.flow.state;
		const relayReady = state.relayReady === true;
		const lines: string[] = [...agentsIntroRows(relayReady), ""];
		if (state.stage === "looking") {
			lines.push(`  ${ink.dim("Getting ready…")}`);
			return lines;
		}
		// D-119: Relay's models are ready: one row, and claude and codex only when they are already signed in.
		if (relayReady) {
			lines.push(relayModelsReadyRow());
			const ready = connectedAgents(state);
			for (const name of ready) {
				const status = state.rows[name].status;
				if (!status) continue;
				lines.push(
					agentDetectedRow({
						name,
						installed: true,
						...(status.version ? { version: status.version } : {}),
						signedIn: true,
						...(status.plan ? { plan: status.plan } : {}),
						next: "ready",
					}),
				);
			}
			const missing = AGENT_NAMES.filter((name) => !ready.includes(name));
			if (missing.length > 0) lines.push("", agentsOptionalRow(missing));
			if (state.stage === "done") {
				const checked = ready.filter((name) => state.rows[name].check);
				if (checked.length > 0) lines.push("");
				for (const name of checked) lines.push(checkRow(checkView(name, state.rows[name])));
				if (this.getRows() >= 30) {
					lines.push("", ...(ready.length > 0 ? howTaskRunsRows(ready) : relayHowTaskRunsRows()));
				}
				lines.push("", stepperRow(2, "step 2 of 4 done · next: pick a repo · about 1 min", { gap: 8 }));
			}
			return lines;
		}
		for (const name of AGENT_NAMES) {
			// What looking found stays as found (O05): "✗ not signed in" above claude's own sign-in, never rewritten.
			const seen = state.rows[name].status;
			if (seen && !this.found.has(name)) this.found.set(name, { ...seen });
			const status = this.found.get(name);
			if (!status) continue;
			lines.push(
				agentDetectedRow({
					name,
					installed: status.installed,
					...(status.version ? { version: status.version } : {}),
					signedIn: status.signedIn && status.notAccount !== true,
					...(status.plan ? { plan: status.plan } : {}),
					next: formatDetectedRow(name, status, state.npmMissing === true).next.replace(/^→ /u, ""),
				}),
			);
		}
		// 20 Nov 2026: on for the account but no credits yet: Relay's models are offered, with what they need.
		if (state.relayNeedsCredits) lines.push(relayModelsNeedCreditsRow());
		lines.push("", agentsPromiseRow());
		for (const name of AGENT_NAMES) {
			if (state.stage === "asking" && state.current === name) lines.push(...this.question(name, width));
			else lines.push(...this.outcome(name, state.rows[name]));
		}
		if (state.stage === "checking" || state.stage === "done") {
			const ready = connectedAgents(state);
			lines.push("", quickCheckHead(), "");
			if (ready.length === 0) {
				lines.push(
					`  ${ink.dim(
						state.relayNeedsCredits
							? `No agent connected. Relay's own models work once you add credits (${APP_NAME} topup), or on the AI you connect next.`
							: "No agent connected. Relay's own chat still works on the AI you connect next.",
					)}`,
				);
			}
			for (const name of ready) {
				const row = state.rows[name];
				if (!row.check) {
					lines.push(`  ${ink.dim(`${name} · checking…`)}`);
					continue;
				}
				lines.push(checkRow(checkView(name, row)));
			}
			if (state.stage === "done" && ready.length > 0) {
				if (ready.some((name) => state.rows[name].check?.usage)) lines.push(checkFootRow());
				if (this.getRows() >= 34) lines.push("", ...howTaskRunsRows(ready));
				lines.push("", stepperRow(2, "step 2 of 4 done · next: pick a repo · about 1 min", { gap: 8 }));
			}
		}
		return lines;
	}

	/** What happened to an agent, once its question is answered (O06). */
	private outcome(name: AgentName, row: AgentRow): string[] {
		const lines: string[] = [];
		const missing = row.status !== undefined && !row.status.installed;
		if (row.picked && row.phase.kind !== "ask") {
			lines.push("", answeredRow(questionLead(name, missing), pickedLabel(row)));
		}
		if (row.installed) {
			lines.push(installAnsweredRow(name, `npm i -g ${AGENT_PACKAGES[name]}`));
			lines.push(doneRow(`${name} installed`, `${Math.round(row.installed.ms / 1000)}s`));
		}
		switch (row.phase.kind) {
			case "installing":
				lines.push(installAnsweredRow(name, `npm i -g ${AGENT_PACKAGES[name]}`));
				lines.push(`  ${ink.dim(`Installing ${name}…`)}`);
				break;
			case "signing-in":
				lines.push("", vendorLoginHead(name, loginWord(name), "Relay only waits for it to finish"));
				break;
			case "ready":
				if (row.picked) {
					lines.push("");
					if (row.phase.via === "api-key") lines.push(doneRow(`${name} uses ${row.phase.note ?? "an API key"}`));
					else {
						// Its own login ran on this terminal: the head stays above what it ended on (O06).
						lines.push(
							vendorLoginHead(name, loginWord(name), `opened ${vendorOf(name)}'s sign-in page in your browser`),
						);
						lines.push(agentSignedInRow(name, row.status?.plan));
					}
				}
				break;
			case "skipped":
				lines.push(`  ${ink.dim(`· ${name} skipped · add it later: ${APP_NAME} agents`)}`);
				break;
			default:
				break;
		}
		return lines;
	}

	private question(name: AgentName, width: number): string[] {
		const row = this.flow.state.rows[name];
		const missing = row.status !== undefined && !row.status.installed;
		if (row.phase.kind === "confirm-install") {
			return [
				"",
				answeredRow(questionLead(name, missing), pickedLabel(row)),
				`  ${ink.dim(`Install ${name} with `)}${ink.text(`npm i -g ${AGENT_PACKAGES[name]}`)}${ink.dim("?")}  ${ink.dim("y yes · n no")}`,
			];
		}
		if (row.phase.kind === "installing" || row.phase.kind === "signing-in") return this.outcome(name, row);
		const lines: string[] = [];
		if (row.phase.kind === "failed") lines.push("", `  ${ink.amber(`✗ ${row.phase.message}`)}`);
		const choices = this.flow.choices();
		lines.push(
			...choiceBox(width, {
				title: agentQuestionTitle(name, !missing),
				choices: choices.map((choice) => ({ label: choice.label, detail: choice.detail })),
				selected: this.flow.state.selected,
				focused: true,
			}),
		);
		return lines;
	}
}

function questionLead(name: AgentName, missing: boolean): string {
	return `${name}${missing ? " · not installed" : ""} · how should ${name} sign in?`;
}

/** Whose sign-in page an agent's own login opens. */
function vendorOf(name: AgentName): string {
	return name === "claude" ? "Anthropic" : "OpenAI";
}

function loginWord(name: AgentName): string {
	return name === "claude" ? "own sign-in" : "own login";
}

/** The answer as it was asked: "1. Your ChatGPT plan (Plus/Pro)". */
function pickedLabel(row: AgentRow): string {
	const picked = row.picked ?? "";
	if (picked === "API key") return `2. ${picked}`;
	if (picked.startsWith("Skip")) return `3. ${picked}`;
	return `1. ${picked}`;
}

function checkView(name: AgentName, row: AgentRow): CheckView {
	const check = row.check;
	return {
		name,
		ok: check?.ok === true,
		...(check?.model ? { model: check.model } : {}),
		...(row.status?.plan ? { plan: row.status.plan } : {}),
		...(check?.usage?.fiveHourPct !== undefined ? { fiveHourPct: Math.round(check.usage.fiveHourPct) } : {}),
		...(check?.usage?.weekPct !== undefined ? { weekPct: Math.round(check.usage.weekPct) } : {}),
		seconds: (check?.ms ?? 0) / 1000,
		...(check && !check.ok ? { error: `the check didn't answer${check.error ? `: ${check.error}` : ""}` } : {}),
	};
}

/** The step's folded lines, kept above the next step (O07's top). */
export function agentsFolded(state: AgentsState): string[] {
	const ready = connectedAgents(state);
	// D-119: on Relay's models, the step folds to one line.
	if (state.relayReady && ready.length === 0) {
		return [ink.dim("✓ Relay's models · ready · runs on your Relay credits")];
	}
	const folded = agentsFoldedRows(
		ready.map((name) => checkView(name, state.rows[name])),
		ready,
	);
	// No credits yet: the way to Relay's models stays on screen above Connect AI and the steps after it.
	return state.relayNeedsCredits ? [relayModelsNeedCreditsFolded(), ...folded] : folded;
}

export class OnboardingAgentsPanel extends Container implements Focusable {
	focused = false;
	/** The summary's Enter (or s) was taken: the step goes on once. */
	private continued = false;

	constructor(private readonly options: OnboardingAgentsPanelOptions) {
		super();
		this.addChild(options.header);
		this.addChild(new AgentsBody(options.flow, options.getRows ?? (() => 40)));
	}

	/** The keys row's words, for the screen's last row. */
	keys(): string {
		const state = this.options.flow.state;
		if (state.current && state.rows[state.current].phase.kind === "confirm-install") {
			return "y install · n back · ctrl+c quit (nothing half-done is kept)";
		}
		return firstRunKeys(true);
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
			// Once: on Relay's models the next step opens after a moment (the session moves to them first), and a second
			// Enter then folded the step into the history again: "✓ Relay's models · ready" twice (20 Nov 2026).
			if (this.continued) return;
			if (kb.matches(data, "tui.select.confirm")) {
				this.continued = true;
				this.options.onContinue();
			} else if (data === "s" || data === "S") {
				this.continued = true;
				this.options.onSkip();
			}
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

/**
 * "How a task runs", as the setting in force makes it true (first-run fixes, 30 Oct 2026): claude and codex race each
 * task only while the meta-harness is on (RELAY_META); off, Relay's own agent works it on the AI the chat is
 * connected to. `narrow` is the same in words, for a screen the drawing does not fit.
 */
export function howATaskRuns(meta: boolean): { lead: string; diagram: string[]; narrow: string[]; after: string } {
	if (meta) {
		return {
			lead: "Each task starts with one of them. If it fails Relay's checks, the other tries next.",
			diagram: [
				"  task ─┬─ claude  works in its own copy ─┐",
				"        │                                 ├─ your tests run on each ─→ proven ✓ or failed ✗",
				"        └─ codex   works in its own copy ─┘",
			],
			narrow: [
				"  · claude and codex each work in their own copy",
				"  · Relay runs your tests on each: proven ✓ or proof failed ✗",
			],
			after: 'An agent saying "done" counts for nothing until your tests pass. The first proven result becomes the PR; racing both at once is a setting (meta.race).',
		};
	}
	return {
		lead: "Relay's own agent works each task on the AI the chat is connected to.",
		diagram: ["  task ── Relay's agent works in its own copy ── your tests run ─→ proven ✓ or failed ✗"],
		narrow: ["  · Relay's agent works in its own copy", "  · Relay runs your tests: proven ✓ or proof failed ✗"],
		after: 'An agent saying "done" counts for nothing until your tests pass. The proven change becomes the PR.',
	};
}
