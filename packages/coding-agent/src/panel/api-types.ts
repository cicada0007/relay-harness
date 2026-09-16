/**
 * What `relay panel`'s API answers (D-54). Types only, with no imports, so the browser code can share them.
 *
 * Everything here is read from the files the engine writes; the panel keeps no state of its own.
 */

export type PanelTaskStatus = "queued" | "running" | "verified" | "parked" | "removed";
export type PanelPriority = "high" | "normal" | "low";

export interface PanelTask {
	id: string;
	title: string;
	brief: string;
	status: PanelTaskStatus;
	priority: PanelPriority;
	attempts: number;
	maxAttempts: number;
	branch: string;
	dependsOn?: string;
	budgets: { turns: number; usd?: number };
	source: { kind: string; number?: number; url?: string };
	route?: { tier: string; model: string; row: string };
	pullRequest?: string;
	lastFailure?: string;
	parkedReason?: string;
	/** How the last attempt ended. */
	lastOutcome?: string;
	failingCommand?: string;
	/** Summed over the task's attempts. */
	costUsd: number;
	turns: number;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	finishedAt?: number;
	/** The latest progress of a running attempt. */
	progress?: { turn: number; costUsd: number; at: number };
	/** Marked running, but no run is working its queue: the attempt stopped and resumes on the next run. */
	stopped?: boolean;
}

export interface PanelQueue {
	/** `<owner>/<name>`, the queue's folder under the supervisor home. */
	key: string;
	name: string;
	path: string;
	/** The path with the home folder shown as `~`. */
	displayPath: string;
	github?: string;
	baseBranch: string;
	paused?: { at: number; reason?: string };
	counts: Record<PanelTaskStatus, number>;
	run?: { pid: number; heartbeatAt: number; responding: boolean };
	lastRun?: PanelRunSummary;
	blueprint: boolean;
}

export interface PanelRunSummary {
	queueKey: string;
	id: string;
	startedAt: number;
	finishedAt?: number;
	model?: string;
	tiers?: { decider?: string; strong?: string; fast?: string };
	stopReason?: string;
	verified?: number;
	parked?: number;
	costUsd: number;
	taskIds: string[];
	sandboxChecks?: boolean;
	report: boolean;
}

/** One line of a run's `events.jsonl`, as the engine wrote it. */
export interface PanelEvent {
	ts: string;
	type: string;
	taskId?: string;
	attempt?: number;
	[field: string]: unknown;
}

export interface PanelSpend {
	todayUsd: number;
	weekUsd: number;
	monthUsd: number;
	/** The last 30 days, by repository name. */
	byRepo: Record<string, number>;
	/** The last 30 days, by `provider/model`. */
	byModel: Record<string, number>;
	/** The last 30 days, one entry per UTC day, oldest first. */
	daily: Array<{ day: string; usd: number }>;
}

export interface PanelOverview {
	queues: PanelQueue[];
	running: Array<{ queueKey: string; task: PanelTask }>;
	/** Left mid-attempt by a run that stopped; each resumes when its queue runs again. */
	stopped: Array<{ queueKey: string; task: PanelTask }>;
	parked: Array<{ queueKey: string; task: PanelTask }>;
	spend: PanelSpend;
	/** Verified tasks in the last 30 days, and what each cost on average. */
	resolved: { count: number; costPerTaskUsd?: number };
	latestRun?: PanelRunSummary;
}

export interface PanelQueueDetail {
	queue: PanelQueue;
	tasks: PanelTask[];
	runs: PanelRunSummary[];
}

export interface PanelRunDetail {
	run: PanelRunSummary;
	queueName: string;
	events: PanelEvent[];
	/** The line count read, to ask for what follows. */
	next: number;
	reportHtml?: string;
}

export type OnboardingStepId = "connect" | "model" | "relay" | "repo" | "task" | "run";

export interface OnboardingStep {
	id: OnboardingStepId;
	title: string;
	detail: string;
	done: boolean;
	optional?: boolean;
}

export interface PanelProvider {
	id: string;
	name: string;
	connected: boolean;
	/** How it is connected: a subscription sign-in, a stored key, or the environment. Never the value. */
	via?: "subscription" | "key" | "environment" | "other";
	recommended: boolean;
	/** Shown beside the provider before and after signing in. */
	notice?: string;
}

export interface PanelModel {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	contextWindow: number;
	costPerMillion: { input: number; output: number };
}

export interface PanelRelayAccount {
	signedIn: boolean;
	githubLogin?: string;
	server: string;
	since?: string;
}

export interface PanelSetup {
	steps: OnboardingStep[];
	complete: boolean;
	providers: PanelProvider[];
	defaultModel?: string;
	recommendedModels: PanelModel[];
	relay: PanelRelayAccount;
}

export type SignInPhase = "idle" | "starting" | "waiting" | "linked" | "failed";

export interface RelaySignInView {
	phase: SignInPhase;
	userCode?: string;
	verificationUri?: string;
	secondsRemaining?: number;
	account?: string | null;
	message?: string;
}

export interface ProviderSignInView {
	id: string;
	provider: string;
	phase: "starting" | "open" | "prompt" | "done" | "failed";
	url?: string;
	instructions?: string;
	prompt?: { message: string; placeholder?: string };
	/** The provider can also take the code pasted from its page. */
	acceptsCode: boolean;
	progress?: string;
	message?: string;
}

export interface RepoJobView {
	id: string;
	path: string;
	phase: "working" | "done" | "failed";
	lines: string[];
	queueKey?: string;
	blueprintWritten?: string;
	message?: string;
}
