/**
 * THE SERVICES THE TESTS NEED: UP BEFORE THEM, DOWN AFTER (REPO-08; LOGIN_BUILD §5.3, LOGIN_PLAN §8 "tests need a
 * service").
 *
 * The blueprint's explicit `services` say how to start each one: `docker compose -f <file> up -d <name>` unless a person
 * wrote another command. Setup, Verify now and each task attempt's gates start them in the clean checkout the test
 * commands run in, just before those commands, wait until they are ready, and bring them down after. Only the test
 * commands need them: install, lint and build run as they always have. A service a file lists the old way, with no
 * start command, is never started (blueprint.ts): upgrading relay starts nobody's containers.
 *
 * ── WITHOUT DOCKER ──
 *
 * When `docker compose version` does not answer, nothing is started and the test commands that need the services are
 * not verified on this machine: setup marks them `needs services: not verified here` and keeps them out of the gates,
 * as it keeps any command it could not verify (D-09), and runs the rest. It says so once.
 *
 * ── A COMPOSE PROJECT OF RELAY'S OWN ──
 *
 * Every start runs with COMPOSE_PROJECT_NAME set to a name made for that one session (`relay-<hex>`), and so do the test
 * commands while the services are up. Compose puts every container, network and volume it makes under that name, so
 * `docker compose down` for it removes what relay started and nothing else: not the developer's own stack from the same
 * file, and not another task's. A test script's own `docker compose exec` reaches relay's containers too.
 *
 * ── NEVER LEFT RUNNING ──
 *
 * `stop` brings down whatever `start` tried, the start that failed or was stopped halfway included, and it takes no
 * abort signal: a run that is being stopped still brings its services down. A process that exits with services up (a
 * second Ctrl+C forces `process.exit`) brings them down on its way out, blocking. And a process that cannot, because it
 * was killed outright or a second Ctrl+C took the default action, leaves a watcher behind: a small detached shell,
 * started with the services, that waits for this process to be gone and then brings them down. Only a machine that
 * goes down can leave them; `docker compose ls` lists them by their `relay-` names.
 *
 * ── ONE SET AT A TIME ──
 *
 * A compose file usually publishes fixed host ports, so two sets of the same services cannot be up at once. Within one
 * process, a session waits for the one before it to come down: a run checking two tasks side by side checks them one
 * after the other while their services are up.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { type BlueprintService, isComposeStart } from "./blueprint.js";
import { type CommandOptions, commandSucceeded, type GateRun, runCommand } from "./gates.js";
import { formatSetupDuration, formatSetupLine } from "./setup.js";

/** What says whether Docker Compose is on this machine. It starts nothing and needs no running daemon. */
export const DOCKER_CHECK = "docker compose version";

/** Where the services' lines go in setup's columns. */
const SERVICES_FIELD = "services";

/** How long each step may take. Pulling an image is the slow one. */
export interface ServiceTiming {
	checkTimeoutMs: number;
	startTimeoutMs: number;
	/** How long a service with a healthcheck may take to report healthy. */
	readyTimeoutMs: number;
	pollMs: number;
	/** The short fixed wait for services with no healthcheck, and for start commands that are not compose's. */
	settleMs: number;
	stopTimeoutMs: number;
}

export const SERVICE_TIMING: ServiceTiming = {
	checkTimeoutMs: 15_000,
	startTimeoutMs: 10 * 60_000,
	readyTimeoutMs: 2 * 60_000,
	pollMs: 1_000,
	settleMs: 2_000,
	stopTimeoutMs: 2 * 60_000,
};

/**
 * Runs the commands that check for Docker and start and stop services. Tests replace it, so no test starts a container
 * or runs `docker` at all.
 */
export interface DockerRunner {
	run(command: string, cwd: string, options: CommandOptions): Promise<GateRun>;
	/** The same, blocking: only for bringing services down as the process exits, when nothing asynchronous runs. */
	runSync(command: string, cwd: string, options: { timeoutMs: number; env?: Record<string, string> }): void;
	/**
	 * Runs `commands` once this process is gone, if it goes before the returned function is called: what brings the
	 * services down after a SIGKILL, a crash, or a second Ctrl+C that took the default action.
	 */
	watch(commands: readonly string[], cwd: string, env: Record<string, string>): () => void;
}

