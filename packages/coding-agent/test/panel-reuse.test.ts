/**
 * DASH-14: `relay dashboard` is `relay panel` under another name, and a second start opens the panel already running
 * rather than starting another. The note a panel leaves, the handshake that gives a one-time link, and the command end
 * to end, with a real panel in its own process. Everything runs against a scratch agent folder on loopback.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCommandHelp, formatTopLevelHelp } from "../src/cli/command-registry.js";
import { parsePanelArgs, startedAgo } from "../src/cli/panel-command.js";
import { handlePublicCommand } from "../src/cli/public-command.js";
import { APP_NAME, ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess, localProof, ONE_TIME_LINK_MS, OneTimeLinks } from "../src/panel/access.js";
import { FleetReader } from "../src/panel/fleet.js";
import {
	announceRunningPanel,
	findRunningPanel,
	LOCAL_HEALTH_PATH,
	LOCAL_LINK_PATH,
	type RunningPanel,
	requestOneTimeLink,
	runningPanelKeyPath,
	runningPanelPath,
} from "../src/panel/running.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";

const panelFixture = resolve(__dirname, "fixtures/panel-command.ts");
const tsxLoader = pathToFileURL(resolve(__dirname, "../../../node_modules/tsx/dist/esm/index.mjs")).href;
const tsconfigPath = resolve(__dirname, "../../../tsconfig.json");

interface Reply {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	text: string;
}

function send(
	port: number,
	method: string,
	path: string,
	options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<Reply> {
	return new Promise((resolveReply, reject) => {
		const body = options.body === undefined ? undefined : JSON.stringify(options.body);
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...(body === undefined ? {} : { "content-type": "application/json" }),
					...options.headers,
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () =>
					resolveReply({
						status: res.statusCode ?? 0,
						headers: res.headers,
						text: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

async function until(what: string, condition: () => boolean, detail: () => string, timeoutMs = 45_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}:\n${detail()}`);
		await new Promise((resolveWait) => setTimeout(resolveWait, 50));
	}
}

/** A pid that was just alive and is not now: a process that ran and was reaped. */
function deadPid(): number {
	const pid = spawnSync(process.execPath, ["-e", ""]).pid;
	if (pid === undefined) throw new Error("Could not start a process to take a dead pid from.");
	return pid;
}

function listen(server: Server): Promise<number> {
	return new Promise((resolvePort) =>
		server.listen(0, "127.0.0.1", () => resolvePort((server.address() as AddressInfo).port)),
	);
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolveClose) => server.close(() => resolveClose()));
}

/** The sign-in link a panel prints when it starts. */
const PANEL_LINK = /http:\/\/127\.0\.0\.1:\d+\/login\?token=\S+/u;

function tokenIn(link: string): string {
	return new URL(link).searchParams.get("token") ?? "";
}

