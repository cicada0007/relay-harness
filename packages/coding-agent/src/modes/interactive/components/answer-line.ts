/**
 * THE ROW UNDER A REPLY (TUI craft spec §3.5, 25 Nov 2026; first drawn as C02's answer line on 30 Oct 2026). Under a
 * reply of the chat's own agent, at most one quiet row says what the reply did to the repository and what Relay saw
 * when it checked:
 *
 *     ● Running your tests…
 *     ✓ Tests pass (5) · textutil.py +4
 *     ✗ 2 of 4 tests fail: test_punctuation, test_spaces · textutil.py +6 −2
 *
 * It replaced three lines: "answered from the repo by relay · 6 tool calls · 1 file changed", the check line under it
 * ("✓ Relay ran `python3 -m pytest`: 5 passed"), and the "1 file changed | +4 -0" total under the chat.
 *
 * - **files**: what the reply changed, compared with git against the worktree as it stood when the reply began, so an
 *   edit no tool reports (plain Python writes, shell redirects; 24 Nov 2026) counts as one; files a run leaves behind
 *   (`__pycache__`) do not. Outside git, the edits the tools reported. "textutil.py +4" for one file, "3 files +12 −4"
 *   for several, with the real minus sign the app's other diff counts use.
 * - **tests** (24 Nov 2026): asked to "run the tests and fix whatever fails", a reply ran one of two test files and said
 *   "All 1 test passed ✓" over two failing tests. After a reply that changed files, Relay runs the repository's own test
 *   command (its blueprint's; before setup writes one, the first proof command first run saved in `.relay/config.toml`)
 *   and the row says what it saw. The reply's own claim is never the proof. No test command: the file part alone.
 * - **nothing changed**: no row, unless a fact about money is worth knowing: a reply Relay's gateway refused for want of
 *   credits (a stop, so in the text ink, never muted), or a reply that used a noticeable share of a plan's 5-hour window.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import {
	failingTestNames,
	type GateRun,
	isGeneratedPath,
	loadBlueprint,
	ranNoTests,
	runCommand,
	runTestCounts,
} from "@relay/supervisor";
import { type Component, truncateToWidth } from "@relay/tui";
import { getAgentDir } from "../../../config.js";
import { isOutOfRelayCredits } from "../../../core/friendly-errors.js";
import { PlanUsageStore } from "../../../core/plan-usage/store.js";
import { planShareWords } from "../../../core/plan-usage/words.js";
import type { PlanProvider } from "../../../core/tasks/view.js";
import { canonicalizePath, formatPathRelativeToCwdOrAbsolute } from "../../../utils/paths.js";
import { readRelayConfigProof } from "../onboarding-prefs.js";
import { theme } from "../theme/theme.js";
import type { ChatAgentEvent, ChatSurface, ChatSurfaceHost, ChatSurfacePart } from "./chat-surface.js";
import { type FileChangeSummary, mergeTurnFileChanges } from "./edit-summary.js";
import { changedSince, type TurnSnapshot, takeTurnSnapshot } from "./turn-snapshot.js";

/** A plan share below this is not worth a row of its own: most replies use well under it. */
export const SHARE_WORTH_KNOWING_PCT = 5;

/** How long Relay waits for the repository's tests after a reply before saying they did not finish. */
const CHECK_TIMEOUT_MS = 5 * 60_000;

/** Failing tests named on the row; the rest are counted. */
const NAMES_SHOWN = 3;

export interface ReplyFacts {
	/**
	 * Relay's gateway refused the reply for want of credits (20 Nov 2026). "Not sent" when nothing ran first, "Stopped"
	 * when tools did.
	 */
	outOfCredits?: boolean;
	toolCalls: number;
	/** The plan the reply ran on, and the share of its 5-hour window it used; unset when unknown. */
	share?: { provider: PlanProvider; pct: number };
	/** The files the reply changed, paths as the row names them. */
	files: readonly FileChangeSummary[];
}

