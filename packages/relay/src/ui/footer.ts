import { homedir } from "node:os";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const SEPARATOR = " · ";

function formatCount(value: number): string {
	if (value < 1000) return `${value}`;
	if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
	return `${(value / 1_000_000).toFixed(1)}M`;
}

/** `/Users/me/src/relay` -> `~/src/relay`, so the path costs fewer columns than the branch. */
function abbreviateHome(path: string): string {
	const home = homedir();
	return home.length > 0 && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
}

/**
 * Pack `· `-separated parts into as few left-aligned lines as fit.
 *
 * The mockup's status line is two left-aligned rows, not one justified row.
 * That distinction decides whether the footer works at 80 columns: justifying
 * left and right groups meant the branch and the working directory were dropped
 * whole the moment the two sides collided, which at 80 columns is always. Every
 * field the milestone asks for stays on screen this way; only the last one is
 * truncated, and only when it cannot fit a line of its own.
 */
export function packParts(parts: readonly string[], width: number): string[] {
	const lines: string[] = [];
	let current = "";
	for (const part of parts) {
		if (current.length === 0) {
			current = part;
			continue;
		}
		const candidate = current + SEPARATOR + part;
		if (visibleWidth(candidate) <= width) {
			current = candidate;
		} else {
			lines.push(current);
			current = part;
		}
	}
	if (current.length > 0) lines.push(current);
	return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
}

interface Totals {
	readonly input: number;
	readonly output: number;
	readonly cost: number;
}

/**
 * Token and cost totals are summed from the session's assistant messages.
 *
 * They deliberately do not come from the footer data provider: that type is
 * `Pick<FooterDataProvider, "getGitBranch" | "getExtensionStatuses" |
 * "getAvailableProviderCount" | "onBranchChange">` and carries none of this.
 * footer-data-provider.ts says so in as many words — "Token stats, model info
 * available via ctx.sessionManager and ctx.model" — and custom-footer.ts is the
 * worked example.
 */
function sumUsage(ctx: ExtensionContext): Totals {
	let input = 0;
	let output = 0;
	let cost = 0;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message as AssistantMessage;
		input += message.usage.input;
		output += message.usage.output;
		cost += message.usage.cost.total;
	}
	return { input, output, cost };
}

/**
 * The status line from the mockup: model, context percent, tokens, cost on the
 * left; branch and working directory on the right.
 *
 * The default footer renders `[]` on purpose — telemetry is hidden in the prime
 * brand TUI — so replacing it via setFooter displaces nothing. It does mean
 * this footer inherits one duty: `ctx.ui.setStatus()` text from OTHER
 * extensions surfaces through the footer, so it is rendered here. Dropping it
 * would silently delete a documented extension capability.
 */
export function createRelayFooter(
	ctx: ExtensionContext,
): (tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => Component & { dispose(): void } {
	return (tui: TUI, theme: Theme, footerData: ReadonlyFooterDataProvider) => {
		const unsubscribe = footerData.onBranchChange(() => tui.requestRender());

		return {
			dispose: unsubscribe,
			invalidate(): void {
				// Branch caching and invalidation belong to the provider.
			},
			render(width: number): string[] {
				const available = Math.max(0, Math.trunc(width));
				if (available === 0) return [];

				const totals = sumUsage(ctx);
				const percent = ctx.getContextUsage()?.percent;
				const branch = footerData.getGitBranch();

				const parts = [
					ctx.model?.id ?? "no model",
					percent === null || percent === undefined ? "—% context" : `${Math.round(percent)}% context`,
					`↑${formatCount(totals.input)} ↓${formatCount(totals.output)}`,
					`$${totals.cost.toFixed(3)}`,
					...(branch === null ? [] : [branch]),
					abbreviateHome(ctx.cwd),
				];

				const lines = packParts(parts, available).map((line) => theme.fg("dim", line));
				const statuses = [...footerData.getExtensionStatuses().values()];
				if (statuses.length > 0) {
					lines.push(truncateToWidth(statuses.join(SEPARATOR), available));
				}
				return lines;
			},
		};
	};
}
