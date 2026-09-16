/** Every control action taken from the panel, newest first, with whether the log's chain still holds. */

import { api } from "../api.js";
import { h, replace } from "../dom.js";
import { dateTime } from "../format.js";
import type { View } from "./types.js";

interface AuditEntry {
	at: string;
	actor: string;
	action: string;
	target?: string;
	detail?: Record<string, unknown>;
}

export function auditView(): View {
	const root = h("div", { class: "content" });

	async function refresh(): Promise<void> {
		const { entries, intact } = await api.get<{ entries: AuditEntry[]; intact: boolean }>("audit");
		replace(
			root,
			h(
				"div",
				{ class: "page-head" },
				h(
					"div",
					{},
					h("p", { class: "eyebrow" }, "Audit"),
					h("h1", {}, "What was changed from the panel"),
					h(
						"p",
						{ class: "lede" },
						"Each line carries the hash of the one before it, so an edited or removed line shows here. It is tamper-evident, not tamper-proof: whoever can write the file can rebuild it.",
					),
				),
				h("span", { class: `status ${intact ? "verified" : "parked"}` }, intact ? "chain intact" : "chain broken"),
			),
			entries.length === 0
				? h("div", { class: "empty" }, h("p", {}, "Nothing has been changed from the panel yet."))
				: h(
						"div",
						{ class: "card flush table-wrap" },
						h(
							"table",
							{},
							h(
								"thead",
								{},
								h(
									"tr",
									{},
									h("th", {}, "When"),
									h("th", {}, "Who"),
									h("th", {}, "Action"),
									h("th", {}, "On"),
									h("th", {}, "Detail"),
								),
							),
							h(
								"tbody",
								{},
								entries.map((entry) =>
									h(
										"tr",
										{},
										h("td", { class: "mono" }, dateTime(Date.parse(entry.at))),
										h("td", { class: "mono" }, entry.actor),
										h("td", { class: "mono" }, entry.action),
										h("td", { class: "mono" }, entry.target ?? "—"),
										h(
											"td",
											{ class: "mono", style: "font-size: 12px" },
											entry.detail
												? Object.entries(entry.detail)
														.map(
															([name, value]) =>
																`${name} ${Array.isArray(value) ? value.join(", ") : String(value)}`,
														)
														.join(" · ")
												: "",
										),
									),
								),
							),
						),
					),
		);
	}

	return {
		element: root,
		title: "Audit",
		load: refresh,
		onChange() {},
		dispose() {},
	};
}
