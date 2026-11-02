import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getBinaryInstall, isBunBinary } from "../config.js";

export interface CliSubprocessLaunchSpec {
	command: string;
	args: string[];
}

export function createCliSubprocessEnv(
	source: NodeJS.ProcessEnv = process.env,
	entrypoint = process.argv[1],
	execArgs: readonly string[] = process.execArgv,
): NodeJS.ProcessEnv {
	const environment = { ...source };
	if (environment.TSX_TSCONFIG_PATH !== undefined || !entrypoint || !execArgs.some((arg) => arg.includes("tsx"))) {
		return environment;
	}
	let directory = dirname(resolve(entrypoint));
	while (true) {
		const tsconfigPath = join(directory, "tsconfig.json");
		if (existsSync(tsconfigPath) && existsSync(join(directory, "node_modules", "tsx", "package.json"))) {
			environment.TSX_TSCONFIG_PATH = tsconfigPath;
			return environment;
		}
		const parent = dirname(directory);
		if (parent === directory) {
			return environment;
		}
		directory = parent;
	}
}

function quoteCommandArgument(value: string): string {
	return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function formatCurrentCliCommand(args: readonly string[], environment: NodeJS.ProcessEnv = process.env): string {
	const launcherPath = environment.RELAY_LAUNCHER_PATH;
	if (launcherPath) {
		return [launcherPath, ...args].map(quoteCommandArgument).join(" ");
	}
	const launch = createCliSubprocessLaunchSpec(args);
	return [launch.command, ...launch.args].map(quoteCommandArgument).join(" ");
}

/**
 * HOW RELAY STARTS ITSELF AS A CHILD: the one place that builds the command, for every child Relay launches of
 * itself (the queue's run, the background service and its workers, the remote agent, workflow fires, the panel's
 * jobs, `/update` and its relaunch).
 *
 * Under Node the child is `node [execArgv] <entry script> <args>`. A native build (bun --compile) is different: its
 * `process.argv[1]` is the bundle's virtual path (`/$bunfs/root/relay`), not a script to run. Passed on, the child
 * reads it as its own first argument, so `relay /$bunfs/root/relay queue run --attached-to <pid>` is not the `queue`
 * command at all and fails with "Unknown option: --attached-to" (0.6.126, 3 Nov 2026: Y on the task card started
 * nothing). A native build is started with its arguments alone.
 *
 * `compiled` is whether this process is a native build; tests set it to check the native command from source.
 */
export function createCliSubprocessLaunchSpec(
	args: readonly string[],
	executable = process.execPath,
	execArgs: readonly string[] = process.execArgv,
	entrypoint = process.argv[1],
	compiled = isBunBinary,
): CliSubprocessLaunchSpec {
	if (compiled) {
		// The native build install.sh put in ~/.relay starts through ~/.relay/bin/relay, the link `relay update` moves to
		// the version it installs, so what an update restarts is the new version, not the one still running (I2).
		const command = executable === process.execPath ? (getBinaryInstall()?.link ?? executable) : executable;
		return { command, args: [...args] };
	}
	if (!entrypoint) {
		throw new Error("Cannot determine current CLI entrypoint for subprocess launch");
	}
	const resolvedEntrypoint = isAbsolute(entrypoint) ? entrypoint : resolve(entrypoint);
	return { command: executable, args: [...execArgs, resolvedEntrypoint, ...args] };
}
