/**
 * Taint (D-90): whether a session has read input that someone other than the person could have written, and what it
 * was. A lesson planned after such a read is tainted, and a tainted lesson never goes live on its own.
 *
 * Untrusted input is issue text, web pages, email, MCP tool output, files outside the repository, pull request comments
 * and other agents' words. Where the code can tell, a mark names the read (the task came from issue #12, a cell ran
 * `curl`, the kernel connected to an MCP server). Where it cannot — a tool Relay does not know, code that builds what it
 * runs at run time — the mark says so and covers the whole session from that point.
 *
 * The classification reads a tool call's arguments before it runs. It is a reading of names and paths, not a sandbox:
 * code can always reach the network in a way no pattern names. That is why a lesson's taint is one input to the gate
 * and the person is the other.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

export type UntrustedKind = "issue" | "pr" | "web" | "email" | "mcp" | "outside-file" | "agent" | "unknown";

/** One untrusted read. `how` is `data-flow` when the code could tell what was read, `session` when it could not. */
export interface TaintMark {
	seq: number;
	at: number;
	kind: UntrustedKind;
	how: "data-flow" | "session";
	what: string;
	tool?: string;
	toolCallId?: string;
}

export type TaintFinding = Omit<TaintMark, "seq" | "at">;

/** Where the classifier is reading from: the repository, and folders that are this machine's own and not anyone's input. */
export interface TaintContext {
	repoRoot: string;
	trustedRoots: readonly string[];
}

/** Tools whose output Relay itself produces from the task: never untrusted on their own. */
const RELAY_TOOLS = new Set(["ask_decider"]);

const SYSTEM_ROOTS = [
	"/usr",
	"/bin",
	"/sbin",
	"/opt",
	"/System",
	"/Library",
	"/dev",
	"/proc",
	"/etc",
	"/nix",
	"/private/etc",
];
const HOME_TOOL_DIRS = [
	".nvm",
	".local",
	".cargo",
	".rustup",
	".pyenv",
	".cache",
	".npm",
	".bun",
	".deno",
	"go/pkg",
	"Library/Caches",
];

/** The folders a path may be under and still count as this machine's own rather than someone's input. */
export function defaultTrustedRoots(extra: readonly (string | undefined)[] = []): string[] {
	const home = homedir();
	return [
		...SYSTEM_ROOTS,
		...HOME_TOOL_DIRS.map((dir) => join(home, dir)),
		...extra.filter((dir): dir is string => typeof dir === "string" && dir.length > 0),
	].map((dir) => resolve(dir));
}

