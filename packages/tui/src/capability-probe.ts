/**
 * The startup capability probe (M07 §02).
 *
 * Five questions go out in one write, DA1 last:
 *
 *   CSI ? 2026 $ p   DECRQM sync output   → CSI ? 2026 ; Ps $ y
 *   CSI ? 2027 $ p   DECRQM graphemes     → CSI ? 2027 ; Ps $ y
 *   CSI ? u          kitty keyboard       → CSI ? flags u
 *   OSC 11 ; ? ST    background colour    → OSC 11 ; rgb:RRRR/GGGG/BBBB ST
 *   CSI c            DA1                  → CSI ? … c
 *
 * Every terminal answers DA1, so anything unanswered by the time its reply
 * arrives is unsupported. DECRQM Ps 1–3 means supported; 0 or 4 means not. No
 * DA1 reply within 200 ms: assume nothing and render plainly. Skipped under
 * TERM=dumb or when stdout is not a terminal. The answers (not the colour,
 * which follows light/dark) are cached per TERM_PROGRAM and its version.
 *
 * Inside tmux the questions go to tmux, unwrapped: tmux answers for itself,
 * which is what Relay needs to know.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseOscColorResponse, type Rgb } from "./terminal-colors.js";

export const CAPABILITY_PROBE_QUERY = "\x1b[?2026$p\x1b[?2027$p\x1b[?u\x1b]11;?\x1b\\\x1b[c";
export const CAPABILITY_PROBE_TIMEOUT_MS = 200;

export interface ProbedCapabilities {
	/** DEC mode 2026: synchronized output. */
	syncOutput: boolean;
	/** DEC mode 2027: grapheme clustering. */
	graphemes: boolean;
	/** The kitty keyboard protocol answered CSI ? u. */
	kittyKeyboard: boolean;
	/** The background colour, when OSC 11 was answered. Never cached. */
	background?: Rgb;
	/** Where these answers came from. */
	source: "probe" | "cache" | "timeout" | "skipped";
}

export const PLAIN_CAPABILITIES: ProbedCapabilities = {
	syncOutput: false,
	graphemes: false,
	kittyKeyboard: false,
	source: "skipped",
};

type ProbeReply =
	| { kind: "decrqm"; mode: number; value: number }
	| { kind: "kitty"; flags: number }
	| { kind: "background"; rgb: Rgb }
	| { kind: "da1" };

