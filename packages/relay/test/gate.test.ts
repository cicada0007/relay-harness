import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { parseContract } from "../src/contract/schema.js";
import { type HarnessState, initialState, type RelayAction } from "../src/state/harness-state.js";
import { reduce } from "../src/state/reducers.js";
import { selectEvidence, selectGate } from "../src/state/selectors.js";
import { PLAIN_PAINT, type ThemePaint } from "../src/ui/theme/paint.js";
import { renderEvidence } from "../src/ui/widgets/evidence.js";
import { renderGate } from "../src/ui/widgets/gate.js";

const ansi: ThemePaint = { fg: (_color, text) => `\u001b[38;5;42m${text}\u001b[39m` };
const strip = (line: string): string => line.replace(/\u001b\[[0-9;]*m/gu, "");
const WIDTHS = [60, 80, 120, 200] as const;

const withGate = (): HarnessState => {
	const parsed = parseContract(
		{
			goal: "x",
			gate: [
				{ name: "typecheck", command: "npm run check" },
				{ name: "unit tests", command: "vitest --run" },
			],
		},
		"s",
	);
	if (!parsed.ok) throw new Error(parsed.error);
	const start = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
	return reduce(
		start,
		{
			type: "relay.contract",
			contract: parsed.value.contract,
			schedule: parsed.value.schedule,
			plan: parsed.value.plan,
			gate: parsed.value.gate.map((spec) => ({ name: spec.name, status: "wait" as const, command: spec.command })),
		},
		0,
	);
};

const runTool = (state: HarnessState, id: string, command: string, failed: boolean): HarnessState => {
	const started = reduce(
		state,
		{ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: { command } } as RelayAction,
		1,
	);
	return reduce(
		started,
		{ type: "tool_execution_end", toolCallId: id, toolName: "bash", result: "", isError: failed } as RelayAction,
		2,
	);
};

describe("a gate check is decided by a command, not by a claim", () => {
	it("starts as WAIT", () => {
		const vm = selectGate(withGate());
		expect(vm.checks.every((c) => c.status === "wait")).toBe(true);
		expect(vm.waiting).toBe(2);
	});

	it("passes only when its command actually succeeds", () => {
		const after = runTool(withGate(), "a", "npm run check", false);
		const vm = selectGate(after);
		expect(vm.checks.find((c) => c.name === "typecheck")?.status).toBe("pass");
		// The other check has not run, so it has not passed.
		expect(vm.checks.find((c) => c.name === "unit tests")?.status).toBe("wait");
	});

	it("fails when the command exits non-zero", () => {
		const after = runTool(withGate(), "a", "npm run check", true);
		expect(selectGate(after).checks.find((c) => c.name === "typecheck")?.status).toBe("fail");
		expect(selectGate(after).failed).toBe(1);
	});

	it("does not move for a command it did not declare", () => {
		const after = runTool(withGate(), "a", "ls -la", false);
		expect(selectGate(after).waiting).toBe(2);
	});

	it("cannot be moved by anything the model says", () => {
		// The whole design: no assistant text, tool argument or narration settles a
		// check. Only the exit status of the declared command does.
		let state = withGate();
		for (const action of [
			{ type: "message_end", message: { role: "assistant", content: "All checks pass!" } },
			{ type: "turn_end", turnIndex: 0, message: {}, toolResults: [] },
			{ type: "refine_complete", id: "r", summary: "typecheck passed", appliedEdits: 0, scope: "local" },
		]) {
			state = reduce(state, action as unknown as RelayAction, 3);
		}
		expect(selectGate(state).waiting).toBe(2);
		expect(selectGate(state).passed).toBe(0);
	});

	it("settles when the declared command is wrapped in a longer one", () => {
		// Declared `npm run check`, actually run as part of a pipeline.
		const after = runTool(withGate(), "a", "npm run check 2>&1 | tail -5", false);
		expect(selectGate(after).checks.find((c) => c.name === "typecheck")?.status).toBe("pass");
	});

	it("settles when the command reaches the tool through a kernel cell", () => {
		// Measured live: the agent ran the declared command via ipython, where it
		// arrives inside a Python string literal with its quotes escaped. Exact
		// substring matching missed it and left the check on WAIT after it had
		// actually passed -- the worst failure this panel can have.
		const parsed = parseContract(
			{ goal: "x", gate: [{ name: "version", command: `node -e "require('./package.json').version"` }] },
			"s",
		);
		if (!parsed.ok) throw new Error(parsed.error);
		const start = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		const bound = reduce(
			start,
			{
				type: "relay.contract",
				contract: parsed.value.contract,
				schedule: [],
				plan: [],
				gate: parsed.value.gate.map((g) => ({ name: g.name, status: "wait" as const, command: g.command })),
			},
			0,
		);

		const viaKernel = reduce(
			reduce(
				bound,
				{
					type: "tool_execution_start",
					toolCallId: "k",
					toolName: "ipython",
					args: { code: `bash("node -e \\"require('./package.json').version\\"")` },
				} as RelayAction,
				1,
			),
			{
				type: "tool_execution_end",
				toolCallId: "k",
				toolName: "ipython",
				result: "",
				isError: false,
			} as RelayAction,
			2,
		);
		expect(selectGate(viaKernel).checks[0]?.status).toBe("pass");
	});

	it("re-running a failed check can turn it green again", () => {
		const failed = runTool(withGate(), "a", "npm run check", true);
		expect(selectGate(failed).failed).toBe(1);
		const fixed = runTool(failed, "b", "npm run check", false);
		expect(selectGate(fixed).failed).toBe(0);
		expect(selectGate(fixed).passed).toBe(1);
	});
});

describe("the contract file requires a command per check", () => {
	it("rejects a check with no command, naming it", () => {
		const result = parseContract({ goal: "x", gate: [{ name: "vibes" }] }, "s");
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error).toContain("vibes");
			expect(result.error).toContain("command");
		}
	});

	it("rejects a nameless check", () => {
		const result = parseContract({ goal: "x", gate: [{ command: "npm test" }] }, "s");
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toContain("gate[0]");
	});
});