const SHELL_PATTERNS: ReadonlyArray<{ pattern: RegExp; kind: UntrustedKind; what: string }> = [
	{ pattern: /\bgh\s+issue\b/u, kind: "issue", what: "issue text through `gh issue`" },
	{ pattern: /\bgh\s+pr\b/u, kind: "pr", what: "a pull request or its comments through `gh pr`" },
	{ pattern: /\bgh\s+(api|search|gist|discussion|release)\b/u, kind: "web", what: "GitHub through `gh`" },
	{ pattern: /\b(curl|wget|lynx|w3m|httpie|aria2c)\b/u, kind: "web", what: "a web page" },
	{ pattern: /\b(?:ssh|scp|sftp)\s[^\n'"]*?[\w.-]+@[\w.-]+/u, kind: "web", what: "another machine through ssh" },
	{ pattern: /\b(mailx|mutt|sendmail|fetchmail|offlineimap|himalaya)\b/u, kind: "email", what: "email" },
];

const PYTHON_PATTERNS: ReadonlyArray<{ pattern: RegExp; kind: UntrustedKind; what: string }> = [
	// An import, or a call on a client the kernel kept from an earlier cell. A word in a string is not a read.
	{
		pattern:
			/(?:^|\n)\s*(?:import|from)\s+(?:requests|httpx|aiohttp|urllib|urllib3|http\.client|websockets?|playwright|selenium|webbrowser|mechanize|scrapy|feedparser|pycurl)\b|\b(?:requests|httpx|aiohttp|urllib\.request)\.(?:get|post|put|patch|request|urlopen|stream|Client|AsyncClient|ClientSession|Session)\b/u,
		kind: "web",
		what: "the web from Python",
	},
	{ pattern: /\bwebsearch\.[a-z_]+\s*\(|(?:import|from)\s+websearch\b/u, kind: "web", what: "web search results" },
	{ pattern: /\bbrowser\.[a-z_]+\s*\(/u, kind: "web", what: "a web page through the browser" },
	{ pattern: /\bmcp\.[a-z_]+\s*\(|\bMcpIntegration\b/u, kind: "mcp", what: "MCP tool output" },
	{
		pattern:
			/(?:^|\n)\s*(?:import|from)\s+(?:smtplib|imaplib|poplib|agentmail|exchangelib)\b|\bagentmail\.[a-z_]+\s*\(/u,
		kind: "email",
		what: "email",
	},
	{ pattern: /\blinear\.[a-z_]+\s*\(/u, kind: "issue", what: "issue text from Linear" },
	{ pattern: /\bnotion\.[a-z_]+\s*\(/u, kind: "web", what: "pages from Notion" },
];

/** Code that decides what it runs while it runs. What it reads cannot be told from the cell, so the session is marked. */
const OPAQUE_PYTHON = /\b(exec|eval|compile)\s*\(|__import__\s*\(|\bimportlib\b/u;
const HOME_READ_PYTHON = /\bPath\.home\s*\(|\bexpanduser\s*\(/u;
const PATH_TOKEN = /(?:^|[\s'"`=(,:])((?:~\/|\.\.\/|\/)[^\s'"`;|&<>(),]*)/gu;

/** What one tool call is about to read that is untrusted. Empty when the code can tell it reads nothing untrusted. */
export function classifyToolCall(toolName: string, args: unknown, context: TaintContext): TaintFinding[] {
	const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const found: TaintFinding[] = [];
	const add = (finding: Omit<TaintFinding, "tool">) => {
		if (!found.some((item) => item.kind === finding.kind && item.what === finding.what)) {
			found.push({ ...finding, tool: toolName });
		}
	};
	if (toolName === "ipython") {
		const code = typeof record.code === "string" ? record.code : "";
		for (const { pattern, kind, what } of [...SHELL_PATTERNS, ...PYTHON_PATTERNS]) {
			if (pattern.test(code)) add({ kind, how: "data-flow", what });
		}
		if (OPAQUE_PYTHON.test(code)) {
			add({ kind: "unknown", how: "session", what: "code that builds what it runs at run time" });
		}
		if (HOME_READ_PYTHON.test(code)) {
			add({ kind: "outside-file", how: "session", what: "files under the home folder" });
		}
		for (const path of outsidePaths(code, context)) add({ kind: "outside-file", how: "data-flow", what: path });
		return found;
	}
	if (toolName === "bash") {
		const command = typeof record.command === "string" ? record.command : "";
		for (const { pattern, kind, what } of SHELL_PATTERNS) {
			if (pattern.test(command)) add({ kind, how: "data-flow", what });
		}
		for (const path of outsidePaths(command, context)) add({ kind: "outside-file", how: "data-flow", what: path });
		return found;
	}
	if (toolName === "edit" || toolName === "read" || toolName === "write") {
		const path = [record.path, record.file_path, record.filePath].find(
			(value): value is string => typeof value === "string",
		);
		if (path && isOutside(path, context)) add({ kind: "outside-file", how: "data-flow", what: path });
		return found;
	}
	if (RELAY_TOOLS.has(toolName)) {
		return found;
	}
	add({ kind: "unknown", how: "session", what: `a tool Relay cannot see into (${toolName})` });
	return found;
}

/** Paths in a command or a cell that resolve outside the repository and outside this machine's own folders. */
function outsidePaths(text: string, context: TaintContext): string[] {
	const paths: string[] = [];
	for (const match of text.matchAll(PATH_TOKEN)) {
		const token = match[1];
		if (!token || token === "/" || token === "~/" || token.startsWith("//")) continue;
		// An absolute path whose first folder this machine does not have is a route or a pattern, not a file.
		if (token.startsWith("/") && !existsSync(`/${token.split("/")[1] ?? ""}`)) continue;
		if (isOutside(token, context) && !paths.includes(token)) paths.push(token);
		if (paths.length >= 5) break;
	}
	return paths;
}

function isOutside(path: string, context: TaintContext): boolean {
	const expanded = path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
	const absolute = isAbsolute(expanded) ? resolve(expanded) : resolve(context.repoRoot, expanded);
	return ![resolve(context.repoRoot), ...context.trustedRoots].some(
		(root) => absolute === root || absolute.startsWith(root.endsWith(sep) ? root : `${root}${sep}`),
	);
}

/** What a session's learning record says: who it is, what model it ran, and its untrusted reads. */
export interface SessionLearningRecord {
	schema: 1;
	sessionId?: string;
	sessionFile?: string;
	model?: string;
	task?: { id: string; title?: string; source: "text" | "issue"; issue?: string; queueDir?: string };
	marks: TaintMark[];
	/** Marks past the first 50 are counted, not kept. */
	moreMarks: number;
}

const RECORD_FILE = "learning-session.json";
const KEPT_MARKS = 50;

/** Where a session's learning record lives: beside its local harness state, where the kernel's proposals point. */
export function sessionLearningRecordPath(localHarnessStateDir: string): string {
	return join(localHarnessStateDir, RECORD_FILE);
}

/** A session's record, or undefined when there is none or it cannot be read: then nobody can say what it read. */
export function readSessionLearningRecord(localHarnessStateDir: string): SessionLearningRecord | undefined {
	const path = sessionLearningRecordPath(localHarnessStateDir);
	if (!existsSync(path)) return undefined;
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as SessionLearningRecord;
		return value && Array.isArray(value.marks) ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * One session's taint: the marks in order, each with the sequence number it was given, so a lesson can be told which
 * reads came before it was planned (those could have reached it) and which came after (those could not).
 */
export class SessionTaint {
	private readonly marks: TaintMark[] = [];
	private moreMarks = 0;
	private sequence = 0;

	constructor(
		private readonly record: Omit<SessionLearningRecord, "schema" | "marks" | "moreMarks">,
		private readonly persistDir?: string,
	) {
		const earlier = persistDir ? readSessionLearningRecord(persistDir) : undefined;
		if (earlier) {
			// A resumed session keeps what it read before: its history is still in its context.
			for (const mark of earlier.marks) this.marks.push(mark);
			this.moreMarks = earlier.moreMarks ?? 0;
			this.sequence = this.marks.reduce((max, mark) => Math.max(max, mark.seq), 0);
		}
	}

	/** The point in the session a plan starts from. Marks at or before it could have reached the plan. */
	get seq(): number {
		return this.sequence;
	}

	set model(model: string | undefined) {
		this.record.model = model;
	}

	get model(): string | undefined {
		return this.record.model;
	}

	add(findings: readonly TaintFinding[], extra: { toolCallId?: string } = {}, now = Date.now()): void {
		if (findings.length === 0) return;
		for (const finding of findings) {
			this.sequence += 1;
			const mark: TaintMark = { ...finding, seq: this.sequence, at: now, ...extra };
			if (this.marks.length < KEPT_MARKS) this.marks.push(mark);
			else this.moreMarks += 1;
		}
		this.persist();
	}

	/** Advances the session's clock without a mark, so a later plan is ordered after what came before it. */
	tick(): number {
		this.sequence += 1;
		return this.sequence;
	}

	/** The marks that came at or before `seq`: what a lesson planned at that point could have seen. */
	before(seq: number): { marks: TaintMark[]; more: number } {
		const marks = this.marks.filter((mark) => mark.seq <= seq);
		return { marks, more: marks.length === this.marks.length ? this.moreMarks : 0 };
	}

	/** Marks read up to `at` (a time), for a proposal the kernel wrote at that moment. */
	beforeTime(at: number): { marks: TaintMark[]; more: number } {
		const marks = this.marks.filter((mark) => mark.at <= at);
		return { marks, more: marks.length === this.marks.length ? this.moreMarks : 0 };
	}

	snapshot(): SessionLearningRecord {
		return { schema: 1, ...this.record, marks: [...this.marks], moreMarks: this.moreMarks };
	}

	persist(): void {
		if (!this.persistDir) return;
		try {
			mkdirSync(this.persistDir, { recursive: true });
			const path = sessionLearningRecordPath(this.persistDir);
			const temp = `${path}.${process.pid}.tmp`;
			writeFileSync(temp, `${JSON.stringify(this.snapshot(), null, 2)}\n`, { mode: 0o600 });
			renameSync(temp, path);
		} catch {
			// A record that cannot be written leaves the kernel's proposals from this session with an unknown session,
			// which the gate treats as tainted. Nothing passes on a missing record.
		}
	}
}

/** The marks a proposal carries, read from a session record on disk for a time: none known means it is tainted. */
export function marksFromRecord(
	localHarnessStateDir: string | undefined,
	at: number,
): { record?: SessionLearningRecord; marks: TaintMark[]; unknown: boolean } {
	const record = localHarnessStateDir ? readSessionLearningRecord(localHarnessStateDir) : undefined;
	if (!record) return { marks: [], unknown: true };
	return { record, marks: record.marks.filter((mark) => mark.at <= at), unknown: false };
}

/** The folder a session's record would be written in, when it has one. */
export function recordDirOf(path: string | undefined): string | undefined {
	return path ? dirname(path) : undefined;
}
