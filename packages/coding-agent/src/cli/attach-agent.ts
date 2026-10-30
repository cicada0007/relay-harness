/**
 * M06 · HOSTING AN AGENT'S OWN SCREEN IN A REAL PTY (the C-g slice, the canvas match, 30 Oct 2026). `relay attach
 * <task> <agent>` (and `/attach` in the chat or the watch view) runs the agent's official CLI, unmodified, in a real
 * pseudo-terminal Relay owns, and draws only one row of its own, at the bottom, outside the child's PTY:
 *
 *     ╭ claude's own screen, byte for byte ─────────────────────────────╮
 *     │ …                                                               │
 *     ╰─────────────────────────────────────────────────────────────────╯
 *     attached · claude · upload-limits · keys go to claude · ctrl+] d detach · ctrl+] b board
 *
 * - **The child sees a terminal one row shorter** (rows − 1): its PTY is sized so, and a scroll region keeps its output
 *   off the last row, so Relay never overdraws it. On a resize the PTY is resized (the child gets SIGWINCH) and the row
 *   is drawn again, at most once per frame.
 * - **Every key and paste is the child's, byte for byte** (ctrl+c, esc, ctrl+o, ctrl+t, ctrl+r, shift+tab, enter), except
 *   the leader `ctrl+]` (0x1D): within `LEADER_WAIT_MS` its second key is Relay's: `d` detach (nothing is sent to the
 *   child), `b` the board, `n` the next agent, `s` stop this agent (asks y/n), `l` the task's log, and `ctrl+]` again
 *   sends one ctrl+] to the child.
 * - **PTY bytes are drawn, never parsed**: the board's state comes only from the task's log (claude's stream-json and
 *   the codex protocol, E1).
 * - **Which screen**: the agent's own session in its sandbox copy (`claude --continue`, `codex resume --last`, run in
 *   `<queue>/meta/arms/<task>/<arm>`), once it has stopped. While its run is still working headless, a second session
 *   on the same copy would race it, so Relay says so and offers `/watch` instead (the running agent's TUI needs the
 *   runner to host it, which this slice does not change).
 * - The PTY is Bun's (`Bun.spawn` with `terminal`), which the relay binary is built on; elsewhere attach says it needs it.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TaskLogEntry } from "@relay/supervisor";
import { armWorktreeDir } from "../core/meta/arms/run-arms.js";
import {
	LEADER_KEY,
	LEADER_WAIT_MS,
	type LeaderAction,
	leaderAction,
} from "../modes/interactive/components/full-view.js";

/** A child running in a PTY. */
export interface PtyChild {
	write(data: string | Uint8Array): void;
	resize(columns: number, rows: number): void;
	kill(): void;
	exited: Promise<number>;
}

export type SpawnPty = (
	command: string[],
	options: { cwd: string; columns: number; rows: number; env: NodeJS.ProcessEnv; onData: (bytes: Uint8Array) => void },
) => PtyChild;

/** Bun's real PTY, or undefined where Relay is not running on Bun. */
export function bunPty(): SpawnPty | undefined {
	const bun = (globalThis as { Bun?: { spawn: (...args: unknown[]) => unknown } }).Bun;
	if (!bun) return undefined;
	return (command, options) => {
		const proc = bun.spawn(command, {
			cwd: options.cwd,
			env: options.env,
			terminal: {
				cols: options.columns,
				rows: options.rows,
				data: (_terminal: unknown, bytes: Uint8Array) => options.onData(bytes),
			},
		}) as {
			terminal: { write(data: string | Uint8Array): void; resize(cols: number, rows: number): void };
			kill(): void;
			exited: Promise<number>;
		};
		return {
			write: (data) => proc.terminal.write(data),
			resize: (columns, rows) => proc.terminal.resize(columns, rows),
			kill: () => proc.kill(),
			exited: proc.exited,
		};
	};
}