/** Reads one input sequence as a probe reply, or undefined when it is ordinary input. */
export function parseProbeReply(sequence: string): ProbeReply | undefined {
	let m = /^\x1b\[\?(\d+);(\d+)\$y$/.exec(sequence);
	if (m) return { kind: "decrqm", mode: Number(m[1]), value: Number(m[2]) };
	m = /^\x1b\[\?(\d+)u$/.exec(sequence);
	if (m) return { kind: "kitty", flags: Number(m[1]) };
	if (/^\x1b\[\?[\d;]*c$/.test(sequence)) return { kind: "da1" };
	const color = parseOscColorResponse(sequence);
	if (color?.kind === "background") return { kind: "background", rgb: color.rgb };
	return undefined;
}

/** Collects replies until DA1 says the terminal has answered everything it will. */
export class CapabilityProbe {
	private syncOutput = false;
	private graphemes = false;
	private kittyKeyboard = false;
	private background: Rgb | undefined;
	private finished = false;

	/** Feeds one input sequence; true when it was a probe reply and should not reach the app. */
	feed(sequence: string): boolean {
		if (this.finished) return false;
		const reply = parseProbeReply(sequence);
		if (!reply) return false;
		switch (reply.kind) {
			case "decrqm": {
				const supported = reply.value >= 1 && reply.value <= 3;
				if (reply.mode === 2026) this.syncOutput = supported;
				else if (reply.mode === 2027) this.graphemes = supported;
				else return false;
				return true;
			}
			case "kitty":
				this.kittyKeyboard = true;
				return true;
			case "background":
				this.background = reply.rgb;
				return true;
			case "da1":
				this.finished = true;
				return true;
		}
	}

	get done(): boolean {
		return this.finished;
	}

	result(source: ProbedCapabilities["source"] = "probe"): ProbedCapabilities {
		return {
			syncOutput: this.syncOutput,
			graphemes: this.graphemes,
			kittyKeyboard: this.kittyKeyboard,
			...(this.background ? { background: this.background } : {}),
			source,
		};
	}
}

/** The cache key: the terminal program and its version, e.g. "iTerm.app@3.5.10". Undefined when unknown. */
export function capabilityCacheKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const program = env.TERM_PROGRAM?.trim();
	if (!program) return undefined;
	return `${program}@${env.TERM_PROGRAM_VERSION?.trim() || "?"}`;
}

/** Whether the probe should run at all. */
export function shouldProbe(options: { isTTY?: boolean; env?: NodeJS.ProcessEnv } = {}): boolean {
	const env = options.env ?? process.env;
	if ((options.isTTY ?? process.stdout.isTTY) !== true) return false;
	return env.TERM !== "dumb";
}

type CacheFile = Record<string, Omit<ProbedCapabilities, "background" | "source">>;

export function readCachedCapabilities(cachePath: string, key: string): ProbedCapabilities | undefined {
	try {
		const file = JSON.parse(fs.readFileSync(cachePath, "utf8")) as CacheFile;
		const hit = file[key];
		if (!hit) return undefined;
		return {
			syncOutput: hit.syncOutput === true,
			graphemes: hit.graphemes === true,
			kittyKeyboard: hit.kittyKeyboard === true,
			source: "cache",
		};
	} catch {
		return undefined;
	}
}

export function writeCachedCapabilities(cachePath: string, key: string, caps: ProbedCapabilities): void {
	try {
		let file: CacheFile = {};
		try {
			file = JSON.parse(fs.readFileSync(cachePath, "utf8")) as CacheFile;
		} catch {
			// first write
		}
		file[key] = { syncOutput: caps.syncOutput, graphemes: caps.graphemes, kittyKeyboard: caps.kittyKeyboard };
		fs.mkdirSync(path.dirname(cachePath), { recursive: true });
		fs.writeFileSync(cachePath, `${JSON.stringify(file, null, 2)}\n`);
	} catch {
		// A cache that cannot be written only costs the next start a probe.
	}
}

export interface RunProbeOptions {
	write: (data: string) => void;
	/** Registers a sequence listener; returns true from it to swallow the sequence. Returns the unsubscribe. */
	listen: (onSequence: (sequence: string) => boolean) => () => void;
	env?: NodeJS.ProcessEnv;
	isTTY?: boolean;
	cachePath?: string;
	timeoutMs?: number;
}

/**
 * Asks the terminal what it can do. Resolves within `timeoutMs` (200 ms)
 * whatever happens; a timeout means "assume nothing".
 */
export function runCapabilityProbe(options: RunProbeOptions): Promise<ProbedCapabilities> {
	const env = options.env ?? process.env;
	if (!shouldProbe({ isTTY: options.isTTY, env })) return Promise.resolve({ ...PLAIN_CAPABILITIES });
	const key = capabilityCacheKey(env);
	if (key && options.cachePath) {
		const cached = readCachedCapabilities(options.cachePath, key);
		if (cached) return Promise.resolve(cached);
	}
	return new Promise((resolve) => {
		const probe = new CapabilityProbe();
		let settled = false;
		const finish = (caps: ProbedCapabilities) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			// Keep swallowing late replies for a moment so they never reach the editor.
			setTimeout(unlisten, 500).unref?.();
			if (caps.source === "probe" && key && options.cachePath) writeCachedCapabilities(options.cachePath, key, caps);
			resolve(caps);
		};
		const unlisten = options.listen((sequence) => {
			const swallowed = settled ? parseProbeReply(sequence) !== undefined : probe.feed(sequence);
			if (!settled && probe.done) finish(probe.result("probe"));
			return swallowed;
		});
		const timer = setTimeout(
			() => finish({ ...PLAIN_CAPABILITIES, source: "timeout" }),
			options.timeoutMs ?? CAPABILITY_PROBE_TIMEOUT_MS,
		);
		options.write(CAPABILITY_PROBE_QUERY);
	});
}
