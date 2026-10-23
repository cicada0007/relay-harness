/**
 * `/workflow` in the chat (D-97): the verbs of `relay workflow`, answered in a notice in the chat. Nothing it says goes
 * to the model, and nothing it runs calls one but a `request` workflow's planning, as `relay workflow run` does. A run
 * started here never works the queue inside the chat: it starts the queue unattended, as a run nobody is at does.
 *
 * Built in, and loaded only while the switch is on (`agent-session-services.ts`).
 */

import { runWorkflowCommand, WORKFLOW_USAGE, WORKFLOW_VERBS } from "../../cli/workflow-command.js";
import { APP_NAME } from "../../config.js";
import type { ExtensionFactory } from "../extensions/types.js";

/** Splits what follows `/workflow` as a shell would: words, with quoted text kept together. */
export function splitWorkflowArgs(text: string): string[] {
	const words: string[] = [];
	let word = "";
	let quote: string | undefined;
	let started = false;
	for (const char of text) {
		if (quote) {
			if (char === quote) quote = undefined;
			else word += char;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			started = true;
			continue;
		}
		if (/\s/u.test(char)) {
			if (started) words.push(word);
			word = "";
			started = false;
			continue;
		}
		word += char;
		started = true;
	}
	if (started) words.push(word);
	return words;
}

export function createWorkflowExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerCommand("workflow", {
			description: "Saved workflows: list, add, run, show and history",
			getArgumentCompletions: (prefix) => {
				const typed = prefix.trimStart();
				if (typed.includes(" ")) return null;
				const verbs = WORKFLOW_VERBS.filter((verb) => verb.startsWith(typed));
				return verbs.length > 0 ? verbs.map((verb) => ({ value: verb, label: verb })) : null;
			},
			handler: async (args, ctx) => {
				const lines: string[] = [];
				let failed = false;
				try {
					const words = splitWorkflowArgs(args);
					if (words.length === 0) {
						lines.push(WORKFLOW_USAGE.replaceAll(`${APP_NAME} workflow`, "/workflow"));
					} else {
						const code = await runWorkflowCommand(words, ctx.cwd, {
							print: (line) => lines.push(line),
							inChat: true,
						});
						failed = code !== 0;
					}
				} catch (error) {
					failed = true;
					lines.push(error instanceof Error ? error.message : String(error));
				}
				ctx.ui.notify(lines.join("\n"), failed ? "error" : "info");
			},
		});
	};
}
