import { visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.js";
import { SessionStripComponent, type SessionStripData } from "../src/modes/interactive/components/session-strip.js";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.js";

function footerData(branch: string | null): ReadonlyFooterDataProvider {
	return {
		getGitBranch: () => branch,
		getExtensionStatuses: () => [],
		getAvailableProviderCount: () => 0,
		onBranchChange: () => () => {},
	} as unknown as ReadonlyFooterDataProvider;
}

function strip(overrides: Partial<SessionStripData> = {}, branch: string | null = "fix/rate-limit") {
	const data: SessionStripData = {
		sessionName: () => "capdemo",
		runningMs: () => 14 * 60_000 + 22_000,
		contextPercent: () => 41,
		costUsd: () => 1.84,
		...overrides,
	};
	return new SessionStripComponent(footerData(branch), data);
}

describe("the session strip", () => {
	beforeAll(() => {
		initTheme("relay");
	});

	test("says what the session is, where it is, and how far in", () => {
		const line = stripAnsi(strip().render(110)[0] ?? "");

		expect(line).toContain("RELAY");
		expect(line).toContain("session capdemo");
		expect(line).toContain("on fix/rate-limit");
		expect(line).toContain("running 14m 22s");
		expect(line).toContain("41%");
		expect(line).toContain("$1.84");
	});

	test("never overflows the terminal, at any width", () => {
		for (const width of [110, 80, 60, 44, 30, 20, 14, 12, 11, 4, 1]) {
			for (const line of strip().render(width)) {
				expect(visibleWidth(line), `width ${width}: ${stripAnsi(line)}`).toBeLessThanOrEqual(width);
			}
		}
	});

	/* Segments go by how useful they are, not by where they sit. At 40 columns
	   how close the context is to full still matters and the session's own name
	   does not, so a right-to-left drop would throw away the wrong half. */
	test("gives up identity before it gives up context", () => {
		const narrow = stripAnsi(strip().render(34)[0] ?? "");

		expect(narrow).toContain("41%");
		expect(narrow).not.toContain("capdemo");
	});

	test("shows nothing at all when only the mark would be left", () => {
		const bare = strip(
			{
				sessionName: () => undefined,
				runningMs: () => undefined,
				contextPercent: () => undefined,
				costUsd: () => 0,
			},
			null,
		);

		expect(bare.render(110)).toEqual([]);
	});

	test("omits what it does not know rather than drawing a blank", () => {
		const idle = stripAnsi(
			strip({ runningMs: () => undefined, contextPercent: () => undefined, costUsd: () => undefined }).render(
				110,
			)[0] ?? "",
		);

		expect(idle).toContain("session capdemo");
		expect(idle).not.toContain("running");
		expect(idle).not.toContain("context");
		expect(idle).not.toContain("$");
	});

	test("names a detached HEAD as the warning it is, not as a branch", () => {
		const detached = strip({}, "detached").render(110)[0] ?? "";

		expect(stripAnsi(detached)).toContain("on detached");
		expect(detached).toContain(theme.fg("warning", "detached"));
	});

	test("turns the meter to warning only when the context is nearly full", () => {
		const half = strip({ contextPercent: () => 50 }).render(110)[0] ?? "";
		const nearlyFull = strip({ contextPercent: () => 94 }).render(110)[0] ?? "";

		expect(half).not.toContain(theme.fg("warning", "▮"));
		expect(nearlyFull).toContain(theme.fg("warning", "▮".repeat(9)));
	});

	test("fills the meter in proportion, and leaves the rest empty", () => {
		const line = stripAnsi(strip({ contextPercent: () => 30 }).render(110)[0] ?? "");
		const filled = (line.match(/▮/g) ?? []).length;
		const empty = (line.match(/▯/g) ?? []).length;

		expect(filled).toBe(3);
		expect(filled + empty).toBe(10);
	});
});
