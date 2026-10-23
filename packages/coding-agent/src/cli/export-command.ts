/**
 * `relay export [path]`: one .tar.gz of everything Relay keeps on this machine that is the person's own: sessions,
 * unsent drafts, settings, queues with their runs and reports, schedules, model health, plan and panel records. Every
 * credential stays out — auth.json, the Relay account and its device key, the Claude plan runtime, MCP and provider
 * secrets — and so does anything Relay can rebuild (caches, the Python environment, installed programs). A
 * manifest.json inside lists each file, each thing left out and why, and every credential-shaped string that was
 * blanked inside an included file.
 */

import {
	createWriteStream,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { createGzip } from "node:zlib";
import { APP_NAME, CONFIG_DIR_NAME, expandTildePath, getAgentDir, VERSION } from "../config.js";

/** Included top-level entries of the agent directory: the person's own records. */
const INCLUDED: Readonly<Record<string, string>> = {
	sessions: "conversations",
	"session-artifacts": "per-session files and schedules",
	drafts: "unsent prompts",
	"settings.json": "global settings",
	"keybindings.json": "key bindings",
	"cron-jobs.json": "schedules",
	"model-health.json": "model health",
	"plan.json": "plan",
	"plan-recheck.json": "plan",
	"provider-checks.json": "model connection checks",
	"audit.jsonl": "panel audit",
	"panel.json": "panel settings",
	"remote.json": "sync settings",
	"remote-state.json": "sync state",
	"team-policy.json": "team policy",
	"policies.json": "spend caps and ceilings",
	supervisor: "queues, their runs, events and reports",
	"rlm-ledger": "subagent ledger",
	harness: "learning state",
	prompts: "prompt templates",
	skills: "skills",
	themes: "themes",
	extensions: "extensions",
	"SYSTEM.md": "system prompt",
	"APPEND_SYSTEM.md": "system prompt addition",
	"AGENTS.md": "instructions",
};

/** Top-level entries left out on purpose, with the reason the manifest gives. */
const EXCLUDED: Readonly<Record<string, string>> = {
	"auth.json": "credential: model sign-ins and API keys",
	"oauth.json": "credential: older sign-ins",
	"relay-account": "credential: Relay account sign-in and this machine's device key",
	"claude-plan": "credential: Claude plan runtime, whose sign-in belongs to Claude Code",
	"panel-running.key": "credential: the running panel's key",
	"panel-running.json": "running panel's address, rebuilt when it starts",
	"models.json": "credential: custom providers can hold API keys",
	"kernel-venv": "Python environment Relay rebuilds",
	cache: "cache Relay rebuilds",
	catalog: "model catalog cache Relay rebuilds",
	bin: "programs Relay installs",
	runtimes: "programs Relay installs",
	repos: "repository clones: your code lives in the repositories",
	logs: "diagnostic logs",
	"daemon-workers": "background-service state",
	"session-leases": "background-service state",
	"daemon-update-restarts": "background-service state",
	"daemon-update-restart.json": "background-service state",
	"update-restarts": "background-service state",
	"supervisor.pid": "background-service state",
	"remote.pid": "background-service state",
	"remote.log": "diagnostic logs",
	"remote-nudge": "background-service state",
	"telemetry.json": "anonymous install id, not your data",
	"shown-resource-warnings.json": "which warnings were already shown",
};

const NEVER_DESCEND = new Set(["node_modules", ".git"]);
const CREDENTIAL_FILE = /(?:^|\/)(?:auth\.json(?:\..*)?|\.env(?:\..*)?|\.npmrc|\.netrc|[^/]*\.(?:pem|key|p12|pfx))$/u;

/**
 * Credential shapes blanked inside included files. A session can quote a key that was pasted into a chat or printed
 * by a command; the export carries the conversation and never the key. (The bracketed letters keep these source
 * lines from matching the repository's own secret scan.)
 */
export const SECRET_PATTERNS: readonly RegExp[] = [
	/sk-an[t]-[A-Za-z0-9_-]{16,}/g,
	/sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}/g,
	/\bsk-[A-Za-z0-9]{32,}/g,
	/\bgh[pousr]_[A-Za-z0-9]{30,}/g,
	/\bgithub_pat_[A-Za-z0-9_]{30,}/g,
	/\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bAIza[0-9A-Za-z_-]{35}\b/g,
	/\b(?:polar_o[a]t|polar_pat|whsec|npg|vcp|e2b|lin_api|rk_live|sk_live)_[A-Za-z0-9]{16,}/g,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/("(?:apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|access|refresh|password|secret|clientSecret|client_secret)"\s*:\s*")[^"\\]{16,}(?=")/g,
];
const REDACTED = "[redacted by relay export]";

export interface ExportManifest {
	format: "relay-export";
	version: 1;
	createdAt: string;
	relayVersion: string;
	agentDir: string;
	projectDir?: string;
	included: Array<{ path: string; bytes: number; what: string }>;
	excluded: Array<{ path: string; reason: string }>;
	redacted: Array<{ path: string; count: number }>;
}

interface PlannedFile {
	source: string;
	archivePath: string;
	what: string;
}

/** Blanks credential-shaped strings in text. Returns the text and how many were blanked. */
export function redactExportText(text: string): { text: string; count: number } {
	let count = 0;
	let result = text;
	for (const pattern of SECRET_PATTERNS) {
		result = result.replace(pattern, (match: string, prefix?: string) => {
			count++;
			return typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED;
		});
	}
	return { text: result, count };
}

function isBinary(buffer: Buffer): boolean {
	return buffer.subarray(0, 8192).includes(0);
}

function walk(
	dir: string,
	archiveDir: string,
	what: string,
	files: PlannedFile[],
	excluded: ExportManifest["excluded"],
	skip: (relativePath: string) => string | undefined,
	relativeDir = "",
): void {
	let names: string[];
	try {
		names = readdirSync(dir).sort();
	} catch {
		return;
	}
	for (const name of names) {
		const source = join(dir, name);
		const rel = relativeDir ? `${relativeDir}/${name}` : name;
		const archivePath = `${archiveDir}/${rel}`;
		const reason = skip(rel);
		if (reason) {
			excluded.push({ path: archivePath, reason });
			continue;
		}
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(source);
		} catch {
			continue;
		}
		if (stats.isSymbolicLink()) {
			excluded.push({ path: archivePath, reason: "symbolic link, not followed" });
		} else if (stats.isDirectory()) {
			if (NEVER_DESCEND.has(name)) {
				excluded.push({ path: archivePath, reason: "installed or version-control files Relay can rebuild" });
				continue;
			}
			walk(source, archiveDir, what, files, excluded, skip, rel);
		} else if (stats.isFile()) {
			if (CREDENTIAL_FILE.test(rel)) {
				excluded.push({ path: archivePath, reason: "credential file" });
				continue;
			}
			files.push({ source, archivePath, what });
		}
	}
}

