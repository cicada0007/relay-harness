/**
 * Repositories: each one with a queue, whether its blueprint still holds, its open pull requests and its spend. A
 * repository opens on its blueprint (with an editor and "verify now"), its worktrees, the notes the harness reads at
 * start, and the triggers that exist.
 */

import type {
	BlueprintStatus,
	PanelGateTimings,
	PanelRepoDetail,
	PanelRepoRow,
	RepoJobView,
	SetupLineView,
	VerifyJobView,
} from "../../../src/panel/api-types.js";
import { api, queuePath, repoPath } from "../api.js";
import { confirmButton, h, replace, statusChip, toast } from "../dom.js";
import { ago, bytes, DASH, dateTime, duration, firstLine, usd } from "../format.js";
import { act, FieldSet, flag, kv, pageHead, parkedRateText, pricesNote, section, table } from "../ui.js";
import { firstTasks } from "./first-tasks.js";
import { type SetupScreen, setupScreen } from "./setup-screen.js";
import type { View } from "./types.js";

export function reposView(): View {
	const root = h("div", { class: "content" });
	let rows: PanelRepoRow[] = [];

	async function refresh(): Promise<void> {
		rows = await api.get<PanelRepoRow[]>("repos");
		replace(
			root,
			pageHead(
				"Repos",
				`${rows.length} ${rows.length === 1 ? "repository" : "repositories"}`,
				`Each repository with a queue on this machine. ${pricesNote()}`,
				h("a", { class: "button", href: "#/setup" }, "Add a repository"),
			),
			table(
				[
					{
						label: "Repository",
						cell: (row: PanelRepoRow) => [
							h("a", { class: "title", href: `#/repos/${row.key}` }, row.name),
							h("div", { class: "sub" }, row.displayPath),
						],
					},
					{ label: "Blueprint", cell: (row) => blueprintFlag(row.blueprint) },
					{ label: "Last passed", class: "num", cell: (row) => ago(row.blueprint.lastVerifiedAt) },
					{
						label: "Open pull requests",
						class: "num",
						cell: (row) =>
							row.openPullRequests.length
								? String(row.openPullRequests.length)
								: row.github
									? "0"
									: "no GitHub origin",
					},
					{
						label: "Tasks",
						class: "mono nowrap small",
						cell: (row) =>
							`${row.counts.queued} waiting · ${row.counts.parked} parked · ${row.counts.verified} verified`,
					},
					{ label: "Autonomy", class: "mono", cell: (row) => row.autonomy },
					{ label: "State", cell: (row) => repoState(row) },
					{ label: "30 days", class: "num", cell: (row) => usd(row.monthUsd) },
				],
				rows,
				{
					empty: "No repository yet. Add one from Get started.",
					onRow: (row) => {
						window.location.hash = `#/repos/${row.key}`;
					},
				},
			),
		);
	}

	return {
		element: root,
		title: "Repos",
		load: refresh,
		onChange() {
			void refresh();
		},
		dispose() {},
	};
}

