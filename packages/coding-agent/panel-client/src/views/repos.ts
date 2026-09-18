/**
 * Repositories: each one with a queue, whether its blueprint still holds, its open pull requests and its spend. A
 * repository opens on its blueprint (with an editor and "verify now"), its worktrees, the notes the harness reads at
 * start, and the triggers that exist.
 */

import type { BlueprintStatus, PanelRepoDetail, PanelRepoRow, VerifyJobView } from "../../../src/panel/api-types.js";
import { api, queuePath, repoPath } from "../api.js";
import { confirmButton, h, replace, statusChip, toast } from "../dom.js";
import { ago, bytes, DASH, dateTime, duration, firstLine, usd } from "../format.js";
import { act, FieldSet, flag, kv, pageHead, section, table } from "../ui.js";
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
				"Each repository with a queue on this machine.",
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
					h("span", { class: "note" }, `autonomy ${repo.autonomy}`),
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
							["initialize", commandList(repo.commands.initialize)],
							["maintenance", commandList(repo.commands.maintenance)],
							["test", commandList(repo.commands.test)],
							["lint", commandList(repo.commands.lint)],
							["build", commandList(repo.commands.build)],
							["services", commandList(repo.commands.services)],
							["folder", repo.commands.workingDirectory ?? "the repository root"],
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
		},
	};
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
		),
		h(
			"div",
			{ class: "term" },
			job.steps.length === 0 ? h("span", { class: "dim" }, "preparing a clean checkout…") : null,
			job.steps.map((step) => {
				const ok = step.exitCode === 0 && !step.timedOut;
				return h(
					"div",
					{},
					h("span", { class: ok ? "pass" : "block" }, ok ? "✓ " : "✗ "),
					h("span", { class: "dim" }, `${step.field}  `),
					`${step.command}  `,
					h("span", { class: "dim" }, step.timedOut ? "timed out" : duration(step.durationMs)),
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
