/**
 * `relay init` (LOGIN_PLAN §2 F2 and F3, §7; REPO-04): connect a repository, then set it up.
 *
 * - F2, the repository: this directory, or a public GitHub repository cloned by its address into
 *   `~/.relay/agent/repos/<owner>/<name>` (D-64). `--repo` names the one to clone; without it, a terminal is asked
 *   which, and `--yes` takes this directory. Connecting opens the repository's queue, as `relay queue` and the panel do.
 * - F3, the setup: the same preparation `relay queue run` does on first use (`prepareBlueprint`), which detects how to
 *   install, test, lint and build the repository, tries each command once, and writes `.relay/blueprint.yaml`.
 *   `--blueprint` runs it; without it, a terminal is asked, with Enter for yes.
 *
 * `--yes` asks nothing, so a headless machine can run `relay init --repo owner/name --blueprint --yes` (LOGIN_PLAN §7):
 * it does what the flags say and no more. It does not commit the blueprint, which a terminal is offered once.
 */

import { sep } from "node:path";
import { parseArgs } from "node:util";
import {
	BLUEPRINT_PATH,
	defaultBaseBranch,
	gateCommands,
	QueueStore,
	queueDirFor,
	type RepoIdentity,
	resolveRepoIdentity,
	type SetupAdvisor,
} from "@relay/supervisor";
import { APP_NAME, getAgentDir } from "../config.js";
import { offerBlueprintCommit } from "../core/queue/blueprint-commit.js";
import { announceRepository, prepareBlueprint } from "../core/queue/control.js";
import { createSetupAdvisor } from "../core/queue/setup-advisor.js";
import { cachedPlan } from "../core/relay-account/plan.js";
import { type AgentSessionServices, createAgentSessionServices } from "../core/sdk.js";
import { type Ask, askAtTerminal } from "./first-task-screen.js";
import { noGatesMessage, supervisorHome } from "./queue-command.js";
import { chooseRepository, cloneFromGitHub, reposHome, repositoryAt } from "./repository-step.js";
import { askInTerminal } from "./terminal-question.js";

export const INIT_USAGE = `Usage: ${APP_NAME} init [--repo <owner/name | https://github.com/owner/name>] [--blueprint] [--yes]`;

export interface InitCommandIO {
	out(line: string): void;
	err(line: string): void;
	/** A question answered with text. Undefined when nobody can answer, such as a terminal that is not interactive. */
	ask?: Ask;
	/** A yes-or-no question; undefined when nobody can answer. */
	confirm?(question: string): Promise<boolean | undefined>;
}

export interface InitCommandOptions {
	cwd?: string;
	/** Where the queues live: the agent directory's `supervisor` folder otherwise. */
	home?: string;
	/** Where clones go: the agent directory's `repos` folder otherwise. */
	reposDir?: string;
	io?: InitCommandIO;
	/** Setup's model pass (REPO-05); tests pass their own, so none asks a real model. */
	advisor?: (log: (line: string) => void, signal: AbortSignal) => SetupAdvisor;
	signal?: AbortSignal;
}