export function repoView(key: string): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let detail: PanelRepoDetail | undefined;
	let editing = false;
	let verifyTimer: number | undefined;
	// Trying what is not yet verified runs setup again for this repository, shown as the setup screen (REPO-03). The
	// screen keeps its own element, so a refresh of the page does not reset it.
	let setupJob: SetupScreen | undefined;
	// F4 (REPO-11): three first tasks, kept across refreshes, and read again once setup has run here again.
	const suggestions = firstTasks({
		ownTask: h("span", {}, "Or write your own task in ", h("a", { href: `#/${queuePath(key)}` }, "its queue"), "."),
	});
	suggestions.show(key);

	async function refresh(): Promise<void> {
		detail = await api.get<PanelRepoDetail>(repoPath(key));
		render();
		if (detail.verify?.phase === "working") followVerify(detail.verify.id);
	}

	function followVerify(id: string): void {
		window.clearTimeout(verifyTimer);
		verifyTimer = window.setTimeout(() => {
			api.get<VerifyJobView>(`repos/verify/${encodeURIComponent(id)}`)
				.then((job) => {
					if (!detail) return;
					detail.verify = job;
					render();
					if (job.phase === "working") followVerify(id);
					else void refresh();
				})
				.catch(() => undefined);
		}, 1500);
	}

	function render(): void {
		if (!detail) return;
		const repo = detail;
		const editor = fields.textarea("blueprint", {
			class: "code-editor",
			spellcheck: "false",
			rows: 18,
			"aria-label": "Blueprint YAML",
		});
		if (!editing) editor.value = repo.blueprintText ?? "";
		replace(
			root,
			pageHead(
				"Repo",
				repo.name,
				h(
					"span",
					{ class: "mono small" },
					`${repo.displayPath} · base ${repo.baseBranch}${repo.github ? ` · github.com/${repo.github}` : ""}`,
				),
				[repoState(repo), h("a", { class: "button", href: `#/${queuePath(key)}` }, "Open its queue")],
			),
			h(
				"div",
				{ class: "tiles" },
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Blueprint"),
					blueprintFlag(repo.blueprint),
					h("span", { class: "note" }, repo.blueprint.note),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Last passed"),
					h("span", { class: "value" }, ago(repo.blueprint.lastVerifiedAt)),
					h("span", { class: "note" }, dateTime(repo.blueprint.lastVerifiedAt)),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Spend · 30 days"),
					h("span", { class: "value" }, usd(repo.monthUsd)),
					h("span", { class: "note" }, `autonomy ${repo.autonomy}; ${parkedRateText(repo.parkedRate)}`),
					h("span", { class: "hint" }, pricesNote()),
				),
				h(
					"div",
					{ class: "tile" },
					h("span", { class: "eyebrow" }, "Open pull requests"),
					h("span", { class: "value" }, repo.github ? String(repo.openPullRequests.length) : DASH),
					h("span", { class: "note" }, repo.github ? "opened by the queue, not merged" : "no GitHub origin"),
				),
			),
			repo.openPullRequests.length > 0 ? pullRequestList(repo.openPullRequests) : null,
			section(
				"Blueprint",
				h(
					"p",
					{ class: "muted" },
					"How Relay installs, tests, lints and builds this repository, from .relay/blueprint.yaml. Saving writes the file in the working tree; it is not committed.",
				),
				repo.blueprintError ? h("p", { class: "notice" }, repo.blueprintError) : null,
				repo.blueprintWarning ? h("p", { class: "notice" }, repo.blueprintWarning) : null,
				repo.commands
					? kv([
							["runtime", repo.commands.runtime ?? DASH],
							["package manager", repo.commands.packageManager ?? DASH],
							[
								"initialize",
								repo.commands.initializeFromPackageManager
									? h(
											"div",
											{ class: "stack tight" },
											commandList(repo.commands.initialize),
											h("span", { class: "faint small" }, "from the package manager; not in the file"),
										)
									: commandList(repo.commands.initialize),
							],
							["maintenance", commandList(repo.commands.maintenance)],
							["test", commandList(repo.commands.test)],
							["lint", commandList(repo.commands.lint)],
							["build", commandList(repo.commands.build)],
							[
								"browser tests",
								repo.commands.browserTests.length > 0
									? h(
											"div",
											{ class: "stack tight" },
											commandList(repo.commands.browserTests),
											h(
												"span",
												{ class: "faint small" },
												"recorded, not run; a gate only when also under test",
											),
										)
									: DASH,
							],
							["services", commandList(repo.commands.services)],
							["folder", repo.commands.workingDirectory ?? "the repository root"],
							["version", repo.commands.version === undefined ? "not given" : String(repo.commands.version)],
						])
					: h(
							"p",
							{ class: "faint" },
							"No blueprint yet. The first queue run writes one after trying the commands it detects.",
						),
				h(
					"div",
					{ class: "row" },
					h(
						"button",
						{
							type: "button",
							class: "primary",
							disabled: repo.verify?.phase === "working" || repo.blueprint.state === "missing",
							onclick: () => {
								api.post<VerifyJobView>(`${repoPath(key)}/verify`)
									.then((job) => {
										toast("Verifying: each command runs in a clean checkout of the base branch.");
										repo.verify = job;
										render();
										followVerify(job.id);
									})
									.catch((error: Error) => toast(error.message, "error"));
							},
						},
						repo.verify?.phase === "working" ? "Verifying…" : "Verify now",
					),
					h(
						"button",
						{
							type: "button",
							onclick: () => {
								editing = !editing;
								if (!editing) fields.set("blueprint", repo.blueprintText ?? "");
								render();
							},
						},
						editing ? "Cancel editing" : "Edit",
					),
				),
				repo.verify ? verifyBox(repo.verify) : null,
				gateTimings(key, repo.lastGates),
				repo.setup ? setupRecordBox(repo.setup, trySetup) : null,
				setupJob?.element ?? null,
				editing
					? h(
							"div",
							{ class: "stack" },
							editor,
							h(
								"div",
								{ class: "row" },
								h(
									"button",
									{
										type: "button",
										class: "primary",
										onclick: () =>
											act(
												() => api.put(`${repoPath(key)}/blueprint`, { text: editor.value }),
												"Saved. Verify it to check the commands still pass.",
												() => {
													editing = false;
													return refresh();
												},
											),
									},
									"Save blueprint",
								),
								h("span", { class: "faint small" }, "It must parse; comments are kept as written."),
							),
						)
					: repo.blueprintText
						? h("details", {}, h("summary", {}, "The file"), h("pre", { class: "term" }, repo.blueprintText))
						: null,
			),
			section(
				"First tasks",
				h(
					"p",
					{ class: "muted small" },
					"From what setup found, open issues labelled good first issue, help wanted or bug, a coverage report if there is one, and TODO notes. Adding one puts it in the queue with its brief; nothing runs until a run starts.",
				),
				suggestions.element,
			),
			h(
				"div",
				{ class: "split" },
				section(
					"Secrets",
					h(
						"p",
						{ class: "muted small" },
						"Names only. Values come from the environment the run starts in; the panel never reads them.",
					),
					repo.secrets.length
						? h(
								"ul",
								{ class: "plain mono" },
								repo.secrets.map((name) => h("li", {}, name)),
							)
						: h("p", { class: "faint" }, "The blueprint names none."),
				),
				section(
					"Scope",
					h("p", { class: "muted small" }, "Files a task may change. A change outside it fails the attempt."),
					kv([
						["may change", commandList(repo.scope.allow)],
						["never", commandList(repo.scope.deny)],
					]),
					h(
						"p",
						{ class: "faint small" },
						"Dependency and migration rules, and destructive shell commands, are not enforced yet.",
					),
				),
			),
			section(
				"Worktrees",
				table(
					[
						{
							label: "Folder",
							class: "mono small",
							cell: (worktree: PanelRepoDetail["worktrees"][number]) => worktree.path,
						},
						{ label: "Branch", class: "mono small", cell: (worktree) => worktree.branch ?? "detached" },
						{ label: "Task", class: "mono", cell: (worktree) => worktree.taskId ?? DASH },
						{ label: "", cell: (worktree) => (worktree.prunable ? flag("warn", "folder gone") : null) },
					],
					repo.worktrees,
					{ empty: "No worktrees." },
				),
				repo.worktrees.some((worktree) => worktree.prunable)
					? h(
							"div",
							{},
							confirmButton("Prune missing worktrees", "Click again to prune", () =>
								act(
									() => api.post(`${repoPath(key)}/worktrees/prune`),
									"Pruned. Git forgot the worktrees whose folders are gone.",
									refresh,
								),
							),
						)
					: null,
			),
			section(
				"Knowledge",
				h(
					"p",
					{ class: "muted small" },
					"Notes the harness reads when a session starts, with who last changed each.",
				),
				table(
					[
						{ label: "File", class: "mono", cell: (file: PanelRepoDetail["knowledge"][number]) => file.path },
						{ label: "Size", class: "num", cell: (file) => bytes(file.bytes) },
						{
							label: "Last change",
							cell: (file) =>
								file.lastChange
									? [
											h("div", {}, file.lastChange.subject),
											h("div", { class: "sub" }, `${file.lastChange.author}, ${ago(file.lastChange.at)}`),
										]
									: "not committed",
						},
						{
							label: "Written by",
							cell: (file) => (file.lastChange ? (file.relay ? "the agent" : "a person") : DASH),
						},
					],
					repo.knowledge,
					{ empty: "No AGENTS.md or CLAUDE.md in this repository." },
				),
			),
			section(
				"Triggers",
				table(
					[
						{ label: "Trigger", cell: (trigger: PanelRepoDetail["triggers"][number]) => trigger.name },
						{
							label: "",
							cell: (trigger) => (trigger.available ? flag("on", "available") : flag("none", "not built")),
						},
						{ label: "How", class: "small", cell: (trigger) => trigger.how },
					],
					repo.triggers,
				),
			),
			section(
				"Blueprint history",
				table(
					[
						{
							label: "Commit",
							class: "mono",
							cell: (entry: PanelRepoDetail["history"][number]) => entry.sha.slice(0, 10),
						},
						{ label: "What", cell: (entry) => entry.subject },
						{ label: "Who", cell: (entry) => entry.author },
						{ label: "When", class: "num", cell: (entry) => dateTime(entry.at) },
					],
					repo.history,
					{ empty: "The blueprint has no commits yet." },
				),
			),
		);
	}

	/**
	 * Runs setup for this repository again, as adding it does: whatever in the blueprint is new, changed or put off by
	 * the ten-minute guard is tried once, and each line can be edited and tried again from here.
	 */
	function trySetup(): void {
		if (!detail) return;
		setupJob?.dispose();
		const screen = setupScreen({
			onSettled: () => {
				suggestions.reload();
				void refresh();
			},
		});
		setupJob = screen;
		api.post<RepoJobView>("repos", { path: detail.path })
			.then((job) => {
				screen.follow(job);
				render();
			})
			.catch((error: Error) => toast(error.message, "error"));
	}

	return {
		element: root,
		get title() {
			return detail?.name ?? key;
		},
		load: refresh,
		onChange() {
			if (!editing && !fields.focused) void refresh();
		},
		dispose() {
			window.clearTimeout(verifyTimer);
			setupJob?.dispose();
		},
	};
}