/** How often the watcher looks for this process. */
const WATCH_SECONDS = 1;

/** The shell, as every other blueprint command runs. */
export const SHELL_DOCKER: DockerRunner = {
	run: runCommand,
	runSync(command, cwd, options) {
		spawnSync(command, {
			cwd,
			shell: true,
			stdio: "ignore",
			timeout: options.timeoutMs,
			env: options.env ? { ...process.env, ...options.env } : process.env,
		});
	},
	watch: (commands, cwd, env) => watchProcess(process.pid, commands, cwd, env),
};

/**
 * Runs `commands` in a shell once the process `pid` is gone, unless the returned function is called first. The shell is
 * detached, in a session of its own, so neither the terminal's Ctrl+C nor its closing reaches it, and it outlives `pid`.
 */
export function watchProcess(
	pid: number,
	commands: readonly string[],
	cwd: string,
	env: Record<string, string>,
): () => void {
	// Windows has no `kill -0` to wait with; the exit hook is all it gets.
	if (process.platform === "win32" || commands.length === 0) return () => undefined;
	const script = `while kill -0 ${pid} 2>/dev/null; do sleep ${WATCH_SECONDS}; done; ${commands.join("; ")}`;
	const watcher = spawn("/bin/sh", ["-c", script], {
		cwd,
		env: { ...process.env, ...env },
		detached: true,
		stdio: "ignore",
	});
	watcher.on("error", () => undefined);
	watcher.unref();
	return () => {
		try {
			if (watcher.pid !== undefined) process.kill(watcher.pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	};
}

/** Whether `docker compose version` answers here. */
export async function dockerAvailable(
	runner: DockerRunner,
	cwd: string,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<boolean> {
	const run = await runner.run(DOCKER_CHECK, cwd, {
		timeoutMs: options.timeoutMs ?? SERVICE_TIMING.checkTimeoutMs,
		...(options.signal ? { signal: options.signal } : {}),
	});
	return commandSucceeded(run);
}

/**
 * Whether Docker is here, asked once for a whole setup or run, and whether that it is not has been said yet: it is said
 * once, however many commands it keeps from running.
 */
export class DockerCheck {
	private answer: Promise<boolean> | undefined;
	private told = false;

	constructor(
		readonly runner: DockerRunner = SHELL_DOCKER,
		private readonly cwd: string = process.cwd(),
	) {}

	available(signal?: AbortSignal): Promise<boolean> {
		this.answer ??= dockerAvailable(this.runner, this.cwd, signal ? { signal } : {});
		return this.answer;
	}

	/** True the first time only, for the one line that says Docker is not here. */
	tellOnce(): boolean {
		if (this.told) return false;
		this.told = true;
		return true;
	}
}

/** The line said once when Docker is not here, naming the services and what is not verified because of it. */
export function dockerMissingLine(services: readonly BlueprintService[], commands: readonly string[]): string {
	return `Docker is not available here (\`${DOCKER_CHECK}\` did not answer), so ${serviceNames(services)} ${services.length === 1 ? "is" : "are"} not started, and the test ${commands.length === 1 ? "command that needs" : "commands that need"} ${services.length === 1 ? "it is" : "them are"} not verified here: ${commands.map((command) => `\`${command}\``).join(", ")}`;
}

/** Why a test command waits (REPO-08), as the file's note, setup.json and the panel say it. */
export function needsServicesReason(services: readonly BlueprintService[], why: string): string {
	return `needs ${serviceNames(services)}, and ${why}`;
}

/** Why the services are not up when Docker is not here, for `needsServicesReason`. */
export const DOCKER_MISSING = `Docker is not available here (\`${DOCKER_CHECK}\` did not answer)`;

export function serviceNames(services: readonly BlueprintService[]): string {
	return services.map((service) => service.name).join(", ");
}

/** A container as `docker compose ps --format json` describes it. */
export interface ContainerState {
	service: string;
	/** `running`, `created`, `restarting`, `exited`, `dead`. */
	state: string;
	/** `healthy`, `unhealthy`, `starting`, or empty for a container with no healthcheck. */
	health: string;
	exitCode?: number;
}

/**
 * The containers `docker compose ps --format json` lists: a JSON array before Compose 2.21, one object per line since.
 * Compose's warnings share the output, so only lines that look like JSON are read. Undefined when nothing could be.
 */
export function parseComposePs(output: string): ContainerState[] | undefined {
	const lines = output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.startsWith("{") || line.startsWith("["));
	const states: ContainerState[] = [];
	for (const line of lines) {
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			return undefined;
		}
		for (const item of Array.isArray(value) ? value : [value]) {
			if (typeof item !== "object" || item === null) continue;
			const record = item as Record<string, unknown>;
			const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "");
			states.push({
				service: text("Service"),
				state: text("State").toLowerCase(),
				health: text("Health").toLowerCase(),
				...(typeof record.ExitCode === "number" ? { exitCode: record.ExitCode } : {}),
			});
		}
	}
	return states;
}

