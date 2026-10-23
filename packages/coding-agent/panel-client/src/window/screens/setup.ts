/**
 * 6 · Relay sets itself up (D-83): the lines of what it will set up, in plain words, then each one as it is done. Only
 * what Relay really does today is listed (`window-project.ts`); "the right skills" and "apps it will need" are left
 * out until Relay can do them.
 */

import { withoutRelayWrappers } from "../../../../src/core/self/typed-command.js";
import type { RepoJobView, WindowSetupLine, WindowSetupView } from "../../../../src/panel/api-types.js";
import { api } from "../../api.js";
import { h, replace } from "../../dom.js";
import { go, type Screen } from "../screen.js";
import { frame, step } from "../shell.js";
import { actions, button, caption, column, eyebrow, heading, problem, readState } from "../ui.js";

const POLL_MS = 500;

/** What each line is under the plain words, for "Show me the details". */
const DETAILS: Record<WindowSetupLine["id"], string> = {
	home: "a folder on this computer saved with git, or your repository copied with git",
	versions: "git: every task works on a branch of its own, and nothing is merged without you",
	memory: "a block in AGENTS.md (or CLAUDE.md), the file Relay reads at the start of every session and when it plans",
	checks: "Relay's setup works out how to install, test, lint and build the project and writes .relay/blueprint.yaml",
	limit: "the per-task and per-day ceilings in ~/.relay/agent/policies.json, which every run is held to",
};

export function setupScreen(): Screen {
	let timer: number | undefined;
	let details = false;
	let detailsBox: HTMLElement | undefined;
	const stop = () => {
		if (timer !== undefined) window.clearInterval(timer);
		timer = undefined;
	};
	const toggleDetails = () => {
		details = !details;
		if (detailsBox) detailsBox.hidden = !details;
	};
	return {
		title: "Setting up",
		back: "idea",
		keys: [["d", "show or hide the details"]],
		onKey(event) {
			const target = event.target as HTMLElement | null;
			if (event.key === "d" && target?.tagName !== "INPUT" && target?.tagName !== "TEXTAREA") {
				event.preventDefault();
				toggleDetails();
				return true;
			}
			return false;
		},
		async render() {
			const state = await readState();
			const name = state.aboutYou.name?.value ?? "your idea";
			const list = h("div", { class: "rw-list rw-setup", role: "list", "aria-live": "polite" });
			const status = h("div", { class: "rw-col", "aria-live": "polite" });
			detailsBox = h(
				"dl",
				{ class: "rw-details", hidden: true },
				(Object.keys(DETAILS) as WindowSetupLine["id"][]).map((id) => [
					h("dt", {}, titleOf(id)),
					h("dd", {}, DETAILS[id]),
				]),
			);
			const draw = (view: WindowSetupView) => {
				replace(list, ...view.lines.map(lineOf));
				if (view.phase === "failed") {
					stop();
					replace(
						status,
						problem(view.message ?? "Setup didn't finish."),
						actions(button("Try again", start, "primary")),
					);
				}
				if (view.phase === "done") {
					stop();
					go("plan");
				}
			};
			const follow = (view: WindowSetupView) => {
				stop();
				timer = window.setInterval(() => {
					void api.get<WindowSetupView>("window/setup").then(async (next) => {
						draw(next);
						if (next.phase === "working" && next.checksJob) {
							const job = await api
								.get<RepoJobView>(`repos/jobs/${encodeURIComponent(next.checksJob)}`)
								.catch(() => undefined);
							const last = job?.setup.at(-1)?.line ?? job?.lines.at(-1);
							if (last) replace(status, caption(withoutRelayWrappers(last)));
						}
					});
				}, POLL_MS);
				draw(view);
			};
			const start = () => {
				replace(status, caption("Setting it up…"));
				void api
					.post<WindowSetupView>("window/setup")
					.then(follow)
					.catch((error: Error) => replace(status, problem(error.message)));
			};
			const current = await api.get<WindowSetupView>("window/setup");
			draw(current);
			if (current.phase === "working") follow(current);
			const setUp = button("Set it up", start, "primary", { "data-autofocus": "", "data-choice": "" });
			return frame({
				right: step("Ready to set up"),
				tight: true,
				body: [
					column(
						[
							eyebrow("The expert setup, done for you"),
							heading(`Here's what I'll set up for ${lowerFirst(name)}.`, "md"),
							h("div", { class: "rw-gap" }, list),
							actions(setUp, button("Show me the details", toggleDetails, "ghost", { "data-choice": "" })),
							detailsBox,
							status,
						],
						true,
					),
				],
				hint: "Enter to set it up · d for details · Esc to go back",
			});
		},
		dispose: stop,
	};
}

function lineOf(line: WindowSetupLine): HTMLElement {
	const mark =
		line.state === "planned" || line.state === "done"
			? h("span", { class: "rw-tick", "aria-hidden": "true" }, "✓")
			: line.state === "working"
				? h("span", { class: "rw-open", "aria-hidden": "true" }, "○")
				: h("span", { class: "rw-strong", "aria-hidden": "true" }, "✕");
	const said =
		line.state === "working"
			? " (working on it)"
			: line.state === "failed"
				? " (didn't work)"
				: line.state === "done"
					? " (done)"
					: "";
	return h(
		"div",
		{ class: "rw-setup-line", role: "listitem", "aria-label": `${line.title}: ${line.detail}${said}` },
		h("span", { class: "rw-setup-title" }, mark, "  ", line.title),
		h("span", { class: "rw-setup-detail" }, line.detail),
	);
}

function titleOf(id: WindowSetupLine["id"]): string {
	return {
		home: "A home for it",
		versions: "Every version saved",
		memory: "A memory",
		checks: "Checks",
		limit: "A spending limit",
	}[id];
}

function lowerFirst(text: string): string {
	return text.charAt(0).toLowerCase() + text.slice(1);
}