describe("the running panel's note and handshake", () => {
	const access = createPanelAccess("test-token");
	let root: string;
	let agentDir: string;
	let panel: PanelServer;
	let port: number;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "relay-panel-reuse-"));
		agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const authStorage = AuthStorage.inMemory();
		const state = new PanelState(join(agentDir, "supervisor"), agentDir);
		panel = createPanelServer({
			access,
			state,
			setup: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				env: {},
			},
			agentDir,
			auditFile: join(agentDir, "audit.jsonl"),
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			fleet: new FleetReader(state, agentDir, async () => []),
			remoteAgent: {
				start: async (dir) => ({ pid: 0, logFile: join(dir, "remote.log") }),
				stop: async () => undefined,
			},
		});
		port = await panel.listen(0);
	});

	afterEach(async () => {
		await panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	function running(): RunningPanel {
		return { pid: process.pid, port, startedAt: "2026-09-19T09:00:00.000Z" };
	}

	it("writes the pid, the port and the start time, 0600, never the token, and removes them when it stops", async () => {
		const withdraw = await announceRunningPanel(agentDir, running(), access.localKey);
		const note = readFileSync(runningPanelPath(agentDir), "utf8");
		expect(JSON.parse(note)).toEqual(running());
		for (const file of [runningPanelPath(agentDir), runningPanelKeyPath(agentDir)]) {
			expect(statSync(file).mode & 0o777).toBe(0o600);
			const text = readFileSync(file, "utf8");
			expect(text).not.toContain(access.token);
			expect(text).not.toContain(access.session);
		}
		// The key sits beside the note, not in it.
		expect(note).not.toContain(access.localKey);
		expect(readFileSync(runningPanelKeyPath(agentDir), "utf8").trim()).toBe(access.localKey);

		expect(await findRunningPanel(agentDir)).toEqual(running());
		await withdraw();
		expect(existsSync(runningPanelPath(agentDir))).toBe(false);
		expect(existsSync(runningPanelKeyPath(agentDir))).toBe(false);
		expect(await findRunningPanel(agentDir)).toBeUndefined();
	});

	it("leaves a later panel's note alone when an earlier one stops", async () => {
		const earlier = await announceRunningPanel(agentDir, { ...running(), port: 1 }, "earlier-key");
		await announceRunningPanel(agentDir, running(), access.localKey);
		await earlier();
		expect(JSON.parse(readFileSync(runningPanelPath(agentDir), "utf8"))).toEqual(running());
		expect(readFileSync(runningPanelKeyPath(agentDir), "utf8").trim()).toBe(access.localKey);
	});

	it("says it is a panel, with its pid, to a program, and to no page", async () => {
		const health = await send(port, "GET", LOCAL_HEALTH_PATH);
		expect(health.status).toBe(200);
		expect(JSON.parse(health.text)).toEqual({ panel: "relay-panel", pid: process.pid });
		expect((await send(port, "GET", LOCAL_HEALTH_PATH, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(
			403,
		);
		expect((await send(port, "GET", LOCAL_HEALTH_PATH, { headers: { host: `evil.example:${port}` } })).status).toBe(
			421,
		);
		// Everything under /api still needs the cookie.
		const signedOut = await send(port, "GET", "/api/overview");
		expect(signedOut.status).toBe(401);
		expect(JSON.parse(signedOut.text).error).toBe(
			`Open the panel from the link ${APP_NAME} panel printed, or run it again for a new one.`,
		);
	});

	it("gives a one-time link only to a caller that proves the local key, and that link signs a browser in once", async () => {
		await announceRunningPanel(agentDir, running(), access.localKey);
		const nonce = "n".repeat(24);
		const mint = (body: unknown, headers: Record<string, string> = {}) =>
			send(port, "POST", LOCAL_LINK_PATH, { body, headers });

		expect((await mint({})).status).toBe(400);
		expect((await mint({ nonce: "short", proof: localProof(access.localKey, "caller", "short") })).status).toBe(400);
		expect((await mint({ nonce, proof: localProof("not-the-key", "caller", nonce) })).status).toBe(403);
		// The printed link's token is not the key: holding the link does not mint more.
		expect((await mint({ nonce, proof: localProof(access.token, "caller", nonce) })).status).toBe(403);
		// The panel's own proof, sent back, is not a caller's.
		expect((await mint({ nonce, proof: localProof(access.localKey, "panel", nonce) })).status).toBe(403);
		expect((await send(port, "GET", LOCAL_LINK_PATH)).status).toBe(405);
		// The right proof from a page is still refused: only a program on this machine asks here.
		const good = { nonce, proof: localProof(access.localKey, "caller", nonce) };
		expect((await mint(good, { origin: `http://127.0.0.1:${port}` })).status).toBe(403);
		expect((await mint(good, { "sec-fetch-mode": "cors" })).status).toBe(403);

		const link = await requestOneTimeLink(agentDir, running());
		expect(new URL(link).origin).toBe(`http://127.0.0.1:${port}`);
		const token = tokenIn(link);
		expect(token).not.toBe(access.token);

		const first = await send(port, "GET", `/login?token=${token}`);
		expect(first.status).toBe(303);
		expect(String(first.headers["set-cookie"])).toContain("HttpOnly; SameSite=Strict");
		expect((await send(port, "GET", `/login?token=${token}`)).status).toBe(403);
		// The link printed at start keeps working as it always has.
		expect((await send(port, "GET", "/login?token=test-token")).status).toBe(303);
	});

	it("trusts no link from a server that cannot prove the key, and says why it got none", async () => {
		await announceRunningPanel(agentDir, running(), access.localKey);
		// Something that took the port answers as a panel would, but cannot sign its answer.
		const impostor = createServer((_request, response) => {
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ token: "somewhere-else", proof: "made-up" }));
		});
		const impostorPort = await listen(impostor);
		try {
			await expect(requestOneTimeLink(agentDir, { ...running(), port: impostorPort })).rejects.toThrow(
				"its answer was not made with the key it wrote",
			);
		} finally {
			await closeServer(impostor);
		}

		writeFileSync(runningPanelKeyPath(agentDir), "a-key-this-panel-never-had\n", { mode: 0o600 });
		await expect(requestOneTimeLink(agentDir, running())).rejects.toThrow("not made with this panel's key");
		rmSync(runningPanelKeyPath(agentDir));
		await expect(requestOneTimeLink(agentDir, running())).rejects.toThrow("is missing");
	});

	it("removes a stale note: a dead pid, a port nobody answers on, a server that is not a panel, another pid, or junk", async () => {
		const other = createServer((_request, response) => response.end("<html>not a panel</html>"));
		const otherPort = await listen(other);
		const closed = createServer();
		const closedPort = await listen(closed);
		await closeServer(closed);
		const at = "2026-09-19T09:00:00.000Z";
		try {
			for (const note of [
				JSON.stringify({ pid: deadPid(), port, startedAt: at }),
				JSON.stringify({ pid: process.pid, port: closedPort, startedAt: at }),
				JSON.stringify({ pid: process.pid, port: otherPort, startedAt: at }),
				JSON.stringify({ pid: process.ppid, port, startedAt: at }),
				JSON.stringify({ pid: process.pid, port: "4417", startedAt: at }),
				"not json",
			]) {
				writeFileSync(runningPanelPath(agentDir), note, { mode: 0o600 });
				writeFileSync(runningPanelKeyPath(agentDir), `${access.localKey}\n`, { mode: 0o600 });
				expect(await findRunningPanel(agentDir, 1000), note).toBeUndefined();
				expect(existsSync(runningPanelPath(agentDir)), note).toBe(false);
				expect(existsSync(runningPanelKeyPath(agentDir)), note).toBe(false);
			}
		} finally {
			await closeServer(other);
		}
	});
});