/** The terminal Relay draws on while attached. */
export interface AttachTerminal {
	columns(): number;
	rows(): number;
	write(data: string | Uint8Array): void;
	/** Raw key bytes, as typed. Returns how to stop listening. */
	onInput(listener: (data: string) => void): () => void;
	onResize(listener: () => void): () => void;
	now(): number;
}

export interface AttachInput {
	task: string;
	agent: string;
	cwd: string;
	command: string[];
	env?: NodeJS.ProcessEnv;
	spawn: SpawnPty;
	terminal: AttachTerminal;
	/** The leader's actions that are not detach: the board, the next agent, stop, the log. */
	onLeader?: (action: Exclude<LeaderAction, "detach" | "literal">) => void;
}

/** M06's one row of Relay's own, at the bottom, outside the child's PTY. */
export function chromeRow(task: string, agent: string, columns: number): string {
	const words = `attached · ${agent} · ${task} · keys go to ${agent} · ctrl+] d detach · ctrl+] b board`;
	const cut = [...words].slice(0, Math.max(0, columns)).join("");
	return `\x1b[2m${cut}\x1b[22m`;
}

/**
 * Hosts the child until it exits or the person detaches. Resolves with why it ended: "detach", or "exited" with the
 * child's own exit (the agent's CLI quit).
 */
export async function attachToAgent(input: AttachInput): Promise<"detach" | "exited"> {
	const { terminal } = input;
	const size = () => ({ columns: terminal.columns(), rows: Math.max(2, terminal.rows()) });
	const drawChrome = () => {
		const { columns, rows } = size();
		// The scroll region keeps the child's output off the last row; the row is drawn there, the cursor put back.
		terminal.write(
			`\x1b7\x1b[1;${rows - 1}r\x1b[${rows};1H\x1b[2K${chromeRow(input.task, input.agent, columns)}\x1b8`,
		);
	};
	const start = size();
	terminal.write("\x1b[2J\x1b[H");
	drawChrome();
	const child = input.spawn(input.command, {
		cwd: input.cwd,
		columns: start.columns,
		rows: start.rows - 1,
		env: input.env ?? process.env,
		onData: (bytes) => terminal.write(bytes),
	});
	let leaderAt: number | undefined;
	let finish: (why: "detach" | "exited") => void = () => {};
	const ended = new Promise<"detach" | "exited">((resolve) => {
		finish = resolve;
	});
	let resizeQueued = false;
	const stopResize = terminal.onResize(() => {
		if (resizeQueued) return;
		resizeQueued = true;
		// At most one resize per frame (M06).
		setTimeout(() => {
			resizeQueued = false;
			const { columns, rows } = size();
			child.resize(columns, rows - 1);
			drawChrome();
		}, 16);
	});
	const stopInput = terminal.onInput((data) => {
		const now = terminal.now();
		if (leaderAt !== undefined && now - leaderAt <= LEADER_WAIT_MS) {
			leaderAt = undefined;
			const action = leaderAction(data);
			if (action === "literal") child.write(LEADER_KEY);
			else if (action === "detach") finish("detach");
			else if (action) input.onLeader?.(action);
			else child.write(data);
			return;
		}
		if (data === LEADER_KEY) {
			leaderAt = now;
			return;
		}
		leaderAt = undefined;
		child.write(data);
	});
	void child.exited.then(() => finish("exited"));
	const why = await ended;
	stopInput();
	stopResize();
	// Detach sends nothing to the child; leaving its screen ends this session of it, never the task's run.
	if (why === "detach") child.kill();
	terminal.write(`\x1b[r\x1b[${size().rows};1H\x1b[2K\r\n`);
	return why;
}

/** The agent's own CLI, resuming its own session in its copy: `claude --continue`, `codex resume --last`. */
export function resumeCommand(agent: string): string[] | undefined {
	if (agent === "claude") return ["claude", "--continue"];
	if (agent === "codex") return ["codex", "resume", "--last"];
	return undefined;
}

