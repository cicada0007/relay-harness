import type { AgentTool } from "@relay/agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@relay/ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { Skill } from "../../src/core/skills.js";
import { createSyntheticSourceInfo } from "../../src/core/source-info.js";
import { createTestResourceLoader } from "../utilities.js";
import { createHarness, getMessageText, type Harness } from "./harness.js";

function fakeIpythonTool(): AgentTool {
	return {
		name: "ipython",
		label: "ipython",
		description: "Run Python",
		parameters: Type.Object({ code: Type.String() }),
		execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {} }),
	};
}

function websearchSkill(): Skill {
	return {
		kind: "python",
		name: "websearch",
		description: "Search the web",
		filePath: "/x/websearch/SKILL.md",
		baseDir: "/x/websearch",
		sourceInfo: createSyntheticSourceInfo("/x/websearch/SKILL.md", { source: "package" }),
		disableModelInvocation: false,
		python: {
			importName: "websearch",
			packagePath: "/x/websearch",
			pyprojectPath: "/x/websearch/pyproject.toml",
		},
	};
}

describe("AgentSession unknown tool hint", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function toolErrorFor(toolName: string, skills: Skill[]): Promise<string> {
		const harness = await createHarness({
			tools: [fakeIpythonTool()],
			resourceLoader: createTestResourceLoader({ skills }),
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall(toolName, { query: "relay release" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("search the web");
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result).toMatchObject({ isError: true, toolName });
		return getMessageText(result);
	}

	it("tells the model to call websearch from the ipython tool", async () => {
		expect(await toolErrorFor("websearch", [websearchSkill()])).toBe(
			'Tool websearch not found. websearch is a Python helper, not a tool: call it in the ipython tool, e.g. print(await websearch("your query"))',
		);
	});

	it("lists the available tools for an unknown tool", async () => {
		expect(await toolErrorFor("read_file", [websearchSkill()])).toBe(
			"Tool read_file not found. Available tools: ipython.",
		);
	});
});
