import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	normalizeErrorText,
	StuckDetector,
	type StuckFinding,
	type ToolAction,
	type TurnSummary,
} from "../src/stuck.js";

interface Replay {
	name: string;
	stuck: boolean;
	turns: TurnSummary[];
}

const replays = (
	JSON.parse(readFileSync(new URL("./fixtures/stuck-replays.json", import.meta.url), "utf8")) as {
		sessions: Replay[];
	}
).sessions;

function firstFinding(turns: readonly TurnSummary[]): StuckFinding | undefined {
	const detector = new StuckDetector();
	for (const turn of turns) {
		const finding = detector.observe(turn);
		if (finding) {
			return finding;
		}
	}
	return undefined;
}

const call = (tool: string, argsDigest: string): ToolAction => ({ tool, argsDigest });
const turn = (...actions: ToolAction[]): TurnSummary => ({ actions, errors: [] });

describe("stuck signals on the fixture's real sessions (D-39)", () => {
	it("flags the session that idled after writing its blocker by turn 25, and none of the healthy ones", () => {
		expect(replays).toHaveLength(9);
		expect(replays.filter((replay) => replay.stuck)).toHaveLength(1);
		for (const replay of replays) {
			const finding = firstFinding(replay.turns);
			if (replay.stuck) {
				expect(finding, replay.name).toMatchObject({ signal: "idle" });
				expect(finding?.turn, replay.name).toBeLessThanOrEqual(25);
			} else {
				expect(finding, replay.name).toBeUndefined();
			}
		}
	});
});

describe("StuckDetector", () => {
	it("fires on three turns in a row without a tool call, and a tool call in between starts the count again", () => {
		const detector = new StuckDetector();

		expect(detector.observe(turn())).toBeUndefined();
		expect(detector.observe(turn())).toBeUndefined();
		expect(detector.observe(turn(call("read", "src")))).toBeUndefined();
		expect(detector.observe(turn())).toBeUndefined();
		expect(detector.observe(turn())).toBeUndefined();

		expect(detector.observe(turn())).toEqual({
			signal: "idle",
			turn: 6,
			detail: "3 turns in a row without a tool call",
		});
	});

	it("fires on the same call three times in a row, and not on the same tool with other arguments", () => {
		const detector = new StuckDetector();

		expect(detector.observe(turn(call("bash", "npm-test"), call("bash", "npm-lint")))).toBeUndefined();
		expect(detector.observe(turn(call("bash", "npm-lint")))).toBeUndefined();

		expect(detector.observe(turn(call("bash", "npm-lint")))).toEqual({
			signal: "repeated_action",
			turn: 3,
			detail: "the same bash call 3 times in a row",
		});
	});

	it("fires on an A-B-A-B loop within the latest six calls", () => {
		const detector = new StuckDetector();
		const edit = call("edit", "same-edit");
		const test = call("bash", "npm-test");

		expect(detector.observe(turn(call("read", "src"), edit))).toBeUndefined();
		expect(detector.observe(turn(test))).toBeUndefined();
		expect(detector.observe(turn(edit))).toBeUndefined();

		expect(detector.observe(turn(test))).toEqual({
			signal: "alternating_actions",
			turn: 4,
			detail: "alternating between the same two calls (edit and bash)",
		});
	});

	it("fires on the same error three times in eight turns, whatever its paths and numbers", () => {
		const detector = new StuckDetector();
		const failed = (text: string): TurnSummary => ({ actions: [call("bash", text)], errors: [text] });

		expect(detector.observe(failed("Error: ENOENT /tmp/run-1/a.json at line 12"))).toBeUndefined();
		for (const file of ["a", "b", "c"]) {
			expect(detector.observe(turn(call("read", file)))).toBeUndefined();
		}
		expect(detector.observe(failed("Error: ENOENT /tmp/run-2/a.json at line 40"))).toBeUndefined();

		expect(detector.observe(failed("Error: ENOENT /var/run-3/a.json at line 7"))).toMatchObject({
			signal: "repeated_error",
			turn: 6,
		});
	});

	it("lets an error drop out once it is older than the window", () => {
		const detector = new StuckDetector();
		const failed: TurnSummary = { actions: [call("bash", "build")], errors: ["build failed"] };

		expect(detector.observe(failed)).toBeUndefined();
		for (const file of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
			expect(detector.observe(turn(call("read", file)))).toBeUndefined();
		}
		expect(detector.observe(failed)).toBeUndefined();
		expect(detector.observe(failed)).toBeUndefined();
	});

	it("starts afresh after reset", () => {
		const detector = new StuckDetector();
		detector.observe(turn());
		detector.observe(turn());

		detector.reset();

		expect(detector.observe(turn())).toBeUndefined();
		expect(detector.observe(turn())).toBeUndefined();
	});

	it("reads errors that differ only in paths, numbers and spacing as the same error", () => {
		expect(normalizeErrorText("Error:  ENOENT /tmp/run-1/a.json at line 12")).toBe(
			normalizeErrorText("Error: ENOENT /var/x/a.json at line 7"),
		);
		expect(normalizeErrorText("Error: ENOENT /tmp/a.json")).not.toBe(normalizeErrorText("Error: EACCES /tmp/a.json"));
	});
});
