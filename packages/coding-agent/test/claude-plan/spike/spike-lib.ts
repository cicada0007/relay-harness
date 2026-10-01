import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, readdirSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { join, relative } from "node:path";
import type { SdkSpawnedProcess, SdkSpawnOptions } from "../../../src/core/claude-plan/port.js";

/**
 * macOS sandbox profile: everything allowed except outbound network to
 * anything but loopback (unix sockets stay allowed for DNS and the CLI's own
 * messaging socket). Applied with /usr/bin/sandbox-exec around the CLI.
 */
export const LOOPBACK_ONLY_PROFILE =
	'(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(allow network-outbound (remote unix-socket))';

export interface EgressAttempt {
	kind: "CONNECT" | "HTTP";
	target: string;
	at: number;
}

/** A loopback HTTP(S) proxy that refuses and records every request routed through it. */
export async function startRefusingProxy(): Promise<{
	url: string;
	attempts: EgressAttempt[];
	close(): Promise<void>;
}> {
	const attempts: EgressAttempt[] = [];
	const sockets = new Set<Socket>();
	const server: Server = createServer((req, res) => {
		attempts.push({ kind: "HTTP", target: req.url ?? "", at: Date.now() });
		res.writeHead(403);
		res.end("blocked by spike proxy");
	});
	server.on("connect", (req, socket: Socket) => {
		attempts.push({ kind: "CONNECT", target: req.url ?? "", at: Date.now() });
		socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const port = (server.address() as AddressInfo).port;
	return {
		url: `http://127.0.0.1:${port}`,
		attempts,
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of sockets) socket.destroy();
				server.close(() => resolve());
			}),
	};
}

export interface RecordedFrame {
	dir: "in" | "out";
	at: number;
	frame: Record<string, unknown>;
}

export interface SpawnRecorder {
	spawn: (options: SdkSpawnOptions) => SdkSpawnedProcess;
	frames: RecordedFrame[];
	stderr: string[];
	children: ChildProcess[];
	lastSpawn: SdkSpawnOptions | undefined;
}

function lineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
	let buffer = "";
	return (chunk) => {
		buffer += chunk.toString();
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line) onLine(line);
			index = buffer.indexOf("\n");
		}
	};
}

/**
 * A spawnClaudeCodeProcess that runs the real binary under the loopback-only
 * sandbox and records every stream-json frame in both directions.
 */
export function createRecordingSpawn(sandbox: boolean): SpawnRecorder {
	const recorder: SpawnRecorder = {
		frames: [],
		stderr: [],
		children: [],
		lastSpawn: undefined,
		spawn: (options) => {
			recorder.lastSpawn = options;
			const command = sandbox ? "/usr/bin/sandbox-exec" : options.command;
			const args = sandbox ? ["-p", LOOPBACK_ONLY_PROFILE, options.command, ...options.args] : options.args;
			const child = spawn(command, args, {
				cwd: options.cwd,
				env: options.env as NodeJS.ProcessEnv,
				stdio: ["pipe", "pipe", "pipe"],
				signal: options.signal,
			});
			recorder.children.push(child);
			const record = (dir: "in" | "out") =>
				lineSplitter((line) => {
					try {
						recorder.frames.push({ dir, at: Date.now(), frame: JSON.parse(line) as Record<string, unknown> });
					} catch {
						recorder.frames.push({ dir, at: Date.now(), frame: { unparsed: line } });
					}
				});
			child.stdout!.on("data", record("out"));
			child.stderr!.on("data", (chunk: Buffer) => recorder.stderr.push(chunk.toString()));
			const originalWrite = child.stdin!.write.bind(child.stdin!);
			const recordIn = record("in");
			child.stdin!.write = ((chunk: Buffer | string, ...rest: unknown[]) => {
				recordIn(chunk);
				return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
			}) as typeof child.stdin.write;
			return child as unknown as SdkSpawnedProcess;
		},
	};
	return recorder;
}

/** Resident set size in KiB of a pid (macOS/Linux `ps -o rss=`; prints no args or env). */
export function rssKiB(pid: number): Promise<number | undefined> {
	return new Promise((resolve) => {
		const ps = spawn("/bin/ps", ["-o", "rss=", "-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		ps.stdout.on("data", (chunk: Buffer) => {
			out += chunk.toString();
		});
		ps.on("close", () => {
			const value = Number.parseInt(out.trim(), 10);
			resolve(Number.isFinite(value) ? value : undefined);
		});
	});
}

/** Every file under `root`, relative, with sizes. */
export function listTree(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of entries) {
			const full = join(dir, name);
			const stats = statSync(full, { throwIfNoEntry: false });
			if (!stats) continue;
			if (stats.isDirectory()) walk(full);
			else out.push(`${relative(root, full)} (${stats.size} B)`);
		}
	};
	walk(root);
	return out.sort();
}

export function ensureDir(path: string): string {
	mkdirSync(path, { recursive: true });
	return path;
}

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

export function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
