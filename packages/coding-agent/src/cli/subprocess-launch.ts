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

export function createCliSubprocessLaunchSpec(
	args: readonly string[],
	executable = process.execPath,
	execArgs: readonly string[] = process.execArgv,
	entrypoint = process.argv[1],
): CliSubprocessLaunchSpec {
	if (isBunBinary) {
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
