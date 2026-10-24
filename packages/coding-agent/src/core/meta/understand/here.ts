/**
 * CHECKS THAT NEED WHAT ONLY THIS MACHINE GIVES (D-100): a test that needs the person's environment, the blueprint's
 * secrets or its services usually fails in a clean machine, which never gets any of them. Such a check, once it failed
 * there, is tried once more where the queue runs it: in a clean checkout of the commit on this machine, after the
 * setup, with the values `relay env` keeps for the repository and the blueprint's services started with Docker for the
 * test commands (REPO-08). That is the queue's own check machine, given the person's environment as D-103 gives it to
 * the verifier's (`withCommandEnv`), so a check kept this way passes in every attempt's checks as it passed here.
 *
 * NO SECRET IS KEPT. A clean machine still never gets a value; here, the values reach only the commands. What a check
 * printed is kept only with every value of the person's environment and of the blueprint's secrets taken out, and a
 * line naming one cut after the name, and the record names the variables, never their values.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
	type CheckResult,
	type CheckRunner,
	type DockerRunner,
	LocalCheckRunner,
	redactSecrets,
	serviceNames,
} from "@relay/supervisor";
import { APP_NAME } from "../../../config.js";
import { withCommandEnv } from "../check-env.js";
import { checkTask } from "../verify/machine.js";
import { CHECK_TIMEOUT_MS, type MachineRun } from "./machines.js";
import type { Recipe } from "./recipe.js";

/** A check's run on this machine, or why it could not run here. */
export interface HereRun extends MachineRun {
	/** Why it did not run here, when it did not: the setup or the services failed on this machine. */
	notRun?: string;
}

/** Where a check that needs what only this machine gives is tried once more. The queue's check machine in use. */
export interface HereChecks {
	/** The names of the person's variables the checks here get (`relay env`), never their values. */
	readonly envNames: string[];
	/** What this machine gives `command` that a clean machine never gets, in plain words, or undefined when nothing. */
	gives(recipe: Recipe, command: string): string | undefined;
	/**
	 * Runs each check once in a clean checkout of `commit` here, after the setup. What each printed comes back with every
	 * value of the person's environment and of the blueprint's secrets taken out.
	 */
	run(input: { commit: string; recipe: Recipe; checks: string[]; signal?: AbortSignal }): Promise<HereRun[]>;
}

export interface QueueChecksHereOptions {
	/** The main checkout. */
	repo: string;
	/** The queue's folder: the clean checkout goes in its `worktrees/`, as the queue's own checks do. */
	queueDir: string;
	/** The person's environment for the repository's checks, as the queue gives its own (`relay env`). */
	env: Record<string, string>;
	/** Where the blueprint's secrets get their values: this process's environment, as the queue's checks inherit it. */
	processEnv?: NodeJS.ProcessEnv;
	/** The check machine. A clean checkout beside the queue's worktrees unless given. */
	runner?: CheckRunner;
	/** Starts and stops the services for that clean checkout. Tests replace it, so no test runs Docker. */
	docker?: DockerRunner;
	log?: (line: string) => void;
}

/** A value shorter than this is not taken out of what a check printed: it would take out ordinary words with it. */
const MIN_VALUE_CHARS = 6;

/** The queue's check machine on this machine, with the person's environment and the blueprint's services. */
export function queueChecksHere(options: QueueChecksHereOptions): HereChecks {
	const envNames = Object.keys(options.env).sort();
	const processEnv = options.processEnv ?? process.env;
	const machine = withCommandEnv(
		options.runner ??
			new LocalCheckRunner({
				repo: options.repo,
				worktreesDir: join(options.queueDir, "worktrees"),
				...(options.docker ? { docker: options.docker } : {}),
				...(options.log ? { log: options.log } : {}),
			}),
		options.env,
	);
	const secretsHere = (recipe: Recipe) =>
		recipe.secrets.filter((name) => Boolean(options.env[name] ?? processEnv[name]));
	const redact = (text: string, recipe: Recipe): string => {
		const values = [...Object.values(options.env), ...recipe.secrets.map((name) => processEnv[name] ?? "")].filter(
			(value) => value.length >= MIN_VALUE_CHARS,
		);
		let out = text;
		// The longest first, so a value inside another is not left half there.
		for (const value of [...new Set(values)].sort((left, right) => right.length - left.length)) {
			out = out.split(value).join("[redacted]");
		}
		return redactSecrets(out, [...envNames, ...recipe.secrets]);
	};
	return {
		envNames,
		gives(recipe, command) {
			const given: string[] = [];
			if (envNames.length > 0)
				given.push(`your environment variables from ${APP_NAME} env (${envNames.join(", ")})`);
			const secrets = secretsHere(recipe).filter((name) => !envNames.includes(name));
			if (secrets.length > 0) given.push(`the blueprint's secrets (${secrets.join(", ")})`);
			const services = recipe.services ?? [];
			if (services.length > 0 && (recipe.tests === undefined || recipe.tests.includes(command))) {
				given.push(`the blueprint's services (${serviceNames(services)}), started with Docker`);
			}
			return given.length > 0 ? listOf(given) : undefined;
		},
		async run({ commit, recipe, checks, signal }) {
			const runs: HereRun[] = [];
			let rest = [...checks];
			// The check machine stops at the first check that fails, so the ones after it get a clean checkout of their own.
			while (rest.length > 0) {
				let result: CheckResult;
				try {
					result = await machine.check({
						task: checkTask("understand", `here-${randomBytes(3).toString("hex")}`),
						attempt: 1,
						head: commit,
						base: commit,
						commands: {
							initialize: [...recipe.setup],
							maintenance: [],
							gates: rest,
							...(recipe.workingDirectory ? { workingDirectory: recipe.workingDirectory } : {}),
							...(recipe.services && recipe.services.length > 0 ? { services: recipe.services } : {}),
							...(recipe.tests ? { tests: recipe.tests } : {}),
						},
						timeoutMs: CHECK_TIMEOUT_MS,
						...(signal ? { signal } : {}),
					});
				} catch (error) {
					signal?.throwIfAborted();
					const why = `this machine could not run it: ${error instanceof Error ? error.message : String(error)}`;
					return [...runs, ...rest.map((command) => notRun(command, redact(why, recipe)))];
				}
				if (result.failedStage) {
					const last = result.report.runs.at(-1);
					const why =
						result.failedStage === "services"
							? `the services did not come up on this machine${result.servicesFailure ? ` (${result.servicesFailure})` : ""}`
							: `its setup failed on this machine${last ? ` at \`${last.command}\`` : ""}`;
					return [...runs, ...rest.map((command) => notRun(command, redact(why, recipe)))];
				}
				const ran = result.report.runs.filter((run) => rest.includes(run.command));
				if (ran.length === 0) {
					return [...runs, ...rest.map((command) => notRun(command, "the check machine did not run it"))];
				}
				for (const run of ran) {
					runs.push({
						command: run.command,
						exitCode: run.exitCode,
						timedOut: run.timedOut,
						durationMs: run.durationMs,
						output: redact(run.output, recipe),
					});
				}
				const done = new Set(ran.map((run) => run.command));
				rest = rest.filter((command) => !done.has(command));
			}
			return runs;
		},
	};
}

function notRun(command: string, why: string): HereRun {
	return { command, exitCode: null, timedOut: false, durationMs: 0, output: "", notRun: why };
}

function listOf(items: readonly string[]): string {
	return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}
