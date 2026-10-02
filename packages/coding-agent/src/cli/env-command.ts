/**
 * `relay env`: the environment variables your product needs while Relay works on it (Connections §4).
 *
 *   relay env set NAME [--repo owner/name]   asks for the value, hidden, or reads it from stdin
 *   relay env list                           names, scopes and when each was set; never a value
 *   relay env rm NAME [--repo owner/name]
 *
 * THE VALUE NEVER COMES FROM THE COMMAND LINE: an argument lands in the shell's history and in every process listing.
 * A person at a terminal types it at a prompt that does not echo; a script pipes it in. Saved in
 * `<agentDir>/environment.json` (0600), the same store relayevals.com's Connections page writes, and every chat and
 * queue run for the repository gets it from its next command. Sandboxes never do.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir } from "../config.js";
import {
	envNameProblem,
	envScopeProblem,
	envValueProblem,
	listEnvironment,
	removeEnvironmentValue,
	setEnvironmentValue,
} from "../core/connections/environment.js";
import { nudgeRemoteSync } from "../core/fleet/nudge.js";

export interface EnvCommandOptions {
	agentDir?: string;
	/** The value, as a person types it or a script pipes it; tests pass their own. */
	readValue?: (name: string) => Promise<string | undefined>;
	log?: (line: string) => void;
	error?: (line: string) => void;
	now?: () => number;
}

const USAGE = `Usage: ${APP_NAME} env set NAME [--repo owner/name] | ${APP_NAME} env list | ${APP_NAME} env rm NAME [--repo owner/name]`;

/** Runs `relay env <set|list|rm>`. Returns the process exit code. */
export async function runEnvCommand(args: string[], options: EnvCommandOptions = {}): Promise<number> {
	const agentDir = options.agentDir ?? getAgentDir();
	const log = options.log ?? ((line: string) => console.log(line));
	const error = options.error ?? ((line: string) => console.error(line));
	const [subcommand, ...rest] = args;
	let parsed: { values: { repo?: string }; positionals: string[] };
	try {
		parsed = parseArgs({
			args: rest,
			strict: true,
			allowPositionals: true,
			options: { repo: { type: "string" } },
		});
	} catch (failure) {
		error(failure instanceof Error ? failure.message : String(failure));
		error(USAGE);
		return 1;
	}
	const { values, positionals } = parsed;
	switch (subcommand) {
		case "list": {
			if (positionals.length > 0 || values.repo !== undefined) {
				error(`Usage: ${APP_NAME} env list`);
				return 1;
			}
			const entries = listEnvironment(agentDir);
			if (entries.length === 0) {
				log(`No environment variables yet. Add one with ${APP_NAME} env set NAME.`);
				return 0;
			}
			const nameWidth = Math.max(4, ...entries.map((entry) => entry.name.length));
			const scopeWidth = Math.max(5, ...entries.map((entry) => scopeLabel(entry.scope).length));
			log(`${"NAME".padEnd(nameWidth)}  ${"SCOPE".padEnd(scopeWidth)}  SET`);
			for (const entry of entries) {
				log(
					`${entry.name.padEnd(nameWidth)}  ${scopeLabel(entry.scope).padEnd(scopeWidth)}  ${when(entry.updatedAt)}`,
				);
			}
			log("Values are never shown. Chats and queue runs get them; sandboxes never do.");
			return 0;
		}
		case "set":
		case "rm": {
			const name = positionals[0] ?? "";
			if (positionals.length !== 1) {
				error(
					subcommand === "set"
						? `Usage: ${APP_NAME} env set NAME [--repo owner/name]`
						: `Usage: ${APP_NAME} env rm NAME [--repo owner/name]`,
				);
				return 1;
			}
			if (subcommand === "set" && name.includes("=")) {
				error(
					`Give the name only: ${APP_NAME} env set ${name.slice(0, name.indexOf("="))}. The value is asked for, so it never lands in your shell's history.`,
				);
				return 1;
			}
			const scope = values.repo ?? "global";
			const problem = envScopeProblem(scope) ?? (subcommand === "set" ? envNameProblem(name) : undefined);
			if (problem) {
				error(problem);
				return 1;
			}
			if (subcommand === "rm") {
				let removed: boolean;
				try {
					removed = removeEnvironmentValue(agentDir, { scope, name });
				} catch (failure) {
					error(failure instanceof Error ? failure.message : String(failure));
					return 1;
				}
				if (!removed) {
					log(`${name} is not set for ${scopeWords(scope)}.`);
					return 0;
				}
				nudgeRemoteSync("connections", agentDir);
				log(`Removed ${name} from ${scopeWords(scope)}. New commands no longer get it.`);
				return 0;
			}
			const value = await (options.readValue ?? readValue)(name);
			if (value === undefined) {
				error("Nothing saved.");
				return 1;
			}
			const valueProblem = envValueProblem(value);
			if (valueProblem) {
				error(valueProblem);
				return 1;
			}
			try {
				const { replaced } = setEnvironmentValue(agentDir, {
					scope,
					name,
					value,
					...(options.now ? { now: options.now() } : {}),
				});
				nudgeRemoteSync("connections", agentDir);
				log(
					`${replaced ? "Replaced" : "Saved"} ${name} for ${scopeWords(scope)}. Chats and queue runs ${scope === "global" ? "" : `in ${scope} `}get it from their next command; sandboxes never do.`,
				);
				return 0;
			} catch (failure) {
				error(failure instanceof Error ? failure.message : String(failure));
				return 1;
			}
		}
		default:
			error(subcommand ? `Unknown env command: ${subcommand}` : "Missing env command.");
			error(USAGE);
			return 1;
	}
}

function scopeLabel(scope: string): string {
	return scope === "global" ? "all repos" : scope;
}

function scopeWords(scope: string): string {
	return scope === "global" ? "all repositories" : scope;
}

function when(iso: string): string {
	const at = new Date(iso);
	if (!Number.isFinite(at.getTime()) || at.getTime() === 0) return "unknown";
	const pad = (value: number) => String(value).padStart(2, "0");
	return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/**
 * The value: typed at a prompt that does not echo when a person is at the terminal, else everything on stdin with one
 * trailing newline taken off. Undefined when the person stopped (Ctrl+C or Ctrl+D on an empty line).
 */
async function readValue(name: string): Promise<string | undefined> {
	const input = process.stdin;
	if (!input.isTTY) {
		const chunks: Buffer[] = [];
		for await (const chunk of input) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
		return Buffer.concat(chunks)
			.toString("utf8")
			.replace(/\r?\n$/u, "");
	}
	process.stderr.write(`Value for ${name} (typing is hidden; Enter saves): `);
	return new Promise<string | undefined>((resolve) => {
		let value = "";
		const finish = (result: string | undefined) => {
			input.setRawMode(false);
			input.pause();
			input.removeListener("data", onData);
			process.stderr.write("\n");
			resolve(result);
		};
		const onData = (chunk: Buffer) => {
			for (const char of chunk.toString("utf8")) {
				if (char === "\r" || char === "\n") return finish(value);
				if (char === "\u0003") return finish(undefined);
				if (char === "\u0004") {
					if (value.length === 0) return finish(undefined);
					continue;
				}
				if (char === "\u007f" || char === "\b") {
					value = Array.from(value).slice(0, -1).join("");
					continue;
				}
				if (char === "\u0015") {
					value = "";
					continue;
				}
				if (char >= " ") value += char;
			}
		};
		input.setRawMode(true);
		input.resume();
		input.on("data", onData);
	});
}