export type Readiness =
	| { state: "ready"; healthchecks: boolean }
	| { state: "waiting"; on: string[] }
	| { state: "failed"; reason: string };

/**
 * Whether the project's containers are ready: none still starting, and none unhealthy or crashed. A container that
 * exited 0 is a one-off, such as a migration, and counts as done.
 */
export function readiness(states: readonly ContainerState[]): Readiness {
	const names = (list: readonly ContainerState[]) => [...new Set(list.map((entry) => entry.service || "?"))];
	const unhealthy = states.filter((entry) => entry.health === "unhealthy");
	if (unhealthy.length > 0) {
		return { state: "failed", reason: `${names(unhealthy).join(", ")} unhealthy` };
	}
	const crashed = states.filter(
		(entry) =>
			entry.state === "dead" || (entry.state === "exited" && entry.exitCode !== undefined && entry.exitCode !== 0),
	);
	if (crashed.length > 0) {
		const codes = crashed.map((entry) => `${entry.service || "?"} exited ${entry.exitCode ?? "without a code"}`);
		return { state: "failed", reason: codes.join(", ") };
	}
	const waiting = states.filter(
		(entry) => entry.health === "starting" || entry.state === "created" || entry.state === "restarting",
	);
	if (waiting.length > 0) {
		return { state: "waiting", on: names(waiting) };
	}
	return { state: "ready", healthchecks: states.some((entry) => entry.health !== "") };
}

/** A compose start's words before `up`: the program and its global flags (`-f`, `--profile`, `--env-file`). */
function composeGlobal(start: string): string {
	const words = start.trim().split(/\s+/u);
	return words.slice(0, words.indexOf("up")).join(" ");
}

/** What brings down what `started` started: each `stop`, and compose's `down` for each compose start, last first. */
export function downCommands(started: readonly BlueprintService[]): string[] {
	const commands: string[] = [];
	for (const service of [...started].reverse()) {
		if (service.stop) commands.push(service.stop);
		if (isComposeStart(service.start))
			commands.push(`${composeGlobal(service.start)} down --volumes --remove-orphans`);
	}
	return [...new Set(commands)];
}

export interface ServiceSessionOptions {
	services: readonly BlueprintService[];
	/** The checkout's root: the start commands name compose files from there. */
	cwd: string;
	runner?: DockerRunner;
	/** The environment the blueprint's commands run with; the session adds its compose project. */
	env?: Record<string, string>;
	/** Stops a start or the wait for readiness. Bringing the services down never listens to it. */
	signal?: AbortSignal;
	/** Receives each timed line: a service started or not, ready or not, and the services brought down. */
	log?: (line: string) => void;
	timing?: Partial<ServiceTiming>;
}

