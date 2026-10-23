/**
 * Safe local learning in one session (D-90): its taint, its learning budget, and the one way its lessons reach the
 * machine's store — as proposals through the local gate. Built only when the gate is on; a session without one learns
 * exactly as it did before.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentEvent } from "@relay/agent-core";
import type { Api, Model } from "@relay/ai";
import {
	type AppliedRefinementEdit,
	applyRefinementProposal,
	getHarnessStatePath,
	type HarnessState,
	loadHarnessState,
	type RefinementProposal,
	type RefinementResult,
} from "../refinement/refinement.js";
import type { LearningSettings } from "../settings-manager.js";
import { LearningBudget, worstCaseUsd } from "./budget.js";
import {
	acceptedHashes,
	editKey,
	ingestInbox,
	type KernelProposal,
	type LessonProposal,
	listProposals,
	liveState,
	type ProposalSource,
	type ProposalTask,
	type ProposalVia,
	prepareStore,
	recordUse,
	submitProposal,
} from "./proposals.js";
import {
	DEFAULT_REPLAY_TASKS,
	modelJudge,
	notReplayed,
	type ReplayJudge,
	type ReplayResult,
	recentVerifiedTasks,
	replayLesson,
} from "./replay.js";
import { classifyToolCall, defaultTrustedRoots, SessionTaint, type TaintContext, type TaintFinding } from "./taint.js";

export const LEARNING_PROPOSALS_ENV = "RELAY_LEARNING_PROPOSALS";

/** Whether lessons are proposals on this machine: the global setting, or `RELAY_LEARNING_PROPOSALS=1` for one process. */
export function learningGateOn(settings: LearningSettings | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
	return settings?.proposals === true || env[LEARNING_PROPOSALS_ENV] === "1";
}

/** The same answer read straight from an agent folder's settings file, for readers that hold no SettingsManager. */
export function learningGateOnIn(agentDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
	if (env[LEARNING_PROPOSALS_ENV] === "1") return true;
	try {
		const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
			learning?: LearningSettings;
		};
		return settings?.learning?.proposals === true;
	} catch {
		return false;
	}
}

/** What a session's runner tells it about its work, for its proposals' records and its budget. */
export interface SessionLearningContext {
	/** The queue task this session works. */
	task?: ProposalTask;
	/** What the task may still spend, when it has a ceiling. Learning never plans past it. */
	remainingTaskUsd?: () => number | undefined;
	/** Each learning call's cost, so the task counts it as its own. */
	onSpend?: (usd: number) => void;
	/** Replay's judge, for tests. By default it asks the session's model. */
	replayJudge?: ReplayJudge;
}

export interface SessionLearningOptions extends SessionLearningContext {
	harnessDir: string;
	localHarnessDir?: string;
	agentDir: string;
	cwd: string;
	sessionId?: string;
	sessionFile?: string;
	/** A subagent works from its parent's words, which this session cannot trace. */
	subagent: boolean;
	settings: LearningSettings;
	now?: () => number;
}

/** Where a plan stood when it began: the reads before it could have reached it. */
export interface PlanMark {
	seq: number;
	via: ProposalVia;
	model?: string;
	at: number;
	replays?: Map<number, ReplayResult>;
}

function repoRootOf(cwd: string): string {
	try {
		return execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf8",
			timeout: 2_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
	} catch {
		return cwd;
	}
}

export class SessionLearning {
	readonly taint: SessionTaint;
	readonly budget: LearningBudget;
	private readonly context: TaintContext;
	private readonly now: () => number;
	private prepared = false;

	constructor(private readonly options: SessionLearningOptions) {
		this.now = options.now ?? Date.now;
		this.taint = new SessionTaint(
			{
				...(options.sessionId ? { sessionId: options.sessionId } : {}),
				...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
				...(options.task ? { task: options.task } : {}),
			},
			options.localHarnessDir,
		);
		this.budget = new LearningBudget({
			sessionUsd: options.settings.sessionUsd,
			dayUsd: options.settings.dayUsd,
			harnessDir: options.harnessDir,
			remainingTaskUsd: options.remainingTaskUsd,
			onSpend: options.onSpend,
			now: this.now,
		});
		this.context = {
			repoRoot: repoRootOf(options.cwd),
			trustedRoots: defaultTrustedRoots([
				options.agentDir,
				options.localHarnessDir ? dirname(options.localHarnessDir) : undefined,
			]),
		};
		const atStart: TaintFinding[] = [];
		if (options.task?.source === "issue") {
			atStart.push({
				kind: "issue",
				how: "data-flow",
				what: `issue text: the task's brief is ${options.task.issue ?? "an issue"}`,
			});
		}
		if (options.subagent) {
			atStart.push({ kind: "agent", how: "session", what: "its parent's words, as a subagent" });
		}
		if (atStart.length > 0 && this.taint.seq === 0) this.taint.add(atStart, {}, this.now());
		// Written from the start, clean or not, so a proposal the kernel leaves in the inbox can be told apart from one
		// whose session nobody can name.
		else this.taint.persist();
	}