/** What setup verified on this machine (REPO-03): the latest line of each command, and what is not a gate here yet. */
function setupRecordBox(setup: NonNullable<PanelRepoDetail["setup"]>, trySetup: () => void): HTMLElement {
	const tree = setup.workingTree
		? setup.workingTree.clean
			? "the working tree was clean"
			: `the working tree had ${setup.workingTree.changes} uncommitted ${setup.workingTree.changes === 1 ? "change" : "changes"}`
		: undefined;
	const where = [
		setup.base ? `on ${setup.base}${setup.commit ? ` at ${setup.commit.slice(0, 10)}` : ""}` : undefined,
		tree,
		ago(setup.updatedAt),
	].filter(Boolean);
	// A command that failed when tried is also not yet verified; its failing line already says so.
	const tried = (line: SetupLineView) =>
		setup.lines.some((entry) => entry.field === line.field && entry.command === line.command);
	const lines = [...setup.lines, ...setup.notYetVerified.filter((line) => !tried(line))];
	return h(
		"div",
		{ class: "stack tight" },
		h("p", { class: "small" }, "Setup on this machine", h("span", { class: "faint" }, ` · ${where.join(", ")}`)),
		lines.length > 0 ? h("div", { class: "term" }, lines.map(recordLine)) : null,
		setup.notYetVerified.length > 0
			? h(
					"div",
					{ class: "row" },
					h("button", { type: "button", onclick: trySetup }, "Try them now"),
					h(
						"span",
						{ class: "faint small" },
						"Not gates until they pass. The next queue run also tries them first, before any task.",
					),
				)
			: null,
	);
}

