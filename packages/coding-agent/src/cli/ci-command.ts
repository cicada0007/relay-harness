import chalk from "chalk";
import { APP_NAME } from "../config.js";
import { repositoryRootFrom, runCiAuth, writeStepOutputs } from "../core/ci/ci-auth.js";
import { relayServerOrigin } from "../core/relay-account/constants.js";

/**
 * `relay ci` — the commands a CI job runs, in the binary the front door
 * installs.
 *
 * THEY MOVED HERE BECAUSE THE INSTRUCTIONS WERE UNRUNNABLE. The team console
 * told customers to run `relayevals ci auth`, and the site stopped offering an
 * install for that binary when the gate was retired as a product. Every one of
 * those strings was a command the reader had no way to obtain.
 *
 * HEADLESS BY CONSTRUCTION. Nothing here prompts, opens a browser, or reads a
 * terminal: a CI command that waits for a human is a hung job. Failures are an
 * exit code and one sentence on stderr.
 */

interface ParsedOptions {
	readonly values: ReadonlyMap<string, string>;
	readonly error?: string;
}

/** `--flag value` only. CI arguments come from YAML, so no clustering, no `=`. */
function parseOptions(args: readonly string[], allowed: ReadonlySet<string>): ParsedOptions {
	const values = new Map<string, string>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (!arg.startsWith("--")) {
			return { values, error: `Unexpected argument: ${arg}` };
		}
		const [flag, inlineValue] = arg.includes("=")
			? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
			: [arg, undefined];
		if (!allowed.has(flag)) {
			return { values, error: `Unknown option: ${flag}` };
		}
		if (inlineValue !== undefined) {
			values.set(flag, inlineValue);
			continue;
		}
		const next = args[index + 1];
		if (next === undefined || next.startsWith("--")) {
			return { values, error: `${flag} needs a value.` };
		}
		values.set(flag, next);
		index += 1;
	}
	return { values };
}

function fail(message: string, hint?: string): number {
	console.error(chalk.red(`Error: ${message}`));
	if (hint) console.error(chalk.dim(hint));
	return 1;
}

/**
 * Run `relay ci auth`. Returns the process exit code.
 *
 * The exit codes are the gate's, unchanged, because a workflow may branch on
 * them: 30 means this job cannot request an OIDC token at all, 31 means the
 * server refused or could not be reached, 32 means a local precondition failed
 * and nothing was sent.
 */
export async function runCiAuthCommand(args: readonly string[]): Promise<number> {
	const parsed = parseOptions(args, new Set(["--server", "--out"]));
	if (parsed.error !== undefined) {
		return fail(parsed.error, `Usage: ${APP_NAME} ci auth [--server <url>] [--out <dir>]`);
	}

	const server = (parsed.values.get("--server") ?? relayServerOrigin()).replace(/\/+$/u, "");
	const outputDirectory = parsed.values.get("--out");
	const repositoryRoot = repositoryRootFrom(process.cwd());

	const result = await runCiAuth({
		server,
		...(repositoryRoot === undefined ? {} : { repositoryRoot }),
		...(outputDirectory === undefined ? {} : { outputDirectory }),
	});

	if (result.kind !== "authenticated") {
		console.error(chalk.red(`Error: ${result.detail}`));
		return result.exitCode;
	}

	/* PATHS, NEVER THE KEY. A private key echoed into a workflow log is a
      private key in a log, and Actions logs are readable by anyone who can
      read the repository. */
	console.log("");
	console.log(`  Credential:   ${result.credentialId}`);
	console.log(`  Expires in:   ${Math.round(result.expiresIn / 60)} minutes`);
	console.log(`  Producer key: ${result.privateKeyPath}`);
	console.log(`  Attestation:  ${result.attestationPath}`);
	console.log("");
	if (writeStepOutputs({ outcome: result })) {
		console.log("  Step outputs written for the next step to consume.");
	} else {
		console.log("  Next: hand these to the gate with --producer-key and --authority-public-key.");
	}
	console.log("");
	return 0;
}