	get harnessDir(): string {
		return this.options.harnessDir;
	}

	set model(model: string | undefined) {
		this.taint.model = model;
	}

	/**
	 * Gets the store ready once per session: the first run of the gate, entries written outside it, the kernel's inbox
	 * and expiry. Then records which lessons this session starts with, for the "used and helped" rule.
	 */
	prepare(): void {
		if (this.prepared) return;
		this.prepared = true;
		try {
			prepareStore(this.options.harnessDir, { now: this.now(), ownInbox: (item) => this.ownSource(item) });
			const accepted = acceptedHashes(this.options.harnessDir);
			const live = liveState(loadHarnessState(this.options.harnessDir, "global"), accepted);
			const keys = Object.entries(live.entries).flatMap(([kind, records]) =>
				Object.keys(records).map((id) => `${kind}:${id}`),
			);
			recordUse(
				this.options.harnessDir,
				keys,
				{ sessionId: this.options.sessionId, task: this.options.task },
				this.now(),
			);
		} catch {
			// The store's housekeeping must never stop a session. What it did not do, the next session does.
		}
	}

	/** The store as this session may use it: only lessons the gate or a person accepted. */
	live(state: HarnessState): HarnessState {
		this.prepare();
		try {
			return liveState(state, acceptedHashes(this.options.harnessDir));
		} catch {
			return { ...state, entries: { prompt: {}, memory: {}, skill: {}, subagent: {} } };
		}
	}

	/** Reads an agent event for untrusted input: tool calls before they run, and other agents' messages. */
	observe(event: AgentEvent): void {
		if (event.type === "tool_execution_start") {
			this.taint.add(
				classifyToolCall(event.toolName, event.args, this.context),
				{ toolCallId: event.toolCallId },
				this.now(),
			);
			return;
		}
		if (event.type === "tool_execution_end" && event.toolName === "ipython") {
			this.ingestOwn();
			return;
		}
		if (event.type === "message_end" && event.message.role === "custom") {
			const message = event.message as { customType?: string; details?: { from?: { sessionId?: string } } };
			if (
				(message.customType === "agent_message" || message.customType === "rlm_child_terminal_notice") &&
				message.details?.from?.sessionId !== this.options.sessionId
			) {
				this.taint.add(
					[{ kind: "agent", how: "session", what: "another agent's words, which Relay does not trace back" }],
					{},
					this.now(),
				);
			}
		}
	}

	/** The kernel asked for an MCP server's connection: what it reads from there is MCP tool output. */
	markMcp(server: string): void {
		this.taint.add(
			[{ kind: "mcp", how: "data-flow", what: `MCP tool output from ${server || "an MCP server"}` }],
			{},
			this.now(),
		);
	}

	/** Marks where a plan begins, so its taint is the reads before it and not after. */
	begin(via: ProposalVia, model?: string): PlanMark {
		return { seq: this.taint.seq, via, model, at: this.now() };
	}

	/**
	 * How much output a learning call may ask for: what the budget has left after its prompt, at the model's prices, up
	 * to the call's own cap. Below `least` the call is not worth making, and the answer says which ceiling stopped it.
	 */
	allowance(
		model: Pick<Model<any>, "cost">,
		promptChars: number,
		ownMaxOutput: number,
		least: number,
	): { ok: true; maxOutputTokens: number } | { ok: false; why: string } {
		const remaining = this.budget.remainingUsd();
		const inputUsd = worstCaseUsd(model, promptChars, 0);
		const outputPrice = model.cost.output / 1_000_000;
		const affordable = outputPrice > 0 ? Math.floor((remaining - inputUsd) / outputPrice) : ownMaxOutput;
		const maxOutputTokens = Math.min(ownMaxOutput, affordable);
		const smallest = worstCaseUsd(model, promptChars, least);
		const allowed = this.budget.allows(smallest);
		if (!allowed.ok) return { ok: false, why: allowed.why ?? "learning's budget is spent" };
		if (remaining <= 0 || maxOutputTokens < least) {
			// Which ceiling is out: the smallest call that still costs anything names it.
			const out = this.budget.allows(smallest + 1e-9);
			return { ok: false, why: out.ok ? "learning's budget has too little left for this call" : (out.why ?? "") };
		}
		return { ok: true, maxOutputTokens };
	}

	/** The settings' replay cap, or 0 when replay is off. */
	get replayCapUsd(): number {
		const cap = this.options.settings.replay?.capUsd;
		return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap : 0;
	}

