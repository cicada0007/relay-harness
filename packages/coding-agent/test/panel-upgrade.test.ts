/**
 * ACCT-03: the panel's Upgrade link (Settings), and the Relay sign-in it runs first on a signed-out machine.
 *
 * The panel runs for real on a loopback port against a scratch agent folder, and its page runs over the stub document
 * in panel-headless.ts. The Relay sign-in goes to a fake server; nothing reaches relayevals.com, and the page's links
 * are read, never followed.
 */

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { parsePlan, planCachePath, writePlanCache } from "../src/core/relay-account/plan.js";
import { clearRelayAccount, relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createPanelAccess } from "../src/panel/access.js";
import type { PanelSettingsView } from "../src/panel/api-types.js";
import { FleetReader } from "../src/panel/fleet.js";
import { createPanelServer, type PanelServer } from "../src/panel/server.js";
import { RelaySignIn } from "../src/panel/setup.js";
import { PanelState } from "../src/panel/state.js";
import { openPanel, type StubElement } from "./panel-headless.js";

const SERVER = "https://relay.test";

/**
 * A Relay server that grants the first poll. With `waiting`, it also sends the page with the code filled in, and its
 * polls wait until the sign-in is stopped, so the page can be read while it waits.
 */
function fakeDevicePorts(options: { waiting?: boolean } = {}): DeviceLoginPorts {
	const answer = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	return {
		env: { RELAY_SERVER: SERVER },
		now: Date.now,
		sleep: (_ms, signal) =>
			options.waiting
				? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
				: Promise.resolve(),
		fetch: (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/api/device/challenge")) return answer(200, { nonce: "n1" });
			if (url.endsWith("/api/device/start")) {
				return answer(200, {
					device_code: "dc",
					user_code: "RLAY-TEST-CODE",
					verification_uri: `${SERVER}/device`,
					...(options.waiting ? { verification_uri_complete: `${SERVER}/device?code=RLAY-TEST-CODE` } : {}),
					expires_in: 600,
					interval: 1,
				});
			}
			if (url.endsWith("/api/device/token")) {
				return answer(200, { access_token: "tok", producer_id: "p1", github_login: "octo" });
			}
			return answer(404, {});
		}) as typeof fetch,
	};
}

function send(port: number, path: string, cookie = ""): Promise<{ status: number; text: string; cookie: string }> {
	return new Promise((resolve, reject) => {
		const request = httpRequest(
			{ host: "127.0.0.1", port, method: "GET", path, headers: { host: `127.0.0.1:${port}`, cookie } },
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () => {
					const setCookie = response.headers["set-cookie"];
					resolve({
						status: response.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
						cookie: setCookie ? (String(setCookie[0]).split(";")[0] ?? "") : "",
					});
				});
			},
		);
		request.on("error", reject);
		request.end();
	});
}

/** A panel on a loopback port over the scratch agent folder, signed in to as a browser would be. */
async function startPanel(
	agentDir: string,
	relaySignIn: RelaySignIn,
): Promise<{ panel: PanelServer; port: number; cookie: string }> {
	const authStorage = AuthStorage.inMemory();
	const state = new PanelState(join(agentDir, "supervisor"));
	const panel = createPanelServer({
		access: createPanelAccess("upgrade-token"),
		state,
		setup: {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			env: {},
		},
		agentDir,
		auditFile: join(agentDir, "audit.jsonl"),
		relaySignIn,
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		fleet: new FleetReader(state, agentDir, async () => []),
		setupAdvisor: () => ({ proposeCommands: async () => [], proposeFix: async () => undefined }),
	});
	const port = await panel.listen(0);
	return { panel, port, cookie: (await send(port, "/login?token=upgrade-token")).cookie };
}

function links(view: StubElement, label: string): StubElement[] {
	return view.findAll((element) => element.tagName === "A" && element.textContent === label);
}

function findButton(view: StubElement, label: string): StubElement | undefined {
	return view.findAll((element) => element.tagName === "BUTTON" && element.textContent === label)[0];
}

