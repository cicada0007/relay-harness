/**
 * Where the anonymous counts (D-72) are made: each screen counts what the person was just told, once.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Component, Container, type OverlayHandle, setKeybindings, type TUI } from "@relay/tui";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runClaudePlanLoginCommand } from "../src/cli/claude-plan-login.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ClaudePlanAuthError } from "../src/core/claude-plan/auth.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { ModelRegistry } from "../src/core/model-registry.js";
import { checkQueuePlan, PlanRefusal } from "../src/core/queue/plan-gate.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { spendLedgerPath } from "../src/core/relay-account/spend.js";
import { ProviderAuthFlows, type ProviderAuthFlowsHost } from "../src/modes/interactive/auth-flows.js";
import type { RelaySignInState } from "../src/modes/interactive/components/relay-sign-in.js";
import { RelaySignInDriver } from "../src/modes/interactive/relay-sign-in-flow.js";
import { SpendGateController, type SpendGateHost } from "../src/modes/interactive/spend-gate.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { countInto, stopCounting } from "./counts-helper.js";

const dirs: string[] = [];
function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "rce-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	stopCounting();
	vi.restoreAllMocks();
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

beforeAll(() => initTheme("dark"));

function ledger(agentDir: string, totalUsd: number, extra: Record<string, string> = {}): string {
	const since = new Date(Date.now() - 86_400_000).toISOString();
	writeFileSync(
		spendLedgerPath(agentDir),
		JSON.stringify({ v: 1, totalUsd, countedSince: since, backfilledAt: since, ...extra }),
	);
	return agentDir;
}

describe("the $20 sign-in moments", () => {
	function gate(agentDir: string) {
		const container = new Container();
		const host: SpendGateHost = {
			container,
			requestRender: () => {},
			focus: () => {},
			focusEditor: () => {},
			typeIntoEditor: () => {},
			setPlaceholder: () => {},
			createDriver: () =>
				({ start: vi.fn(async () => {}), cancel: vi.fn(), dispose: vi.fn() }) as unknown as RelaySignInDriver,
			browserAvailable: true,
			send: async () => {},
			say: () => {},
			readPlan: () => new Promise(() => {}),
			agentDir,
		};
		const controller = new SpendGateController(host);
		const press = (key: string) =>
			(container.children[0] as { handleInput(data: string): void } | undefined)?.handleInput(key);
		return { controller, press };
	}

	it("HEADS_UP when the heads-up is shown (D-71, with sign in first off)", () => {
		const before = process.env.RELAY_SIGN_IN_FIRST;
		process.env.RELAY_SIGN_IN_FIRST = "0";
		try {
			const agentDir = ledger(scratch(), 16);
			const counts = countInto(agentDir);
			gate(agentDir).controller.afterReply();
			expect(counts()).toEqual(["relay.gate:HEADS_UP"]);
		} finally {
			if (before === undefined) delete process.env.RELAY_SIGN_IN_FIRST;
			else process.env.RELAY_SIGN_IN_FIRST = before;
		}
	});

	it("REMINDER when the grace reminder is shown", () => {
		vi.stubEnv("RELAY_SIGN_IN_FIRST", "0");
		const agentDir = ledger(scratch(), 25, { graceUntil: new Date(Date.now() + 86_400_000).toISOString() });
		const counts = countInto(agentDir);
		gate(agentDir).controller.afterReply();
		expect(counts()).toEqual(["relay.gate:REMINDER"]);
	});

	it("ASKED when a prompt is held at $20, NOT_NOW on Esc", () => {
		vi.stubEnv("RELAY_SIGN_IN_FIRST", "0");
		const agentDir = ledger(scratch(), 21);
		const counts = countInto(agentDir);
		const ui = gate(agentDir);
		expect(ui.controller.submitPrompt("go", undefined)).toBe(true);
		ui.press("\x1b");
		expect(counts()).toEqual(["relay.gate:ASKED", "relay.gate:NOT_NOW"]);
	});
});

describe("the Relay device sign-in", () => {
	const CHALLENGE = { status: 200, body: { nonce: "nonce-value-long-enough" } };
	const STARTED = {
		status: 200,
		body: {
			device_code: "dc",
			user_code: "RLAY-A1B2-C3D4",
			verification_uri: "https://relay.test/device",
			expires_in: 900,
			interval: 5,
		},
	};
	function driver(
		agentDir: string,
		responses: Array<{ status: number; body?: unknown } | "throw">,
		reason?: "spend-gate" | "first-run",
		hold = false,
	) {
		let clock = Date.parse("2026-10-13T12:00:00Z");
		const ports: DeviceLoginPorts = {
			fetch: (async () => {
				const next = responses.shift() ?? { status: 500 };
				if (next === "throw") throw new TypeError("fetch failed");
				return { status: next.status, headers: { get: () => null }, json: async () => next.body ?? {} };
			}) as unknown as typeof globalThis.fetch,
			sleep: (ms: number, signal?: AbortSignal) =>
				hold
					? new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))
					: Promise.resolve().then(() => {
							clock += ms;
						}),
			now: () => clock,
			env: { RELAY_SERVER: "https://relay.test", RELAY_CODING_AGENT_DIR: agentDir },
		};
		const states: RelaySignInState[] = [];
		return {
			driver: new RelaySignInDriver({
				ports,
				setState: (state) => states.push(state),
				openUrl: () => {},
				...(reason ? { reason } : {}),
			}),
			states,
		};
	}

	it("started and finished, with the reason it was started for", async () => {
		const agentDir = scratch();
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentDir);
		const counts = countInto(agentDir);
		const { driver: signIn } = driver(
			agentDir,
			[
				CHALLENGE,
				STARTED,
				{ status: 200, body: { access_token: "cli-token", producer_id: "producer:abc", github_login: "octocat" } },
			],
			"spend-gate",
		);
		await signIn.start();
		expect(counts()).toEqual(["relay.signin.started:SPEND_GATE", "relay.signin.finished:SPEND_GATE"]);
	});

	it("SIGNIN_EXPIRED, SIGNIN_DENIED and SIGNIN_UNREACHABLE as the person is told", async () => {
		const agentDir = scratch();
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentDir);
		const counts = countInto(agentDir);
		await driver(agentDir, [CHALLENGE, STARTED, { status: 400, body: { error: "expired_token" } }]).driver.start();
		await driver(agentDir, [CHALLENGE, STARTED, { status: 403, body: { error: "access_denied" } }]).driver.start();
		await driver(agentDir, ["throw"]).driver.start();
		expect(counts()).toEqual([
			"relay.signin.started:LOGIN",
			"relay.blocked:SIGNIN_EXPIRED",
			"relay.signin.started:LOGIN",
			"relay.blocked:SIGNIN_DENIED",
			"relay.signin.started:LOGIN",
			"relay.blocked:SIGNIN_UNREACHABLE",
		]);
	});

	it("stopped when the person stops waiting, and not when the screen just goes away", async () => {
		const agentDir = scratch();
		vi.stubEnv("RELAY_CODING_AGENT_DIR", agentDir);
		const counts = countInto(agentDir);
		const first = driver(agentDir, [CHALLENGE, STARTED], "first-run", true);
		const run = first.driver.start();
		await vi.waitFor(() => expect(first.states.at(-1)?.phase).toBe("waiting"));
		first.driver.cancel();
		await run;
		const second = driver(agentDir, [CHALLENGE, STARTED], "first-run", true);
		const quiet = second.driver.start();
		await vi.waitFor(() => expect(second.states.at(-1)?.phase).toBe("waiting"));
		second.driver.dispose();
		await quiet;
		expect(counts()).toEqual([
			"relay.signin.started:FIRST_RUN",
			"relay.signin.stopped:FIRST_RUN",
			"relay.signin.started:FIRST_RUN",
		]);
	});
});

describe("the queue", () => {
	it("QUEUE_REFUSED where a run is refused", async () => {
		const agentDir = ledger(scratch(), 25);
		const counts = countInto(agentDir);
		await expect(
			checkQueuePlan({
				agentDir,
				home: scratch(),
				repo: { owner: "acme", name: "here" },
				what: "run",
			}),
		).rejects.toBeInstanceOf(PlanRefusal);
		expect(counts()).toEqual(["relay.blocked:QUEUE_REFUSED"]);
	});
});

describe("the Claude plan sign-in", () => {
	const settings = { getClaudeExecutable: () => undefined, getNpmCommand: () => undefined };
	const ok = { provider: "claude-plan", model: "claude-sonnet-5-5", outcome: "ok" as const, latencyMs: 1, at: "" };

	it("in the shell: the typed reason it failed, and still signed out after the check", async () => {
		const agentDir = scratch();
		const counts = countInto(agentDir);
		const run = (signIn: () => Promise<never>, check?: unknown) =>
			runClaudePlanLoginCommand({
				interactive: true,
				env: {},
				agentDir,
				authStorage: AuthStorage.inMemory(),
				settings,
				log: () => {},
				error: () => {},
				signIn,
				...(check ? { checkConnection: async () => check as never } : {}),
			});
		expect(
			await run(async () => {
				throw new ClaudePlanAuthError("wrong_credential", "That is an API key, not a Claude account.");
			}),
		).toBe(1);
		expect(
			await run(async () => {
				throw new Error("npm could not install Claude");
			}),
		).toBe(1);
		expect(
			await run((async () => ({ status: { subscriptionType: "max" } })) as never, {
				...ok,
				outcome: "failed",
				error: "Claude isn't signed in.",
			}),
		).toBe(1);
		expect(counts()).toEqual([
			"relay.blocked:CLAUDE_SIGNIN_WRONG_CREDENTIAL",
			"relay.blocked:CLAUDE_SIGNIN_LOGIN_FAILED",
			"relay.blocked:CLAUDE_SIGNIN_NOT_SIGNED_IN",
		]);
	});

	it("inside relay: no terminal to sign in from, and a sign-in that did not finish", async () => {
		const agentDir = scratch();
		const counts = countInto(agentDir);
		const handle = (): OverlayHandle => ({
			hide: vi.fn(),
			setHidden: vi.fn(),
			isHidden: () => false,
			focus: vi.fn(),
			unfocus: vi.fn(),
			isFocused: () => true,
		});
		setKeybindings(new KeybindingsManager());
		const overlays: Component[] = [];
		const authStorage = AuthStorage.inMemory();
		const host: ProviderAuthFlowsHost = {
			ui: {
				terminal: { columns: 80, rows: 24 },
				requestRender: vi.fn(),
				showOverlay: vi.fn((component: Component) => {
					overlays.push(component);
					return handle();
				}),
			} as unknown as TUI,
			modelRegistry: {
				authStorage,
				refresh: vi.fn(),
				getAll: () => [],
				getProviderDisplayName: (id: string) => id,
				getProviderAuthStatus: (id: string) => authStorage.getAuthStatus(id),
			} as unknown as ModelRegistry,
			showStatus: () => {},
			showError: () => {},
			getAvailableModels: async () => [],
		};
		expect(await new ProviderAuthFlows(host).connectClaudePlan()).toEqual({ status: "failed" });
		const withTerminal = new ProviderAuthFlows({
			...host,
			claudePlan: {
				agentDir,
				executableOverride: () => undefined,
				npmCommand: () => undefined,
				runInTerminal: (run) => run(),
				signIn: async () => {
					throw new ClaudePlanAuthError("login_failed", "Claude's sign-in did not finish.");
				},
			},
		});
		const failed = withTerminal.connectClaudePlan();
		// The failure is said in the sign-in dialog; Esc closes it.
		await vi.waitFor(() =>
			expect(overlays.at(-1)?.render(80).join("\n")).toContain("Could not sign in to Claude Pro/Max."),
		);
		overlays.at(-1)?.handleInput?.("\x1b");
		expect(await failed).toEqual({ status: "failed" });
		expect(counts()).toEqual(["relay.blocked:CLAUDE_SIGNIN_NO_TERMINAL", "relay.blocked:CLAUDE_SIGNIN_LOGIN_FAILED"]);
	});
});