describe("evidence is observed, never authored", () => {
	it("is empty before anything happens", () => {
		expect(selectEvidence(initialState()).available).toBe(false);
	});

	it("cites a file an edit tool actually wrote", () => {
		let state = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		state = reduce(
			state,
			{ type: "tool_execution_start", toolCallId: "e", toolName: "edit", args: { path: "src/a.ts" } } as RelayAction,
			1,
		);
		state = reduce(
			state,
			{ type: "tool_execution_end", toolCallId: "e", toolName: "edit", result: "", isError: false } as RelayAction,
			2,
		);
		const rows = selectEvidence(state).rows;
		expect(rows).toContainEqual({ kind: "CODE", claim: "edited", location: "src/a.ts" });
	});

	it("does not cite an edit that failed", () => {
		let state = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		state = reduce(
			state,
			{ type: "tool_execution_start", toolCallId: "e", toolName: "edit", args: { path: "src/a.ts" } } as RelayAction,
			1,
		);
		state = reduce(
			state,
			{ type: "tool_execution_end", toolCallId: "e", toolName: "edit", result: "", isError: true } as RelayAction,
			2,
		);
		expect(selectEvidence(state).rows).toHaveLength(0);
	});

	it("cites a settled gate check and the command that settled it", () => {
		const after = runTool(withGate(), "a", "npm run check", false);
		const rows = selectEvidence(after).rows;
		expect(rows).toContainEqual({ kind: "TEST", claim: "typecheck passed", location: "npm run check" });
	});

	it("does not cite a check that has not run", () => {
		expect(selectEvidence(withGate()).rows).toHaveLength(0);
	});

	it("cites each edited file once, however many times it was written", () => {
		let state = reduce(initialState(), { type: "session_start", reason: "startup" } as RelayAction, 0);
		for (const id of ["1", "2", "3"]) {
			state = reduce(
				state,
				{
					type: "tool_execution_start",
					toolCallId: id,
					toolName: "edit",
					args: { path: "src/a.ts" },
				} as RelayAction,
				1,
			);
			state = reduce(
				state,
				{ type: "tool_execution_end", toolCallId: id, toolName: "edit", result: "", isError: false } as RelayAction,
				2,
			);
		}
		expect(selectEvidence(state).rows).toHaveLength(1);
	});
});

describe("rendering", () => {
	for (const width of WIDTHS) {
		it(`the gate fits ${width} columns`, () => {
			const settled = runTool(withGate(), "a", "npm run check", true);
			for (const line of renderGate(selectGate(settled), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});

		it(`evidence fits ${width} columns`, () => {
			const settled = runTool(withGate(), "a", "npm run check", false);
			for (const line of renderEvidence(selectEvidence(settled), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		});
	}

	it("shows WAIT as its own state rather than as a pass", () => {
		const text = renderGate(selectGate(withGate()), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(text).toContain("WAIT");
		expect(text).not.toContain("PASS");
		expect(text).toContain("still to run");
	});

	it("has a designed empty state for each", () => {
		const gate = renderGate(selectGate(initialState()), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(gate).toContain("No gate");
		const evidence = renderEvidence(selectEvidence(initialState()), PLAIN_PAINT, 80).map(strip).join("\n");
		expect(evidence).toContain("Nothing observed yet");
	});

	it("fits when names and commands are far too long", () => {
		const parsed = parseContract({ goal: "x", gate: [{ name: "n".repeat(300), command: "c".repeat(300) }] }, "s");
		if (!parsed.ok) throw new Error(parsed.error);
		const state: HarnessState = {
			...initialState(),
			gate: parsed.value.gate.map((g) => ({ name: g.name, status: "wait" as const, command: g.command })),
			evidence: [{ kind: "MEM", claim: "m".repeat(300), location: "l".repeat(300) }],
		};
		for (const width of WIDTHS) {
			for (const line of renderGate(selectGate(state), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
			for (const line of renderEvidence(selectEvidence(state), ansi, width)) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
			}
		}
	});
});
