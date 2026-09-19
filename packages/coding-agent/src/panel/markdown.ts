/**
 * Reports rendered for the panel.
 *
 * A run report carries text the Decider and the worker wrote, so it is treated as untrusted: raw HTML is shown as
 * text, links keep only http(s), mailto and in-page targets, and images are shown as their alt text so a report can
 * never make the browser fetch anything.
 */

import { Marked } from "marked";

export function escapeHtml(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

const SAFE_HREF = /^(https?:\/\/|mailto:|#)/i;

const reports = new Marked({
	gfm: true,
	renderer: {
		html({ text }) {
			return escapeHtml(text);
		},
		image({ text }) {
			return escapeHtml(text);
		},
		link({ href, title, tokens }) {
			const label = this.parser.parseInline(tokens);
			if (!SAFE_HREF.test(href)) {
				return label;
			}
			const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
			return `<a href="${escapeHtml(href)}"${titleAttribute} rel="noreferrer noopener" target="_blank">${label}</a>`;
		},
	},
});

export function renderReport(markdown: string): string {
	return reports.parse(markdown, { async: false });
}

/** One line of a report, such as a "Needs you" item, rendered by the same rules and with no paragraph around it. */
export function renderInline(markdown: string): string {
	return reports.parseInline(markdown, { async: false });
}