export interface ServicesUp {
	ok: boolean;
	/** The services up and ready, by name. Empty unless `ok`. */
	up: string[];
	/** What did not come up, in one line: `postgres did not start: exit 1 (port is already allocated)`. */
	failure?: string;
	/** The start commands' runs, in order, and the wait's when it failed: the last one is what went wrong. */
	runs: GateRun[];
}

/** The sessions with services that may be up, for the process's way out. */
const live = new Set<ServiceSession>();
let watchingExit = false;
/** Each session waits for the one before it to bring its services down. */
let turns: Promise<void> = Promise.resolve();

/** Brings down every session's services, blocking. What the process does on its way out; tests call it themselves. */
export function bringDownLiveServices(): void {
	for (const session of [...live]) {
		session.stopNow();
	}
}

function watchExit(): void {
	if (watchingExit) return;
	watchingExit = true;
	process.on("exit", bringDownLiveServices);
}

/** The blueprint's services for one set of test commands: `start`, the test commands with `env`, then `stop`. */
export class ServiceSession {
	/** The compose project everything this session starts goes under. */
	readonly project = `relay-${randomBytes(4).toString("hex")}`;
	private readonly timing: ServiceTiming;
	private readonly runner: DockerRunner;
	private readonly started: BlueprintService[] = [];
	private release: (() => void) | undefined;
	/** The services being brought down, once `stop` was called. */
	private stopping: Promise<void> | undefined;
	/** Brought down, by `stop` or on the process's way out. */
	private down = false;
	/** Ends the watcher that brings the services down if this process dies first. */
	private unwatch: (() => void) | undefined;

	constructor(private readonly options: ServiceSessionOptions) {
		this.timing = { ...SERVICE_TIMING, ...options.timing };
		this.runner = options.runner ?? SHELL_DOCKER;
	}

	/** What the test commands run with while the services are up, so compose in a test reaches this project. */
	get env(): Record<string, string> {
		return { ...this.options.env, COMPOSE_PROJECT_NAME: this.project };
	}

	/**
	 * Starts each service in order and waits until they are ready. Resolves with what went wrong rather than throwing;
	 * it throws only when stopped. Either way the caller calls `stop`, in a `finally`.
	 */
	async start(): Promise<ServicesUp> {
		const { signal, log } = this.options;
		// Waiting for another session's services to come down, since both may want the same host ports.
		const before = turns;
		let release!: () => void;
		turns = before.then(() => new Promise<void>((resolve) => (release = resolve)));
		await before;
		this.release = release;
		live.add(this);
		watchExit();
		// Every service's down, before any starts: a process killed during a start still has its containers removed.
		this.unwatch = this.runner.watch(downCommands(this.options.services), this.options.cwd, this.env);
		const runs: GateRun[] = [];
		for (const service of this.options.services) {
			signal?.throwIfAborted();
			// Counted before it runs: a start stopped halfway may have made containers, and `stop` must reach them.
			this.started.push(service);
			const run = await this.runner.run(service.start, this.options.cwd, {
				timeoutMs: this.timing.startTimeoutMs,
				...(signal ? { signal } : {}),
				env: this.env,
			});
			runs.push(run);
			signal?.throwIfAborted();
			const passed = commandSucceeded(run);
			log?.(
				formatSetupLine(
					passed ? "✓" : "✗",
					SERVICES_FIELD,
					service.start,
					passed ? "up" : outcomeOf(run),
					formatSetupDuration(run.durationMs),
				),
			);
			if (!passed) {
				return { ok: false, up: [], failure: `${service.name} did not start: ${describeRun(run)}`, runs };
			}
		}
		const names = this.options.services.map((service) => service.name);
		const waited = await this.waitUntilReady();
		if (!waited.ok) {
			log?.(
				formatSetupLine(
					"✗",
					SERVICES_FIELD,
					names.join(", "),
					waited.reason,
					formatSetupDuration(waited.durationMs),
				),
			);
			const run: GateRun = {
				command: `waiting for ${names.join(", ")}`,
				exitCode: null,
				timedOut: waited.timedOut,
				durationMs: waited.durationMs,
				output: waited.reason,
			};
			return {
				ok: false,
				up: [],
				failure: `${names.join(", ")} did not get ready: ${waited.reason}`,
				runs: [...runs, run],
			};
		}
		log?.(
			formatSetupLine(
				"✓",
				SERVICES_FIELD,
				names.join(", "),
				waited.healthchecks ? "ready (healthy)" : "ready",
				formatSetupDuration(waited.durationMs),
			),
		);
		return { ok: true, up: names, runs };
	}

