/**
 * The installer for the canvas goldens (O01, O02, O03's top, O10): install.sh's own functions, run in sh after the
 * script's body (everything up to its last `main "$@"`), with one case's lines after them. Nothing is downloaded and
 * nothing leaves the machine; what a case needs from outside (the clock, the OS, a fetch) is a stand-in shell function
 * in the case. What it printed is played on a terminal of the design's width (terminal.ts) under the shell's own rows.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { playTerminal } from "./terminal.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");

function prelude(): string {
	const source = readFileSync(join(ROOT, "install.sh"), "utf8");
	const cut = source.lastIndexOf('\nmain "$@"');
	if (cut < 0) throw new Error('install.sh has no final main "$@"');
	return source.slice(0, cut);
}

export interface InstallerRun {
	status: number | null;
	out: string;
	err: string;
	home: string;
}

/** Runs `body` after install.sh's functions in a scratch HOME (zsh as the shell, so ~/.zshrc is the profile). */
export function runInstaller(body: string, env: Record<string, string> = {}): InstallerRun {
	const dir = mkdtempSync(join(tmpdir(), "rgi-"));
	try {
		const home = join(dir, "home");
		mkdirSync(home, { recursive: true });
		const file = join(dir, "case.sh");
		writeFileSync(file, `${prelude()}\n${body}\n`);
		const result = spawnSync("sh", [file], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: home,
				SHELL: "/bin/zsh",
				LANG: "en_US.UTF-8",
				TERM: "xterm-256color",
				RELAY_DOWNLOAD_BASE_URL: "file:///nowhere",
				RELAY_INSTALL_RETRY_DELAY: "0",
				RELAY_INSTALL_HOLD: "0",
				RELAY_MOTION: "full",
				DO_NOT_TRACK: "1",
				TMPDIR: dir,
				...env,
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 60_000,
		});
		return { status: result.status, out: result.stdout, err: result.stderr, home };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The shell's rows above the installer, as the design draws them: "Last login…", then the prompt and the command. */
export function shellRows(lastLogin: string, command = "curl -fsSL https://relayevals.com/install.sh | bash"): string {
	return `${lastLogin}\nrelayevals@Sathwiks-MacBook-Air ~ % ${command}\n`;
}

/** The screen: the shell's rows, then what the installer printed, played on a terminal `cols` wide. */
export function installerScreen(shell: string, out: string, cols: number, after = ""): string[] {
	return playTerminal(`${shell}${out}${after}`, cols);
}

/**
 * A finished install in a terminal, the design's sample data: relay 0.6.122 in 4.2s, sha256 9f2c…e1a0, signed, the
 * native build in ~/.relay/bin, PATH added to ~/.zshrc, this terminal ready too. `then` runs after it.
 */
export function finishedInstall(cols: number, then: string): string {
	return `
relay_ui_init
relay_live=1
relay_ui_colours
relay_screen_cols=${cols}
relay_method=binary
version=0.6.122
relay_count_version=0.6.122
relay_install_started_ds=0
relay_now_ds() { printf '42'; }
relay_digest=9f2c3b7d00000000000000000000000000000000000000000000000000c4e1a0
relay_signature_ok=1
relay_installed_bin="$HOME/.relay/bin/relay"
relay_on_current_path() { return 0; }
relay_live_start
for n in 1 2 3 4 5; do eval "relay_st_$n=done"; done
relay_path_head="PATH added to ~/.zshrc"
relay_path_paren="(1 line)"
relay_summary
${then}
`;
}