/** Runs `relay init`. Returns the process exit code. */
export async function runInitCommand(args: string[], options: InitCommandOptions = {}): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		strict: true,
		allowPositionals: true,
		options: {
			repo: { type: "string" },
			blueprint: { type: "boolean" },
			yes: { type: "boolean", short: "y" },
		},
	});
	if (positionals.length > 0) {
		throw new Error(INIT_USAGE);
	}
	const io = options.io ?? terminalIO();
	// --yes asks nothing, even at a terminal.
	const ask = values.yes === true ? undefined : io.ask;
	const confirm = values.yes === true ? undefined : io.confirm;
	const cwd = options.cwd ?? process.cwd();
	const reposDir = options.reposDir ?? reposHome();
	const home = options.home ?? supervisorHome();
	// The first Ctrl+C stops the clone or the command setup is trying, and leaves nothing half done behind it.
	const controller = new AbortController();
	const stop = () => controller.abort();
	const signal = options.signal ?? controller.signal;
	if (!options.signal) process.once("SIGINT", stop);
	try {
		// F2: the repository.
		let path: string | undefined;
		if (values.repo !== undefined) {
			try {
				path = (await cloneFromGitHub(values.repo, { reposDir, print: io.out, signal })).path;
			} catch (error) {
				io.err(error instanceof Error ? error.message : String(error));
				return 1;
			}
		} else if (ask) {
			path = await chooseRepository({ cwd, reposDir, ask, print: io.out, signal });
			if (path === undefined) {
				io.out(`Nothing connected. \`${APP_NAME} init\` asks again.`);
				return 0;
			}
		} else {
			const here = await repositoryAt(cwd);
			if (!here) {
				io.err(
					`${cwd} is not inside a git repository. Give --repo owner/name to clone one from GitHub, or run \`${APP_NAME} init\` inside a repository.`,
				);
				return 1;
			}
			path = here.path;
		}
		const { identity, queueDir, baseBranch } = await connect(home, path);
		const workingTree = await announceRepository({ identity, queueDir, baseBranch, log: io.out });

		// F3: the setup.
		let setUp = values.blueprint === true;
		if (!setUp && ask) {
			const answer = await ask(
				`Set it up now? Relay works out how to install, test, lint and build it, and tries each command once on ${baseBranch}. [Y/n] `,
			);
			setUp = answer !== undefined && !/^n/iu.test(answer.trim());
		}
		if (!setUp) {
			io.out(
				`Not set up yet: \`${APP_NAME} init --blueprint\` sets it up, and so does the first \`${APP_NAME} queue run\`.`,
			);
			io.out(nextStep(path, cwd));
			return 0;
		}
		const advisor = (options.advisor ?? defaultAdvisor(identity))(io.out, signal);
		const prepared = await prepareBlueprint({
			identity,
			queueDir,
			baseBranch,
			signal,
			log: io.out,
			workingTree,
			advisor,
		});
		if (gateCommands(prepared.blueprint).length === 0) {
			io.err(noGatesMessage(prepared));
			return 1;
		}
		if (prepared.written) {
			// REPO-07: the one offer to commit a blueprint setup wrote, made only to someone who can answer it.
			if (confirm) {
				await offerBlueprintCommit({ repoPath: identity.path, queueDir, ask: confirm, log: io.out });
			} else {
				io.out(
					`${BLUEPRINT_PATH} is not committed; \`${APP_NAME} blueprint commit\` commits it whenever you like.`,
				);
			}
		}
		io.out(nextStep(path, cwd));
		return 0;
	} finally {
		if (!options.signal) process.off("SIGINT", stop);
	}
}

/** The terminal: lines to stdout and stderr, and questions only when someone is there to answer. */
function terminalIO(): InitCommandIO {
	const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
	return {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
		...(interactive ? { ask: askAtTerminal(), confirm: (question: string) => askInTerminal(question) } : {}),
	};
}

/** Opens the repository's queue, creating it when new, as `relay queue` and the panel's Add a repository do. */
async function connect(
	home: string,
	path: string,
): Promise<{ identity: RepoIdentity; queueDir: string; baseBranch: string }> {
	const identity = await resolveRepoIdentity(path);
	const queueDir = queueDirFor(home, identity);
	const baseBranch = await defaultBaseBranch(identity.path);
	await QueueStore.init(queueDir, { repo: identity, baseBranch });
	return { identity, queueDir, baseBranch };
}

/**
 * Setup's model pass (REPO-05), as a queue run makes it: the person's own model, only asked for what the repository's
 * files leave out, and skipped with a line when no model is signed in. The plan is the one cached on this machine, as
 * the panel's Add a repository reads it, so connecting a repository does not wait on Relay (D-63).
 */
function defaultAdvisor(identity: RepoIdentity): (log: (line: string) => void, signal: AbortSignal) => SetupAdvisor {
	let made: AgentSessionServices | undefined;
	const services = async (): Promise<AgentSessionServices> => {
		made ??= await createAgentSessionServices({ cwd: identity.path, agentDir: getAgentDir() });
		return made;
	};
	return (log, signal) =>
		createSetupAdvisor({
			services,
			router: cachedPlan().plan.limits.router,
			agentDir: getAgentDir(),
			log,
			signal,
		});
}

/** What to run next, and where, when the repository is not where the command was run. */
function nextStep(path: string, cwd: string): string {
	const inside = cwd === path || cwd.startsWith(`${path}${sep}`);
	const where = inside ? "" : `cd ${path}, then `;
	return `Next: ${where}\`${APP_NAME} queue run\` suggests a first task and runs it, or \`${APP_NAME} queue add "..."\` adds your own.`;
}
