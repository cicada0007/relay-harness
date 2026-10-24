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
 *
 * Amended 25 Oct 2026 (round 3):
 * - **Declared harnesses.** Any command-line harness the person declared (`arms/declared.ts`, `cli:<name>`) is one more
 *   harness here, under the same rule: it may be used once it has won on Relay's exam (imported benchmark results that
 *   name it) or the person allowed it (`relay router allow aider`); installed is its command on the PATH, and signed in
 *   is what its declaration's own check says (installed is enough without one).
 * - **Harness watch** (`harness-watch.ts`, D-93's amendment). While it is on, the probe also reads each harness's
 *   version, and a version that came after the first one found here is held until Relay's exam evidence includes it,
 *   unless the person allowed the harness.
 */

import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { findClaudePlanExecutable, isClaudeAccountLogin, readClaudeAuthStatus } from "../../claude-plan/auth.js";
import { commandVersion, type DeclaredHarness, probeDeclaredHarness } from "../arms/declared.js";
import { compareHarnesses, harnessCommandName, harnessLabel, isDeclaredHarnessId } from "../harness-ids.js";
import type { ArmOutcome, DeclaredHarnessId, HarnessId } from "../types.js";
import type { VersionGate } from "./harness-watch.js";
import { armProvenIn, HARNESS_IDS, machineRouterDir, runKey, writeJsonFile } from "./store.js";
import { harnessName } from "./table.js";

/** Every harness but Relay, which is always there: Claude Code, Codex, and since round 3 any the person declared. */
export type OtherHarness = Exclude<HarnessId, "relay">;

/** Relay's own harnesses but Relay: Claude Code and Codex. */
export const OTHER_HARNESSES = HARNESS_IDS.filter(
	(id): id is Exclude<OtherHarness, DeclaredHarnessId> => id !== "relay",
);

export interface HarnessState {
	installed: boolean;
	signedIn: boolean;
	/** Added 25 Oct 2026 (round 3). Its version, read only while harness watch is on, when it says one. */
	version?: string;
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
		return new Set(
			allowed.filter(
				(id): id is OtherHarness => (OTHER_HARNESSES as readonly unknown[]).includes(id) || isDeclaredHarnessId(id),
			),
		);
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
		allowed: [...now].sort(compareHarnesses),
	});
	return now;
}

/**
 * Harnesses whose arm was proven and picked on at least `minSamples` imported benchmark tasks: proven by the verifier's
 * rule where a line says it, else verified (round 3).
 */
export function examWinners(shared: readonly ArmOutcome[], minSamples: number): Set<OtherHarness> {
	const wins = new Map<OtherHarness, Set<string>>();
	for (const outcome of shared) {
		if (outcome.arm.harness === "relay" || !armProvenIn(outcome) || !outcome.picked) continue;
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
	/** Added 25 Oct 2026 (round 3). The harnesses the person declared, by id: each is one more harness here. */
	declared?: readonly DeclaredHarnessId[];
	/** Added 25 Oct 2026 (round 3). Harness watch, while it is on: a new version waits for Relay's exam. */
	versions?: VersionGate;
}): Promise<Record<HarnessId, Usability>> {
	const usability: Record<HarnessId, Usability> = {
		relay: { usable: true, why: "Relay is always here" },
		"claude-code": { usable: false, why: "" },
		codex: { usable: false, why: "" },
	};
	const others: OtherHarness[] = [...OTHER_HARNESSES, ...(input.declared ?? [])];
	await Promise.all(
		others.map(async (harness) => {
			const name = harnessName(harness);
			if (!input.proven.has(harness) && !input.allowed.has(harness)) {
				usability[harness] = {
					usable: false,
					why: `${name} has not won on Relay's exam and you have not allowed it (${input.allowCommand} ${harnessCommandName(harness)})`,
				};
				return;
			}
			const state = await input.probe(harness).catch((): HarnessState => ({ installed: false, signedIn: false }));
			const held =
				state.installed && state.signedIn
					? input.versions?.check(harness, state.version, input.allowed.has(harness))
					: undefined;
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
					: held
						? { usable: false, why: held }
						: { usable: true, why: `${name} is installed and signed in here` };
		}),
	);
	return usability;
}

/** A harness's usability, or why it cannot be used when the list does not name it (a harness not declared here). */
export function usabilityOf(usability: Readonly<Record<HarnessId, Usability>>, harness: HarnessId): Usability {
	return (
		(usability as Partial<Record<HarnessId, Usability>>)[harness] ?? {
			usable: false,
			why: `${harnessLabel(harness)} is not declared on this machine`,
		}
	);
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

/**
 * Looks at this machine: the command on the PATH, and whether it has a login. Runs `claude auth status` for Claude, and
 * a declared harness's own check (round 3). With `versions` (harness watch on), also each one's `--version`.
 */
export function defaultHarnessProbe(options: {
	agentDir: string;
	env?: NodeJS.ProcessEnv;
	/** Added 25 Oct 2026 (round 3). The harnesses the person declared. */
	harnesses?: readonly DeclaredHarness[];
	/** Added 25 Oct 2026 (round 3). Read each harness's version too, for harness watch. */
	versions?: boolean;
}): HarnessProbe {
	const env = options.env ?? process.env;
	const cwd = env.HOME?.trim() || homedir();
	const versionOf = async (binary: string) =>
		options.versions ? await commandVersion(binary, ["--version"], env, cwd).catch(() => undefined) : undefined;
	return async (harness) => {
		if (isDeclaredHarnessId(harness)) {
			const declared = options.harnesses?.find((each) => each.id === harness);
			if (!declared) return { installed: false, signedIn: false };
			return probeDeclaredHarness(declared, env, { version: options.versions === true });
		}
		if (harness === "claude-code") {
			const binary =
				findOnPath("claude", env) ??
				(await findClaudePlanExecutable({ agentDir: options.agentDir, env }).catch(() => undefined))?.executable
					.path;
			if (!binary) return { installed: false, signedIn: false };
			const [status, version] = await Promise.all([
				readClaudeAuthStatus(binary, { agentDir: options.agentDir, env }).catch(() => undefined),
				versionOf(binary),
			]);
			return {
				installed: true,
				signedIn: status ? isClaudeAccountLogin(status) : false,
				...(version ? { version } : {}),
			};
		}
		const binary = findOnPath("codex", env);
		if (!binary) return { installed: false, signedIn: false };
		const home = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".codex");
		const version = await versionOf(binary);
		return { installed: true, signedIn: existsSync(join(home, "auth.json")), ...(version ? { version } : {}) };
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