function recordLine(line: SetupLineView): HTMLElement {
	const mark = line.state === "passed" ? "pass" : line.state === "not yet verified" ? "unresolved" : "block";
	return h(
		"div",
		{},
		h("span", { class: mark }, line.line.slice(0, 1)),
		line.line.slice(1),
		line.reason ? h("div", { class: "dim" }, line.reason) : null,
	);
}

function pullRequestList(pulls: PanelRepoRow["openPullRequests"]): HTMLElement {
	const list = h(
		"ul",
		{ class: "plain" },
		pulls.map((pull) =>
			h(
				"li",
				{},
				h("a", { href: pull.url, target: "_blank", rel: "noopener noreferrer" }, firstLine(pull.title, 100)),
				h("span", { class: "faint mono small" }, ` ${pull.taskId}`),
			),
		),
	);
	return pulls.length <= 3
		? list
		: h("details", { class: "quiet-details" }, h("summary", {}, `${pulls.length} open pull requests`), list);
}

function verifyBox(job: VerifyJobView): HTMLElement {
	return h(
		"div",
		{ class: "stack tight" },
		// D-64: fields this version passed over are named here too, as they are in the queue log.
		job.warnings.map((warning) => h("p", { class: "notice" }, warning)),
		h(
			"p",
			{ class: "small" },
			job.phase === "working"
				? "Verifying"
				: job.phase === "passed"
					? "Every command passed"
					: `Did not pass${job.message ? `: ${job.message}` : ""}`,
			job.finishedAt
				? h("span", { class: "faint" }, ` · ${duration(job.finishedAt - job.startedAt)}, ${ago(job.finishedAt)}`)
				: null,
			// REPO-07: kept in setup.json, so it outlives the panel's own hour and shows a `relay blueprint verify` too.
			job.kept ? h("span", { class: "faint" }, " · kept on this machine") : null,
		),
		h(
			"div",
			{ class: "term" },
			job.steps.length === 0 ? h("span", { class: "dim" }, "preparing a clean checkout…") : null,
			job.steps.map((step) => {
				const ok = step.exitCode === 0 && !step.timedOut;
				// The line setup and the terminal print, with the counts from JUnit when the command wrote some (REPO-03).
				return h(
					"div",
					{},
					h("span", { class: ok ? "pass" : "block" }, step.line.slice(0, 1)),
					step.line.slice(1),
					step.output ? h("div", { class: "dim" }, step.output) : null,
				);
			}),
			job.phase === "working" && job.steps.length > 0 ? h("div", { class: "dim" }, "…") : null,
		),
	);
}

