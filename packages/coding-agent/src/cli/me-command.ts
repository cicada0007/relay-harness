/**
 * `relay me` (D-96): what Relay knows about you, each fact with where it came from and a Forget. `relay me keep <n>`
 * lets a held fact be used, `relay me forget <n>` forgets one, and `relay me forget --all` forgets everything. Only
 * while the client model is switched on (`RELAY_CLIENT_MODEL`); with it off there is no `relay me`. `/me` in the chat
 * runs the same words.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	type ClientProjectRef,
	clientProjectOf,
	forgetClientFact,
	forgetEverything,
	keepClientFact,
	readAboutYouQuietly,
	readClientModel,
	writeClientModel,
} from "../core/client/model.js";
import { findListed, listClientFacts, meLines } from "../core/client/view.js";

export interface MeCommandOptions {
	agentDir?: string;
	cwd?: string;
	print?: (line: string) => void;
	now?: number;
	/** How the person runs it: `relay me` at a terminal, `/me` in the chat. */
	command?: string;
}

export const ME_USAGE = `${APP_NAME} me [--all] [--json] | ${APP_NAME} me keep <n> | ${APP_NAME} me forget <n|--all>`;

/** Runs `relay me` and its verbs; the chat's `/me` passes its own words in `command`. */
export async function runMeCommand(args: string[], options: MeCommandOptions = {}): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const agentDir = options.agentDir ?? getAgentDir();
	const now = options.now ?? Date.now();
	const command = options.command ?? `${APP_NAME} me`;
	const project: ClientProjectRef | undefined = clientProjectOf(options.cwd ?? process.cwd());
	const [verb, ...rest] = args;
	if (verb === "keep" || verb === "forget") {
		const { values, positionals } = parseArgs({
			args: rest,
			strict: true,
			allowPositionals: true,
			options: { all: { type: "boolean" } },
		});
		if (verb === "forget" && (values.all || positionals[0] === "all")) {
			forgetEverything(agentDir, now);
			print(
				"Relay forgot everything it knew about you. Your About you answers stay on their own page; Relay uses one again once you change it.",
			);
			return 0;
		}
		const which = positionals[0];
		if (!which || positionals.length > 1) throw new Error(`Usage: ${command} ${verb} <n>`);
		const model = readClientModel(agentDir, now);
		const listed = findListed(listClientFacts(model, { agentDir, ...(project ? { project } : {}) }), which);
		if (verb === "keep") {
			const fact = keepClientFact(model, listed.fact.id, now);
			writeClientModel(agentDir, model);
			print(`Kept: ${fact.text}. Relay uses it from the next plan or chat.`);
			return 0;
		}
		const fact = forgetClientFact(model, listed.fact.id, readAboutYouQuietly(agentDir));
		writeClientModel(agentDir, model);
		print(
			fact.source.kind === "about-you"
				? `Forgot: ${fact.text}. Your About you answer stays on its page; Relay leaves it out until you change it.`
				: `Forgot: ${fact.text}.`,
		);
		return 0;
	}
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: { all: { type: "boolean" }, json: { type: "boolean" } },
	});
	if (positionals.length > 0) throw new Error(`Unknown me command "${positionals[0]}". Usage: ${ME_USAGE}`);
	const model = readClientModel(agentDir, now);
	if (values.json) {
		const listed = listClientFacts(model, { agentDir, ...(project ? { project } : {}), all: values.all === true });
		print(JSON.stringify({ facts: listed, history: values.all ? model.history : undefined }, null, 2));
		return 0;
	}
	for (const line of meLines(model, {
		agentDir,
		...(project ? { project } : {}),
		all: values.all === true,
		command,
	})) {
		print(line);
	}
	return 0;
}