async function until(check: () => boolean, what: string): Promise<void> {
	const start = Date.now();
	while (!check()) {
		if (Date.now() - start > 6_000) throw new Error(`Timed out waiting for ${what}.`);
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
}

describe("the panel's Upgrade link", () => {
	let root: string;
	let agentDir: string;
	let previousAgentDir: string | undefined;
	let panel: PanelServer;
	let port: number;
	let cookie: string;

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-upgrade-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		({ panel, port, cookie } = await startPanel(agentDir, new RelaySignIn(fakeDevicePorts())));
	});

	afterEach(() => {
		clearRelayAccount(relayAccountPath(agentDir));
		rmSync(planCachePath(agentDir), { force: true });
	});

	afterAll(async () => {
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	const settings = async (): Promise<PanelSettingsView> =>
		JSON.parse((await send(port, "/api/settings", cookie)).text) as PanelSettingsView;

	it("says a signed-out machine is Free, with the page relay upgrade opens", async () => {
		expect((await settings()).plan).toEqual({
			plan: "free",
			label: "Free — this machine is not signed in to Relay",
			unknown: false,
			upgradeUrl: "https://relayevals.com/upgrade?plan=pro&interval=month",
			planUrl: "https://relayevals.com/control/billing",
		});
	});

	it("runs the Relay sign-in first on a signed-out machine, then offers the upgrade page", async () => {
		const page = await openPanel({
			port,
			cookie,
			hash: "#/settings",
			ready: (view) => view.textContent.includes("Relay account"),
		});
		try {
			// Signed out, Upgrade is a button that signs in first, never a link to a page the plan could not reach.
			expect(links(page.view, "Upgrade")).toEqual([]);
			findButton(page.view, "Upgrade")?.click();

			await until(() => page.view.textContent.includes("Upgrading starts with signing in"), "the sign-in");
			await until(() => links(page.view, "Upgrade").length === 1, "the Upgrade link after signing in");

			expect(page.requests).toContain("relay/sign-in");
			const upgrade = links(page.view, "Upgrade")[0];
			expect(upgrade?.getAttribute("href")).toBe(`${SERVER}/upgrade?plan=pro&interval=month`);
			expect(upgrade?.getAttribute("target")).toBe("_blank");
			expect(page.view.textContent).toContain("octo");
			// Signed in with no answer from Relay yet: it says so rather than claiming the account is Free.
			expect(page.view.textContent).toContain("has not heard from Relay which plan your account is on");
		} finally {
			page.close();
		}
	});

	it("links a paid plan to its plan page instead of offering an upgrade", async () => {
		saveRelayAccount(
			{
				server: SERVER,
				producerId: "p1",
				token: "tok",
				githubLogin: "octo",
				linkedAt: "2026-09-19T00:00:00.000Z",
			},
			relayAccountPath(agentDir),
		);
		const plan = parsePlan({
			plan: "pro",
			source: "personal",
			team: null,
			trial_ends_at: null,
			renews_at: "2026-10-19T00:00:00.000Z",
			limits: { queue_repositories: null, unattended: true, router: true, sandbox_checks: true },
			sandbox: null,
		});
		if (!plan) throw new Error("the plan fixture did not parse");
		writePlanCache(
			{ server: SERVER, producerId: "p1", fetchedAt: new Date().toISOString(), plan },
			planCachePath(agentDir),
		);

		expect((await settings()).plan).toMatchObject({
			plan: "pro",
			label: "Pro, paid through 2026-10-19",
			unknown: false,
			planUrl: `${SERVER}/control/billing`,
		});
		const page = await openPanel({
			port,
			cookie,
			hash: "#/settings",
			ready: (view) => view.textContent.includes("Relay account"),
		});
		try {
			expect(links(page.view, "Upgrade")).toEqual([]);
			expect(links(page.view, "Your plan")[0]?.getAttribute("href")).toBe(`${SERVER}/control/billing`);
			expect(page.view.textContent).toContain("Pro, paid through 2026-10-19");
		} finally {
			page.close();
		}
	});
});

/* First-run login (25 Sep 2026): where relayevals.com sends the page with the code filled in, the panel's "Open the
   sign-in page" opens that one, and the page still shows the code, as the terminal does. */
describe("the panel's sign-in page link", () => {
	let root: string;
	let previousAgentDir: string | undefined;
	let panel: PanelServer;
	let port: number;
	let cookie: string;
	let relaySignIn: RelaySignIn;

	beforeAll(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-sign-in-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		const agentDir = join(root, "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		relaySignIn = new RelaySignIn(fakeDevicePorts({ waiting: true }));
		({ panel, port, cookie } = await startPanel(agentDir, relaySignIn));
	});

	afterAll(async () => {
		relaySignIn.dispose();
		await panel.close();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("opens the page with the code filled in, and shows the code beside it", async () => {
		const page = await openPanel({
			port,
			cookie,
			hash: "#/settings",
			ready: (view) => view.textContent.includes("Relay account"),
		});
		try {
			findButton(page.view, "Upgrade")?.click();
			await until(() => links(page.view, "Open the sign-in page").length === 1, "the waiting sign-in");

			const open = links(page.view, "Open the sign-in page")[0];
			expect(open?.getAttribute("href")).toBe(`${SERVER}/device?code=RLAY-TEST-CODE`);
			expect(open?.getAttribute("target")).toBe("_blank");
			expect(page.view.textContent).toContain("RLAY-TEST-CODE");
			expect(relaySignIn.current()).toMatchObject({
				phase: "waiting",
				verificationUri: `${SERVER}/device`,
				verificationUriComplete: `${SERVER}/device?code=RLAY-TEST-CODE`,
			});
		} finally {
			page.close();
			relaySignIn.cancel();
		}
	});
});
