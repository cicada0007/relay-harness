/**
 * YOUR RULES, NOTIFICATIONS AND THE ONE TELEMETRY NOTICE (O08; 30 Oct 2026).
 *
 * After the repo, first run shows the safe defaults it will work by, and writes them to the repository's
 * `.relay/config.toml` (one name for the file, SPEC §4b item 7), which a team commits to share:
 *
 *     Allowed   edit code and tests · run the proof commands
 *     Never     push to main · read ~ or .env · add packages · reach the internet
 *     Budget    a task may use up to 25% of a 5-hour window, then it pauses
 *               keep 20% of each weekly limit for your own work
 *     Tell me   ✓ this terminal (bell)   ✓ desktop
 *     Look      theme auto · motion full · inline
 *
 * The budget is in plan % (decision 4): 25% of the 5-hour window a task, a 20% weekly reserve, no dollars. A file
 * already there is kept as it is; first run never overwrites what a team wrote.
 *
 * Then the anonymous counts' one notice (decision 6: telemetry stays opt-out, and nothing is sent before this notice),
 * with the choice to turn them off there and then. "Share" is the default; "Don't share" turns telemetry off for this
 * machine, in the person's settings, not in the repository.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_NEVER_RULES } from "../../core/meta/arms/questions.js";
import { PLAN_TASK_SHARE_PCT, PLAN_WEEK_RESERVE_PCT } from "../../core/plan-usage/budget.js";
import { planTaskRuleWords, weeklyReserveWords } from "../../core/plan-usage/words.js";
import { readProofCommands } from "./onboarding-repo.js";
import type { MotionMode } from "./onboarding-stepper.js";

export const RELAY_CONFIG_FILE = join(".relay", "config.toml");

export const RULES_ALLOWED = ["edit code and tests", "run the proof commands"] as const;
export const RULES_NEVER = DEFAULT_NEVER_RULES;

/** Decision 4: plan % per task and a weekly reserve, for Claude and Codex subscriptions: the plan meter's (D-107). */
export const TASK_FIVE_HOUR_PCT = PLAN_TASK_SHARE_PCT;
export const WEEKLY_RESERVE_PCT = PLAN_WEEK_RESERVE_PCT;

export interface FirstRunPrefs {
	bell: boolean;
	desktop: boolean;
	motion: MotionMode;
}

export const DEFAULT_PREFS: FirstRunPrefs = { bell: true, desktop: true, motion: "full" };

/** The next motion mode, for the key that cycles it. */
export function nextMotion(motion: MotionMode): MotionMode {
	return motion === "full" ? "reduced" : motion === "reduced" ? "off" : "full";
}

function tomlString(value: string): string {
	return JSON.stringify(value);
}

function tomlList(values: readonly string[]): string {
	return `[${values.map(tomlString).join(", ")}]`;
}

/** The file first run writes. */
export function renderRelayConfig(input: {
	repoName: string;
	proof: readonly string[];
	knownFailures: readonly string[];
	prefs: FirstRunPrefs;
}): string {
	return [
		`# Relay's rules for ${input.repoName}. Commit this file to share them with your team.`,
		"# Change any line here, or with: relay config",
		"",
		"[rules]",
		`allowed = ${tomlList(RULES_ALLOWED)}`,
		`never = ${tomlList(RULES_NEVER)}`,
		"",
		"[proof]",
		"# Relay runs these itself, never an agent.",
		`commands = ${tomlList(input.proof)}`,
		"# Failing on main when this was set up; every proof that relies on them lists them.",
		`known_failures = ${tomlList(input.knownFailures)}`,
		"",
		"[budget]",
		"# A % of each plan's limits, not dollars: a task pauses at this share of a 5-hour window,",
		"# and this share of each weekly limit is kept for your own work.",
		`task_five_hour_pct = ${TASK_FIVE_HOUR_PCT}`,
		`weekly_reserve_pct = ${WEEKLY_RESERVE_PCT}`,
		"buy_extra_usage = false",
		"weaker_model_fallback = false",
		"",
		"[notify]",
		"# When a task is proven, stopped, has a question, or hits a limit.",
		`bell = ${input.prefs.bell}`,
		`desktop = ${input.prefs.desktop}`,
		"",
		"[look]",
		'theme = "auto"',
		`motion = ${tomlString(input.prefs.motion)}`,
		'screen = "inline"',
		"",
	].join("\n");
}

