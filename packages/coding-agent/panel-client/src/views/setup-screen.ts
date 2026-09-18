/**
 * The setup screen (LOGIN_PLAN §2 F2 and F3, REPO-03), on Get started and on a repository's page: which repository and
 * whether its working tree is clean, what detection read, one timed line per command as it completes, and the save.
 * Each line is the one the terminal and the queue log print, word for word. A line that did not pass can be edited and
 * tried again on its own, and its result replaces it. A setup that wrote the blueprint ends with the one offer to commit
 * it (REPO-07).
 */

import type { RepoJobView, SetupLineView } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { type Child, h, onEnter, replace, toast } from "../dom.js";

/** How often a working setup is read again: the same one-second poll Get started uses for its other jobs. */
const POLL_MS = 1000;
/** As wide as the terminal's field column, so a running line lines up with the finished ones. */
const FIELD_WIDTH = "initialize".length;
const OUTPUT_LINES = 20;

export interface SetupScreen {
	element: HTMLElement;
	/** Shows a setup job, and reads it again every second while it works. */
	follow(job: RepoJobView): void;
	dispose(): void;
}

export function setupScreen(options: { onSettled?: (job: RepoJobView) => void } = {}): SetupScreen {
	const element = h("div", { class: "stack" });
	let timer: number | undefined;
	// The line being edited and what has been typed, kept across redraws. Nothing redraws while a person types: a job
	// is only read again while it works, and a working job offers no edit.
	let editing: { field: string; command: string; draft: string } | undefined;

	const show = (job: RepoJobView): void => {
		replace(element, ...render(job));
	};

	const poll = (id: string): void => {
		window.clearTimeout(timer);
		timer = window.setTimeout(() => {
			api.get<RepoJobView>(`repos/jobs/${encodeURIComponent(id)}`)
				.then((next) => {
					show(next);
					if (next.phase === "working") poll(id);
					else options.onSettled?.(next);
				})
				.catch((error: Error) => toast(error.message, "error"));
		}, POLL_MS);
	};

	const follow = (job: RepoJobView): void => {
		show(job);
		if (job.phase === "working") poll(job.id);
	};

	// The answer to the commit offer, sent once: the buttons go as soon as one is pressed.
	let answering = false;
	const answerCommit = (job: RepoJobView, commit: boolean): void => {
		if (answering) return;
		answering = true;
		show(job);
		api.post<RepoJobView>(`repos/jobs/${encodeURIComponent(job.id)}/commit`, { commit })
			.then((next) => {
				show(next);
				options.onSettled?.(next);
			})
			.catch((error: Error) => toast(error.message, "error"))
			.finally(() => {
				answering = false;
			});
	};

	const retry = (job: RepoJobView, line: SetupLineView, command: string): void => {
		api.post<RepoJobView>(`repos/jobs/${encodeURIComponent(job.id)}/retry`, {
			field: line.field,
			command,
			previous: line.command,
		})
			.then((next) => {
				editing = undefined;
				follow(next);
			})
			.catch((error: Error) => toast(error.message, "error"));
	};

	function render(job: RepoJobView): Child[] {
		const repo = job.repository;
		return [
			h("p", { class: "mono small" }, heading(job)),
			repo
				? h(
						"div",
						{ class: "stack tight" },
						h("p", { class: "mono small" }, repo.line),
						h("p", { class: "faint small" }, repo.branches),
						repo.note ? h("p", { class: "notice" }, repo.note) : null,
					)
				: null,
			job.detected ? h("p", { class: "faint mono small" }, `detected: ${job.detected}`) : null,
			job.warnings.map((warning) => h("p", { class: "notice" }, warning)),
			job.setup.length > 0 || job.running
				? h(
						"div",
						{ class: "term", "aria-live": "polite" },
						job.setup.map((line) => lineRow(job, line)),
						job.running ? runningRow(job.running) : null,
					)
				: null,
			job.saved ? h("p", { class: "mono small" }, job.saved) : null,
			job.message ? h("p", { class: "notice" }, job.message) : null,
			job.phase === "done" && job.commitOffer ? commitOfferBox(job, job.commitOffer) : null,
			job.commitAnswer
				? h("p", { class: job.commitAnswer.failed ? "notice" : "mono small" }, job.commitAnswer.line)
				: null,
			job.lines.length > 0
				? h(
						"details",
						{ class: "quiet-details" },
						h("summary", {}, "Everything setup logged"),
						h("div", { class: "term log" }, job.lines.join("\n")),
					)
				: null,
		];
	}

	/** The offer to commit the blueprint setup wrote, made once; either answer is kept, so it is not made again. */
	function commitOfferBox(job: RepoJobView, offer: NonNullable<RepoJobView["commitOffer"]>): HTMLElement {
		return h(
			"div",
			{ class: "stack tight" },
			h("p", { class: "small" }, offer.question),
			h(
				"details",
				{ class: "quiet-details" },
				h("summary", {}, offer.newFile ? "The file it commits" : "The change it commits"),
				h("div", { class: "term log" }, offer.diff),
			),
			h(
				"div",
				{ class: "row" },
				h(
					"button",
					{ type: "button", class: "primary", disabled: answering, onclick: () => answerCommit(job, true) },
					"Commit it",
				),
				h(
					"button",
					{ type: "button", disabled: answering, onclick: () => answerCommit(job, false) },
					"Don't commit",
				),
				h("span", { class: "faint small" }, "Asked once. `relay blueprint commit` commits it later."),
			),
		);
	}

	function lineRow(job: RepoJobView, line: SetupLineView): HTMLElement {
		const mark = line.state === "passed" ? "pass" : line.state === "not yet verified" ? "unresolved" : "block";
		const editable = job.phase !== "working" && line.state !== "passed";
		const isEditing = editable && editing?.field === line.field && editing.command === line.command;
		return h(
			"div",
			{},
			h("span", { class: mark }, line.line.slice(0, 1)),
			line.line.slice(1),
			line.reason ? h("div", { class: "dim" }, line.reason) : null,
			line.output
				? h(
						"details",
						{},
						h("summary", { class: "dim" }, "its output"),
						h("div", { class: "dim" }, line.output.split("\n").slice(-OUTPUT_LINES).join("\n")),
					)
				: null,
			editable ? (isEditing ? editor(job, line) : lineActions(job, line)) : null,
		);
	}

	function lineActions(job: RepoJobView, line: SetupLineView): HTMLElement {
		return h(
			"div",
			{ class: "row setup-actions" },
			h(
				"button",
				{
					type: "button",
					onclick: () => {
						editing = { field: line.field, command: line.command, draft: line.command };
						show(job);
						element.querySelector<HTMLInputElement>(".setup-actions input")?.focus();
					},
				},
				"Edit",
			),
			h(
				"button",
				{ type: "button", onclick: () => retry(job, line, line.command) },
				line.state === "not yet verified" ? "Try it now" : "Try again",
			),
		);
	}

	function editor(job: RepoJobView, line: SetupLineView): HTMLElement {
		const input = h("input", {
			type: "text",
			class: "mono-input",
			spellcheck: "false",
			"aria-label": `The ${line.field} command`,
		});
		input.value = editing?.draft ?? line.command;
		input.addEventListener("input", () => {
			if (editing) editing.draft = input.value;
		});
		onEnter(input, () => retry(job, line, input.value));
		return h(
			"div",
			{ class: "row setup-actions" },
			input,
			h("button", { type: "button", onclick: () => retry(job, line, input.value) }, "Try it"),
			h(
				"button",
				{
					type: "button",
					onclick: () => {
						editing = undefined;
						show(job);
					},
				},
				"Cancel",
			),
		);
	}

	return {
		element,
		follow,
		dispose() {
			window.clearTimeout(timer);
		},
	};
}

function heading(job: RepoJobView): string {
	const name = job.queueKey ?? job.path;
	if (job.phase === "working") {
		return `Setting up ${name} so Relay can run it without help. Each command is tried once in a clean checkout${job.baseBranch ? ` of ${job.baseBranch}` : ""}.`;
	}
	if (job.phase === "failed") {
		return "Not ready yet.";
	}
	if (job.existing && job.setup.length === 0) {
		return "Ready. It already has a blueprint, and nothing in it is waiting to be verified.";
	}
	return "Ready.";
}

/** The command running now, with how long it has run so far; its own line replaces this when it completes. */
function runningRow(running: NonNullable<RepoJobView["running"]>): HTMLElement {
	const seconds = Math.max(0, Math.floor((Date.now() - running.startedAt) / 1000));
	const elapsed = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
	return h(
		"div",
		{ class: "dim" },
		`… ${running.field.padEnd(FIELD_WIDTH)}   ${running.command}   running for ${elapsed}`,
	);
}
