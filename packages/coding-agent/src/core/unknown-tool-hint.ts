/**
 * The error text for a model call to a tool that does not exist. Models often call a Python skill (websearch, edit,
 * goal) as if it were a tool; the hint names the exact ipython call instead.
 */

const IPYTHON_TOOL_NAME = "ipython";

const SKILL_CALLS: Record<string, { importName: string; call: string }> = {
	websearch: { importName: "websearch", call: 'print(await websearch("your query"))' },
	web_search: { importName: "websearch", call: 'print(await websearch("your query"))' },
	edit: { importName: "edit", call: 'await edit(path="file.py", old_str="old text", new_str="new text")' },
	goal: {
		importName: "goal",
		call: 'await goal.get(), await goal.create("objective"), or await goal.complete()',
	},
};

export function formatUnknownToolMessage(
	toolName: string,
	availableToolNames: readonly string[],
	pythonSkillImportNames: readonly string[],
): string {
	const missing = `Tool ${toolName} not found.`;
	if (availableToolNames.includes(IPYTHON_TOOL_NAME)) {
		const key = toolName.trim().toLowerCase().replaceAll("-", "_");
		const known = SKILL_CALLS[key];
		if (known && pythonSkillImportNames.includes(known.importName)) {
			return `${missing} ${known.importName} is a Python helper, not a tool: call it in the ${IPYTHON_TOOL_NAME} tool, e.g. ${known.call}`;
		}
		if (pythonSkillImportNames.includes(key)) {
			return `${missing} ${key} is a Python skill, not a tool: call the prepared \`${key}\` import in the ${IPYTHON_TOOL_NAME} tool, as its SKILL.md shows.`;
		}
	}
	return availableToolNames.length > 0
		? `${missing} Available tools: ${availableToolNames.join(", ")}.`
		: `${missing} No tools are available.`;
}