	/**
	 * Brings down what `start` tried, and lets the next session start. Never throws, and does it once however often it
	 * is called. It takes no abort signal: a run being stopped still brings its services down.
	 */
	stop(): Promise<void> {
		this.stopping ??= this.bringDown();
		return this.stopping;
	}

	private async bringDown(): Promise<void> {
		// Already brought down on the process's way out.
		if (this.down) return;
		try {
			const commands = downCommands(this.started);
			if (commands.length === 0) return;
			const startedAt = Date.now();
			const failed: string[] = [];
			for (const command of commands) {
				const run = await this.runner
					.run(command, this.options.cwd, { timeoutMs: this.timing.stopTimeoutMs, env: this.env })
					.catch(
						(error: unknown): GateRun => ({
							command,
							exitCode: null,
							timedOut: false,
							durationMs: 0,
							output: error instanceof Error ? error.message : String(error),
						}),
					);
				if (!commandSucceeded(run)) failed.push(`\`${command}\` ${describeRun(run)}`);
			}
			const names = serviceNames(this.started);
			this.options.log?.(
				failed.length === 0
					? `brought the services down: ${names} (${formatSetupDuration(Date.now() - startedAt)})`
					: `could not bring the services down: ${failed.join("; ")}. \`docker compose -p ${this.project} down --volumes\` removes what is left`,
			);
		} finally {
			this.down = true;
			this.unwatch?.();
			live.delete(this);
			this.release?.();
		}
	}

	/**
	 * `stop`, blocking, for the process's way out: every command is run, and nothing is logged. It runs even while `stop`
	 * is under way, since the exit ends that as it stands: a second `down` for the same project does no harm.
	 */
	stopNow(): void {
		if (this.down) return;
		this.down = true;
		for (const command of downCommands(this.started)) {
			try {
				this.runner.runSync(command, this.options.cwd, { timeoutMs: this.timing.stopTimeoutMs, env: this.env });
			} catch {
				// Nothing more can be done on the way out; the next command is still tried.
			}
		}
		this.unwatch?.();
		live.delete(this);
		this.release?.();
	}

	/**
	 * Waits until compose says the containers are ready: none starting, none unhealthy or crashed. Containers with a
	 * healthcheck are waited for up to `readyTimeoutMs`; when there are none, or the start commands are not compose's,
	 * or compose cannot say, a short fixed wait stands in.
	 */
	private async waitUntilReady(): Promise<
		| { ok: true; healthchecks: boolean; durationMs: number }
		| { ok: false; reason: string; timedOut: boolean; durationMs: number }
	> {
		const { signal } = this.options;
		const startedAt = Date.now();
		const settle = async (healthchecks: boolean) => {
			await sleep(this.timing.settleMs, undefined, signal ? { signal } : {});
			return { ok: true as const, healthchecks, durationMs: Date.now() - startedAt };
		};
		const globals = [
			...new Set(
				this.options.services
					.filter((service) => isComposeStart(service.start))
					.map((service) => composeGlobal(service.start)),
			),
		];
		if (globals.length === 0) return settle(false);
		for (;;) {
			signal?.throwIfAborted();
			const states: ContainerState[] = [];
			for (const global of globals) {
				const run = await this.runner.run(`${global} ps --all --format json`, this.options.cwd, {
					timeoutMs: this.timing.checkTimeoutMs,
					...(signal ? { signal } : {}),
					env: this.env,
				});
				const listed = commandSucceeded(run) ? parseComposePs(run.output) : undefined;
				if (!listed) return settle(false);
				states.push(...listed);
			}
			const verdict = readiness(states);
			if (verdict.state === "failed") {
				return { ok: false, reason: verdict.reason, timedOut: false, durationMs: Date.now() - startedAt };
			}
			if (verdict.state === "ready") {
				return verdict.healthchecks
					? { ok: true, healthchecks: true, durationMs: Date.now() - startedAt }
					: settle(false);
			}
			if (Date.now() - startedAt >= this.timing.readyTimeoutMs) {
				return {
					ok: false,
					reason: `${verdict.on.join(", ")} still starting after ${formatSetupDuration(this.timing.readyTimeoutMs)}`,
					timedOut: true,
					durationMs: Date.now() - startedAt,
				};
			}
			await sleep(this.timing.pollMs, undefined, signal ? { signal } : {});
		}
	}
}

