import { describe, expect, it } from "vitest";
import { formatUnknownToolMessage } from "../src/core/unknown-tool-hint.js";

const TOOLS = ["ipython", "bash"];
const SKILLS = ["websearch", "edit", "goal", "compact"];

describe("formatUnknownToolMessage", () => {
	it("points websearch at the ipython helper call", () => {
		expect(formatUnknownToolMessage("websearch", TOOLS, SKILLS)).toBe(
			'Tool websearch not found. websearch is a Python helper, not a tool: call it in the ipython tool, e.g. print(await websearch("your query"))',
		);
		expect(formatUnknownToolMessage("web_search", TOOLS, SKILLS)).toContain('print(await websearch("your query"))');
	});

	it("points edit and goal at their ipython helper calls", () => {
		expect(formatUnknownToolMessage("edit", TOOLS, SKILLS)).toBe(
			'Tool edit not found. edit is a Python helper, not a tool: call it in the ipython tool, e.g. await edit(path="file.py", old_str="old text", new_str="new text")',
		);
		expect(formatUnknownToolMessage("goal", TOOLS, SKILLS)).toBe(
			'Tool goal not found. goal is a Python helper, not a tool: call it in the ipython tool, e.g. await goal.get(), await goal.create("objective"), or await goal.complete()',
		);
	});

	it("names any other loaded Python skill as an ipython import", () => {
		expect(formatUnknownToolMessage("compact", TOOLS, SKILLS)).toBe(
			"Tool compact not found. compact is a Python skill, not a tool: call the prepared `compact` import in the ipython tool, as its SKILL.md shows.",
		);
	});

	it("lists the available tools when no helper matches", () => {
		expect(formatUnknownToolMessage("read_file", TOOLS, SKILLS)).toBe(
			"Tool read_file not found. Available tools: ipython, bash.",
		);
	});

	it("does not suggest a helper that is not loaded or without the ipython tool", () => {
		expect(formatUnknownToolMessage("websearch", TOOLS, ["edit"])).toBe(
			"Tool websearch not found. Available tools: ipython, bash.",
		);
		expect(formatUnknownToolMessage("websearch", ["bash"], SKILLS)).toBe(
			"Tool websearch not found. Available tools: bash.",
		);
		expect(formatUnknownToolMessage("websearch", [], SKILLS)).toBe(
			"Tool websearch not found. No tools are available.",
		);
	});
});
