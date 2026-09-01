import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { type HarnessState, initialState } from "../src/state/harness-state.js";
import { selectContract, selectPlan, selectSchedule } from "../src/state/selectors.js";
import { PLAIN_PAINT, type ThemePaint, usablePaint } from "../src/ui/theme/paint.js";
import { renderContract } from "../src/ui/widgets/contract.js";
import { renderPlan } from "../src/ui/widgets/plan.js";
import { renderSchedule } from "../src/ui/widgets/schedule.js";

const ansi: ThemePaint = { fg: (_color, text) => `\u001b[38;5;42m${text}\u001b[39m` };
const WIDTHS = [60, 80, 120, 200] as const;
const MIN = 60_000;

const full: HarnessState = {
	...initialState(),
	contract: {
		taskId: "#0142",
		goal: "Add offline queue + retry to the sync engine.",
		successCriteria: ["all 214 tests green", "no new deps"],
		budgetMs: 60 * MIN,
		elapsedMs: 22 * MIN,
		scopeLocked: true,
		memoryNote: "3 prior sessions loaded",
	},
	schedule: [
		{ name: "Gather context", state: "done", plannedMs: 6 * MIN },
		{ name: "Build", state: "active", plannedMs: 26 * MIN },
		{ name: "Verify", state: "planned", plannedMs: 10 * MIN },
	],
	plan: [
		{ text: "Map repo", state: "done" },
		{ text: "Implement OfflineQueue", state: "active" },
		{ text: "Write tests", state: "active", assignee: "agent-2" },
		{ text: "Run gate", state: "pending" },
	],
};

// Elapsed is measured from the session start, not declared on the contract, so
// an over-budget fixture sets the clock rather than a number.
const overBudget: HarnessState = {
	...full,
	session: { ...full.session, started: true, startedAt: 0 },
};
const AFTER_BUDGET = 90 * MIN;

/** Includes the ESC byte: a pattern without it leaves a stray escape behind. */
const strip = (line: string): string => line.replace(/\u001b\[[0-9;]*m/gu, "");

describe("widgets fit their width", () => {
	for (const width of WIDTHS) {
		for (const paint of [
			{ name: "plain", value: PLAIN_PAINT },
			{ name: "ansi", value: ansi },
		]) {
			it(`contract at ${width} (${paint.name})`, () => {
				for (const line of renderContract(selectContract(full), paint.value, width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			});

			it(`schedule at ${width} (${paint.name})`, () => {
				for (const line of renderSchedule(selectSchedule(full), paint.value, width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			});

			it(`plan at ${width} (${paint.name})`, () => {
				for (const line of renderPlan(selectPlan(full), paint.value, width)) {
					expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			});
		}
	}
});

describe("designed empty states, not blanks", () => {
	const empty = initialState();

	it("the contract card says what is missing rather than rendering an empty frame", () => {
		const lines = renderContract(selectContract(empty), PLAIN_PAINT, 80).map(strip);
		const text = lines.join("\n");
		expect(text).toContain("No contract bound");
		expect(text).toContain("goal");
		// Still a frame, so the panel does not collapse into loose text.
		expect(lines.some((l) => l.startsWith("┌"))).toBe(true);
		expect(lines.some((l) => l.startsWith("└"))).toBe(true);
	});

	it("the plan says nothing has broken the run into steps", () => {
		expect(renderPlan(selectPlan(empty), PLAIN_PAINT, 80).map(strip).join("\n")).toContain("No plan");
	});

	it("the schedule says nothing has divided the run into phases", () => {
		expect(renderSchedule(selectSchedule(empty), PLAIN_PAINT, 80).map(strip).join("\n")).toContain("No schedule");
	});

	it("empty states still fit every width", () => {
		for (const width of WIDTHS) {
			for (const lines of [
				renderContract(selectContract(empty), ansi, width),
				renderPlan(selectPlan(empty), ansi, width),
				renderSchedule(selectSchedule(empty), ansi, width),
			]) {
				for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});

describe("long content is truncated, never allowed to overflow", () => {
	// Without this the width maths is untested: short fixture names fit at every
	// width, so removing truncation entirely still passes. Mutation-tested.
	const longPhases: HarnessState = {
		...full,
		schedule: [
			{ name: "Gather context ".repeat(30), state: "done", plannedMs: 6 * MIN },
			{ name: "Build ".repeat(60), state: "active", plannedMs: 26 * MIN },
		],
		plan: [
			{ text: "Implement ".repeat(50), state: "active", assignee: "a-very-long-agent-name" },
			{ text: "Verify ".repeat(50), state: "pending" },
		],
		contract:
			full.contract === null
				? null
				: { ...full.contract, goal: "Add an offline queue ".repeat(40), memoryNote: "note ".repeat(80) },
	};

	for (const width of WIDTHS) {
		it(`schedule stays within ${width}`, () => {
			for (const line of renderSchedule(selectSchedule(longPhases), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});

		it(`plan stays within ${width}`, () => {
			for (const line of renderPlan(selectPlan(longPhases), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});

		it(`contract stays within ${width}`, () => {
			for (const line of renderContract(selectContract(longPhases), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});
	}
});

describe("the slipped schedule", () => {
	it("says it is over budget", () => {
		const text = renderSchedule(selectSchedule(overBudget, AFTER_BUDGET), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).toContain("over budget");
	});

	it("does not say so while inside budget", () => {
		const text = renderSchedule(selectSchedule(full), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).not.toContain("over budget");
	});

	it("colours only the overage, never the whole row", () => {
		// The discipline: red means failure, and a slipped schedule is one number
		// that is wrong, not six rows that are alarming.
		const painted = renderSchedule(selectSchedule(overBudget, AFTER_BUDGET), ansi, 80);
		const phaseRows = painted.slice(1, 4);
		for (const row of phaseRows) expect(strip(row)).not.toContain("over budget");
	});
});

describe("plan states", () => {
	it("uses a distinct glyph per state", () => {
		const text = renderPlan(selectPlan(full), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).toContain("☒ Map repo");
		expect(text).toContain("▣ Implement OfflineQueue");
		expect(text).toContain("☐ Run gate");
	});

	it("shows an assignee when there is one and nothing when there is not", () => {
		const lines = renderPlan(selectPlan(full), PLAIN_PAINT, 80).map(strip);
		expect(lines.some((l) => l.includes("Write tests") && l.includes("agent-2"))).toBe(true);
		const mapRepo = lines.find((l) => l.includes("Map repo")) ?? "";
		expect(mapRepo.trimEnd().endsWith("Map repo")).toBe(true);
	});

	it("counts progress in the eyebrow", () => {
		expect(strip(renderPlan(selectPlan(full), PLAIN_PAINT, 80)[0] ?? "")).toBe("P L A N   —   1 / 4");
	});
});

describe("usablePaint", () => {
	it("falls back to plain text when the theme throws", () => {
		const exploding: ThemePaint = {
			fg: () => {
				throw new Error("Theme not initialized. Call initTheme() first.");
			},
		};
		expect(usablePaint(exploding)).toBe(PLAIN_PAINT);
		expect(usablePaint(undefined)).toBe(PLAIN_PAINT);
	});

	it("keeps a theme that works", () => {
		expect(usablePaint(ansi)).toBe(ansi);
	});

	it("lets a widget render even when the theme is dead", () => {
		const exploding: ThemePaint = {
			fg: () => {
				throw new Error("Theme not initialized");
			},
		};
		const paint = usablePaint(exploding);
		expect(() => renderContract(selectContract(full), paint, 80)).not.toThrow();
	});
});