/** Which services were up for the test commands, or why none were (REPO-08). setup.json keeps it with a time. */
export interface ServicesOutcome {
	/** Whether `docker compose version` answered. */
	docker: boolean;
	/** The services that were up and ready while the test commands ran, by name. Empty when none were. */
	up: string[];
	/** Why they were not up, when they were not: Docker did not answer, or a service did not come up. */
	reason?: string;
}

export type WithServices<T> =
	| { ran: true; value: T; outcome: ServicesOutcome }
	| { ran: false; reason: string; outcome: ServicesOutcome };

/**
 * Setup's way of running test commands that need services (REPO-08): `work` runs with them up, and they come down after
 * however it ends. When they cannot be up here, because Docker does not answer or one does not come up, `work` is not
 * run at all and the result says why, for the commands to be put off as `needs services: not verified here`.
 */
export async function withServices<T>(
	input: {
		services: readonly BlueprintService[];
		/** The checkout's root. */
		cwd: string;
		docker: DockerCheck;
		/** The test commands that need them, which the line said when Docker is not here names. */
		commands: readonly string[];
		env?: Record<string, string>;
		signal?: AbortSignal;
		log?: (line: string) => void;
		timing?: Partial<ServiceTiming>;
	},
	work: (env: Record<string, string>) => Promise<T>,
): Promise<WithServices<T>> {
	const { services, docker, log } = input;
	if (!(await docker.available(input.signal))) {
		// A check cut short by a stop is no answer about Docker.
		input.signal?.throwIfAborted();
		if (docker.tellOnce()) log?.(dockerMissingLine(services, input.commands));
		return { ran: false, reason: DOCKER_MISSING, outcome: { docker: false, up: [], reason: DOCKER_MISSING } };
	}
	const session = new ServiceSession({
		services,
		cwd: input.cwd,
		runner: docker.runner,
		...(input.env ? { env: input.env } : {}),
		...(input.signal ? { signal: input.signal } : {}),
		...(log ? { log } : {}),
		...(input.timing ? { timing: input.timing } : {}),
	});
	try {
		const up = await session.start();
		if (!up.ok) {
			const reason = up.failure ?? "the services did not come up";
			log?.(
				`the services did not come up (${reason}), so the test ${input.commands.length === 1 ? "command that needs them is" : "commands that need them are"} not verified here`,
			);
			return { ran: false, reason, outcome: { docker: true, up: [], reason } };
		}
		const value = await work(session.env);
		return { ran: true, value, outcome: { docker: true, up: up.up } };
	} finally {
		await session.stop();
	}
}

/** `exit 1`, `timed out`: what a run came to, for a line. */
function outcomeOf(run: GateRun): string {
	return run.timedOut ? "timed out" : run.exitCode === null ? "no exit code" : `exit ${run.exitCode}`;
}

/** `exit 1 (port is already allocated)`: what a run came to and its last line of output, for a sentence. */
function describeRun(run: GateRun): string {
	const last = run.output.trim().split("\n").at(-1)?.trim();
	return `${outcomeOf(run)}${last ? ` (${last.slice(0, 160)})` : ""}`;
}
