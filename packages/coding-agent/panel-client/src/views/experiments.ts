/**
 * Experiments: benchmark studies read from the folder set in Settings. Each arm's resolved rate carries its Wilson 95%
 * interval, and two arms count as different only when their intervals do not overlap.
 */

import type { ExperimentArm, ExperimentStudy, PanelExperiments } from "../../../src/panel/api-types.js";
import { api } from "../api.js";
import { h, replace } from "../dom.js";
import { DASH, dateTime, duration, share, usd } from "../format.js";
import { commandBlock, pageHead, section, table } from "../ui.js";
import type { View } from "./types.js";

export function experimentsView(): View {
	const root = h("div", { class: "content" });

	async function refresh(): Promise<void> {
		const data = await api.get<PanelExperiments>("experiments");
		replace(
			root,
			pageHead(
				"Experiments",
				data.studies.length
					? `${data.studies.length} ${data.studies.length === 1 ? "study" : "studies"}`
					: "No studies yet",
				"Benchmark studies of the harness, from the bench in relay_reliable. The panel reads their results; it does not run them.",
				h("a", { class: "button", href: "#/settings" }, "Change the folder"),
			),
			data.note ? h("p", { class: "notice" }, data.note) : null,
			data.benchDir ? h("p", { class: "faint small mono" }, data.benchDir) : null,
			data.studies.map(studyCard),
		);
	}

	return {
		element: root,
		title: "Experiments",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}

function studyCard(study: ExperimentStudy): HTMLElement {
	return section(
		study.id,
		h(
			"p",
			{ class: "muted small" },
			[
				`${study.tasks} tasks`,
				study.reps ? `${study.reps} reps` : undefined,
				`started ${dateTime(study.startedAt)}`,
				study.finishedAt && study.startedAt
					? `took ${duration(study.finishedAt - study.startedAt)}`
					: "not finished",
				study.corrupt ? `${study.corrupt} unreadable lines` : undefined,
			]
				.filter(Boolean)
				.join(" · "),
		),
		table(
			[
				{ label: "Arm", class: "mono", cell: (arm: ExperimentArm) => arm.arm },
				{ label: "Resolved", class: "num", cell: (arm) => `${arm.resolved} of ${arm.scored}` },
				{ label: "Rate", class: "num", cell: (arm) => share(arm.rate) },
				{ label: "95% interval", cell: (arm) => intervalBar(arm) },
				{ label: "Cost per resolved", class: "num", cell: (arm) => usd(arm.costPerResolvedUsd) },
				{ label: "Spend", class: "num", cell: (arm) => usd(arm.costUsd) },
				{ label: "Not scored", class: "num", cell: (arm) => (arm.errors ? String(arm.errors) : DASH) },
			],
			study.arms,
			{ empty: "No run rows in this study." },
		),
		h(
			"p",
			{ class: "small" },
			study.separated.length > 0
				? `Separated: ${study.separated.map(([left, right]) => `${left} and ${right}`).join("; ")}. Their intervals do not overlap.`
				: "No two arms are separated: every pair of intervals overlaps, so this study shows no difference.",
		),
		study.rerun
			? h(
					"div",
					{ class: "stack tight" },
					h("span", { class: "eyebrow" }, "Re-run five random tasks, in relay_reliable"),
					commandBlock(study.rerun),
				)
			: null,
		h("p", { class: "faint small mono" }, study.file),
	);
}

function intervalBar(arm: ExperimentArm): HTMLElement {
	if (arm.low === undefined || arm.high === undefined) return h("span", { class: "faint" }, DASH);
	return h(
		"div",
		{ class: "interval", role: "img", "aria-label": `${share(arm.low)} to ${share(arm.high)}` },
		h("span", {
			class: "range",
			style: `left: ${arm.low * 100}%; width: ${Math.max(1, (arm.high - arm.low) * 100)}%`,
		}),
		arm.rate === undefined ? null : h("span", { class: "point", style: `left: ${arm.rate * 100}%` }),
		h("span", { class: "label mono" }, `${share(arm.low)}–${share(arm.high)}`),
	);
}