describe("one-time links", () => {
	it("work once, and not after five minutes", () => {
		let now = 0;
		const links = new OneTimeLinks(() => now);
		const once = links.mint();
		expect(links.redeem(once)).toBe(true);
		expect(links.redeem(once)).toBe(false);
		const late = links.mint();
		now += ONE_TIME_LINK_MS;
		expect(links.redeem(late)).toBe(false);
		expect(links.redeem(undefined)).toBe(false);
	});

	it("keep only the newest few, however often a caller asks", () => {
		const links = new OneTimeLinks(() => 0);
		const first = links.mint();
		for (let index = 0; index < 16; index++) links.mint();
		expect(links.redeem(first)).toBe(false);
		expect(links.redeem(links.mint())).toBe(true);
	});
});

interface PanelProcess {
	child: ChildProcess;
	output: () => string;
	exited: Promise<number | null>;
}

describe("relay panel and relay dashboard", () => {
	let root: string;
	let agentDir: string;
	const children: ChildProcess[] = [];
	const previousAgentDir = process.env[ENV_AGENT_DIR];

	/** `relay panel --port 0 --no-open` in its own process, once it says it is running. */
	async function startPanelProcess(): Promise<PanelProcess> {
		const child = spawn(process.execPath, ["--import", tsxLoader, panelFixture, "--port", "0", "--no-open"], {
			cwd: root,
			env: { ...process.env, [ENV_AGENT_DIR]: agentDir, TSX_TSCONFIG_PATH: tsconfigPath },
			stdio: ["ignore", "pipe", "pipe"],
		});
		children.push(child);
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));
		// The panel prints its first line and its sign-in link in separate writes, which can reach the pipe apart: wait
		// for the link too, or a reader of it finds nothing (`new URL("")`: "Invalid URL").
		await until(
			"a panel to start",
			() => (output.includes("Relay panel is running") && PANEL_LINK.test(output)) || child.exitCode !== null,
			() => output,
		);
		expect(child.exitCode, output).toBeNull();
		return { child, output: () => output, exited };
	}

	function readNote(): RunningPanel {
		return JSON.parse(readFileSync(runningPanelPath(agentDir), "utf8")) as RunningPanel;
	}

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "relay-panel-command-"));
		agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		process.env[ENV_AGENT_DIR] = agentDir;
		process.exitCode = undefined;
	});

	afterEach(() => {
		for (const child of children.splice(0)) child.kill("SIGKILL");
		vi.restoreAllMocks();
		process.exitCode = undefined;
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("are one command: the same flags, the same refusals and the same help", async () => {
		expect(parsePanelArgs([])).toEqual({ open: true });
		expect(parsePanelArgs(["--port", "4500", "--no-open"])).toEqual({ port: 4500, open: false });

		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		for (const args of [["--nope"], ["--port", "70000"], ["--port", "four"], ["extra"]]) {
			const said: Record<string, string> = {};
			for (const name of ["panel", "dashboard"]) {
				errors.mockClear();
				process.exitCode = undefined;
				await expect(handlePublicCommand([name, ...args])).resolves.toMatchObject({ handled: true });
				expect(process.exitCode, `${name} ${args.join(" ")}`).toBe(1);
				said[name] = errors.mock.calls.map((call) => String(call[0])).join("\n");
			}
			expect(said.dashboard).toBe(said.panel);
			expect(said.panel).not.toBe("");
		}
		// Nothing was started or written by a refused command.
		expect(existsSync(runningPanelPath(agentDir))).toBe(false);

		const panelHelp = formatCommandHelp(["panel"]) ?? "";
		const dashboardHelp = formatCommandHelp(["dashboard"]) ?? "";
		expect(dashboardHelp).toContain(`${APP_NAME} dashboard [--port <n>] [--no-open]`);
		expect(dashboardHelp).toContain(`Another name for ${APP_NAME} panel`);
		const options = (help: string) => help.slice(help.indexOf("Options:"));
		expect(options(dashboardHelp)).toBe(options(panelHelp));
		expect(formatTopLevelHelp({ all: true })).toMatch(/\n {2}dashboard\s+The same as panel/u);
	});

	it("opens the running panel from a second start, with no second server, and starts a new one over a stale note", async () => {
		// A panel that died without its shutdown left this.
		writeFileSync(
			runningPanelPath(agentDir),
			JSON.stringify({ pid: deadPid(), port: 1, startedAt: "2026-09-18T09:00:00.000Z" }),
			{ mode: 0o600 },
		);
		writeFileSync(runningPanelKeyPath(agentDir), "stale-key\n", { mode: 0o600 });

		const first = await startPanelProcess();
		const detail = first.output;

		// The stale note is gone, and the new panel's note names it.
		const note = readNote();
		expect(note.pid).toBe(first.child.pid);
		expect(Date.now() - Date.parse(note.startedAt)).toBeLessThan(60_000);
		expect(readFileSync(runningPanelKeyPath(agentDir), "utf8")).not.toContain("stale-key");
		const printed = PANEL_LINK.exec(first.output())?.[0] ?? "";
		expect(new URL(printed).port).toBe(String(note.port));
		for (const file of [runningPanelPath(agentDir), runningPanelKeyPath(agentDir)]) {
			expect(readFileSync(file, "utf8")).not.toContain(tokenIn(printed));
		}

		// The second start, through the alias. Its --port is the first panel's own: had it tried to listen there, it
		// would have failed, and a panel it started would still be waiting for Ctrl+C rather than returning.
		const lines: string[] = [];
		vi.spyOn(console, "log").mockImplementation((line: unknown) => {
			lines.push(String(line));
		});
		await expect(handlePublicCommand(["dashboard", "--no-open", "--port", String(note.port)])).resolves.toMatchObject(
			{ handled: true },
		);
		expect(process.exitCode, lines.join("\n")).toBeUndefined();
		expect(lines[0]).toMatch(
			new RegExp(`^The panel is already running \\(pid ${note.pid}, started (just now|1 minute ago)\\)\\.$`, "u"),
		);
		const link = lines.find((line) => line.includes("/login?token="))?.trim() ?? "";
		expect(new URL(link).port).toBe(String(note.port));
		expect(tokenIn(link)).not.toBe(tokenIn(printed));
		expect(lines.join("\n")).toContain("That link signs one browser in, once, within 5 minutes.");
		expect(readNote()).toEqual(note);

		// It signs a browser in to the first panel, once.
		expect((await send(note.port, "GET", `/login?token=${tokenIn(link)}`)).status).toBe(303);
		expect((await send(note.port, "GET", `/login?token=${tokenIn(link)}`)).status).toBe(403);
		await until("the panel to note the link", () => first.output().includes("Gave a one-time sign-in link"), detail);

		// Asking with another port says which one it is on.
		lines.length = 0;
		await handlePublicCommand(["panel", "--no-open", "--port", String(note.port === 4999 ? 4998 : 4999)]);
		expect(lines).toContain(
			`It listens on port ${note.port}, so --port ${note.port === 4999 ? 4998 : 4999} was not used.`,
		);

		// Ctrl+C where it runs: the panel shuts down and takes its note with it.
		first.child.kill("SIGINT");
		expect(await first.exited, detail()).toBe(0);
		expect(first.output()).toContain("Panel stopped.");
		expect(existsSync(runningPanelPath(agentDir))).toBe(false);
		expect(existsSync(runningPanelKeyPath(agentDir))).toBe(false);
	}, 90_000);

	it("starts another panel when the running one gives no link, and neither's shutdown removes the other's note", async () => {
		const first = await startPanelProcess();
		const firstNote = readNote();
		rmSync(runningPanelKeyPath(agentDir));

		const second = await startPanelProcess();
		const detail = () => `first:\n${first.output()}\nsecond:\n${second.output()}`;
		expect(second.output(), detail()).toContain(
			`The running panel (pid ${firstNote.pid}) did not give a link: its key file, ${runningPanelKeyPath(agentDir)}, is missing. Starting another.`,
		);
		const secondNote = readNote();
		expect(secondNote.pid).toBe(second.child.pid);
		expect(secondNote.port).not.toBe(firstNote.port);

		// The first stops: the note is the second's now, so it stays.
		first.child.kill("SIGINT");
		expect(await first.exited, detail()).toBe(0);
		expect(readNote()).toEqual(secondNote);
		expect(existsSync(runningPanelKeyPath(agentDir))).toBe(true);

		second.child.kill("SIGINT");
		expect(await second.exited, detail()).toBe(0);
		expect(existsSync(runningPanelPath(agentDir))).toBe(false);
		expect(existsSync(runningPanelKeyPath(agentDir))).toBe(false);
	}, 90_000);
});

describe("startedAgo", () => {
	it("says how long ago a panel started", () => {
		const at = Date.parse("2026-09-19T09:00:00.000Z");
		const iso = "2026-09-19T09:00:00.000Z";
		expect(startedAgo(iso, at + 30_000)).toBe("started just now");
		expect(startedAgo(iso, at + 60_000)).toBe("started 1 minute ago");
		expect(startedAgo(iso, at + 12 * 60_000)).toBe("started 12 minutes ago");
		expect(startedAgo(iso, at + 3 * 3_600_000)).toBe("started 3 hours ago");
		expect(startedAgo(iso, at + 2 * 86_400_000)).toBe("started 2 days ago");
	});
});
