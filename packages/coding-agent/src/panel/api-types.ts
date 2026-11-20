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
	/** The tasks it builds on, in the order it names them (D-97). Absent when it builds on none. */
	dependsOn?: string[];
	budgets: { turns: number; usd?: number };
	source: { kind: string; number?: number; url?: string };
	route?: { tier: string; model: string; row: string };
	pullRequest?: string;
	lastFailure?: string;
	parkedReason?: string;
	/** Why a person removed it: cancelled, or split into other tasks. */
	removedReason?: string;
	/** The task it was split from. */
	splitFrom?: string;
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
	run?: {
		pid: number;
		heartbeatAt: number;
		responding: boolean;
		/** This panel started it on Free, attached to itself: it stops when the panel closes (D-64). */
		attached?: boolean;
	};
	/** On Free, a run started from the panel is attached to it and works only while it is open (D-64). */
	startsAttached?: boolean;
	lastRun?: PanelRunSummary;
	blueprint: boolean;
	quarantined?: { at: number; reason?: string };
}

/** What `POST queues/<key>/run` did. */
export interface PanelRunStart {
	/** A run was already working the queue, so nothing was started. */
	alreadyRunning?: number;
	pid?: number;
	logFile: string;
	/** On Free, the run is attached to this panel and stops when it closes (D-64). */
	attached?: boolean;
}

/** A budget that can stop an attempt (AttemptRecord.budget): its turns, its spend, or the run's time. */
export type PanelBudget = "turns" | "spend" | "time";

/**
 * Tokens by bucket, as attempt records carry them (DASH-07): fresh input, output, cache reads, and cache writes, which
 * providers bill apart and pages show apart.
 */