/** `<queue>/meta/arms/<task>/<arm>`: the agent's copy, from the arm id its start line names. */
export function agentCopy(
	queueDir: string,
	taskId: string,
	agent: string,
	log: readonly TaskLogEntry[],
): string | undefined {
	const start = [...log].reverse().find((entry) => entry.kind === "start" && entry.actor === agent && entry.arm);
	if (!start?.arm) return undefined;
	const dir = armWorktreeDir(join(queueDir, "meta", "arms"), taskId, start.arm);
	return existsSync(dir) ? dir : undefined;
}

/** Why attach cannot open this agent's screen now, in one sentence, or undefined when it can. */
export function attachRefusal(input: {
	task: string;
	agent: string;
	running: boolean;
	copy: string | undefined;
	pty: boolean;
}): string | undefined {
	if (!resumeCommand(input.agent))
		return `${input.agent} has no screen of its own to attach to; /watch ${input.task} follows it.`;
	if (input.running) {
		return `${input.agent} is working headless in its sandbox; a second session on the same copy would race it. /watch ${input.task} follows it, and its screen opens here once it stops.`;
	}
	if (!input.copy) return `${input.agent}'s copy of ${input.task} is gone, so there is no session to open.`;
	if (!input.pty) return "Attaching needs the relay binary's own terminal (Bun); run the installed relay.";
	return undefined;
}

/** The process's own terminal, in raw mode while attached. */
export function processTerminal(): AttachTerminal {
	return {
		columns: () => process.stdout.columns ?? 80,
		rows: () => process.stdout.rows ?? 24,
		write: (data) => {
			process.stdout.write(data);
		},
		onInput: (listener) => {
			const wasRaw = process.stdin.isTTY ? process.stdin.isRaw : false;
			if (process.stdin.isTTY) process.stdin.setRawMode(true);
			const handler = (chunk: Buffer) => listener(chunk.toString("utf8"));
			process.stdin.on("data", handler);
			process.stdin.resume();
			return () => {
				process.stdin.off("data", handler);
				if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
				process.stdin.pause();
			};
		},
		onResize: (listener) => {
			process.stdout.on("resize", listener);
			return () => process.stdout.off("resize", listener);
		},
		now: () => Date.now(),
	};
}

/** What `relay attach <task> <agent>` found: why it cannot attach, or it attached and how that ended. */
export type TaskAttach = { refused: string } | { ended: "detach" | "exited" };

/** `relay attach <task> <agent>`: the agent's own screen (M06), or the one sentence that says why not. */
export async function attachTaskAgent(
	ref: string,
	agent: string,
	cwd: string,
	deps: { spawn?: SpawnPty; terminal?: AttachTerminal } = {},
): Promise<TaskAttach> {
	const [{ queueTaskPorts }, { matchTask }, { followUpQueue }, { readTaskLog }] = await Promise.all([
		import("./task-ports.js"),
		import("./task-verbs.js"),
		import("./task-follow-up.js"),
		import("@relay/supervisor"),
	]);
	const board = await queueTaskPorts(cwd).board();
	const view = board ? matchTask(board.views, ref) : undefined;
	if (!board || !view) return { refused: `No task "${ref}" here. relay status lists them.` };
	const arm = view.arms.find((each) => each.name === agent);
	if (!arm) return { refused: `${agent} is not one of ${view.name}'s agents.` };
	const queue = await followUpQueue(cwd);
	const log = board.logs?.[view.id] ?? (queue ? await readTaskLog(queue.dir, view.id).catch(() => []) : []);
	const copy = queue ? agentCopy(queue.dir, view.id, agent, log) : undefined;
	const spawn = deps.spawn ?? bunPty();
	const refused = attachRefusal({
		task: view.name,
		agent,
		running: !arm.ended && (view.state === "running" || view.state === "needs-answer"),
		copy,
		pty: spawn !== undefined,
	});
	if (refused || !spawn || !copy) return { refused: refused ?? "Nothing to attach to." };
	const command = resumeCommand(agent)!;
	const ended = await attachToAgent({
		task: view.name,
		agent,
		cwd: copy,
		command,
		spawn,
		terminal: deps.terminal ?? processTerminal(),
	});
	return { ended };
}
