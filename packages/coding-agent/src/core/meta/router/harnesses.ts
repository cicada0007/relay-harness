/**
 * Which harnesses the router may start here (D-101).
 *
 * Relay always. Claude Code and Codex run on the person's own install and login, so one is used only when:
 *
 * - **it may be used**: it has won on Relay's exam (relay.arch's `router.provenHarnesses`, or imported benchmark
 *   results where its arm was verified and picked on at least `selfModel.minSamples` tasks), or the person allowed it
 *   (`relay router allow <harness>`, kept in `<agentDir>/meta/allowed-harnesses.json`);
 * - **it is installed**: its command is on the PATH (for Claude Code, also the copy Relay installed for the Claude
 *   plan, D-85);
 * - **it is signed in**: Claude Code with a Claude account (`claude auth status`, as the Claude plan's guard reads it,
 *   so nothing is billed to an API key or a gateway behind the person's back); Codex with a saved login
 *   (`~/.codex/auth.json`, or `$CODEX_HOME`). Relay never reads the credential, only whether there is one.
 *
 * A harness that may not be used is never probed.
 */

import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { findClaudePlanExecutable, isClaudeAccountLogin, readClaudeAuthStatus } from "../../claude-plan/auth.js";
import type { ArmOutcome, HarnessId } from "../types.js";
import { HARNESS_IDS, machineRouterDir, runKey, writeJsonFile } from "./store.js";
import { harnessName } from "./table.js";

/** Every harness but Relay, which is always there. */
export type OtherHarness = Exclude<HarnessId, "relay">;

export const OTHER_HARNESSES = HARNESS_IDS.filter((id): id is OtherHarness => id !== "relay");

export interface HarnessState {
	installed: boolean;
	signedIn: boolean;
}

/** Whether a harness is installed and signed in on this machine. Tests stand in for it. */
export type HarnessProbe = (harness: OtherHarness) => Promise<HarnessState>;

/** Whether a harness can be used now, and why, in plain words. */
export interface Usability {
	usable: boolean;
	why: string;
}

export const ALLOWED_HARNESSES_FILE = "allowed-harnesses.json";

export function allowedHarnessesPath(agentDir: string): string {
	return join(machineRouterDir(agentDir), ALLOWED_HARNESSES_FILE);
}

/** The harnesses the person allowed on this machine. */
export function readAllowedHarnesses(agentDir: string): Set<OtherHarness> {
	try {
		const value = JSON.parse(readFileSync(allowedHarnessesPath(agentDir), "utf8")) as { allowed?: unknown };
		const allowed = Array.isArray(value.allowed) ? value.allowed : [];
		return new Set(allowed.filter((id): id is OtherHarness => OTHER_HARNESSES.includes(id as OtherHarness)));
	} catch {
		return new Set();
	}
}

/** Allows a harness on this machine, or takes the permission back. */
export function setHarnessAllowed(agentDir: string, harness: OtherHarness, allowed: boolean): Set<OtherHarness> {
	const now = readAllowedHarnesses(agentDir);
	if (allowed) now.add(harness);
	else now.delete(harness);
	writeJsonFile(allowedHarnessesPath(agentDir), machineRouterDir(agentDir), {
		allowed: OTHER_HARNESSES.filter((id) => now.has(id)),
	});
	return now;
}

/** Harnesses whose arm was verified and picked on at least `minSamples` imported benchmark tasks. */
export function examWinners(shared: readonly ArmOutcome[], minSamples: number): Set<OtherHarness> {
	const wins = new Map<OtherHarness, Set<string>>();
	for (const outcome of shared) {
		if (outcome.arm.harness === "relay" || !outcome.verified || !outcome.picked) continue;
		const runs = wins.get(outcome.arm.harness) ?? new Set();
		runs.add(runKey(outcome));
		wins.set(outcome.arm.harness, runs);
	}
	return new Set([...wins.entries()].filter(([, runs]) => runs.size >= minSamples).map(([harness]) => harness));
}

/** Whether each harness can be used now. Only a harness that may be used is probed. */
export async function harnessUsability(input: {
	probe: HarnessProbe;
	/** Won on Relay's exam. */
	proven: ReadonlySet<HarnessId>;
	/** Allowed by the person. */
	allowed: ReadonlySet<HarnessId>;
	/** How the person allows one, for the reason: `relay router allow`. */
	allowCommand: string;
}): Promise<Record<HarnessId, Usability>> {
	const usability: Record<HarnessId, Usability> = {
		relay: { usable: true, why: "Relay is always here" },
		"claude-code": { usable: false, why: "" },
		codex: { usable: false, why: "" },
	};
	await Promise.all(
		OTHER_HARNESSES.map(async (harness) => {
			const name = harnessName(harness);
			if (!input.proven.has(harness) && !input.allowed.has(harness)) {
				usability[harness] = {
					usable: false,
					why: `${name} has not won on Relay's exam and you have not allowed it (${input.allowCommand} ${harness})`,
				};
				return;
			}
			const state = await input.probe(harness).catch((): HarnessState => ({ installed: false, signedIn: false }));
			usability[harness] = !state.installed
				? { usable: false, why: `${name} is not installed here` }
				: !state.signedIn
					? {
							usable: false,
							why:
								harness === "claude-code"
									? `${name} is not signed in with a Claude account here`
									: `${name} is not signed in here`,
						}
					: { usable: true, why: `${name} is installed and signed in here` };
		}),
	);
	return usability;
}

/** The command's full path on the PATH, or undefined. */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const names = process.platform === "win32" ? [`${name}.exe`, `${name}.cmd`, name] : [name];
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const each of names) {
			const path = join(dir, each);
			try {
				accessSync(path, constants.X_OK);
				return path;
			} catch {
				// Not here.
			}
		}
	}
	return undefined;
}

/** Looks at this machine: the command on the PATH, and whether it has a login. Runs `claude auth status` for Claude. */
export function defaultHarnessProbe(options: { agentDir: string; env?: NodeJS.ProcessEnv }): HarnessProbe {
	const env = options.env ?? process.env;
	return async (harness) => {
		if (harness === "claude-code") {
			const binary =
				findOnPath("claude", env) ??
				(await findClaudePlanExecutable({ agentDir: options.agentDir, env }).catch(() => undefined))?.executable
					.path;
			if (!binary) return { installed: false, signedIn: false };
			const status = await readClaudeAuthStatus(binary, { agentDir: options.agentDir, env }).catch(() => undefined);
			return { installed: true, signedIn: status ? isClaudeAccountLogin(status) : false };
		}
		if (!findOnPath("codex", env)) return { installed: false, signedIn: false };
		const home = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
		return { installed: true, signedIn: existsSync(join(home, "auth.json")) };
	};
}

const PROBE_TTL_MS = 10 * 60 * 1000;

/** A probe that asks again only after ten minutes, so a run of tasks does not start `claude` for each one. */
export function cachedProbe(probe: HarnessProbe, now: () => number = Date.now): HarnessProbe {
	const seen = new Map<OtherHarness, { at: number; state: Promise<HarnessState> }>();
	return (harness) => {
		const cached = seen.get(harness);
		if (cached && now() - cached.at < PROBE_TTL_MS) return cached.state;
		const state = probe(harness);
		seen.set(harness, { at: now(), state });
		return state;
	};
}
