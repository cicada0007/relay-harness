export type TaskStatus = "pending" | "running" | "done" | "blocked";

export type AttemptOutcome = "passed" | "gate_failed" | "error" | "no_progress" | "interrupted";

export interface AttemptRecord {
	attempt: number;
	startedAt: number;
	finishedAt: number;
	outcome: AttemptOutcome;
	detail?: string;
	/** What the attempt spent on models, in US dollars, as its runner reported. */
	costUsd?: number;
}

export interface PullRequestRef {
	number: number;
	url: string;
}

export interface Task {
	id: string;
	prompt: string;
	/** Shell commands that must all exit 0 before the task counts as done. Empty means the queue defaults. */
	gates: string[];
	status: TaskStatus;
	/** Completed attempts. Interrupted attempts are not counted. */
	attempts: number;
	maxAttempts: number;
	branch: string;
	sessionFile?: string;
	commit?: string;
	lastFailure?: string;
	/** Worktree fingerprint after the last failed attempt, used to detect attempts that changed nothing. */
	lastFingerprint?: string;
	/** Setup commands have completed in the task's current worktree. */
	setupCompleted?: boolean;
	pullRequest?: PullRequestRef;
	/** Why pushing or opening the pull request failed. The task itself stays done. */
	publishError?: string;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	finishedAt?: number;
	history: AttemptRecord[];
}

export interface QueueFile {
	version: 1;
	/** Branch or remote ref new task branches start from, for example `main` or `origin/main`. */
	baseBranch: string;
	defaultGates: string[];
	/** Run once in each new task worktree before the agent starts, for example a dependency install. */
	setup?: string[];
	/** GitHub repository (`owner/name`) that done tasks are opened against as pull requests. */
	githubRepo?: string;
	nextId: number;
	tasks: Task[];
}

export interface RunRequest {
	task: Task;
	/** Isolated git worktree the agent must work in. */
	cwd: string;
	attempt: number;
	gates: string[];
	/** Failure output from the previous attempt, if any. */
	feedback?: string;
	signal: AbortSignal;
	/** Receives the session file as soon as the run knows it, so an attempt cut short still resumes its session. */
	onSessionFile?: (sessionFile: string) => Promise<void>;
	/** Receives what the run spent on models, in US dollars. Called once when the run ends, even when it throws. */
	onCost?: (costUsd: number) => void;
}

export interface RunResult {
	sessionFile?: string;
	error?: string;
}

export interface TaskRunner {
	run(request: RunRequest): Promise<RunResult>;
}

export interface TaskPublisher {
	publish(task: Task, gates: string[]): Promise<PullRequestRef | undefined>;
}