export interface PanelTokenBuckets {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * Tokens summed over attempts that ended (DASH-07). An attempt logged before records carried tokens is counted apart,
 * never as zero: `buckets` sums only the attempts that recorded them, and is absent when none did.
 */
export interface PanelTokenTally {
	buckets?: PanelTokenBuckets;
	/** Attempts whose tokens are in `buckets`. */
	counted: number;
	/** Attempts that used a model but whose records name no tokens: their tokens are unknown. */
	unknown: number;
}

export interface PanelRunSummary {
	queueKey: string;
	id: string;
	startedAt: number;
	finishedAt?: number;
	/** When its log last recorded something: where a run that stopped without a last word stopped. */
	lastEventAt?: number;
	model?: string;
	tiers?: { decider?: string; strong?: string; fast?: string };
	stopReason?: string;
	verified?: number;
	parked?: number;
	/** Attempts a person cancelled during the run. */
	cancelled?: number;
	costUsd: number;
	/**
	 * Turns the run's attempts used: each attempt's record, or its latest progress while it has none yet (DASH-04). A
	 * resumed attempt's record counts the turns before the resume too, as the report does.
	 */
	turns: number;
	/** How many of the run's attempts each budget stopped; absent when none did (DASHBOARD §4, "which budget bound"). */
	bound?: Partial<Record<PanelBudget, number>>;
	/**
	 * Tokens by bucket, summed from the records of the run's attempts that ended, as its spend is (DASH-07). Absent when
	 * no record names them: none ended yet, or the log is older than token counts. Unknown, never zero.
	 */
	tokens?: PanelTokenBuckets;
	/** Attempts that used a model but whose records name no tokens, so `tokens` leaves them out; absent when none. */
	tokensUnknown?: number;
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

/** The Overview's status card: its counts link to the tasks and runs behind them (DASHBOARD §4 Home). */
export interface PanelStatusCounts {
	/** Waiting in a queue. */
	backlog: number;
	/** Being worked by a live run. */
	running: number;
	/** Left mid-attempt by a run that stopped. */
	stopped: number;
	parked: number;
	/** Verified since the start of today (UTC), as spend's "today" is. */
	doneToday: number;
}

/**
 * One item of a report's "Needs you", with the person's latest note on it (DASH-08). Ticking it writes a note beside
 * the run (`runs/<id>/notes.jsonl`), never to the report or the repository.
 */
export interface PanelNeedsItem {
	/** The item's key (`needsItemKeys`): the same on the Overview and on the Report page. */
	key: string;
	/** The item as the report writes it, in Markdown. */
	text: string;
	/** The same, rendered as the report is: raw HTML shown as text, and only safe links kept. */
	html: string;
	/** Set while the latest note on it says it is done: when, and what the person wrote with it. */
	done?: { at: number; text?: string };
}

/**
 * "Needs you" from the latest run report (DASHBOARD §4 Home): the items `needsYou` gives for that run, gathered from its
 * log as the report is (D-44), so the page and the report list the same things.
 */
export interface PanelNeedsYou {
	queueKey: string;
	queueName: string;
	runId: string;
	/** The run report's id, for its Report page and for ticking its items (`reports/<id>/needs-you/<key>/done`). */
	reportId: string;
	/** When the run ended; absent for a run that stopped without a last word. */
	finishedAt?: number;
	/** Each with its kind, and the task it is about when it is about one (D-77). */
	items: Array<PanelNeedsItem & { kind: string; taskId?: string }>;
	/** How many items are not done: the count the Overview shows. */
	open: number;
}

/** How the tasks a report covers ended (DASHBOARD §4 Report): verified, parked, or taken off the queue by a person. */
export interface PanelVerdicts {
	verified: number;
	parked: number;
	removed: number;
}

/** A report: of a queue run (in the queue's reports folder), or of a task (committed on its branch) (D-44). */
export interface PanelReportRow {
	/**
	 * `run/<owner>/<name>/<run id>` or `task/<owner>/<name>/<task id>`: the report's path under `/api/reports/` and
	 * the page's `#/reports/`.
	 */
	id: string;
	kind: "run" | "task";
	queueKey: string;
	queueName: string;
	/** As the report's own heading gives it. */
	title: string;
	/** The run it reports on. A task report names its run only once it is read (`PanelReport`). */
	runId?: string;
	taskId?: string;
	/** A task report's branch, which holds it. */
	branch?: string;
	/** When it was written: when the run ended or last wrote to its log, or when the task finished. */
	at: number;
	verdicts: PanelVerdicts;
}

/** `GET /api/reports`: every report on the machine, newest first, narrowed by the query's filters. */
export interface PanelReportsIndex {
	reports: PanelReportRow[];
	/** Every repository with a report, so a filter never hides its own options. */
	repos: Array<{ key: string; name: string }>;
}

/**
 * One report, rendered (`GET /api/reports/<id>`). The Markdown is rendered in two parts around "Needs you", whose
 * items come apart so the page can show them as a checklist in their place.
 */
export interface PanelReport extends PanelReportRow {
	/** The report up to and including its "Needs you" heading: the whole report when it has none. */
	beforeHtml: string;
	/** The rest of the report, from the heading after "Needs you". */
	afterHtml: string;
	/** Its "Needs you" items, in its order; absent when the report has no such section. */
	needs?: PanelNeedsItem[];
	/** Why its items cannot be ticked, when they cannot: a task report whose run is not on this machine. */
	readOnly?: string;
	/** A run report's task reports, or a task report's run report, when there is one. */
	related: PanelReportRow[];
}

/** What ticking or unticking an item wrote (`POST /api/reports/<id>/needs-you/<key>/done`). */
export interface PanelNeedsMark {
	key: string;
	done: boolean;
	at: number;
	/** The report's items not done, after this note. */
	open: number;
}

/**
 * The week's "what Relay learned" notes not shown yet (D-101, amended 25 Oct 2026), each marked shown as it is given:
 * `POST /api/learned-notes`, from the Relay window's Home (one project's, by `path`) or the Overview (every
 * repository's). Empty, with nothing read, while the router is off.
 */
export interface PanelLearnedNotes {
	notes: Array<{ project: string; text: string }>;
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
	/** Each running task, with what it is doing. */
	live: LiveCard[];
	/** The org policy's spend ceilings, when it sets them. */
	ceilings: SpendCeilings;
	status: PanelStatusCounts;
	/** From the newest run that has a report. Absent until a run has written one. */
	needsYou?: PanelNeedsYou;
}

export interface PanelQueueDetail {
	queue: PanelQueue;
	tasks: PanelTask[];
	runs: PanelRunSummary[];
	/** The repository's saved workflows (D-97). Absent unless they are switched on (RELAY_WORKFLOWS). */
	workflows?: PanelWorkflows;
}

/** A repository's saved workflows (D-97), and the files in its workflows folder that are not workflows. */
export interface PanelWorkflows {
	rows: PanelWorkflow[];
	broken: Array<{ file: string; problems: string[] }>;
	/** Some workflow fires by itself, and nothing on this machine runs their scheduler. */
	notFiring: boolean;
}

export interface PanelWorkflow {
	name: string;
	file: string;
	description?: string;
	/** When it runs, in words. */
	trigger: string;
	/** What each run does, in words. */
	work: string;
	/** When it fires next by itself, as an ISO time. */
	nextRunAt?: string;
	runs: number;
	lastRun?: { run: string; at: number; outcome: "planned" | "nothing" | "refused" | "failed"; line: string };
	/** The change Relay proposes to it, in one line, when one waits on the Learning page. */
	waiting?: string;
}

/** A change Relay proposes to a saved workflow (D-97): one line with Keep and Forget, on the Learning page. */
export interface PanelWorkflowChange {
	id: string;
	/** The queue's key, which Keep and Forget name. */
	queue: string;
	queueName: string;
	workflow: string;
	line: string;
	/** The change to its file, as a unified diff. */
	diff: string;
	createdAt: number;
}

/** A run ended with `run.finished`, is being worked now, or stopped without finishing. */
export type PanelRunState = "running" | "finished" | "stopped";

export interface PanelRunDetail {
	run: PanelRunSummary;
	queueName: string;
	state: PanelRunState;
	/** A live run this panel started on Free, attached to itself: it stops when the panel closes (D-64). */
	attached?: boolean;
	/** What the header's Pause, Resume, Message and Stop can do now (DASH-10). */
	controls: PanelRunControls;
	/** The records from `from` on. */
	events: PanelEvent[];
	/** How many records the log holds, to ask for what follows. */
	next: number;
	/**
	 * Goes up each time the panel read the log again from the start (truncated or replaced): indexes from another
	 * generation name other records (DASH-05).
	 */
	generation: number;
	reportHtml?: string;
}

/** One record of a run's log, with its place in the log: the index the events endpoint pages by. */
export interface PanelIndexedEvent {
	index: number;
	event: PanelEvent;
}

/**
 * `GET queues/<key>/runs/<id>/events` (DASHBOARD §10, DASH-05): one page of a run's records, newest last, at most 200.
 *
 * Asked with `before=<index>`, or with nothing, the page is the newest records below that index (below the end); with
 * only `after=<index>`, the oldest records above it. `type` (one or more), `task` and `q` narrow which records count,
 * as the timeline's filters do.
 */
export interface PanelRunEvents {
	records: PanelIndexedEvent[];
	/** How many records the log holds: a run's stream started `from` here sends what follows. */
	next: number;
	generation: number;
	/** Records that pass the filters, below this page's first and above its last. */
	earlier: number;
	later: number;
	/** How many records of each type the whole log holds, whatever the filters: the timeline's type chips. */
	types: Record<string, number>;
	/** Asked with `turn`: the index of that turn's record in the latest attempt that reached it (of `task`, if named). */
	turnIndex?: number;
}

/** What one task used and met in one run, from the run's log: the run page's Tasks tab. */
export interface PanelRunTaskUsage {
	/** Its latest `attempt.progress`. */
	turns?: number;
	costUsd?: number;
	/** The attempts a budget stopped, and which budget (AttemptRecord.budget). */
	bound: Array<{ attempt: number; budget: PanelBudget }>;
	attempts: number;
	/** The number of its latest attempt in the run, whose session the Tasks tab opens (DASH-11). */
	lastAttempt?: number;
	handoffs: number;
	consults: number;
	controls: number;
	outcome?: string;
	review?: string;
}

/** `GET queues/<key>/runs/<id>/tasks`: each task the run's log names, by id. */
export interface PanelRunTasks {
	tasks: Record<string, PanelRunTaskUsage>;
}

/**
 * What a run's controls can act on (DASHBOARD §7, DASH-10), read from its queue and control channel whenever the run's
 * answer is built, so the page offers a control only when the engine would act on it.
 */
export interface PanelRunControls {
	/**
	 * The queue is paused: no new task starts. A drain lets the attempts a live run is working finish; a pause now also
	 * asked each to stop at the end of its turn, and those say `pausing`.
	 */
	queuePaused?: { at: number; reason?: string };
	/** Quarantined: the queue cannot be resumed or run until the quarantine is lifted. */
	quarantined?: boolean;
	/** The attempts this run is working now; none when it is not live. */
	working: PanelRunAttempt[];
	/** Tasks waiting in the queue: what a new run would take. */
	queued: number;
	/** No run is working the queue at all, so a resume leaves it waiting until one starts. */
	idle: boolean;
	/** On Free, a run started from the panel is attached to it (D-64), so starting one says so first. */
	startsAttached?: boolean;
}

/** One attempt a live run is working. */
export interface PanelRunAttempt {
	taskId: string;
	title: string;
	/**
	 * Paused now during this run (the run page's Pause, `relay queue pause --now`) and not told to go on since: it stops
	 * at the end of its current turn. An attempt in a drained queue has none, and finishes.
	 */
	pausing?: { at: number };
}

/** What `POST queues/<key>/runs/<id>/pause` did: the queue's pause, and the attempts that stop at their turn's end. */
export interface PanelRunPause {
	paused: { at: number; reason?: string };
	pausing: string[];
}

/** What `POST queues/<key>/runs/<id>/resume` did. */
export interface PanelRunResume {
	/** Whether the queue was paused. */
	resumed: boolean;
	/** Attempts still finishing the turn they were asked to pause at, which now go on. */
	carriedOn: string[];
	/** No run is working the queue, so nothing goes on until one starts. */
	idle: boolean;
	/** Tasks waiting, which a new run would take. */
	queued: number;
}

/**
 * One `records` message of a run's stream (`queues/<key>/runs/<id>/stream`, DASH-03): what `GET …/runs/<id>?from=<from>`
 * would answer at that moment. The report comes once, in the first message after it exists.
 */
export interface PanelRunTail extends PanelRunDetail {
	/** The index of the first record in `events`. Lower than the count a page holds only when the log started over. */
	from: number;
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
	/**
	 * Set for a sign-in the panel cannot run (the Claude plan's, which is Claude Code's own browser sign-in): the
	 * terminal command that signs in, shown instead of a sign-in button.
	 */
	signInCommand?: string;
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

/** A platform the API-key row offers (D-64). */
export interface PanelKeyProvider {
	id: string;
	name: string;
	/** A sign-in or a key is already on this machine, which a saved key replaces. */
	connected: boolean;
}

/** One of the first-run list's own rows, worded once for the terminal and the page. */
export interface PanelRowCopy {
	label: string;
	detail: string;
}

export interface PanelSetup {
	/** First run's welcome line (PLAN F1): the version, and that Relay bills nothing for an AI of the person's own. */
	welcome: { title: string; note: string };
	/** The rows after the sign-ins: the API key (D-64), then Skip. */
	rows: { apiKey: PanelRowCopy; skip: PanelRowCopy };
	steps: OnboardingStep[];
	complete: boolean;
	providers: PanelProvider[];
	/** The API-key row's platforms, in order. The row is listed after every subscription sign-in. */
	apiKeyProviders: PanelKeyProvider[];
	defaultModel?: string;
	recommendedModels: PanelModel[];
	relay: PanelRelayAccount;
}

/** What `POST relay/sign-out` did. The sentence is the terminal's, so both surfaces say the same thing. */
export interface PanelRelaySignOut {
	kind: "signed-out" | "not-signed-in";
	/** Whether the server confirmed it revoked the machine's token. False when there was nothing to sign out of. */
	revoked: boolean;
	message: string;
}

export type SignInPhase = "idle" | "starting" | "waiting" | "linked" | "failed";

export interface RelaySignInView {
	phase: SignInPhase;
	userCode?: string;
	verificationUri?: string;
	/** The same page with the code filled in, when relayevals.com sent one: what "Open the sign-in page" opens. */
	verificationUriComplete?: string;
	secondsRemaining?: number;
	account?: string | null;
	message?: string;
}

export interface ProviderSignInView {
	id: string;
	provider: string;
	/** "testing" once the sign-in is saved and its one test request is out (PROV-03). */
	phase: "starting" | "open" | "prompt" | "testing" | "done" | "failed";
	url?: string;
	instructions?: string;
	prompt?: { message: string; placeholder?: string };
	/** The provider can also take the code pasted from its page. */
	acceptsCode: boolean;
	progress?: string;
	message?: string;
	/** The test after the sign-in, once it has run. Absent when it was stopped or there was no model to ask. */
	check?: PanelProviderCheck;
}

/** One test request after a sign-in: the model, the outcome and the time. Never a key or a token. */
export interface PanelProviderCheck {
	model?: string;
	outcome: "ok" | "failed" | "timeout";
	latencyMs: number;
	/** The provider's words, scrubbed of anything shaped like a credential. */
	error?: string;
	checkedAt: string;
	/** "Testing… ok (claude-haiku-4-5 responded in 1.2 s)", with the provider's words when it failed. */
	summary: string;
}

/** One command's line in setup, word for word as the terminal and the queue log print it (REPO-03). */
export interface SetupLineView {
	field: "initialize" | "test" | "lint" | "build";
	command: string;
	state: "passed" | "failed" | "timed out" | "not yet verified";
	line: string;
	/** Why a command is not yet verified, or why the model proposed it (REPO-05). */
	reason?: string;
	/** The end of the output of a command that did not pass. */
	output?: string;
}

/**
 * Adding a repository (D-54), shown as the F3 setup screen (LOGIN_PLAN §2): the F2 confirmation, what was detected, a
 * timed line per command as it completes, and the save. A command can be edited and tried again on its own.
 */
export interface RepoJobView {
	id: string;
	path: string;
	phase: "working" | "done" | "failed";
	/** Everything setup logged, as the queue log has it. */
	lines: string[];
	queueKey?: string;
	baseBranch?: string;
	/** The repository already had a blueprint, so only what is new, changed or put off in it was tried. */
	existing?: boolean;
	blueprintWritten?: string;
	message?: string;
	repository?: { line: string; branches: string; note?: string; clean: boolean; changes: number };
	detected?: string;
	/** One line per command, in the order they ran; a command tried again replaces its own line. */
	setup: SetupLineView[];
	/** The command running now, and when it started. */
	running?: { field: string; command: string; startedAt: number };
	/** The save confirmation: the file written and what it holds. */
	saved?: string;
	/** The fields of the blueprint this version passed over (D-64). */
	warnings: string[];
	/**
	 * The one offer to commit the blueprint this setup wrote (REPO-07): shown once setup is done, until it is answered
	 * here or in the terminal. Absent when there is nothing a commit could do.
	 */
	commitOffer?: {
		/** The branch checked out in the repository, which the commit goes on. */
		branch: string;
		question: string;
		/** The file is new to the branch. */
		newFile: boolean;
		/** The change, as `git diff` shows it. */
		diff: string;
		/** How to commit it later, named for this install. */
		later: string;
	};
	/** What came of the answer to the offer. */
	commitAnswer?: { answer: "yes" | "no"; line: string; commit?: string; failed?: boolean };
}

/**
 * Cloning a repository by its address from Add a repository (REPO-04): the `relay init` job that clones it, followed at
 * `GET /api/jobs/<id>` like any command the panel runs, and where the clone goes, which the page then adds as a folder.
 */
export interface RepoCloneView {
	id: string;
	label: string;
	phase: "working" | "done" | "failed";
	lines: string[];
	exitCode?: number;
	/** `owner/name`, as read from what was typed. */
	repo: string;
	/** `~/.relay/agent/repos/<owner>/<name>`. */
	path: string;
}

/** One of the F4 screen's first tasks (LOGIN_PLAN §2 F4, REPO-11), as the terminal's `queue suggest` shows it. */
export interface PanelSuggestion {
	/** What the page posts back to add it. */
	id: string;
	kind: "failing-tests" | "issue" | "lint" | "coverage" | "todo";
	title: string;
	/** One line on where it came from. */
	why: string;
	/** The files it touches, as far as is known. */
	files: string[];
	/** What the task will say, word for word. */
	brief: string;
}

/** Three things Relay could do first on a repository, or fewer when fewer exist, and why an input did not count. */
export interface PanelSuggestions {
	/** How the repository is named on the screen: `acme/api` or `local/tiny`. */
	name: string;
	suggestions: PanelSuggestion[];
	/** What to say when there are none: nothing was found, or what was found is left out, and why. */
	empty?: string;
	/** One line for each input that could not contribute: no GitHub token, setup not run yet. */
	notes: string[];
}

/**
 * The contract before a queue's first task (REPO-12, LOGIN_PLAN §2 F5), in the lines the terminal shows before
 * `relay queue run` works it. With no `contract`, the queue is past its first task and a run works it as a queue.
 */
export interface PanelContractView {
	contract?: PanelContract;
}

export interface PanelContract {
	taskId: string;
	title: string;
	/** The whole brief, which Edit changes. */
	brief: string;
	/** The task's own budgets, which Edit changes. */
	budgets: { turns: number; usd?: number };
	/** Task, Done when, Budget, Branch and Result. */
	rows: Array<{ label: string; value: string }>;
	/** How long the run lives: on Free, while the panel is open (D-64). */
	lifetime: string;
	/** On Free the run is attached to the panel, so Run takes a second click (D-64). */
	attached: boolean;
	/** Something can check the task. Without a gate or a command it fixes, a run refuses it, so there is no Run. */
	checkable: boolean;
	/** The gates verified on this machine. */
	gates: string[];
	/** The failing setup command the task was chosen to fix, which is its own gate (REPO-12). */
	fixes?: { field: string; command: string };
	result:
		| { kind: "pull_request"; repo: string; draft: boolean; unconfirmed?: string }
		| { kind: "branch"; why: string };
}

// ---------------------------------------------------------------------------
// The control room (D-56): the brief's page list, beyond the first slice.
// ---------------------------------------------------------------------------

export type AutonomyLevelView = "observe" | "propose" | "deliver" | "merge";

/** One of the four Overview indicators, with the counter-indicator the brief requires beside it. */
export interface IndicatorTile {
	id: "horizon" | "unattended" | "learning" | "cost";
	title: string;
	status: "measured" | "not_measurable" | "unavailable";
	/** `minutes` is the task horizon's: a person's working time. */
	unit: "usd" | "share" | "minutes";
	/** The trailing 30-day value. Absent unless measured. */
	value?: number;
	/** The value's change against the 30 days before. Absent when there is nothing to compare. */
	change?: number;
	/** One point per day, oldest first, from a trailing 7-day window; null where there was nothing to count. */
	series: Array<number | null>;
	/** Where the number comes from, or why there is none. */
	note: string;
	/** What would read as improving. */
	improving: string;
	counter: { title: string; unit: "usd" | "share" | "count"; value?: number; note: string };
	/** The page that shows the runs behind it. */
	href: string;
	/** Per model, for cost per resolved task. */
	breakdown?: Array<{ label: string; value: number; resolved: number }>;
	/** The task horizon's workings (TEAM-14): the tasks behind it, the size function that sized them, and its bands. */
	horizon?: PanelHorizon;
}

/**
 * The task horizon at 50% and 80% (TEAM-14), from the verified and parked tasks of the window, each sized in a person's
 * working time by a versioned size function. Every number comes with the tasks behind it and the function's version.
 */
export interface PanelHorizon {
	/**
	 * The function that estimated every task's human time. `humanTimes` says how its calibration set's times were obtained:
	 * version 1's were estimated, not measured.
	 */
	sizeFunction: { version: number; humanTimes: "estimated" | "measured"; calibrationTasks: number };
	/** Tasks that finished in the window with a size, by outcome. */
	tasks: number;
	verified: number;
	parked: number;
	/** Tasks that finished in the window whose records cannot size them: finished before attempts recorded their diff. */
	unsized: number;
	/** The fewest sized tasks the fit is tried on, and the fewest of each outcome. */
	minimum: { tasks: number; each: number };
	/** How many more sized tasks it needs, in all and of each outcome, while it has too few. */
	needs?: { tasks: number; verified: number; parked: number };
	/** The shortest and longest task behind it, in estimated minutes. */
	sizes?: { minMinutes: number; maxMinutes: number };
	/** The band's coverage: 0.95. */
	level: number;
	p50?: PanelHorizonPoint;
	p80?: PanelHorizonPoint;
}

export interface PanelHorizonPoint {
	/** Estimated human minutes. */
	minutes: number;
	/** The band's ends; each absent when the band has no end on that side within ten times the tasks behind it. */
	low?: number;
	high?: number;
	/** Past the longest task behind it, or short of the shortest: an extrapolation. */
	outside?: "above" | "below";
}

export interface PanelIndicators {
	windowDays: number;
	computedAt: number;
	tiles: IndicatorTile[];
}

export interface LiveCard {
	queueKey: string;
	queueName: string;
	task: PanelTask;
	/** Minutes since the attempt started. */
	minutes?: number;
	/** The last thing the run logged about the task, in words. */
	lastAction?: string;
	/** When the run working it stops starting tasks, if it was given a time. */
	until?: number;
}

export interface SpendCeilings {
	dayUsd?: number;
	monthUsd?: number;
}

export interface PanelBoard {
	repos: Array<{
		key: string;
		name: string;
		paused: boolean;
		running: boolean;
		quarantined: boolean;
		github?: string;
		/** On Free, a run started from the panel is attached to it (D-64). */
		startsAttached?: boolean;
	}>;
	/** Every task that is waiting, running or parked, and those verified in the last seven days. */
	tasks: Array<{ queueKey: string; queueName: string; task: PanelTask }>;
}

export interface PanelRunRow extends PanelRunSummary {
	queueName: string;
	/** The worker models the run's attempts used. */
	models: string[];
	/** Every model the run's spend was paid to, the Decider's included, as the spend by model counts it. */
	spentOn: string[];
	state: PanelRunState;
}

export interface PanelRunsIndex {
	/** The runs the query's filters let through (all of them, with none). */
	runs: PanelRunRow[];
	repos: Array<{ key: string; name: string }>;
	models: string[];
	/** The interactive sessions the daemons hold now. `GET /api/sessions` lists the saved ones too. */
	sessions: PanelSessionRow[];
	/** Why interactive sessions could not be listed, when they could not. */
	sessionsNote?: string;
	/**
	 * With `view=sessions`: every attempt of the runs let through, one row each (DASH-09), narrowed further by the model
	 * and the budget that bound when those filters are set.
	 */
	taskSessions?: PanelTaskSessionRow[];
}

/**
 * One attempt of a task in a queue run: the agent session that worked it (DASHBOARD §4 Runs, DASH-09). Read from the
 * run's own attempt records (`attempt.started`, `attempt.progress`, `attempt.finished`), so its turns, spend and the
 * budget that bound are the ones the run's report counts.
 */
export interface PanelTaskSessionRow {
	queueKey: string;
	queueName: string;
	runId: string;
	/** When its run started: rows are grouped under their run, newest run first. */
	runStartedAt: number;
	taskId: string;
	/** The task's title in its queue; absent when the task is gone from it. */
	title?: string;
	attempt: number;
	branch?: string;
	/** The worker model paid for the attempt, by the rule spend by model uses. */
	model?: string;
	startedAt?: number;
	finishedAt?: number;
	/** How it ended (`attempt.finished`): verified, gates_failed, error… Absent while it works or when its run stopped. */
	outcome?: string;
	/** Working now, ended with a record, or left when its run stopped. */
	state: PanelRunState;
	/** Its record's turns, or its latest turn while it works. */
	turns?: number;
	/** Its record's spend, or its spend so far while it works. */
	costUsd?: number;
	/** The budget that stopped it, when one did. */
	budget?: PanelBudget;
	/** The commit it made, when it made one. */
	commit?: string;
}

/**
 * The price sheet every spend was worked out with: each provider's price per token, from the catalogue this build of
 * Relay ships or the newer one it downloaded, and a `models.json` of this machine's own where there is one.
 */
export interface PanelPriceSheet {
	/** The day the catalogue's prices were read (UTC, YYYY-MM-DD): the download's while its prices are in use. */
	asOf: string;
	/** `models.json` in the agent folder, which can set its own prices, and when it last changed. */
	custom?: { changedAt: number };
}

export type PanelUsageGroup = "day" | "repo" | "model";

/**
 * GET /api/usage (DASHBOARD §10): model spend between two UTC days, grouped by day, repository or model. It is summed
 * from the same events the run reports sum (D-54), so a range holding whole runs matches their reports to the cent.
 */
export interface PanelUsage {
	/** The first and last day, inclusive (UTC, YYYY-MM-DD). */
	from: string;
	to: string;
	group: PanelUsageGroup;
	/** Every dollar in the range: the runs', and planning's. */
	totalUsd: number;
	/** What runs spent: the sum of what their reports count. */
	runsUsd: number;
	/** What `queue plan` spent before a run, which no run's report counts. */
	plansUsd: number;
	/** Runs that spent something in the range. */
	runs: number;
	rows: PanelUsageRow[];
	/** Tasks verified in the range, and all spend in it over them (the Overview's cost per resolved task). */
	resolved: { count: number; costPerTaskUsd?: number };
	/** Attempts that ended in the range, and how many each budget stopped. */
	bound: { attempts: number } & Record<PanelBudget, number>;
	/** The tokens of the attempts that ended in the range, by bucket (DASH-07). The Decider's calls are not in them. */
	tokens: PanelTokenTally;
	prices: PanelPriceSheet;
	/** The runs behind the whole range, on the Runs page. */
	href: string;
}

export interface PanelUsageRow {
	/** The day, the queue's key, or the model. */
	key: string;
	label: string;
	usd: number;
	/** Of `usd`, what planning spent. */
	plansUsd: number;
	/** Runs that spent something here. */
	runs: number;
	/** The tokens of the attempts that ended here, by bucket (DASH-07). */
	tokens: PanelTokenTally;
	/** The runs behind the row, on the Runs page. */
	href: string;
}

/**
 * The counter-indicator beside an autonomy control (DASHBOARD §2 principle 5): of the tasks that finished in the
 * window, how many were parked rather than verified. Read from the queues' task records.
 */
export interface PanelParkedRate {
	parked: number;
	/** Verified or parked in the window. */
	finished: number;
	windowDays: number;
}

/** The gates of the latest attempt that ran them, with how long each took (DASHBOARD §4 Repo). */
export interface PanelGateTimings {
	/** When the attempt ended. */
	at: number;
	runId: string;
	taskId: string;
	attempt: number;
	gates: Array<{ command: string; passed: boolean; timedOut: boolean; durationMs: number; where?: string }>;
}

/** An interactive session a daemon holds. */
export interface PanelSessionRow {
	id: string;
	title?: string;
	cwd?: string;
	model?: string;
	state?: string;
	updatedAt?: number;
	daemonPid?: number;
}

/**
 * A saved interactive session: one file in the agent folder's `sessions/`, the ones `relay` lists in its session picker
 * (DASH-09). Its details come from the same reader the picker uses.
 */
export interface PanelSavedSession {
	/** The file's name without `.jsonl`: what opens it (`GET /api/sessions/<id>`). */
	id: string;
	/** Its name, or else the first line of its first message. */
	title: string;
	/** Whether `title` is a name the session was given. */
	named: boolean;
	/** The folder it worked in, with the home folder as `~`. */
	cwd?: string;
	messages: number;
	createdAt?: number;
	/** When the file last changed. */
	updatedAt: number;
	bytes: number;
	/** What a daemon holding it says now. */
	live?: { state: string; model?: string; daemonPid?: number };
}

/** `GET /api/sessions?offset=&limit=`: a page of saved interactive sessions, newest first. */
export interface PanelSavedSessions {
	/** The sessions folder, with the home folder as `~`. */
	folder: string;
	/** Files in the folder. */
	total: number;
	offset: number;
	limit: number;
	sessions: PanelSavedSession[];
	/** Sessions a daemon holds that have no file in the folder (not saved yet, or saved elsewhere). */
	unsaved: PanelSessionRow[];
	/** Why the daemons' sessions could not be listed, when they could not. */
	note?: string;
}

/**
 * One thing a session holds, in the order it was written: a message, a tool call and its result, a command run with
 * `!`, or a note (a model change, a name, a summary of earlier turns). A model's thinking is never included.
 */
export interface PanelSessionItem {
	kind: "user" | "assistant" | "tool-call" | "tool-result" | "shell" | "note" | "large";
	at?: number;
	text?: string;
	/** The tool, for a call or a result. */
	tool?: string;
	/** A tool call's arguments, as JSON. */
	input?: string;
	/** A tool result or a model reply that was an error; a shell command's exit code other than 0. */
	error?: boolean;
	/** The model that wrote a reply, `provider/model`. */
	model?: string;
	/** A shell command's exit code. */
	exitCode?: number;
	/** Images it held, which are not shown. */
	images?: number;
	/** The text was cut to a size a page can show. */
	cut?: boolean;
	/** For `large`: a record too big to read into a page, and its size. */
	bytes?: number;
	/** For a `note` naming the session: the name. */
	name?: string;
}

/**
 * `GET /api/sessions/<id>?after=<byte>`: a page of one session, read-only. Pages follow each other by the byte where the
 * last one stopped, so a long session is read a page at a time and never as a whole.
 */
export interface PanelSessionPage {
	id: string;
	/** From the file's first line; only on the page that starts at 0. */
	header?: { sessionId: string; cwd?: string; createdAt?: number; parentSession?: string };
	items: PanelSessionItem[];
	/** Where this page started. */
	after: number;
	/** Where the next page starts. */
	next: number;
	/** Whole records remain after `next`: this page stopped at its size, not at the end. */
	more: boolean;
	/** The file's size when this page was read. */
	bytes: number;
}

/**
 * One line of a task session's timeline (DASH-11), in DASHBOARD §4's words: context built, a model call, an action (a
 * tool call), an observation (its result), a commit, a check, a compaction, a checkpoint, a subagent, or another
 * record. It is a `PanelEvent`, so the run page's paged, windowed timeline pages and draws it; its `type` is one of
 * `SESSION_KINDS` (`session-timeline.ts`). A model's thinking is never read into one.
 */
export interface PanelSessionRecord extends PanelEvent {
	/** The byte of the session file the record starts at: what Show more reads again. */
	at: number;
	/** Which line of the record this is: a model call is 0, its tool calls 1 on. */
	part?: number;
	/** What within the kind it is, such as `prompt` or `start` for context. */
	what?: string;
	/** What opens under the line (a reply, a prompt, a tool's arguments or output), cut to fit. */
	text?: string;
	/** The whole text's size in bytes, when it has one. */
	bytes?: number;
	/** `text` is not all of it: Show more reads the rest. */
	cut?: boolean;
	/** A record too big to read into a page (over 1 MB), named by its size. */
	large?: boolean;
}

/** An attempt's session file, as `GET …/sessions/<task>/<attempt>` lists them (DASH-11). Never its path. */
export interface PanelAttemptSessionFile {
	/** What opens it: `?file=<n>`. The oldest is 0. */
	n: number;
	/** The file's name. */
	name: string;
	bytes?: number;
	/** Whether the panel can open it: inside the queue's sessions folder, a plain file, and there. */
	readable: boolean;
	/** Why it cannot be opened, when it cannot. */
	note?: string;
}

/**
 * `GET queues/<key>/runs/<id>/sessions/<task>/<attempt>` (DASH-11): the attempt, and the session files it wrote,
 * oldest first: one, or more after a stuck session's fresh start (D-43).
 */
export interface PanelAttemptSession {
	queueKey: string;
	queueName: string;
	runId: string;
	taskId: string;
	title?: string;
	attempt: number;
	branch?: string;
	model?: string;
	state: PanelRunState;
	outcome?: string;
	turns?: number;
	costUsd?: number;
	files: PanelAttemptSessionFile[];
	/**
	 * Where the files come from: the run's log (`attempt.started`, `attempt.session`); for a log older than that link,
	 * the task's latest session in its queue, which may hold its other attempts too; or nowhere.
	 */
	source: "log" | "task" | "none";
}

/**
 * `GET …/sessions/<task>/<attempt>/events?file=`: a page of one session file's lines, paged as a run's records are
 * (`before`, `after`, `type`, `q`, `turn`, `limit`). `turn` finds the attempt's turn, counted by model calls since the
 * attempt started in the file.
 */
export interface PanelSessionEvents extends PanelRunEvents {
	/** How much of the file has been read. */
	bytes: number;
	/** The line each attempt starts at in the file, from the first `attempt.started` the queue wrote into it. */
	starts: Array<{ attempt: number; index: number }>;
	/** The attempt works now and this is the session it writes, so the page follows it. */
	live: boolean;
}

/** `GET …/sessions/<task>/<attempt>/record?file=&at=&part=`: the rest of a line cut to fit, for Show more. */
export interface PanelSessionText {
	text: string;
	/** The whole text's size in bytes. */
	bytes: number;
	/** Still not all of it: a text over 256 KB is cut there. */
	cut: boolean;
}

/** One test of a JUnit file, as the supervisor's `parseJUnit` reads it (D-45). */
export interface PanelArtifactTest {
	suite: string;
	name: string;
	status: "pass" | "fail" | "error" | "skipped";
	durationMs: number;
	/** First line of the failure or error message. */
	message?: string;
}

/**
 * `GET queues/<key>/runs/<id>/artifacts/<digest>/view` (DASH-12): a file a check kept in the run's folder by its
 * SHA-256 (D-45, D-51), for the page's viewer. `…/artifacts/<digest>` is the file itself: a text as text/plain, cut
 * at the same size; `?download=1` the whole file as a download. Never a local path.
 */
export interface PanelArtifactView {
	digest: string;
	/** `junit`, `trace`, `screenshot`, `video`, `console`, or `file` for one a record does not name. */
	kind: string;
	/** What the download is called: the kind, the digest's start and the file's extension. */
	name: string;
	/** The gate that wrote it. */
	command?: string;
	/** Where the gate wrote it, relative to its working directory. */
	path?: string;
	attempt?: number;
	/** The whole file's size. */
	bytes: number;
	/** Not text: the page offers it as a download and never shows it. */
	binary: boolean;
	/** The file's text, cut at 256 KB. */
	text?: string;
	/** `text` is not all of it. */
	truncated: boolean;
	/** Lines in the whole file. */
	lines?: number;
	/** A JUnit file's tests, in file order, at most 1,000. */
	tests?: PanelArtifactTest[];
	/** Every test the file lists, and how many failed (failures and errors) or were skipped. */
	totals?: { tests: number; failed: number; skipped: number };
}

/**
 * One agent of an attempt's session and the subagents it started (`rlm(...)`), read from their own session files
 * (DASH-12). `path` names it below the attempt's session (`sub-1a2b3c4d/sub-5e6f7a8b`); the root's is empty. Its
 * numbers are its own model calls, not its subagents'.
 */
export interface PanelSubagentNode {
	/** `sub-` and eight hex digits, the folder the harness made for it; empty for the attempt's own session. */
	id: string;
	path: string;
	/** Its session's name, or the start of the task it was given. */
	name: string;
	model?: string;
	/** Its model calls. */
	turns: number;
	tokens?: PanelTokenBuckets;
	costUsd?: number;
	/** How its last model call ended: done, failed, cancelled, unfinished (it stopped mid-turn, or works on), none. */
	outcome: "done" | "failed" | "cancelled" | "unfinished" | "none";
	/** What its parent's session says about how it ended, when it says: "failed: …", "was cancelled", "ended without replying". */
	notice?: string;
	/** Whether the panel opens its session: a plain file inside its parent's folder. */
	readable: boolean;
	/** Why it cannot be opened, when it cannot. */
	note?: string;
	children: PanelSubagentNode[];
}

/** `GET …/sessions/<task>/<attempt>/tree?file=` (DASH-12): the subagent tree of one of the attempt's session files. */
export interface PanelSubagentTree {
	root: PanelSubagentNode;
	/** Agents in the tree, the root among them. */
	shown: number;
	/** More agents than the panel lists (200), or deeper than it goes (8), were left out. */
	truncated: boolean;
}

export interface ControlCommandView {
	id: string;
	at: number;
	action: "message" | "budget" | "cancel" | "pause" | "resume";
	taskId: string;
	text?: string;
	turns?: number;
	usd?: number;
	note?: string;
	/** Why the queue was paused, for a pause that says. */
	reason?: string;
	/** When the run said it applied the command. */
	appliedAt?: number;
}

export interface TaskDiffView {
	taskId: string;
	base: string;
	branch: string;
	/** `git diff --stat`, one line per file. */
	stat: string[];
	/** The patch, cut to a size a page can show. */
	patch: string;
	truncated: boolean;
	commits: Array<{ sha: string; subject: string; at: number }>;
}

/** `GET …/runs/<id>/commits`: each task the run attempted, its branch, and the commits on it (DASH-09). */
export interface PanelRunCommits {
	tasks: Array<{
		taskId: string;
		title?: string;
		branch: string;
		/** What the branch started from, as its attempt in this run named it. */
		base?: string;
		/** Whether the branch is still in the repository; a branch deleted after a merge is not. */
		exists: boolean;
		/** Newest first: the branch's commits since its base. */
		commits: Array<{
			sha: string;
			subject: string;
			author: string;
			at: number;
			/** The attempt of this run that recorded it as its commit. */
			attempt?: number;
		}>;
		/** The branch has more commits than are listed. */
		more: boolean;
	}>;
}

/**
 * `GET …/runs/<id>/diff?commit=<sha>` (DASHBOARD §10): one commit on one of the run's task branches, as `git show`
 * gives it, with the patch cut to a size a page can show.
 */
export interface PanelCommitDiff {
	sha: string;
	parents: string[];
	subject: string;
	/** The message after its first line. */
	body?: string;
	author: string;
	at: number;
	/** The run's task branches the commit is on. */
	branches: string[];
	/** Each file it changed; `added` and `deleted` are absent for a binary file. */
	files: Array<{ path: string; added?: number; deleted?: number }>;
	/** More files changed than are listed. */
	filesTruncated: boolean;
	patch: string;
	/** The patch was cut, after its last whole line, at the cap. */
	truncated: boolean;
}

export interface CheckpointView {
	attempt: number;
	turns: number;
	costUsd: number;
	elapsedMs: number;
	writtenAt: number;
	handoffs?: number;
	worktree?: string;
}

export interface BlueprintStatus {
	state: "verified" | "stale" | "missing" | "unchecked";
	/** Why it is in that state. */
	note: string;
	lastVerifiedAt?: number;
}

export interface PanelRepoRow {
	key: string;
	name: string;
	path: string;
	displayPath: string;
	github?: string;
	blueprint: BlueprintStatus;
	openPullRequests: Array<{ taskId: string; url: string; title: string }>;
	monthUsd: number;
	counts: Record<PanelTaskStatus, number>;
	paused?: { at: number; reason?: string };
	quarantined?: { at: number; reason?: string };
	running: boolean;
	autonomy: AutonomyLevelView;
}

export interface PanelRepoDetail extends PanelRepoRow {
	baseBranch: string;
	blueprintText?: string;
	blueprintError?: string;
	/** The fields of the blueprint this version does not know, which it passes over (D-64). */
	blueprintWarning?: string;
	commands?: {
		/** The schema version the file says it is in (D-64). */
		version?: number;
		runtime?: string;
		packageManager?: string;
		initialize: string[];
		/** `initialize` is not in the file, and came from the package manager. */
		initializeFromPackageManager?: boolean;
		maintenance: string[];
		test: string[];
		lint: string[];
		build: string[];
		/** Recorded, not run: a browser suite is a gate only when it is also under test. */
		browserTests: string[];
		/**
		 * Each service's start command: they run before the test commands, and come down after (REPO-08). A service the
		 * file lists the old way, with no start command, is shown as written with "(listed, not started)".
		 */
		services: string[];
		workingDirectory?: string;
	};
	secrets: string[];
	scope: { allow: string[]; deny: string[] };
	history: Array<{ sha: string; subject: string; author: string; at: number }>;
	worktrees: Array<{ path: string; branch?: string; head: string; taskId?: string; prunable: boolean }>;
	knowledge: Array<{
		path: string;
		bytes: number;
		lastChange?: { sha: string; subject: string; author: string; at: number };
		relay: boolean;
	}>;
	triggers: Array<{ name: string; available: boolean; how: string }>;
	verify?: VerifyJobView;
	/** The latest gate results a run recorded here, with their timings. */
	lastGates?: PanelGateTimings;
	/** Beside its autonomy: the share of its tasks parked in the last 30 days. */
	parkedRate: PanelParkedRate;
	/** What setup verified on this machine, from the record beside the queue (D-25), when there is one. */
	setup?: {
		updatedAt: number;
		base?: string;
		commit?: string;
		workingTree?: { clean: boolean; changes: number };
		/** The latest line of each command setup tried. */
		lines: SetupLineView[];
		/** Commands that are not gates here yet: put off by the guard, or new or changed and not passing. */
		notYetVerified: SetupLineView[];
	};
}

export interface VerifyJobView {
	id: string;
	phase: "working" | "passed" | "failed";
	startedAt: number;
	finishedAt?: number;
	steps: Array<{
		field: string;
		command: string;
		exitCode: number | null;
		durationMs: number;
		timedOut: boolean;
		output?: string;
		/** The same timed line setup prints (REPO-03). */
		line: string;
		tests?: { tests: number; failed: number; skipped: number };
	}>;
	message?: string;
	/** The fields of the blueprint this version passed over (D-64). */
	warnings: string[];
	/**
	 * Read back from `setup.json` beside the queue (REPO-07): run by `relay blueprint verify`, or by Verify now longer
	 * ago than the panel keeps its own. Its steps have no output.
	 */
	kept?: boolean;
}

export interface PanelDaemon {
	socketPath: string;
	pid?: number;
	version?: string;
	uptimeSeconds?: number;
	sessionCount?: number;
	status: "current" | "stale" | "unreachable" | "orphan-file";
	isDefault: boolean;
}

export interface PanelFleet {
	machine: { hostname: string; platform: string; cpus: number; relayVersion: string; nodeVersion: string };
	daemons: PanelDaemon[];
	daemonsNote?: string;
	queueRuns: Array<{
		queueKey: string;
		queueName: string;
		pid: number;
		heartbeatAt: number;
		responding: boolean;
		runId?: string;
		startedAt?: number;
		until?: number;
	}>;
	disk: Array<{ label: string; path: string; bytes: number }>;
	providerWaits: Array<{
		queueKey: string;
		queueName: string;
		runId: string;
		at: number;
		message: string;
		retryAt?: number;
	}>;
	/** Queue runs work one task at a time. */
	capacity: { concurrentTasksPerRun: number };
}

export interface PanelModelsView {
	providers: PanelProvider[];
	defaultModel?: string;
	enabledModels?: string[];
	tiers: { decider?: string; strong?: string; fast?: string };
	tiersFrom: "settings" | "default";
	/** Tiers the settings leave unset that the model team filled with a candidate (D-60). */
	tiersAuto: Array<"decider" | "strong" | "fast">;
	/** Each tier's candidates in words, best first (D-60). */
	tierCandidates: { decider: string; strong: string; fast: string };
	/** Whether a new session plans on the decider tier (D-60). */
	autoPlanner: boolean;
	deciderShare: number;
	suitability: Array<{ row: string; tier: string; when: string }>;
	priceWarnings: string[];
	/**
	 * Models this machine can run, and those its credential cannot (`available: false`, with `unavailableReason`):
	 * listed so they are not taken for missing, never offered as a tier or the default.
	 */
	models: Array<
		PanelModel & { available: boolean; unavailableReason?: string; cacheRead: number; cacheWrite: number }
	>;
	scoreboard: Array<{
		model: string;
		attempts: number;
		tasks: number;
		verified: number;
		resolvedRate?: number;
		costUsd: number;
		costPerResolvedUsd?: number;
		medianTurns?: number;
	}>;
}

/**
 * Spend split by who was paid (PRO-04): the Decider's calls and the workers' attempts, from the events the reports sum,
 * so the parts add up to the spend. `unattributedUsd` is a run logged before attempts carried their own cost.
 */
export interface PanelRoleSpend {
	deciderUsd: number;
	workerUsd: number;
	unattributedUsd: number;
	/** The part of the spend whose calls recorded their tokens, and so is compared at the frontier's list prices. */
	comparedUsd: number;
	/** Those same tokens at the frontier model's list prices. A comparison, not a saving. */
	frontierUsd: number;
}

/** A tier of the model team as a run would resolve it now (PRO-04). */
export interface PanelRouterTier {
	tier: "decider" | "strong" | "fast";
	/** Set in `models.tiers`, chosen by Relay from the team's list (D-60), or the default model (D-20, and Free, D-63). */
	source: "set" | "chosen" | "default";
	/** `provider/id` the tier uses; absent when a setting no longer resolves and nothing stands in for it. */
	model?: string;
	/** Best first: a set tier's one model, a chosen tier's team list, a default tier's default model. */
	candidates: string[];
}

export interface PanelRouterRun extends PanelRoleSpend {
	queueKey: string;
	queueName: string;
	runId: string;
	startedAt: number;
	/** The run's spend: what its report's header line says. */
	totalUsd: number;
}

/** `GET /api/router` (DASHBOARD §10): the tiers, and spend by role with the frontier comparison. */
export interface PanelRouterView {
	/** Whether this machine's plan includes the router (D-63). Without it every tier is the default model. */
	included: boolean;
	tiers: PanelRouterTier[];
	/** Why the tiers could not be resolved as a run would, when they could not. */
	problem?: string;
	/** The model the comparison prices at: the first on the Decider's list the catalogue prices, and its dated rates. */
	frontier?: {
		model: string;
		name: string;
		pricesAsOf: string;
		perMillion: { input: number; output: number; cacheRead: number; cacheWrite: number };
	};
	/** The last 30 UTC days, as the Overview's spend. Planning before runs is the Decider's, and also given apart. */
	spend: PanelRoleSpend & { since: number; planningUsd: number; totalUsd: number };
	/** The newest runs, each split as its report sums it. */
	runs: PanelRouterRun[];
}

export interface CeilingView<T> {
	org?: T;
	repo?: T;
	/** The team's published ceiling, when it has one (D-64, C13). It can only lower, never raise. */
	team?: T;
	effective?: T;
	/** "release" when the effective ceiling is Relay's own highest limit (D-80). */
	from?: "release" | "team" | "org" | "repo";
}

export interface PanelPolicies {
	org: {
		maxTurnsPerTask?: number;
		maxUsdPerTask?: number;
		maxUsdPerDay?: number;
		maxUsdPerMonth?: number;
		autonomy?: AutonomyLevelView;
		retentionDays?: number;
		updatedAt?: number;
	};
	path: string;
	repos: Array<{
		key: string;
		name: string;
		policy: { maxTurnsPerTask?: number; maxUsdPerTask?: number; maxUsdPerDay?: number; autonomy?: AutonomyLevelView };
		effective: {
			turns: CeilingView<number>;
			usdPerTask: CeilingView<number>;
			usdPerDay: CeilingView<number>;
			autonomy: { value: AutonomyLevelView; from: "team" | "org" | "repo" | "default" };
		};
		quarantined?: { at: number; reason?: string };
		/** Beside its autonomy: the share of its tasks parked in the window. */
		parkedRate: PanelParkedRate;
	}>;
	/** Beside the organization's autonomy: the share of every queue's tasks parked in the window. */
	parkedRate: PanelParkedRate;
	spend: { todayUsd: number; monthUsd: number };
	autonomyLevels: Array<{ level: AutonomyLevelView; does: string; enforced: boolean }>;
	/**
	 * Each repository's scope, from its blueprint, with the warning about fields the blueprint's reader passed over, or
	 * why it refused the file, in which case the lists are empty (D-64).
	 */
	scope: Array<{ key: string; name: string; allow: string[]; deny: string[]; warning?: string; error?: string }>;
	revertRate?: number;
}

export interface PanelLearningEntry {
	kind: "prompt" | "memory" | "skill" | "subagent";
	id: string;
	title: string;
	content: string;
	scope?: string;
	source?: string;
	createdAt?: string;
	updatedAt?: string;
	version?: number;
	/** With the learning gate on: whether sessions use it (D-90). Absent with the gate off, when all of them are used. */
	inUse?: boolean;
}

/**
 * One lesson as the "What Relay learned" list shows it (D-90): one line, and Keep or Forget when it waits on the person.
 * Personal: it is this machine's, and nothing of it leaves the machine.
 */
export interface PanelLessonProposal {
	id: string;
	/** `memory:build_command`: the entry it is about. */
	key: string;
	title: string;
	status: "held" | "live" | "refused" | "replaced" | "removed" | "forgotten" | "expired";
	/** Why, in the words of what proposed it. */
	why: string;
	/** Where it came from, in one line: what proposed it, its session and its task. */
	source: string;
	/** `provider/model-id`, or `unknown`. */
	model: string;
	tainted: boolean;
	/** What made it tainted, in one line; "clean" when nothing did. */
	taint: string;
	/** The gate's answer in one line: why it waits, or that its checks passed and whether it was replayed. */
	gate: string;
	createdAt: number;
	expiresAt: number;
	canKeep: boolean;
	canForget: boolean;
}

export interface PanelLearning {
	enabled: boolean;
	statePath: string;
	entries: PanelLearningEntry[];
	history: Array<{
		id: string;
		summary?: string;
		rationale?: string;
		expectedOutcome?: string;
		edits: number;
		rollbackOf?: string;
		scope?: string;
	}>;
	snapshots: Array<{ id: string; label?: string; createdAt: number; entries: number }>;
	/** Refinements the queue's task sessions recorded, per repository, in the last 30 days. */
	queueLearning: Array<{ key: string; name: string; writes: number }>;
	ablation: PanelLearningAblation;
	/** Safe local learning (D-90). With the gate off, `on` is false and there are no proposals. */
	gate?: { on: boolean; waiting: number; sessionUsd: number; dayUsd: number; replayCapUsd: number };
	/** "What Relay learned": the lessons waiting on the person first, then those in use, newest first. */
	proposals?: PanelLessonProposal[];
	/** "Share what Relay learned" (D-94). Absent unless teaching is switched on (RELAY_TEACHING). */
	share?: PanelLearningShare;
	/** "What Relay knows about you" (D-96). Absent unless the client model is switched on (RELAY_CLIENT_MODEL). */
	client?: PanelClient;
	/** Changes Relay proposes to saved workflows (D-97). Absent unless they are switched on (RELAY_WORKFLOWS). */
	workflowChanges?: PanelWorkflowChange[];
}

/** "What Relay knows about you" (D-96): every fact, those waiting for the person first, each with where it came from. */
export interface PanelClient {
	/** The file that keeps them, on this machine. */
	path: string;
	/** That they stay here: never sent anywhere. */
	words: string;
	facts: PanelClientFact[];
	/** Older facts a newer one replaced. */
	replaced: number;
}

export interface PanelClientFact {
	/** What Keep and Forget act on (`POST /api/learning/client-keep`, `/client-forget`). */
	id: string;
	text: string;
	/** `preference`, `goal`, `rule` or `dislike`. */
	kind: string;
	scope: "person" | "project";
	/** The project's name, for a fact about one project. */
	project?: string;
	confidence: number;
	/** How sure Relay is, in a word: sure, likely, a guess. */
	sure: string;
	/** Where it came from, in a sentence. */
	source: string;
	at: number;
	confirmedAt: number;
	/** Why it waits for the person: it is not used until they keep it. */
	held?: string;
}

/** One lesson exactly as a send would carry it, with this machine's own key for it and whether it went out before. */
export interface PanelShareLine {
	key: string;
	lesson: { kind: "prompt" | "memory" | "subagent"; title: string; text: string; model: string; passes: number };
	state: "new" | "more passes" | "sent";
	/** Placeholders redaction put in it: `<link>`, `<email>`, `<name>`, `<repo>`. */
	replaced: string[];
}

/** "Share what Relay learned" (D-94): the person's opt-in, the words they agree to, and exactly what would go out. */
export interface PanelLearningShare {
	on: boolean;
	/** The version of the words agreed to. */
	consent: string;
	/** The words, one paragraph each, that say exactly what is sent. */
	words: string[];
	signedIn: boolean;
	/** Where a send would go; absent when nowhere. */
	address?: string;
	/** This machine's random id, once sharing was turned on. */
	machine?: string;
	/** Whether the learning gate is on (D-90): without it nothing qualifies. */
	gate: boolean;
	minPassingTasks: number;
	lines: PanelShareLine[];
	waiting: Array<{ key: string; title: string; why: string; passes?: number }>;
	refused: Array<{ key: string; title: string; why: string; passes?: number }>;
	last?: { at: string; words: string };
}

/**
 * ONE ARM OF THE LEARNING ABLATION (TEAM-15). Every field is a count, a share or dollars: an arm is three words and
 * some numbers, and nothing a task said is anywhere near it.
 */
export interface PanelLearningArm {
	arm: "off" | "on" | "frozen";
	/** Tasks of this arm that finished, verified or parked. The denominator of the rate. */
	finished: number;
	resolved: number;
	/** resolved / finished. Absent when no task of the arm has finished. */
	rate?: number;
	/** The 95% Wilson interval around the rate, from experiments.ts. Absent with the rate. */
	low?: number;
	high?: number;
	/** Mean assistant turns per finished task. Absent when no attempt of the arm recorded its turns. */
	turns?: number;
	/** Finished tasks whose attempts recorded turns, which the mean is over. */
	turnsFrom?: number;
	/** What the arm's tasks spent on models, from the same events the run reports sum (D-54). */
	usd: number;
	/** usd / finished. Absent when no task of the arm has finished. */
	usdPerTask?: number;
}

/**
 * The three-arm learning ablation as it stands (DASHBOARD §6 Learning (org)). `not_measurable` covers both an ablation
 * nobody turned on and one that has not gathered enough finished tasks: `enabled` and `needs` say which.
 */
export interface PanelLearningAblation {
	status: "measured" | "not_measurable";
	/** Whether the organization's policy is splitting the task stream between the arms. */
	enabled: boolean;
	arms: PanelLearningArm[];
	/** Finished tasks an arm needs before its rate is shown at all. */
	minPerArm: number;
	/** How many more finished tasks each short arm needs. Empty once every arm has enough. */
	needs: Array<{ arm: "off" | "on" | "frozen"; tasks: number }>;
	/** Pairs of arms whose 95% intervals do not overlap. Absent until the ablation is measured. */
	separated?: Array<["off" | "on" | "frozen", "off" | "on" | "frozen"]>;
	/** Where the numbers come from, or what is still missing. */
	note: string;
}

export interface ExperimentArm {
	arm: string;
	runs: number;
	scored: number;
	resolved: number;
	rate?: number;
	low?: number;
	high?: number;
	costUsd: number;
	costPerResolvedUsd?: number;
	errors: number;
}

export interface ExperimentStudy {
	id: string;
	file: string;
	startedAt?: number;
	finishedAt?: number;
	tasks: number;
	reps?: number;
	arms: ExperimentArm[];
	/** Pairs of arms whose 95% intervals do not overlap. */
	separated: Array<[string, string]>;
	rows: number;
	corrupt: number;
	/** A command that re-runs up to five of the study's tasks, picked at random, with the bench in relay_reliable. */
	rerun?: string;
}

export interface PanelExperiments {
	benchDir?: string;
	note?: string;
	studies: ExperimentStudy[];
}

export interface PanelSafety {
	highestAutonomy: Array<{ key: string; name: string; level: AutonomyLevelView; from: string; setAt?: number }>;
	reverts: Array<{ queueName: string; url: string; title: string; revertedAt: number }>;
	revertsNote?: string;
	policyBlocks: Array<{ queueName: string; at: number; what: string }>;
	stuck: Array<{ queueKey: string; queueName: string; taskId: string; title: string; at: number; why: string }>;
	quarantined: Array<{ key: string; name: string; at: number; reason?: string }>;
	providers: PanelProvider[];
}

/**
 * The plan this machine is on and where it changes (ACCT-03): links to relayevals.com, the pages `relay upgrade` and
 * `relay downgrade` open. The panel sells nothing and names no price (D-63).
 */
export interface PanelPlanLink {
	plan: "free" | "pro" | "team" | "enterprise";
	/** As `relay plan` says it, e.g. "Pro, free trial until 2026-10-02". */
	label: string;
	/** Free only because Relay could not be asked for three days: an upgrade may be the wrong thing to offer. */
	unknown: boolean;
	/** What `relay upgrade` opens. */
	upgradeUrl: string;
	/** What `relay downgrade` opens: the plan, invoices and cancelling. */
	planUrl: string;
}

export interface PanelSettingsView {
	agentDir: string;
	benchDir?: string;
	retentionDays?: number;
	prunable: Array<{ key: string; name: string; runs: number; reports: number; sessions: number; bytes: number }>;
	integrations: Array<{ name: string; state: "connected" | "missing"; detail: string }>;
	relay: PanelRelayAccount;
	plan: PanelPlanLink;
	notifications: Array<{ name: string; available: boolean; detail: string }>;
	autoRefine: boolean;
	remote: PanelRemoteView;
}

/** `relay remote` (D-57): whether this machine syncs with relayevals.com's control room, and takes commands from it. */
export interface PanelRemoteView {
	enabled: boolean;
	/** Whether commands sent from relayevals.com are applied here. */
	control: boolean;
	/** Whether the snapshot lists this machine's chats, titles and numbers only (`relay remote on --share-chats`). */
	shareChats: boolean;
	label?: string;
	server: string;
	signedIn: boolean;
	/** Whether the background agent is alive. */
	running: boolean;
	pid?: number;
	/** When relayevals.com last took this machine's snapshot. */
	lastSyncAt?: number;
	lastAttemptAt?: number;
	lastError?: string;
	/** Commands applied or refused here whose result has not reached relayevals.com yet. */
	pendingAcks: number;
}

/* ── SCHEDULES (PRO-01, DASHBOARD §5) ── */

/** How the machine's schedules were read: every daemon answered, none runs, or one did not answer. */
export type PanelScheduleListing = "all" | "no_daemon" | "partial";

/** One time a schedule fired, as numbers. For a prompt the run is the session it went into; for a queue, the run. */
export interface PanelScheduleFire {
	at: number;
	outcome: "ran" | "skipped" | "failed" | "interrupted" | "running";
	durationMs?: number;
	runId?: string;
}

/** A `relay schedule` entry or a person's heartbeat, as this machine's daemons hold it. Local, so its prompt is here. */
export interface PanelScheduledJob {
	id: string;
	kind: "once" | "cron" | "interval" | "heartbeat";
	status: "active" | "paused" | "completed" | "cancelled";
	/** The name its person gave it with `--label`; a heartbeat's is shown too, and is never sent. */
	label?: string;
	/** The schedule as written: a cron expression, `every 5m`, `at <date>`, `in 10m`. */
	expression: string;
	prompt: string;
	sessionId: string;
	cwd: string;
	nextRunAt?: number;
	lastRunAt?: number;
	lastError?: string;
	runCount: number;
	/** Oldest first, as the job keeps them. */
	fires: PanelScheduleFire[];
}

/** A repository's unattended queue runs: the runs nobody was at a terminal for, and the live one's end time. */
export interface PanelUnattendedRuns {
	queueKey: string;
	queueName: string;
	live: boolean;
	/** When the live run stops starting tasks (`--until`); absent when it works until the backlog is done. */
	endsAt?: number;
	lastRunAt?: number;
	runCount: number;
	/** Oldest first. */
	fires: PanelScheduleFire[];
}

export interface PanelSchedules {
	listed: PanelScheduleListing;
	jobs: PanelScheduledJob[];
	unattended: PanelUnattendedRuns[];
}

/**
 * Relay's self (D-77): one record per project of everything Relay knows about it right now, as `GET /api/self?path=`
 * answers it. Every value names where it was read (`source`) and the moment it holds for (`at`, epoch milliseconds):
 * when a file was read, for what the file says now; when setup or a check ran, for a result; when a run recorded an
 * event; when GitHub answered, for what GitHub says. A source that could not be read leaves its part empty and is named
 * in `unread` with why. Nothing is guessed to fill a part.
 */
export interface SelfRecord {
	project: SelfProject;
	/** The branch the checkout at the path given is on; absent when git could not say, and `unread` says why. */
	branch?: SelfBranch;
	relayVersion: string;
	builtAt: number;
	/** What Relay sees in the repository: its blueprint, what setup found, and the last check. */
	lookingAt: SelfLine[];
	/** The tasks a run is working, or was working when it stopped. */
	doing: SelfDoing[];
	/** The open items of the newest run report's "Needs you". */
	needsYou: SelfNeed[];
	lately: SelfLately;
	/** The first tasks Relay would suggest, as the F4 screen offers them. */
	worthDoing: SelfSuggestion[];
	knows: SelfKnows;
	/** What the person told Relay about themselves in the Relay window (D-82); absent while the window is off. */
	aboutYou?: SelfAboutYou;
	/** The tasks waiting in the queue, in its order (D-83, Home's NEXT); absent while the window is off. */
	waiting?: SelfTaskLine[];
	/** The tasks verified in `lately`'s window, newest first (D-83, Home's DONE); absent while the window is off. */
	done?: SelfTaskLine[];
	/** The model the work runs on and the spending limit (D-83, Home's header); absent while the window is off. */
	settings?: SelfSettings;
	/** What Relay is: the relay.arch it was built with (D-91); absent while the self model is off. */
	architecture?: SelfArchitecture;
	/**
	 * How well Relay does each kind of task on this computer, from its queues' own records (D-91); absent while the self
	 * model is off. A kind with too few finished tasks says so instead of a number.
	 */
	capabilities?: SelfCapability[];
	/** What Relay cannot measure yet, from relay.arch (D-91); absent while the self model is off. */
	blindSpots?: SelfBlindSpot[];
	/**
	 * Models the catalogue added since model watch started, and which wait for the exam before routing uses them
	 * (D-93); absent while model watch is off.
	 */
	models?: SelfModelWatch;
	/** What Relay knows about the person and this project (D-96): counts and its surest facts; absent while it is off. */
	client?: SelfClient;
	/** Every source that could not be read for this record, and why. */
	unread: SelfUnread[];
}

/** Where a value was read, and the moment it holds for. */
export interface SelfSourced {
	source: string;
	at: number;
}

export interface SelfProject extends SelfSourced {
	/** `owner/name` on GitHub, else the folder's name. */
	name: string;
	/** The repository's main checkout. */
	path: string;
	github?: string;
	/** Relay's queue for it on this machine, once there is one: its key, and the branch its tasks start from. */
	queue?: SelfSourced & { key: string; baseBranch: string };
}

export interface SelfBranch extends SelfSourced {
	/** As git names it: `HEAD` when the checkout is detached. */
	name: string;
}

/** One thing Relay sees, in a sentence. */
export interface SelfLine extends SelfSourced {
	text: string;
}

export interface SelfDoing extends SelfSourced {
	task: { id: string; title: string };
	/** What its run last recorded it doing, in a few words; absent until the run records something for it. */
	step?: string;
	/** The turn its attempt is on, while a run works it. */
	turn?: number;
	/** False when the run working it stopped: the task carries on when the queue runs again. */
	working: boolean;
	/** The Relay release and lessons the task was pinned to (D-88); absent while that switch is off. */
	release?: SelfRelease;
}

/** The release a task was pinned to when it started (D-88), from the queue file. */
export interface SelfRelease extends SelfSourced {
	version: string;
	build: string;
	/** `hash` is the lessons' hash as the learning gate names a set; `sha256` names the file that keeps them. */
	lessons: { count: number; sha256: string; hash: string };
	/** Attempts that started on a different release. */
	mismatches: number;
}

export interface SelfNeed extends SelfSourced {
	/** The task the item is about, when it is about one. */
	task?: { id: string; title?: string };
	/** The kind of thing it needs, as the report sorts it: `open_pr`, `needs_input`, `failing_test`, `review`, … */
	needs: string;
	/** What to do, as the report says it, in Markdown. */
	action: string;
	/** Its key and its report, to tick it done (`POST /api/reports/<reportId>/needs-you/<key>/done`). */
	key: string;
	reportId: string;
	/** The item is about a new project's set-up task, which was set aside: Try again sends it back (D-84). */
	setUp?: boolean;
}

export interface SelfLately {
	/** The window: the last `days` UTC days, from `since`, as the Overview's month counts them. */
	days: number;
	since: number;
	/** Model spend on the project in the window, from its run logs and plans; absent without a queue. */
	spend?: SelfSourced & { usd: number };
	/** Relay's pull requests for the project in the window; absent without a queue. */
	pullRequests?: SelfPullRequests;
}

export interface SelfPullRequests {
	merged?: number;
	/** Closed without a merge. */
	closed?: number;
	/** Merged, then reverted within 14 days, by the revert rate's rule. */
	reverted?: number;
	source: string;
	/** When the counts were read; for stale counts, the last time they were. Absent when they never have been. */
	at?: number;
	/** The source did not answer this time: any counts are those read at `at`. */
	stale?: boolean;
	why?: string;
}

export interface SelfSuggestion extends SelfSourced {
	/** The id `POST /api/queues/<key>/suggestions` takes. */
	id: string;
	kind: string;
	title: string;
	/** Where it came from, in one line, as the F4 screen says it. */
	source: string;
	files: string[];
}

export interface SelfKnows extends SelfSourced {
	/** What refine has saved on this machine. Lessons hold for every project here, not this one alone. */
	lessons: SelfLesson[];
	/**
	 * With the learning gate on (D-90): lessons that wait on the person, one line each, with what Keep and Forget act on.
	 * Absent with the gate off.
	 */
	waiting?: Array<{ id: string; title: string; why: string; gate: string; source: string }>;
}

export interface SelfLesson {
	title: string;
	kind: string;
	scope?: string;
	/** What wrote it, as its entry says. */
	source?: string;
	savedAt?: number;
}

/**
 * The person's About you record (D-82): one per person on this machine, not per project. Each answer keeps where it came
 * from and when; an answer not given is absent. `source` is the record's file.
 */
export interface SelfAboutYou extends SelfSourced {
	/** What they want to do: `build`, `improve`, `daily` or `learn`, and the screen's words for it. */
	goal?: SelfSourced & { value: string; words: string };
	/** Their idea in their own words, and what Relay heard in it. */
	idea?: SelfSourced & { words: string; heard: string[] };
	/** What they have of it already: `fresh`, `github` (with the repository) or `folder` (with its path). */
	have?: SelfSourced & { value: string; github?: string; folder?: string };
	/** What they call it. */
	name?: SelfSourced & { value: string };
	/** The project the first run set up for it. */
	project?: SelfSourced & { path: string };
}

/** One task, for Home's NEXT and DONE (D-83). */
export interface SelfTaskLine extends SelfSourced {
	task: { id: string; title: string };
	/** The pull request a verified task opened. */
	pullRequest?: { number: number; url: string };
}

export interface SelfSettings {
	/** The default model, as Relay's settings name it. */
	model?: SelfSourced & { id: string; name: string };
	/** The organization's ceilings on this computer: what one task and one day may spend. */
	spendLimit?: SelfSourced & { perTaskUsd?: number; perDayUsd?: number };
}

/** The relay.arch this Relay was built with (D-91). */
export interface SelfArchitecture extends SelfSourced {
	version: number;
	/** SHA-256 of the architecture, as relay.arch.json records it. */
	hash: string;
}

/**
 * How Relay has done one kind of task on this computer (D-91): every finished task of that kind in this computer's
 * queues, verified or parked. Below relay.arch's minimum, `known` is false, `why` says so, and there is no rate.
 */
export interface SelfCapability extends SelfSourced {
	/** The planner's kind: `code`, `tests` or `research`; `unprofiled` for tasks no planner sized. */
	kind: string;
	/** Finished tasks of the kind: `verified` plus `parked`. */
	sample: number;
	verified: number;
	parked: number;
	/** The fewest finished tasks Relay says a rate for. */
	minSample: number;
	known: boolean;
	/** Why there is no rate, when `known` is false. */
	why?: string;
	/** `verified / sample`, when known. */
	passRate?: number;
	/** The middle of the finished tasks' model spend, over the tasks that recorded it, when known. */
	cost?: { middleUsd: number; sample: number };
	/** The middle of the finished tasks' attempt time, when known. */
	minutes?: { middle: number; sample: number };
}

/** New models and the exam (D-93), as model watch recorded them on this machine. */
export interface SelfModelWatch extends SelfSourced {
	/** New models of a provider this machine has connected that routing does not choose until they pass the exam. */
	waiting: Array<{
		/** `provider/id`. */
		model: string;
		firstSeen: number;
		/** "New model: X. Relay will use it after it passes the exam." */
		words: string;
		/** The latest exam recorded for it, when one is: a BLOCK or an UNRESOLVED. */
		exam?: { verdict: string; label: string; decidedAt: string };
	}>;
	/** New models whose exam passed, which routing may now choose. */
	passed: Array<{ model: string; firstSeen: number; decidedAt: string }>;
}

/** The client model as the self record holds it (D-96): how much Relay knows, and its surest facts with their sources. */
export interface SelfClient extends SelfSourced {
	counts: {
		/** Facts in use about the person, the About you answers among them. */
		person: number;
		/** Facts in use about this project. */
		project: number;
		/** Facts that wait for the person's Keep or Forget. */
		held: number;
		/** Older facts a newer one replaced. */
		replaced: number;
	};
	/** At most five, the ones the prompts are given first: `source` says where each came from, `at` when. */
	top: Array<
		SelfSourced & {
			id: string;
			text: string;
			kind: string;
			scope: "person" | "project";
			confidence: number;
			confirmedAt: number;
		}
	>;
}

/** Something Relay knows it cannot measure yet (D-91). */
export interface SelfBlindSpot extends SelfSourced {
	id: string;
	what: string;
	why: string;
}

export type SelfPart =
	| "project"
	| "branch"
	| "lookingAt"
	| "doing"
	| "needsYou"
	| "lately"
	| "worthDoing"
	| "knows"
	| "aboutYou"
	| "waiting"
	| "done"
	| "settings"
	| "architecture"
	| "capabilities"
	| "blindSpots"
	| "models"
	| "client";

export interface SelfUnread {
	/** What could not be read. */
	source: string;
	why: string;
	/** The parts of the record it leaves empty or short. */
	parts: SelfPart[];
}

/** What the Relay window (D-82) needs to know to open on the right screen: `GET /api/window`. */
export interface WindowState {
	relay: {
		signedIn: boolean;
		/** The GitHub login the account was made with, when there is one: "You're in, maya." */
		name?: string;
	};
	ai: {
		/** A model can run: a sign-in, a key or the environment. The window skips its AI step then. */
		connected: boolean;
		/** The connected providers, by name, in the order the window offers them. */
		names: string[];
		/** The default model, `provider/id`, when one is set. */
		model?: string;
	};
	/** Whether the Claude Pro/Max row is offered: the route is on (RELAY_CLAUDE_PLAN and the catalogue's switch). */
	claudePlan: boolean;
	aboutYou: SelfAboutYou;
	/** Where `relay` was typed, and the repository it is in, when it is in one. */
	here: { path: string; display: string; repository?: { name: string; path: string } };
	/** This machine's name, as the sign-in page shows it. */
	machine?: string;
	/** On Free a run started from the window is attached to the `relay` serving it, and asks a second click (D-64). */
	attached: boolean;
}

/** Connecting Claude Pro/Max from the window, through `relay login claude`'s own steps. */
export interface WindowClaudeView {
	/**
	 * `waiting` is Claude's sign-in page open in the browser, waiting for the person to sign in there (D-85); `cancelled`
	 * is the person having stopped it.
	 */
	phase: "idle" | "working" | "waiting" | "done" | "failed" | "cancelled";
	/** What it has said so far, one line at a time. */
	lines: string[];
	/** Claude's sign-in page while it waits: Claude opened it already, so the window offers it only for when it did not. */
	url?: string;
	/** Why the code pasted last was not taken, in a sentence. */
	codeProblem?: string;
	/** Why it did not connect, and what to do next, in a sentence. */
	message?: string;
	/** Claude's own words for why its sign-in failed, when it said. */
	claudeSaid?: string;
}

/** One line of the window's setup screen (D-83): a thing Relay sets up, in plain words, and how far it got. */
export interface WindowSetupLine {
	id: "home" | "versions" | "memory" | "checks" | "limit";
	title: string;
	detail: string;
	state: "planned" | "working" | "done" | "failed";
}

/** The window's setup: what it will set up (`planned`), then each line as it is done. `GET|POST /api/window/setup`. */
export interface WindowSetupView {
	phase: "ready" | "working" | "done" | "failed";
	lines: WindowSetupLine[];
	/** The project's folder, once there is one. */
	path?: string;
	queueKey?: string;
	/** The panel's setup job for the checks (`repos/jobs/<id>`), once it has started. */
	checksJob?: string;
	message?: string;
}

/** One task of the window's first plan, in plain words. */
export interface WindowPlanTask {
	id: string;
	title: string;
	status: string;
	/** "about 15 min" from this computer's own finished tasks of that size, or the size in words when there are too few. */
	time: string;
	/** Where the time came from. */
	timeSource: string;
	/** Relay's own first step for a new project: it sets the project up so every change can be tested (D-84). */
	setsUp?: boolean;
}

/** The first plan the planner made for the person's words, and whether a run can start on it. `GET /api/window/plan`. */
export interface WindowPlanView {
	queueKey: string;
	planId?: string;
	/** The planner's model, `provider/id`, and when it planned. */
	decider?: string;
	at?: number;
	tasks: WindowPlanTask[];
	/** On Free a run started here works while the `relay` in the terminal is open (D-64). */
	attached: boolean;
	/** Why a run cannot start yet, in plain words: no check to hold the work to. */
	cannotRun?: string;
	/** The checks the run holds each change to, as people typed them. */
	checks: string[];
	/** The set-up task a new project's plan starts with or builds on (D-84): the tasks after it are checked with what it finds. */
	setUp?: { id: string; status: string };
}
