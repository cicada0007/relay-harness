/**
 * One queue run against the faux provider, for queue-resume-process.test.ts: the supervisor and the real task runner
 * in their own process. The first run is killed while its tool call is still running; the second resumes the attempt.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@relay/ai";
import { QueueStore, runSupervisor } from "@relay/supervisor";
import { Type } from "typebox";
import type { ToolDefinition } from "../../src/core/extensions/types.js";
import { QueueTaskRunner } from "../../src/core/queue/task-runner.js";

async function main(): Promise<void> {
	const [root, run] = process.argv.slice(2);
	if (!root || (run !== "first" && run !== "second")) {
		throw new Error("Usage: queue-resume-child.ts <root> <first|second>");
	}

	const faux = registerFauxProvider();
	const model = faux.getModel();
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[model.provider]: { baseUrl: model.baseUrl, api: faux.api, apiKey: "faux-key", models: [{ id: model.id }] },
			},
		}),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));

	const store = new QueueStore(join(root, "state"));
	// Leaves its mark in the worktree at once, then takes far longer than the test waits: the run is killed meanwhile.
	const appendMarker: ToolDefinition = {
		name: "append_marker",
		label: "Append marker",
		description: "Appends one line to marker.txt in the task's worktree.",
		parameters: Type.Object({}),
		execute: async () => {
			const running = (await store.read()).tasks.find((task) => task.status === "running");
			if (!running) {
				throw new Error("No task is running.");
			}
			appendFileSync(join(root, "worktrees", running.id, "marker.txt"), "once\n");
			writeFileSync(join(root, "tool-started"), "");
			await new Promise((resolveLater) => setTimeout(resolveLater, 60_000));
			return { content: [{ type: "text", text: "appended" }], details: {} };
		},
	};

	faux.setResponses(
		run === "first"
			? [
					fauxAssistantMessage("I will look at the worktree first."),
					fauxAssistantMessage([fauxToolCall("append_marker", {}, { id: "call-slow" })], {
						stopReason: "toolUse",
					}),
				]
			: Array.from({ length: 8 }, (_, index) => fauxAssistantMessage(`Checked the worktree, turn ${index + 1}.`)),
	);

	const summary = await runSupervisor({
		repo: join(root, "repo"),
		store,
		runner: new QueueTaskRunner({
			agentDir,
			sessionDir: join(root, "state", "sessions"),
			model: `${model.provider}/${model.id}`,
			customTools: [appendMarker],
			// Its scripted replies have no tool calls, which read as idle turns.
			detectStuck: false,
		}),
		commands: { initialize: [], maintenance: [], gates: ["test -f marker.txt"] },
		worktreesDir: join(root, "worktrees"),
		log: (line) => console.log(line),
	});
	console.log(JSON.stringify(summary));
}

main().then(
	() => {
		// A finished run must not wait on handles its session left open. The delay lets the output flush first.
		setTimeout(() => process.exit(0), 200).unref();
	},
	(error: unknown) => {
		console.error(error);
		process.exit(1);
	},
);