function commandList(commands: readonly string[]): HTMLElement | string {
	return commands.length === 0
		? DASH
		: h(
				"div",
				{ class: "stack tight" },
				commands.map((command) => h("code", {}, command)),
			);
}

export function blueprintFlag(status: BlueprintStatus): HTMLElement {
	switch (status.state) {
		case "verified":
			return flag("on", "verified");
		case "stale":
			return flag("warn", "stale");
		case "missing":
			return flag("none", "missing");
		default:
			return flag("off", "not checked");
	}
}

function repoState(row: PanelRepoRow): HTMLElement {
	if (row.quarantined) return statusChip("parked", "quarantined");
	if (row.running) return statusChip("running", "running");
	if (row.paused) return statusChip("paused", "paused");
	return statusChip("queued", "idle");
}

/** How long each gate took the last time a run verified an attempt here (DASHBOARD §4 Repo). */
function gateTimings(key: string, gates: PanelGateTimings | undefined): HTMLElement {
	const heading = h("h3", {}, "Latest gate timings");
	if (!gates) {
		return h(
			"div",
			{ class: "stack tight" },
			heading,
			h("p", { class: "faint small" }, "No queue run has run this repository's gates yet, so there are no timings."),
		);
	}
	const total = gates.gates.reduce((sum, gate) => sum + gate.durationMs, 0);
	return h(
		"div",
		{ class: "stack tight" },
		heading,
		h(
			"p",
			{ class: "muted small" },
			`From the latest attempt a queue run checked, ${gates.taskId} attempt ${gates.attempt}, ${ago(gates.at)}: ${duration(total)} in all. `,
			h("a", { href: `#/${queuePath(key)}/runs/${encodeURIComponent(gates.runId)}` }, "Open its run"),
		),
		table(
			[
				{ label: "Gate", class: "mono small", cell: (gate: PanelGateTimings["gates"][number]) => gate.command },
				{
					label: "Result",
					cell: (gate) =>
						gate.passed ? flag("on", "passed") : flag("warn", gate.timedOut ? "timed out" : "failed"),
				},
				{ label: "Took", class: "num", cell: (gate) => duration(gate.durationMs) },
				{ label: "Where", class: "small", cell: (gate) => gate.where ?? DASH },
			],
			gates.gates,
		),
	);
}
