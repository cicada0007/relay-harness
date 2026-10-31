/**
 * Global, environment-scoped startup notices (app update, extension updates, tmux setup).
 *
 * These are not tied to any single conversation, so they are surfaced on the agents
 * view rather than appended to a session's chat stream. The checks and styled
 * formatters live here so both the agents view and the interactive fallback render
 * identical wording.
 */

import { spawn } from "node:child_process";
import { missingTmuxOptions, TMUX_REQUIRED_OPTIONS, type TmuxOptionReader } from "@relay/tui";
import { DefaultPackageManager } from "../../core/package-manager.js";
import { readTerminalState, terminalStatePath, updateTerminalState } from "../../core/screen/terminal-state.js";
import type { SettingsManager } from "../../core/settings-manager.js";
import { checkForNewPiVersion } from "../../utils/version-check.js";
import {
	checkWithdrawnVersion,
	type WithdrawnCheck,
	type WithdrawnEntry,
	withdrawnNoticeText,
} from "../../utils/withdrawn-versions.js";
import { theme } from "../interactive/theme/theme.js";

export interface StartupNotices {
	/** Newer Relay version available, if any. */
	newVersion?: string;
	/** Display names of extensions with available updates. */
	packageUpdates: string[];
	/** tmux keyboard setup warning, if the current tmux config is suboptimal. */
	tmuxWarning?: string;
	/** This version is on the switch-off list (D-80), or the list could not be trusted. Off unless switched on. */
	withdrawn?: WithdrawnCheck;
}

export interface StartupNoticeCheckOptions {
	version: string;
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
}

/** Run every startup check in parallel and collect the results. */
export async function gatherStartupNotices(options: StartupNoticeCheckOptions): Promise<StartupNotices> {
	const [newVersion, packageUpdates, tmuxWarning, withdrawn] = await Promise.all([
		checkForNewPiVersion(options.version),
		checkForPackageUpdates(options),
		checkTmuxKeyboardSetup(),
		checkWithdrawnVersion(options.version).catch((): WithdrawnCheck => ({})),
	]);
	return {
		newVersion,
		packageUpdates,
		tmuxWarning,
		...(withdrawn.entry || withdrawn.warning ? { withdrawn } : {}),
	};
}

export async function checkForPackageUpdates(options: {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
}): Promise<string[]> {
	if (process.env.RELAY_OFFLINE ?? process.env.PI_OFFLINE) {
		return [];
	}

	try {
		const packageManager = new DefaultPackageManager({
			cwd: options.cwd,
			agentDir: options.agentDir,
			settingsManager: options.settingsManager,
		});
		const updates = await packageManager.checkForAvailableUpdates();
		return updates.map((update) => update.displayName);
	} catch {
		return [];
	}
}

/**
 * The tmux hint (M07 §04), printed once, ever: inside tmux, Relay needs
 * `allow-passthrough` (notifications and OSC 52 reach the terminal),
 * `extended-keys` (shift+enter and other modified keys) and `focus-events`
 * (focus reports). When any is off, the hint names the lines to add. tmux
 * that will not answer gets no hint. The extended-keys-format check stays,
 * since xterm-format keys are misread.
 */
export async function checkTmuxKeyboardSetup(
	options: { env?: NodeJS.ProcessEnv; read?: TmuxOptionReader; statePath?: string } = {},
): Promise<string | undefined> {
	const env = options.env ?? process.env;
	if (!env.TMUX) return undefined;
	const statePath = options.statePath ?? terminalStatePath();
	if (readTerminalState(statePath).tmuxHintShown) return undefined;
	const read = options.read ?? runTmuxShow;

	const answers = await Promise.all(TMUX_REQUIRED_OPTIONS.map((option) => read(option.name)));
	// If we couldn't query tmux (timeout, sandbox, etc.), don't warn
	if (answers.every((answer) => answer === undefined)) return undefined;

	let hint: string | undefined;
	const missing = await missingTmuxOptions(
		async (name) => answers[TMUX_REQUIRED_OPTIONS.findIndex((o) => o.name === name)],
	);
	if (missing.length > 0) {
		hint = `tmux needs ${missing.join(", ")}. Add to ~/.tmux.conf and restart tmux: ${missing.map((name) => `set -g ${name} on`).join(" · ")}`;
	} else if ((await read("extended-keys-format")) === "xterm") {
		hint =
			"tmux extended-keys-format is xterm. Modified keys may be misread. Add `set -g extended-keys-format csi-u` to ~/.tmux.conf and restart tmux.";
	}
	if (hint) updateTerminalState({ tmuxHintShown: true }, statePath);
	return hint;
}

function runTmuxShow(option: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		const proc = spawn("tmux", ["show", "-gv", option], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		let stdout = "";
		const timer = setTimeout(() => {
			proc.kill();
			resolve(undefined);
		}, 2000);

		proc.stdout?.on("data", (data) => {
			stdout += data.toString();
		});
		proc.on("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		proc.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? stdout.trim() : undefined);
		});
	});
}

/**
 * The update hint: one quiet line (H13, "upgrade hints appear once, quietly, as one line"). Amended 1 Nov 2026 (design
 * spec H13): no bold, no accent, and shown once per version (`shouldShowUpdateHint`), never at every start.
 */
export function formatUpdateAvailableNotice(newVersion: string): string {
	return theme.fg("muted", `Update available: v${newVersion}. Run /update`);
}

/** True the first time a version's update hint is asked for on this machine; it is then remembered (H13). */
export function shouldShowUpdateHint(newVersion: string, statePath = terminalStatePath()): boolean {
	if (readTerminalState(statePath).updateHintVersion === newVersion) return false;
	updateTerminalState({ updateHintVersion: newVersion }, statePath);
	return true;
}

/** A withdrawn version's one sentence and the update it offers (D-80). */
export function formatWithdrawnNotice(version: string, entry: WithdrawnEntry): string {
	return theme.bold(theme.fg("warning", withdrawnNoticeText(version, entry, "/update")));
}

/** The switch-off list was there and could not be trusted, so it was ignored (D-80). */
export function formatWithdrawnListWarning(warning: string): string {
	return theme.fg("warning", warning);
}

export function formatPackageUpdateNotice(packages: string[]): string {
	const packageList = packages.join(", ");
	return (
		`${theme.bold(theme.fg("warning", "Package updates available:"))} ` +
		`${theme.fg("muted", `${packageList}. Run `)}${theme.fg("accent", "/update --extensions")}`
	);
}

export function formatTmuxWarningNotice(message: string): string {
	return theme.fg("warning", `⚠ ${message}`);
}