/** Where the test check stands. */
export type CheckState =
	| { kind: "none" }
	| { kind: "running"; command: string }
	| { kind: "stopped"; command: string }
	| { kind: "done"; command: string; run: GateRun };

type Tone = "muted" | "success" | "error" | "warning" | "accent";

/** One piece of the row: an optional glyph in its own colour, and words. */
interface RowPart {
	glyph?: { mark: string; tone: Tone };
	text: string;
}

/** "textutil.py +4", "textutil.py +6 −2", "3 files +12 −4"; a file whose lines were not counted is named alone. */
export function filesWords(files: readonly FileChangeSummary[]): string | undefined {
	if (files.length === 0) return undefined;
	const added = files.reduce((sum, file) => sum + file.added, 0);
	const removed = files.reduce((sum, file) => sum + file.removed, 0);
	const counts = [added > 0 ? `+${added}` : "", removed > 0 ? `−${removed}` : ""].filter(Boolean).join(" ");
	const what = files.length === 1 ? (files[0]?.path ?? "1 file") : `${files.length} files`;
	return counts ? `${what} ${counts}` : what;
}

/** A failing test as a person reads it: "test_text.py::test_punctuation" is "test_punctuation". */
export function shortTestName(name: string): string {
	let short = name.trim().replace(/\s+\([^()]*\)$/u, "");
	if (short.includes("::")) short = short.split("::").at(-1) ?? short;
	else if (short.includes(" › ")) short = short.split(" › ").at(-1) ?? short;
	else if (/^[\w.]+\.(test\w*)$/u.test(short)) short = short.split(".").at(-1) ?? short;
	return short.length > 40 ? `${short.slice(0, 39)}…` : short;
}

