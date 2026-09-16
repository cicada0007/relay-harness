/**
 * Every change made from the panel, newest first, with before and after where there is one, whether the log's chain
 * still holds, filters, and an export.
 */

import { api } from "../api.js";
import { h, replace } from "../dom.js";
import { dateTime } from "../format.js";
import { FieldSet, flag, pageHead, table } from "../ui.js";
import type { View } from "./types.js";

interface AuditEntry {
	at: string;
	actor: string;
	action: string;
	target?: string;
	detail?: Record<string, unknown>;
}

export function auditView(params: URLSearchParams): View {
	const root = h("div", { class: "content" });
	const fields = new FieldSet();
	let entries: AuditEntry[] = [];
	let intact = true;
	let area = params.get("area") ?? "";
	const search = fields.input("search", {
		type: "search",
		placeholder: "Search actor, target or detail",
		"aria-label": "Search the audit log",
	});
	search.addEventListener("input", () => render());

	async function refresh(): Promise<void> {
		({ entries, intact } = await api.get<{ entries: AuditEntry[]; intact: boolean }>("audit?limit=2000"));
		render();
	}

	function render(): void {
		const areas = [...new Set(entries.map((entry) => entry.action.split(".")[0] ?? entry.action))].sort();
		const needle = search.value.trim().toLowerCase();
		const shown = entries.filter(
			(entry) =>
				(!area || entry.action.startsWith(`${area}.`) || entry.action === area) &&
				(!needle ||
					`${entry.actor} ${entry.action} ${entry.target ?? ""} ${JSON.stringify(entry.detail ?? {})}`
						.toLowerCase()
						.includes(needle)),
		);
		replace(
			root,
			pageHead(
				"Audit",
				"What was changed, by whom",
				"Each line carries the hash of the one before it, so an edited or removed line shows here. It is tamper-evident, not tamper-proof: whoever can write the file can rebuild it.",
				[
					intact ? flag("on", "chain intact") : flag("warn", "chain broken"),
					h("a", { class: "button", href: "/api/audit/export?format=csv", download: "" }, "Export CSV"),
					h("a", { class: "button quiet", href: "/api/audit/export?format=jsonl", download: "" }, "JSONL"),
				],
			),
			h(
				"div",
				{ class: "toolbar" },
				h(
					"div",
					{ class: "chips" },
					["", ...areas].map((value) =>
						h(
							"button",
							{
								type: "button",
								class: `chip${area === value ? " active" : ""}`,
								"aria-pressed": area === value ? "true" : "false",
								onclick: () => {
									area = value;
									render();
								},
							},
							value || "All",
						),
					),
				),
				search,
			),
			table(
				[
					{ label: "When", class: "mono nowrap", cell: (entry: AuditEntry) => dateTime(Date.parse(entry.at)) },
					{ label: "Who", class: "mono", cell: (entry) => entry.actor },
					{ label: "Action", class: "mono", cell: (entry) => entry.action },
					{ label: "On", class: "mono", cell: (entry) => entry.target ?? "—" },
					{ label: "Detail", class: "small", cell: (entry) => describeDetail(entry.detail) },
				],
				shown,
				{ empty: entries.length === 0 ? "Nothing has been changed from the panel yet." : "No entry matches." },
			),
		);
	}

	return {
		element: root,
		title: "Audit",
		load: refresh,
		onChange() {
			if (!fields.focused) void refresh();
		},
		dispose() {},
	};
}

function describeDetail(detail: Record<string, unknown> | undefined): HTMLElement | string {
	if (!detail) return "";
	const { before, after, ...rest } = detail;
	const plain = Object.entries(rest)
		.map(
			([name, value]) =>
				`${name} ${Array.isArray(value) ? value.join(", ") : typeof value === "object" && value !== null ? JSON.stringify(value) : String(value)}`,
		)
		.join(" · ");
	if (before === undefined && after === undefined) return plain;
	return h(
		"div",
		{ class: "stack tight" },
		plain ? h("span", {}, plain) : null,
		h("span", { class: "mono" }, `before ${compact(before)}`),
		h("span", { class: "mono" }, `after  ${compact(after)}`),
	);
}

function compact(value: unknown): string {
	if (value === undefined || value === null) return "—";
	if (typeof value !== "object") return String(value);
	const entries = Object.entries(value as Record<string, unknown>).filter(
		([name]) => name !== "version" && name !== "updatedAt",
	);
	return entries.length === 0 ? "none" : entries.map(([name, item]) => `${name}=${String(item)}`).join(" ");
}