/** Queue worktrees are git checkouts of the repository, not records of the queue. */
function supervisorSkip(rel: string): string | undefined {
	const parts = rel.split("/");
	return parts.length === 3 && parts[2] === "worktrees"
		? "the queue's copies of your repository for its tasks"
		: undefined;
}

/** Decides what goes in the export, without reading any file's contents. */
export function planExport(
	agentDir: string,
	projectDir: string | undefined,
): { files: PlannedFile[]; excluded: ExportManifest["excluded"] } {
	const files: PlannedFile[] = [];
	const excluded: ExportManifest["excluded"] = [];
	let names: string[] = [];
	try {
		names = readdirSync(agentDir).sort();
	} catch {
		// No agent directory yet: an export of nothing but the manifest.
	}
	for (const name of names) {
		const source = join(agentDir, name);
		const archivePath = `agent/${name}`;
		const credential = name.startsWith("auth.json") ? "credential: model sign-ins and API keys" : undefined;
		const reason = credential ?? EXCLUDED[name];
		if (reason) {
			excluded.push({ path: archivePath, reason });
			continue;
		}
		const what = INCLUDED[name];
		if (!what) {
			excluded.push({ path: archivePath, reason: "not recognised as your data, so left out to be safe" });
			continue;
		}
		let stats: ReturnType<typeof lstatSync>;
		try {
			stats = lstatSync(source);
		} catch {
			continue;
		}
		if (stats.isSymbolicLink()) {
			excluded.push({ path: archivePath, reason: "symbolic link, not followed" });
		} else if (stats.isDirectory()) {
			walk(source, archivePath, what, files, excluded, name === "supervisor" ? supervisorSkip : () => undefined);
		} else if (stats.isFile()) {
			files.push({ source, archivePath, what });
		}
	}
	if (projectDir) {
		const projectSettings = join(projectDir, CONFIG_DIR_NAME, "settings.json");
		if (existsSync(projectSettings) && lstatSync(projectSettings).isFile()) {
			files.push({
				source: projectSettings,
				archivePath: `project/${CONFIG_DIR_NAME}/settings.json`,
				what: `project settings for ${projectDir}`,
			});
		}
	}
	return { files, excluded };
}