/**
 * The proof commands `.relay/config.toml` names under `[proof]`, as first run wrote them or the team changed them; none
 * when the file has no such line, or the line is not a list of quoted strings. With no file at all (the person said
 * "not now" to saving it, 25 Nov 2026), the commands the repository's own files declare, as detection reads them, so
 * the tests still run after a reply.
 */
export async function readRelayConfigProof(repo: string): Promise<string[]> {
	let text: string;
	try {
		text = await readFile(join(repo, RELAY_CONFIG_FILE), "utf8");
	} catch {
		const detected = await readProofCommands(repo).catch(() => ({ commands: [] }));
		return detected.commands.map((command) => command.command);
	}
	let section = "";
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		const header = /^\[([^\]]+)\]$/u.exec(line);
		if (header) {
			section = header[1].trim();
			continue;
		}
		if (section !== "proof") continue;
		const value = /^commands\s*=\s*(\[.*\])\s*(?:#.*)?$/u.exec(line)?.[1];
		if (value === undefined) continue;
		try {
			const list: unknown = JSON.parse(value);
			return Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : [];
		} catch {
			return [];
		}
	}
	return [];
}

/**
 * Writes `.relay/config.toml` in the repository, unless one is there: then it is kept, and the answer says so.
 * Resolves where it is and whether it was written now.
 */
export async function writeRelayConfig(repo: string, text: string): Promise<{ path: string; written: boolean }> {
	const path = join(repo, RELAY_CONFIG_FILE);
	if (existsSync(path)) return { path, written: false };
	await mkdir(join(repo, ".relay"), { recursive: true });
	await writeFile(path, text, { encoding: "utf8", flag: "wx" });
	return { path, written: true };
}

/** The screen's rows, as label and lines (O08). */
export function formatRules(prefs: FirstRunPrefs): Array<{ label: string; lines: string[] }> {
	const mark = (on: boolean) => (on ? "✓" : "○");
	return [
		{ label: "Allowed", lines: [RULES_ALLOWED.join(" · ")] },
		{
			label: "Never",
			lines: [RULES_NEVER.join(" · "), "each agent works in its own copy of the repo"],
		},
		{
			label: "Budget",
			lines: [
				planTaskRuleWords(TASK_FIVE_HOUR_PCT),
				`Relay ${weeklyReserveWords(WEEKLY_RESERVE_PCT)}`,
				"never buy extra usage or fall back to a weaker model without asking",
			],
		},
		{
			label: "Tell me",
			lines: [
				"when a task is proven, stopped, has a question, or hits a limit",
				`${mark(prefs.bell)} this terminal (bell)   ${mark(prefs.desktop)} desktop   ○ phone · not available yet`,
			],
		},
		{
			label: "Look",
			lines: [`theme auto · motion ${prefs.motion} · inline`, "follows your terminal · your scrollback stays"],
		},
	];
}

/** The notice's lines (O08, decision 6). */
export const TELEMETRY_QUESTION = "One question, asked once: share anonymous usage with Relay?";
export const TELEMETRY_NOTHING_YET = "nothing has been sent so far";
export const TELEMETRY_SENT_ONLY = [
	"counts and timings of tasks, versions, errors · never code, paths, prompts or logins",
	"see exactly what's sent: relay telemetry show · kept for you on this machine, not in the repo",
] as const;
export const TELEMETRY_CHOICES = [
	{
		id: "share",
		label: "Share anonymous usage",
		detail: "helps us fix things · signed in, your account also gets each session's cost",
	},
	{
		id: "dont",
		label: "Don't share",
		detail: "nothing is sent, not even your account's session costs · Relay works the same",
	},
] as const;

/**
 * "Don't share" (first-run fixes, 30 Oct 2026). Two things leave this machine about how it is used: the anonymous
 * counts (telemetry), and, once signed in, what each session cost, posted to the person's own Relay account
 * (`/api/usage`: token counts, cost and duration, never code or prompts). "Don't share" turns off both, so the
 * person's no means nothing is sent. Sharing changes neither: the counts go, and the session costs go as before
 * (on unless turned off with /account reporting off).
 */
export function dontShare(settings: {
	setTelemetryEnabled(enabled: boolean): void;
	setRelayUsageReporting(enabled: boolean): void;
}): void {
	settings.setTelemetryEnabled(false);
	settings.setRelayUsageReporting(false);
}
