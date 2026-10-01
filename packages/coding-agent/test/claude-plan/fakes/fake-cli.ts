import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import type { SdkSpawnedProcess, SdkSpawnOptions } from "../../../src/core/claude-plan/port.js";

/**
 * Layer b: a fake Claude Code child process for the SDK's
 * `spawnClaudeCodeProcess` option. It replays a stream-json transcript the
 * spike recorded from the real 2.1.286 binary (fixtures/*.jsonl, one
 * `{dir, frame}` per line: "in" = SDK -> CLI stdin, "out" = CLI stdout).
 *
 * Replay walks the transcript in order. "out" frames are written to stdout.
 * Each "in" frame waits for the next stdin frame of the same kind; the SDK's
 * own control request ids are random per run, so recorded ids are remapped
 * onto the live ones before the matching control_response is written.
 * Control requests the recording does not expect get an empty success reply.
 */

export interface FixtureFrame {
	dir: "in" | "out";
	frame: Record<string, unknown>;
}

export function loadFixture(path: string): FixtureFrame[] {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line) as FixtureFrame);
}

function kindOf(frame: Record<string, unknown>): string {
	const type = String(frame.type);
	if (type === "control_request") {
		const request = frame.request as { subtype?: string } | undefined;
		return `control_request:${request?.subtype ?? "?"}`;
	}
	return type;
}

function requestIdOf(frame: Record<string, unknown>): string | undefined {
	if (frame.type === "control_request") return frame.request_id as string | undefined;
	if (frame.type === "control_response") {
		return (frame.response as { request_id?: string } | undefined)?.request_id;
	}
	return undefined;
}

export class FakeClaudeProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly received: Array<Record<string, unknown>> = [];
	readonly errors: string[] = [];
	killed = false;
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;

	private readonly incoming: Array<Record<string, unknown>> = [];
	private wake: (() => void) | undefined;
	private stdinEnded = false;
	private readonly idMap = new Map<string, string>();
	private exited = false;

	constructor(
		private readonly frames: FixtureFrame[],
		readonly spawnOptions?: SdkSpawnOptions,
	) {
		super();
		let buffer = "";
		this.stdin.on("data", (chunk: Buffer) => {
			buffer += chunk.toString();
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) this.accept(JSON.parse(line) as Record<string, unknown>);
				index = buffer.indexOf("\n");
			}
		});
		this.stdin.on("finish", () => {
			this.stdinEnded = true;
			this.poke();
		});
		void this.run();
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		if (this.exited) return false;
		this.killed = true;
		this.finish(null, signal);
		return true;
	}

	private accept(frame: Record<string, unknown>) {
		this.received.push(frame);
		this.incoming.push(frame);
		this.poke();
	}

	private poke() {
		const wake = this.wake;
		this.wake = undefined;
		wake?.();
	}

	private write(frame: Record<string, unknown>) {
		if (this.exited) return;
		this.stdout.write(`${JSON.stringify(frame)}\n`);
	}

	private remapOut(frame: Record<string, unknown>): Record<string, unknown> {
		if (frame.type !== "control_response") return frame;
		const response = frame.response as { request_id?: string };
		const live = response.request_id ? this.idMap.get(response.request_id) : undefined;
		return live ? { ...frame, response: { ...response, request_id: live } } : frame;
	}

	private answerUnexpected(frame: Record<string, unknown>) {
		if (frame.type !== "control_request") return false;
		this.write({
			type: "control_response",
			response: { subtype: "success", request_id: frame.request_id, response: {} },
		});
		return true;
	}

	/** Wait for a stdin frame of `kind`; undefined when stdin ended first. */
	private async next(kind: string, laterKinds: Set<string>): Promise<Record<string, unknown> | undefined> {
		for (;;) {
			const index = this.incoming.findIndex((frame) => kindOf(frame) === kind);
			if (index >= 0) {
				const [frame] = this.incoming.splice(index, 1);
				return frame;
			}
			for (let i = this.incoming.length - 1; i >= 0; i--) {
				if (laterKinds.has(kindOf(this.incoming[i]))) continue;
				if (this.answerUnexpected(this.incoming[i])) this.incoming.splice(i, 1);
			}
			if (this.stdinEnded || this.exited) return undefined;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
	}

	private async run() {
		for (let cursor = 0; cursor < this.frames.length; cursor++) {
			const { dir, frame } = this.frames[cursor];
			if (this.exited) return;
			if (dir === "out") {
				this.write(this.remapOut(frame));
				continue;
			}
			const laterKinds = new Set(
				this.frames
					.slice(cursor + 1)
					.filter((f) => f.dir === "in")
					.map((f) => kindOf(f.frame)),
			);
			const live = await this.next(kindOf(frame), laterKinds);
			if (!live) break;
			const recordedId = requestIdOf(frame);
			const liveId = requestIdOf(live);
			if (frame.type === "control_request" && recordedId && liveId) this.idMap.set(recordedId, liveId);
		}
		// Transcript exhausted: answer stray control requests until stdin closes.
		while (!this.stdinEnded && !this.exited) {
			for (const frame of this.incoming.splice(0)) {
				if (!this.answerUnexpected(frame) && frame.type === "user") {
					this.errors.push("user message after the end of the recorded transcript");
				}
			}
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
		this.finish(0, null);
	}

	private finish(code: number | null, signal: NodeJS.Signals | null) {
		if (this.exited) return;
		this.exited = true;
		this.exitCode = code;
		this.signalCode = signal;
		this.stdout.end();
		setImmediate(() => this.emit("exit", code, signal));
	}
}

export interface FakeClaudeSpawn {
	spawn: (options: SdkSpawnOptions) => SdkSpawnedProcess;
	processes: FakeClaudeProcess[];
	readonly errors: string[];
}

export function createFakeClaudeSpawn(frames: FixtureFrame[]): FakeClaudeSpawn {
	const processes: FakeClaudeProcess[] = [];
	return {
		processes,
		get errors() {
			return processes.flatMap((p) => p.errors);
		},
		spawn: (options) => {
			const child = new FakeClaudeProcess(frames, options);
			options.signal.addEventListener("abort", () => child.kill("SIGTERM"), { once: true });
			processes.push(child);
			return child as unknown as SdkSpawnedProcess;
		},
	};
}