/** The tool a test command needs and this machine lacks, from what the run printed; undefined when nothing is missing. */
export function missingTool(command: string, run: GateRun): string | undefined {
	const output = run.output ?? "";
	const module = /No module named ['"]?([\w.-]+)/u.exec(output)?.[1];
	if (module) return module.split(".")[0];
	const notFound =
		/(?:^|\n)(?:[\w/.-]+: )?(?:line \d+: )?([\w.-]+): (?:command )?not found/u.exec(output)?.[1] ??
		/command not found: ([\w.-]+)/u.exec(output)?.[1];
	if (notFound) return notFound;
	if (run.exitCode === 127) return command.trim().split(/\s+/u)[0];
	return undefined;
}

/** The test part of the row, or undefined when no check runs. */
export function checkPart(check: CheckState): RowPart | undefined {
	if (check.kind === "none") return undefined;
	if (check.kind === "running") return { glyph: { mark: "●", tone: "accent" }, text: "Running your tests…" };
	if (check.kind === "stopped") return { glyph: { mark: "○", tone: "muted" }, text: "Test check stopped" };
	const { command, run } = check;
	const fail = (text: string): RowPart => ({ glyph: { mark: "✗", tone: "error" }, text });
	if (run.timedOut) return fail(`Tests did not finish in ${Math.round(CHECK_TIMEOUT_MS / 60_000)} min`);
	if (ranNoTests(run.output)) return fail(`The tests ran nothing (${command} found no tests)`);
	const counts = runTestCounts(run.output);
	if (run.exitCode === 0) {
		return {
			glyph: { mark: "✓", tone: "success" },
			text: counts && counts.passed > 0 ? `Tests pass (${counts.passed})` : "Tests pass",
		};
	}
	const tool = missingTool(command, run);
	if (tool)
		return {
			glyph: { mark: "?", tone: "warning" },
			text: `${tool} isn't installed here, so the tests can't run yet`,
		};
	const names = [...new Set((failingTestNames(run.output) ?? []).map(shortTestName))];
	const named =
		names.length > 0
			? `: ${names.slice(0, NAMES_SHOWN).join(", ")}${names.length > NAMES_SHOWN ? ` and ${names.length - NAMES_SHOWN} more` : ""}`
			: "";
	if (counts && counts.failed > 0) {
		const total = counts.failed + counts.passed;
		return fail(`${counts.failed} of ${total} tests ${counts.failed === 1 ? "fails" : "fail"}${named}`);
	}
	return fail(`Tests fail${named}`);
}

/** "12% of your Claude 5-hour window", only when it is worth knowing. */
export function shareWords(share: ReplyFacts["share"]): string | undefined {
	if (!share || share.pct < SHARE_WORTH_KNOWING_PCT) return undefined;
	return planShareWords(share.provider, share.pct);
}

/** The row's parts in order, or none when there is nothing to say. */
export function replyRowParts(facts: ReplyFacts, check: CheckState = { kind: "none" }): RowPart[] {
	const files = filesWords(facts.files);
	const share = shareWords(facts.share);
	if (facts.outOfCredits) {
		const head: RowPart = {
			glyph: { mark: "?", tone: "warning" },
			text: facts.toolCalls === 0 && !files ? "Not sent · out of credits" : "Stopped · out of credits",
		};
		return [head, ...(files ? [{ text: files }] : [])];
	}
	if (check.kind === "running") return [checkPart(check)!];
	const test = checkPart(check);
	return [...(test ? [test] : []), ...(files ? [{ text: files }] : []), ...(share ? [{ text: share }] : [])];
}

/** The row's words without colour: "✓ Tests pass (5) · textutil.py +4", or "" when there is no row. */
export function replyRowWords(facts: ReplyFacts, check: CheckState = { kind: "none" }): string {
	return replyRowParts(facts, check)
		.map((part) => (part.glyph ? `${part.glyph.mark} ${part.text}` : part.text))
		.join(" · ");
}

/** The AI's family: "claude", "codex", else the provider's own name. Picks the plan whose meter a reply moves. */
export function familyOf(provider: string | undefined): { by: string; plan?: PlanProvider } {
	const id = (provider ?? "").toLowerCase();
	if (id.includes("anthropic") || id.includes("claude")) return { by: "claude", plan: "claude" };
	if (id.includes("codex") || id.includes("openai") || id.includes("chatgpt")) return { by: "codex", plan: "codex" };
	return { by: provider || "Relay" };
}

/** The row in the chat: a blank line, then two columns in, glyphs in their colour, words quiet (credits in the text ink). */
export class ReplyRow implements Component {
	private check: CheckState = { kind: "none" };

	constructor(private readonly facts: ReplyFacts) {}

	/** Whether the row says anything now. */
	get empty(): boolean {
		return replyRowParts(this.facts, this.check).length === 0;
	}

	setCheck(check: CheckState): void {
		this.check = check;
	}

	getCheck(): CheckState {
		return this.check;
	}

	render(width: number): string[] {
		const parts = replyRowParts(this.facts, this.check);
		if (parts.length === 0) return [];
		const ink = this.facts.outOfCredits ? "text" : "muted";
		const row = parts
			.map((part) =>
				part.glyph
					? `${theme.fg(part.glyph.tone, part.glyph.mark)} ${theme.fg(ink, part.text)}`
					: theme.fg(ink, part.text),
			)
			.join(theme.fg("muted", " · "));
		return ["", truncateToWidth(`  ${row}`, width, "…")];
	}

	invalidate(): void {}
}

export interface AnswerLinePartOptions {
	/** The plan meter's 5-hour share for a provider now; the real store unless given. */
	planPct?: (provider: PlanProvider) => number | undefined;
	/** The files changed in `cwd` since the reply began, by git; the real snapshot unless given (tests). */
	gitChanges?: (cwd: string) => GitChanges | undefined;
	/** The repository's test command, from its blueprint; the real one unless given (tests). */
	testCommand?: (root: string) => Promise<string | undefined>;
	/** Runs the test command; the real runner unless given (tests). */
	runCheck?: (command: string, root: string, signal: AbortSignal) => Promise<GateRun>;
}

/** The files changed since a reply began, and the repository's top folder. */
export interface GitChanges {
	root: string;
	/** The changed files, relative to `root`. */
	since: () => string[];
	/** Lines added and removed per changed file (paths relative to `root`), when git can count them. */
	lines?: () => FileChangeSummary[];
}

/** The blueprint's first test command; before setup has written one, the first proof command first run saved. */
async function blueprintTestCommand(root: string): Promise<string | undefined> {
	const blueprint = await loadBlueprint(root).catch(() => undefined);
	const commands = blueprint ? blueprint.test : await readRelayConfigProof(root);
	return commands.map((command) => command.trim()).find(Boolean);
}

function runTests(command: string, root: string, signal: AbortSignal): Promise<GateRun> {
	return runCommand(command, root, { timeoutMs: CHECK_TIMEOUT_MS, signal, env: { CI: "1", FORCE_COLOR: "0" } });
}

/** The worktree at `cwd` as git sees it now, and later the files that differ from it, generated ones left out. */
function gitChangesSince(cwd: string): GitChanges | undefined {
	const snapshot: TurnSnapshot | undefined = takeTurnSnapshot(cwd);
	if (!snapshot) return undefined;
	const since = () => {
		try {
			const { changed, created } = changedSince(snapshot);
			return [...new Set([...changed, ...created])].filter((path) => !isGeneratedPath(path));
		} catch {
			return [];
		}
	};
	return { root: snapshot.root, since, lines: () => countLinesSince(snapshot, since()) };
}

/** `git diff --numstat` against the snapshot for tracked files; a created file's lines all count as added. */
function countLinesSince(snapshot: TurnSnapshot, paths: readonly string[]): FileChangeSummary[] {
	if (paths.length === 0) return [];
	const counted = new Map<string, FileChangeSummary>();
	try {
		const numstat = execFileSync("git", ["diff", "--numstat", snapshot.commit, "--", ...paths], {
			cwd: snapshot.root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
		for (const line of numstat.split("\n")) {
			const [added, removed, path] = line.split("\t");
			if (!path) continue;
			counted.set(path, { path, added: Number(added) || 0, removed: Number(removed) || 0 });
		}
	} catch {
		// Uncounted files are still named.
	}
	for (const path of paths) {
		if (counted.has(path)) continue;
		let added = 0;
		try {
			const file = join(snapshot.root, path);
			if (statSync(file).size <= 1_000_000) {
				const text = readFileSync(file, "utf8");
				added = text.length === 0 ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
			}
		} catch {
			// A file that cannot be read counts no lines.
		}
		counted.set(path, { path, added, removed: 0 });
	}
	return paths.map((path) => counted.get(path)!).filter(Boolean);
}

/** The path a person reads: relative to the chat's folder, else the file's name. */
function displayPath(path: string, cwd: string): string {
	const shown = formatPathRelativeToCwdOrAbsolute(path, cwd);
	return isAbsolute(shown) ? basename(shown) : shown;
}

/**
 * What the reply changed: git's view when there is one (it sees every writer), the tools' reports filling in counts git
 * could not give and files outside the repository.
 */
export function replyFiles(
	reported: ReadonlyMap<string, FileChangeSummary>,
	git: { root: string; paths: readonly string[]; lines?: readonly FileChangeSummary[] } | undefined,
	cwd: string,
): FileChangeSummary[] {
	const out = new Map<string, FileChangeSummary>();
	if (git) {
		const lines = new Map((git.lines ?? []).map((each) => [each.path, each]));
		for (const path of git.paths) {
			const absolute = canonicalizePath(join(git.root, path));
			const counts = lines.get(path) ?? reported.get(absolute);
			out.set(absolute, {
				path: displayPath(absolute, cwd),
				added: counts?.added ?? 0,
				removed: counts?.removed ?? 0,
			});
		}
	}
	for (const [key, change] of reported) {
		if (out.has(key)) continue;
		if (git && key.startsWith(`${canonicalizePath(git.root)}/`)) continue; // git says it is as it was
		out.set(key, { path: displayPath(key, cwd), added: change.added, removed: change.removed });
	}
	return [...out.values()];
}

/** Puts the row under each reply of the chat's own agent, and runs the tests after a reply that changed files. */
export function answerLinePart(options: AnswerLinePartOptions = {}): ChatSurfacePart {
	return {
		id: "answer-line",
		install(surface: ChatSurface, host: ChatSurfaceHost) {
			let store: PlanUsageStore | undefined;
			const planPct =
				options.planPct ??
				((provider: PlanProvider) => {
					store ??= new PlanUsageStore(getAgentDir());
					return store.latest(provider)?.fiveHourPct;
				});
			const gitChanges = options.gitChanges ?? gitChangesSince;
			const testCommand = options.testCommand ?? blueprintTestCommand;
			const runCheck = options.runCheck ?? runTests;
			let sinceStart: GitChanges | undefined;
			let checking: { controller: AbortController; row: ReplyRow } | undefined;
			let tools = 0;
			let changed = new Map<string, FileChangeSummary>();
			let before: Partial<Record<PlanProvider, number | undefined>> = {};
			return surface.onAgentEvent((event: ChatAgentEvent) => {
				if (event.type === "agent_start") {
					// A new message: a check of the last reply would land under this one, so it stops.
					if (checking) {
						checking.controller.abort();
						const check = checking.row.getCheck();
						if (check.kind === "running") checking.row.setCheck({ kind: "stopped", command: check.command });
						host.requestRender?.();
					}
					checking = undefined;
					tools = 0;
					changed = new Map();
					try {
						sinceStart = gitChanges(host.cwd());
					} catch {
						sinceStart = undefined;
					}
					before = { claude: planPct("claude"), codex: planPct("codex") };
				} else if (event.type === "tool_execution_end") {
					tools += 1;
				} else if (event.type === "turn_end" && event.message && event.toolResults) {
					try {
						mergeTurnFileChanges(
							changed,
							event.message as Parameters<typeof mergeTurnFileChanges>[1],
							event.toolResults as Parameters<typeof mergeTurnFileChanges>[2],
							host.cwd(),
						);
					} catch {
						// A turn whose results cannot be read counts no files.
					}
				} else if (event.type === "agent_end") {
					const last = [...(event.messages ?? [])].reverse().find((message) => message.role === "assistant");
					if (!last) return;
					const family = familyOf(last.provider);
					let share: ReplyFacts["share"];
					if (family.plan) {
						const after = planPct(family.plan);
						const start = before[family.plan];
						if (after !== undefined)
							share = { provider: family.plan, pct: Math.max(0, after - (start ?? after)) };
					}
					// A reply that called no tools changed nothing, whatever the worktree holds.
					const git =
						sinceStart && tools > 0
							? {
									root: sinceStart.root,
									paths: sinceStart.since(),
									...(sinceStart.lines ? { lines: sinceStart.lines() } : {}),
								}
							: undefined;
					let cwd = "/";
					try {
						cwd = host.cwd();
					} catch {
						// The row names files by their names alone.
					}
					const files = replyFiles(changed, git, cwd);
					const root = sinceStart?.root;
					sinceStart = undefined;
					const outOfCredits = isOutOfRelayCredits(last);
					const row = new ReplyRow({
						...(outOfCredits ? { outOfCredits: true } : {}),
						toolCalls: tools,
						files,
						...(share ? { share } : {}),
					});
					if (!row.empty) host.appendToChat(row);
					if (files.length > 0 && root && !outOfCredits) {
						const controller = new AbortController();
						checking = { controller, row };
						void (async () => {
							const command = await testCommand(root).catch(() => undefined);
							if (!command || controller.signal.aborted) return;
							row.setCheck({ kind: "running", command });
							host.requestRender?.();
							const run = await runCheck(command, root, controller.signal).catch(() => undefined);
							if (!run || controller.signal.aborted) {
								row.setCheck({ kind: "stopped", command });
								host.requestRender?.();
								return;
							}
							row.setCheck({ kind: "done", command, run });
							if (checking?.controller === controller) checking = undefined;
							host.requestRender?.();
						})();
					}
				}
			});
		},
	};
}