	/**
	 * Replays each global edit of a plan against recent verified tasks, under the cap, when replay is on and the edit
	 * would otherwise pass. Runs while the plan is made, so applying it never waits on a model.
	 */
	async replay(
		proposal: RefinementProposal,
		mark: PlanMark,
		access: { model: Model<Api>; apiKey: string; headers?: Record<string, string>; signal?: AbortSignal },
	): Promise<void> {
		const cap = this.replayCapUsd;
		if (cap <= 0) return;
		const tainted = this.taint.before(mark.seq).marks.length > 0;
		if (tainted) return;
		const tasks = recentVerifiedTasks(
			join(this.options.agentDir, "supervisor"),
			Math.max(1, Math.floor(this.options.settings.replay?.tasks ?? DEFAULT_REPLAY_TASKS)),
		);
		const judge = this.options.replayJudge ?? modelJudge(access.model, access.apiKey, access.headers);
		mark.replays = new Map();
		let left = cap;
		for (const [index, edit] of proposal.edits.entries()) {
			const result = await replayLesson(edit, {
				capUsd: left,
				tasks,
				judge,
				model: access.model,
				budget: this.budget,
				signal: access.signal,
			});
			left = Math.max(0, left - result.spentUsd);
			mark.replays.set(index, result);
		}
	}

	/**
	 * Turns a plan's edits to the machine's store into proposals. Each goes through the gate on its own: what passes is
	 * applied now and is live; what does not changes nothing and waits for the person. The answer has the refinement's
	 * shape, so the session reports it the way it reports any refinement.
	 */
	propose(
		proposal: RefinementProposal,
		plan: { id: string; rollbackOf?: string },
		mark: PlanMark,
	): { result: RefinementResult; proposals: LessonProposal[] } {
		const { marks, more } = this.taint.before(mark.seq);
		const proposals: LessonProposal[] = [];
		const appliedEdits: AppliedRefinementEdit[] = [];
		const harnessDir = this.options.harnessDir;
		for (const [index, edit] of proposal.edits.entries()) {
			// Only an edit that would apply becomes a proposal; one that would not is reported as refine always did.
			const trial = applyRefinementProposal(
				loadHarnessState(harnessDir, "global"),
				{ ...proposal, edits: [edit] },
				{
					id: plan.id,
					scope: "global",
				},
			);
			const tried = trial.appliedEdits[0];
			if (!tried?.applied) {
				appliedEdits.push(tried ?? { ...edit, id: editKey(edit), applied: false, error: "no edit" });
				continue;
			}
			const submitted = submitProposal(harnessDir, {
				edit,
				why: proposal.rationale,
				expected: proposal.expectedOutcome,
				summary: proposal.summary,
				model: mark.model,
				via: mark.via,
				sessionId: this.options.sessionId,
				sessionFile: this.options.sessionFile,
				task: this.options.task,
				refinementId: plan.id,
				inputs: [
					`the conversation of ${this.options.sessionFile ?? "this session"} up to ${new Date(mark.at).toISOString()}`,
					...marks.map((item) => item.what),
				],
				marks,
				moreMarks: more,
				replay:
					mark.replays?.get(index) ??
					notReplayed(
						this.replayCapUsd > 0
							? "not replayed: it was held before replay"
							: "not replayed: replay is off until a spending cap is set",
					),
				now: this.now(),
			});
			proposals.push(submitted.proposal);
			const live = submitted.proposal.status === "live" || submitted.proposal.status === "removed";
			appliedEdits.push({
				...tried,
				applied: live,
				...(live ? { before: submitted.applied?.before, after: submitted.applied?.after } : { after: undefined }),
				...(live ? {} : { error: `${submitted.proposal.gate.held ?? "held"} (lesson ${submitted.proposal.id})` }),
			});
		}
		const anyLive = appliedEdits.some((edit) => edit.applied);
		return {
			result: {
				id: plan.id,
				summary: proposal.summary,
				rationale: proposal.rationale,
				expectedOutcome: proposal.expectedOutcome,
				appliedEdits,
				harnessStatePath: anyLive ? getHarnessStatePath(harnessDir) : "",
				...(plan.rollbackOf ? { rollbackOf: plan.rollbackOf } : {}),
				scope: "global",
			},
			proposals,
		};
	}

	/** Gates what this session's kernel proposed, with this session's own reads. Others' items wait for their sessions. */
	ingestOwn(): LessonProposal[] {
		const own = this.options.localHarnessDir;
		if (!own || !existsSync(join(this.options.harnessDir, "proposals", "inbox"))) return [];
		try {
			return ingestInbox(this.options.harnessDir, {
				now: this.now(),
				only: (item) => item.localHarnessDir === own,
				ownInbox: (item) => this.ownSource(item),
			}).map((item) => item.proposal);
		} catch {
			return [];
		}
	}

	private ownSource(item: KernelProposal): ProposalSource | undefined {
		if (!this.options.localHarnessDir || item.localHarnessDir !== this.options.localHarnessDir) return undefined;
		const { marks, more } = this.taint.beforeTime(item.createdAt);
		return {
			marks,
			moreMarks: more,
			...(this.taint.model ? { model: this.taint.model } : {}),
			...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
			...(this.options.sessionFile ? { sessionFile: this.options.sessionFile } : {}),
			...(this.options.task ? { task: this.options.task } : {}),
		};
	}

	/** Every proposal on this machine, for a session that wants to say what is waiting. */
	proposals(): LessonProposal[] {
		return listProposals(this.options.harnessDir);
	}
}
