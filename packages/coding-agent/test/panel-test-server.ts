/**
 * A `relay panel` server for the panel's tests (DASH-04, DASH-05): on a free loopback port over a scratch supervisor
 * home, signed in, with no daemon, no GitHub and no network. Nothing it does leaves its scratch folder.
 */

import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { PanelState } from "../src/panel/state.js";

export interface TestPanel {
	panel: PanelServer;
	state: PanelState;
	port: number;
	/** The session cookie the panel's link sets, as a request sends it. */
	cookie: string;
}

/** A panel over `home` (a supervisor home), with its agent folder under `root`. */
export async function startPanel(root: string, home: string, token = "test-token"): Promise<TestPanel> {
	const authStorage = AuthStorage.inMemory();
	const state = new PanelState(home);
	const panel = createPanelServer({
		access: createPanelAccess(token),
		state,
		setup: {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			env: {},
		},
		agentDir: join(root, "agent"),
		auditFile: join(root, "agent", "audit.jsonl"),
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		fleet: new FleetReader(state, join(root, "agent"), async () => []),
		setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
	});
	const port = await panel.listen(0);
	const login = await get(port, "", `/login?token=${token}`);
	const setCookie = login.headers["set-cookie"];
	const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(";")[0] ?? "";
	return { panel, state, port, cookie };
}

export interface Reply {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	text: string;
	/** From sending the request to the last byte of the answer. */
	ms: number;
	/**
	 * The CPU time this thread spent over that same span: the panel answering and the client reading the answer, both
	 * in this process, without the time the thread waited for a core while other processes had them. The wall time on
	 * a Node too old to tell them apart (before 22.19).
	 */
	cpuMs: number;
}

/** This thread's CPU time so far in milliseconds, or undefined when the runtime cannot say. */
function threadCpuMs(): number | undefined {
	if (typeof process.threadCpuUsage !== "function") return undefined;
	const { user, system } = process.threadCpuUsage();
	return (user + system) / 1_000;
}

export function get(port: number, cookie: string, path: string): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const start = performance.now();
		const cpuStart = threadCpuMs();
		const request = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, cookie } },
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () => {
					const ms = performance.now() - start;
					const cpuEnd = threadCpuMs();
					resolve({
						status: response.statusCode ?? 0,
						headers: response.headers,
						text: Buffer.concat(chunks).toString("utf8"),
						ms,
						cpuMs: cpuStart === undefined || cpuEnd === undefined ? ms : cpuEnd - cpuStart,
					});
				});
			},
		);
		request.on("error", reject);
		request.end();
	});
}

/** A GET the test expects to succeed, parsed. */
export async function getJson<T>(port: number, cookie: string, path: string): Promise<T> {
	const reply = await get(port, cookie, path);
	if (reply.status !== 200) throw new Error(`GET ${path} answered ${reply.status}: ${reply.text}`);
	return JSON.parse(reply.text) as T;
}