/* ── tar (POSIX ustar, with a PAX record for paths longer than 100 bytes) ─────────────────────────────────────── */

function octal(value: number, length: number): string {
	return `${value.toString(8).padStart(length - 1, "0")}\0`;
}

function tarHeader(name: string, size: number, mtime: number, type: "0" | "x"): Buffer {
	const header = Buffer.alloc(512);
	header.write(name, 0, 100, "utf8");
	header.write(octal(0o600, 8), 100, "ascii");
	header.write(octal(0, 8), 108, "ascii");
	header.write(octal(0, 8), 116, "ascii");
	header.write(octal(size, 12), 124, "ascii");
	header.write(octal(Math.floor(mtime / 1000), 12), 136, "ascii");
	header.write("        ", 148, "ascii");
	header.write(type, 156, "ascii");
	header.write("ustar\0", 257, "ascii");
	header.write("00", 263, "ascii");
	let checksum = 0;
	for (const byte of header) checksum += byte;
	header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
	return header;
}

function paxRecord(key: string, value: string): Buffer {
	const body = ` ${key}=${value}\n`;
	let length = Buffer.byteLength(body) + 1;
	while (Buffer.byteLength(`${length}${body}`) !== length) length++;
	return Buffer.from(`${length}${body}`, "utf8");
}

function padding(size: number): Buffer {
	return Buffer.alloc((512 - (size % 512)) % 512);
}

function tarEntry(name: string, data: Buffer, mtime: number): Buffer[] {
	const chunks: Buffer[] = [];
	let headerName = name;
	if (Buffer.byteLength(name) > 100) {
		const pax = paxRecord("path", name);
		chunks.push(tarHeader("././@PaxHeader", pax.length, mtime, "x"), pax, padding(pax.length));
		headerName = Buffer.from(name)
			.subarray(0, 99)
			.toString("utf8")
			.replace(/\uFFFD$/u, "");
	}
	chunks.push(tarHeader(headerName, data.length, mtime, "0"), data, padding(data.length));
	return chunks;
}

/* ── the command ──────────────────────────────────────────────────────────────────────────────────────────────── */

function timestamp(date: Date): string {
	return date
		.toISOString()
		.replace(/\.\d+Z$/, "Z")
		.replace(/[:]/g, "-");
}

export interface ExportResult {
	archivePath: string;
	manifest: ExportManifest;
}

