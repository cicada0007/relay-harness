/**
 * KEEP THE MACHINE AWAKE WHILE TASKS RUN OR WAIT (D-107, the canvas's P2: "Leave it plugged in; Relay keeps it awake").
 *
 * While at least one task is working or waiting for its plan to reset, Relay holds one keep-awake for the whole
 * process: `caffeinate -i -w <pid>` on macOS (idle sleep is held off, and caffeinate ends by itself if Relay dies), and
 * `systemd-inhibit --what=idle:sleep … sleep infinity` on Linux where systemd is. It is let go when the last task ends.
 * Elsewhere, or when neither command is there, nothing is held and the log says so once. Relay stops only the one
 * process it started.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { findOnPath } from "../meta/arms/cli-process.js";

export interface KeepAwakeCommand {
	command: string;
	args: string[];
}

/** The command that holds this machine awake while it runs, or undefined where Relay has none. */
export function keepAwakeCommand(
	platform: NodeJS.Platform = process.platform,
	pid: number = process.pid,
	env: NodeJS.ProcessEnv = process.env,
): KeepAwakeCommand | undefined {
	if (platform === "darwin") {
		const command = findOnPath("caffeinate", env) ?? "/usr/bin/caffeinate";
		return { command, args: ["-i", "-w", String(pid)] };
	}
	if (platform === "linux") {
		const command = findOnPath("systemd-inhibit", env);
		if (!command) return undefined;
		return {
			command,
			args: [
				"--what=idle:sleep",
				"--who=Relay",
				"--why=Relay is working on or waiting to resume a task",
				"--mode=block",
				"sleep",
				"infinity",
			],
		};
	}
	return undefined;
}

/** What starts and stops the holding process. Tests replace it. */
export interface KeepAwakeSpawner {
	start(command: KeepAwakeCommand): { pid: number | undefined; stop(): void } | undefined;
}

const realSpawner: KeepAwakeSpawner = {
	start(command) {
		let child: ChildProcess;
		try {
			child = spawn(command.command, command.args, { stdio: "ignore", detached: false });
		} catch {
			return undefined;
		}
		child.on("error", () => undefined);
		child.unref();
		return {
			pid: child.pid,
			stop: () => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			},
		};
	},
};

/** One keep-awake for the process, held while any task holds it. */
export class KeepAwake {
	private holders = 0;
	private held: { pid: number | undefined; stop(): void } | undefined;
	private saidNone = false;

	constructor(
		private readonly options: {
			command?: KeepAwakeCommand | undefined | null;
			spawner?: KeepAwakeSpawner;
			log?: (line: string) => void;
		} = {},
	) {}

	/** Whether the machine is being held awake now. */
	get active(): boolean {
		return this.held !== undefined;
	}

	/** Holds the machine awake until the returned function is called (once; a second call does nothing). */
	acquire(): () => void {
		this.holders++;
		if (this.holders === 1) this.start();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.holders = Math.max(0, this.holders - 1);
			if (this.holders === 0) this.stop();
		};
	}

	private start(): void {
		const command = this.options.command === undefined ? keepAwakeCommand() : (this.options.command ?? undefined);
		if (!command) {
			if (!this.saidNone)
				this.options.log?.("this machine has no way Relay knows to keep it awake; leave it set not to sleep");
			this.saidNone = true;
			return;
		}
		this.held = (this.options.spawner ?? realSpawner).start(command);
		if (this.held) this.options.log?.(`keeping this machine awake while tasks work or wait (${command.command})`);
	}

	private stop(): void {
		const held = this.held;
		this.held = undefined;
		held?.stop();
	}
}

let shared: KeepAwake | undefined;

/** The process's one keep-awake. */
export function sharedKeepAwake(log?: (line: string) => void): KeepAwake {
	shared ??= new KeepAwake(log ? { log } : {});
	return shared;
}