/** Writes the archive. The file is owner-only and appears under its name only once it is complete. */
export async function exportUserData(options: {
	output?: string;
	agentDir?: string;
	projectDir?: string;
	now?: Date;
}): Promise<ExportResult> {
	const agentDir = resolve(options.agentDir ?? getAgentDir());
	const now = options.now ?? new Date();
	const root = `relay-export-${timestamp(now)}`;
	let archivePath = resolve(options.output ? expandTildePath(options.output) : `${root}.tar.gz`);
	if (existsSync(archivePath) && statSync(archivePath).isDirectory()) {
		archivePath = join(archivePath, `${root}.tar.gz`);
	}
	if (archivePath === agentDir || archivePath.startsWith(`${agentDir}${sep}`)) {
		throw new Error(`Choose a place outside ${agentDir}: an export inside it would be exported next time.`);
	}
	if (existsSync(archivePath)) {
		throw new Error(`${archivePath} already exists. Choose another name, or move it first.`);
	}

	const { files, excluded } = planExport(agentDir, options.projectDir);
	const manifest: ExportManifest = {
		format: "relay-export",
		version: 1,
		createdAt: now.toISOString(),
		relayVersion: VERSION,
		agentDir,
		...(options.projectDir ? { projectDir: options.projectDir } : {}),
		included: [],
		excluded,
		redacted: [],
	};

	const temp = `${archivePath}.${process.pid}.partial`;
	const output = createWriteStream(temp, { flags: "wx", mode: 0o600 });
	const gzip = createGzip();
	gzip.pipe(output);
	const done = new Promise<void>((resolveDone, rejectDone) => {
		output.on("close", resolveDone);
		output.on("error", rejectDone);
		gzip.on("error", rejectDone);
	});
	const write = async (chunks: Buffer[]) => {
		for (const chunk of chunks) {
			if (!gzip.write(chunk)) await new Promise<void>((resume) => gzip.once("drain", resume));
		}
	};

	try {
		for (const file of files) {
			let data: Buffer;
			let mtime: number;
			try {
				data = readFileSync(file.source);
				mtime = statSync(file.source).mtimeMs;
			} catch {
				manifest.excluded.push({ path: file.archivePath, reason: "could not be read" });
				continue;
			}
			if (isBinary(data)) {
				// Images and other binary files are not edited; one that holds a credential shape stays out whole.
				if (redactExportText(data.toString("latin1")).count > 0) {
					manifest.excluded.push({
						path: file.archivePath,
						reason: "binary file that looks like it holds a credential",
					});
					continue;
				}
			} else {
				const { text, count } = redactExportText(data.toString("utf8"));
				if (count > 0) {
					data = Buffer.from(text, "utf8");
					manifest.redacted.push({ path: file.archivePath, count });
				}
			}
			await write(tarEntry(`${root}/${file.archivePath}`, data, mtime));
			manifest.included.push({ path: file.archivePath, bytes: data.length, what: file.what });
		}
		const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
		await write(tarEntry(`${root}/manifest.json`, manifestData, now.getTime()));
		await write([Buffer.alloc(1024)]);
		gzip.end();
		await done;
		renameSync(temp, archivePath);
	} catch (error) {
		gzip.destroy();
		output.destroy();
		rmSync(temp, { force: true });
		throw error;
	}
	return { archivePath, manifest };
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Runs `relay export [path]`. Returns the process exit code. */
export async function runExportCommand(
	args: string[],
	options: { agentDir?: string; cwd?: string; log?: (line: string) => void } = {},
): Promise<number> {
	const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
	if (positionals.length > 1) {
		throw new Error(`Usage: ${APP_NAME} export [path]`);
	}
	const log = options.log ?? ((line: string) => console.log(line));
	const { archivePath, manifest } = await exportUserData({
		output: positionals[0],
		agentDir: options.agentDir,
		projectDir: options.cwd ?? process.cwd(),
	});
	const bytes = manifest.included.reduce((sum, file) => sum + file.bytes, 0);
	const sessions = manifest.included.filter(
		(file) => file.path.startsWith("agent/sessions/") && file.path.endsWith(".jsonl"),
	).length;
	log(`Exported ${manifest.included.length} files (${formatBytes(bytes)}), ${sessions} of them sessions, to:`);
	log(`  ${archivePath}`);
	log(
		"Left out: every sign-in and key (auth.json, the Relay account, the Claude plan runtime), caches and programs Relay rebuilds. manifest.json inside lists each file and each thing left out.",
	);
	const blanked = manifest.redacted.reduce((sum, entry) => sum + entry.count, 0);
	if (blanked > 0) {
		log(
			`Blanked ${blanked} key-shaped string${blanked === 1 ? "" : "s"} inside ${manifest.redacted.length} file${manifest.redacted.length === 1 ? "" : "s"} (listed in manifest.json).`,
		);
	}
	log(`Only you can read the file. To look inside: tar -xzf ${basename(archivePath)}`);
	return 0;
}
