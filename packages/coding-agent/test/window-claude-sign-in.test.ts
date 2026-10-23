/**
 * D-85: "Connect your AI → Claude" signs in from the Relay window, with no command typed in a terminal.
 *
 * Every test runs `relay login claude`'s real steps (`runClaudePlanLoginCommand`, through the window's routes) against
 * a fake Claude: a Node script set as `claude.executable` that answers `--version` and `auth status` from a state file,
 * and whose `auth login` prints, reads and exits as Claude Code 2.1.283's does with no terminal. The person's browser is
 * a file the test writes: "signed-in" or "denied". Nothing reaches a network, Claude or a real login.
 *
 * - Success: Claude's page opens, the window waits and goes on by itself, on the page's own return or on a pasted code.
 * - Cancel: from the window (Claude's sign-in is stopped and nothing is saved) and on Claude's page.
 * - Failure: a credential the route refuses, and a page left waiting too long, each with what to do next.
 * - Already signed in: no sign-in page at all.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetApiProviders } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { hasClaudePlanMarker } from "../src/core/claude-plan/auth.js";
import {
	CLAUDE_CODE_NOT_WHOLE,
	ClaudeLoginWithoutTerminal,
	signInPageOf,
} from "../src/core/claude-plan/login-without-terminal.js";
import { forgetClaudePlanExecutable } from "../src/core/claude-plan/provider.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import type { WindowClaudeView } from "../src/panel/api-types.js";
import type { SetupServices } from "../src/panel/setup.js";
import {
	CLAUDE_SIGN_IN_STOPPED,
	CLAUDE_SIGN_IN_TIMED_OUT,
	ClaudeConnect,
	claudeFailureWords,
} from "../src/panel/window-routes.js";
import { get } from "./panel-test-server.js";
import { openWindow } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

/** The sign-in page the fake Claude prints. */
const PAGE = "https://claude.example/oauth/authorize?code=true&state=s1";

let root: string;
let open: WindowPanel | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-window-claude-")));
	forgetClaudePlanExecutable();
	resetApiProviders();
});

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	forgetClaudePlanExecutable();
	resetApiProviders();
	rmSync(root, { recursive: true, force: true });
});

describe("Claude's sign-in from the window", () => {
	it("opens Claude's page, waits, and goes on by itself once the person has signed in there", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		const started = await send<WindowClaudeView>(open, "POST", "/api/window/claude");
		expect(started.phase).toBe("working");
		const waiting = await untilPhase(open, "waiting");
		expect(waiting.url).toBe(PAGE);
		// Claude's own browser sign-in, run with no terminal at either end.
		expect(claude.logins()).toEqual([
			{ args: ["auth", "login", "--claudeai"], stdinIsTTY: false, stdoutIsTTY: false },
		]);

		claude.browser("signed-in");
		const done = await untilPhase(open, "done");
		expect(done.url).toBeUndefined();
		expect(hasClaudePlanMarker(open.authStorage)).toBe(true);
		// The models are taken on as the terminal's sign-in takes them: a default model is chosen.
		expect(open.settingsManager.getDefaultProvider()).toBe("claude-plan");
	});

	it("takes the code Claude's page shows, for when the page was opened from its address", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		await send(open, "POST", "/api/window/claude");
		await untilPhase(open, "waiting");

		// Not a whole code: refused here, in plain words, and Claude goes on waiting.
		const half = await sendRaw(open, "POST", "/api/window/claude/code", { code: "the-code" });
		expect(half.status).toBe(400);
		expect(JSON.parse(half.text).error).toBe(CLAUDE_CODE_NOT_WHOLE);
		expect((await view(open)).phase).toBe("waiting");

		await send(open, "POST", "/api/window/claude/code", { code: " the-code#s1 " });
		await untilPhase(open, "done");
		expect(hasClaudePlanMarker(open.authStorage)).toBe(true);
		// The code went to Claude only.
		expect(readFileSync(join(open.agentDir, "audit.jsonl"), "utf8")).not.toContain("the-code");
	});

	it("stops when the person cancels in the window: Claude's sign-in ends, and nothing is saved", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		await send(open, "POST", "/api/window/claude");
		await untilPhase(open, "waiting");
		await send(open, "DELETE", "/api/window/claude");
		const stopped = await untilPhase(open, "cancelled");
		expect(stopped.message).toBe(CLAUDE_SIGN_IN_STOPPED);
		expect(claude.endedBy()).toBe("SIGTERM");
		expect(hasClaudePlanMarker(open.authStorage)).toBe(false);
		// A code for a sign-in that has ended is refused with what to do.
		const late = await sendRaw(open, "POST", "/api/window/claude/code", { code: "the-code#s1" });
		expect(JSON.parse(late.text).error).toMatch(/Choose Claude to start one/u);

		// Choosing Claude again starts a new sign-in.
		await send(open, "POST", "/api/window/claude");
		await untilPhase(open, "waiting");
		claude.browser("signed-in");
		await untilPhase(open, "done");
	});

	it("says what to do next when the person cancels on Claude's page, with Claude's own words", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		await send(open, "POST", "/api/window/claude");
		await untilPhase(open, "waiting");
		claude.browser("denied");
		const failed = await untilPhase(open, "failed");
		expect(failed.message).toBe(
			"The Claude sign-in didn't finish. Try again, and finish signing in on the page that opens.",
		);
		expect(failed.claudeSaid).toBe("Sign-in was canceled or failed.");
		expect(hasClaudePlanMarker(open.authStorage)).toBe(false);
	});

	it("refuses a Claude set up with an API key, and says the window's way instead of a command", async () => {
		const claude = fakeClaude(root, "apiKey");
		open = await windowWith(claude);
		await send(open, "POST", "/api/window/claude");
		const failed = await untilPhase(open, "failed");
		expect(failed.message).toMatch(/^Claude on this computer is set up with an API key, not your Claude account\./u);
		expect(failed.message).toMatch(/To use an Anthropic key instead, choose A key\.$/u);
		expect(failed.message).not.toMatch(/relay login|\/login/u);
		expect(claude.logins()).toEqual([]);
		expect(hasClaudePlanMarker(open.authStorage)).toBe(false);
	});

	it("connects at once when Claude is already signed in on this computer: no sign-in page", async () => {
		const claude = fakeClaude(root, "max");
		open = await windowWith(claude);
		await send(open, "POST", "/api/window/claude");
		const done = await untilPhase(open, "done");
		expect(done.lines.at(-1)).toMatch(/^Signed in with your Claude Max plan\./u);
		expect(claude.logins()).toEqual([]);
		expect(hasClaudePlanMarker(open.authStorage)).toBe(true);
	});

	it("stops a page left waiting too long, and a sign-in still waiting when the window closes", async () => {
		const claude = fakeClaude(root, "loggedOut");
		const setup = setupWith(claude);
		const connect = new ClaudeConnect(setup, join(root, "agent"), undefined, 300);
		connect.start();
		await until(() => connect.current().phase === "waiting");
		await until(() => connect.current().phase === "failed");
		expect(connect.current().message).toBe(CLAUDE_SIGN_IN_TIMED_OUT);
		expect(claude.endedBy()).toBe("SIGTERM");

		const again = fakeClaude(join(root, "again"), "loggedOut");
		open = await windowWith(again);
		await send(open, "POST", "/api/window/claude");
		await untilPhase(open, "waiting");
		await open.panel.close();
		open = undefined;
		await until(() => again.endedBy() === "SIGTERM");
	});
});

describe("the window's screen", () => {
	it("says 'Sign in with your Claude account', waits, then '✓ Claude connected' and goes on", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "connect" });
		try {
			await page.until((text) => text.includes("Now pick the AI"));
			page.button(/^Claude/u).click();
			await page.until((text) => text.includes("Sign in with your Claude account"));
			expect(page.text()).toContain("Claude's sign-in page opened in your browser.");
			expect(page.text()).toContain("this window goes on by itself");
			const link = page.root.findAll((element) => element.tagName === "A")[0];
			expect(link?.getAttribute("href")).toBe(PAGE);
			expect(link?.textContent).toBe("Didn't open? Open Claude's sign-in page");
			// No command to type, and none of Relay's inner words.
			expect(page.text()).not.toMatch(/relay login|terminal|SDK|runtime|npm/iu);

			// The link also offers the field for the code Claude's page shows.
			link?.click();
			await page.until((text) => text.includes("The code Claude shows when you're done"));

			// The line is on screen for as long as choosing the model takes, so every line drawn is kept to look at.
			const drawn: string[] = [];
			page.document.watch((_parent, child) => drawn.push(child.textContent ?? ""));
			claude.browser("signed-in");
			await page.until((text) => text.includes("What would you like to do?"));
			expect(drawn).toContain("✓ Claude connected. Choosing the model Relay uses…");
		} finally {
			page.close();
		}
	});

	it("shows a stop and a failure in one sentence, with a way on", async () => {
		const claude = fakeClaude(root, "loggedOut");
		open = await windowWith(claude);
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "connect" });
		try {
			await page.until((text) => text.includes("Now pick the AI"));
			page.button(/^Claude/u).click();
			await page.until((text) => text.includes("Sign in with your Claude account"));
			page.button("Cancel").click();
			await page.until((text) => text.includes(CLAUDE_SIGN_IN_STOPPED));

			page.button(/^Claude/u).click();
			await page.until((text) => text.includes("Sign in with your Claude account"));
			claude.browser("denied");
			await page.until((text) => text.includes("The Claude sign-in didn't finish."));
			expect(page.text()).toContain("Claude said: Sign-in was canceled or failed.");
			expect(page.button("Try again")).toBeDefined();
			expect(page.button("Use a key instead")).toBeDefined();
		} finally {
			page.close();
		}
	});
});

describe("the sign-in's pieces", () => {
	it("reads Claude's page only once its whole address has come, and only an https one", () => {
		expect(signInPageOf("\nOpening browser to sign in…\nIf the browser didn't open, visit: https://claude.exa")).toBe(
			undefined,
		);
		expect(signInPageOf(`If the browser didn't open, visit: ${PAGE}\nPaste code here if prompted > `)).toBe(PAGE);
		// A terminal link, should one come anyway.
		expect(signInPageOf(`If the browser didn't open, visit: \u001b]8;;${PAGE}\u0007${PAGE}\u001b]8;;\u0007\n`)).toBe(
			PAGE,
		);
		expect(signInPageOf("If the browser didn't open, visit: javascript:alert(1)\n")).toBeUndefined();
	});

	it("starts nothing once cancelled, and says when Claude refused a pasted code", async () => {
		const stopped = new ClaudeLoginWithoutTerminal();
		stopped.cancel();
		expect(await stopped.run("/nonexistent/claude", ["auth", "login"], { env: {}, cwd: root })).toBeNull();
		expect(stopped.cancelled).toBe(true);

		// A stricter Claude than today's: every pasted line is "Invalid code".
		const strict = join(root, "strict-claude");
		writeFileSync(
			strict,
			`#!${process.execPath}
process.stdout.write("If the browser didn't open, visit: ${PAGE}\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {
	process.stderr.write("Invalid code. Please make sure the full code was copied.\\n");
	setTimeout(() => process.exit(1), 10);
});
`,
			{ mode: 0o755 },
		);
		let refused = false;
		let page: string | undefined;
		const signIn = new ClaudeLoginWithoutTerminal({
			onPage: (url) => {
				page = url;
			},
			onCodeRefused: () => {
				refused = true;
			},
		});
		const ended = signIn.run(strict, [], { env: {}, cwd: root });
		await until(() => page !== undefined);
		expect(() => signIn.sendCode("no hash")).toThrow(CLAUDE_CODE_NOT_WHOLE);
		signIn.sendCode("a#b");
		expect(await ended).toBe(1);
		expect(refused).toBe(true);
	});

	it("never tells the window's person to type a command", () => {
		for (const said of [
			"Claude isn't signed in. Run relay login claude again to open the sign-in page.",
			"Claude isn't signed in. Run relay login claude in a terminal to open the sign-in page.",
			"The Claude sign-in didn't finish (exit code 1). Try again, and finish signing in on the page that opens.",
			"Relay couldn't save your sign-in: disk full. Fix that, then run relay login claude again.",
			"Claude isn't set up on this computer yet. Run relay login claude, or choose Claude Pro/Max in /login.",
			"Claude on this computer is set up with an API key, not your Claude account. Claude Pro/Max needs Claude signed in with your Claude account. To use an Anthropic API key instead, choose Anthropic in /login.",
		]) {
			expect(claudeFailureWords(said)).not.toMatch(/relay login|\/login|exit code|terminal/u);
		}
		expect(
			claudeFailureWords("Couldn't get Claude ready. Check your internet connection and try again.\nnpm ERR!"),
		).toBe("Couldn't get Claude ready. Check your internet connection and try again.");
		expect(claudeFailureWords("Signed in, but Claude did not answer the check: timeout")).toBe(
			"Signed in, but Claude did not answer the check: timeout. Try again in a minute.",
		);
	});
});

interface FakeClaude {
	path: string;
	/** What the person does on Claude's page. */
	browser(outcome: "signed-in" | "denied"): void;
	/** Every `auth login` Claude was asked for, and whether it had a terminal. */
	logins(): Array<{ args: string[]; stdinIsTTY: boolean; stdoutIsTTY: boolean }>;
	/** The signal the last `auth login` was stopped with, if it was stopped. */
	endedBy(): string | undefined;
}

/**
 * A fake Claude Code. `auth login` writes what Claude Code 2.1.283's does when it has no terminal ("Opening browser to
 * sign in…", the page's address, "Paste code here if prompted > "), then waits for the person: the browser file, or a
 * pasted "<code>#<state>" line on its input. A line that is not one gets Claude's "Invalid code" and it goes on waiting.
 */
function fakeClaude(dir: string, start: "loggedOut" | "max" | "apiKey"): FakeClaude {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "claude");
	const statePath = join(dir, "state.json");
	const browserPath = join(dir, "browser");
	const logPath = join(dir, "logins.jsonl");
	const endedPath = join(dir, "login-ended");
	const statuses = {
		loggedOut: { loggedIn: false, authMethod: "none", apiProvider: "firstParty" },
		max: { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" },
		apiKey: { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" },
	};
	writeFileSync(
		path,
		`#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const statuses = ${JSON.stringify(statuses)};
const state = () => JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8")).state;
if (args[0] === "--version") {
	process.stdout.write("2.1.286 (Claude Code)\\n");
	return;
}
if (args[0] === "auth" && args[1] === "status") {
	const status = statuses[state()];
	process.stdout.write(JSON.stringify(status) + "\\n", () => process.exit(status.loggedIn ? 0 : 1));
	return;
}
if (args[0] === "auth" && args[1] === "login") {
	fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdinIsTTY: Boolean(process.stdin.isTTY), stdoutIsTTY: Boolean(process.stdout.isTTY) }) + "\\n");
	fs.rmSync(${JSON.stringify(endedPath)}, { force: true });
	process.on("SIGTERM", () => {
		fs.writeFileSync(${JSON.stringify(endedPath)}, "SIGTERM");
		process.exit(143);
	});
	process.stdout.write("\\nOpening browser to sign in\\u2026\\n");
	process.stdout.write("If the browser didn't open, visit: ${PAGE}\\n");
	process.stdout.write("Paste code here if prompted > ");
	const finish = (ok) => {
		fs.rmSync(${JSON.stringify(browserPath)}, { force: true });
		if (ok) {
			fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify({ state: "max" }));
			process.stdout.write("Login successful.\\n", () => process.exit(0));
		} else {
			process.stderr.write("Login failed: Sign-in was canceled or failed.\\n", () => process.exit(1));
		}
	};
	setInterval(() => {
		if (fs.existsSync(${JSON.stringify(browserPath)})) finish(fs.readFileSync(${JSON.stringify(browserPath)}, "utf8") === "signed-in");
	}, 20);
	require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
		const [code, sent] = line.trim().split("#");
		if (!code || !sent) {
			process.stderr.write("Invalid code. Please make sure the full code was copied.\\n");
			return;
		}
		finish(code === "the-code" && sent === "s1");
	});
	return;
}
process.stderr.write("fake claude: unexpected " + JSON.stringify(args) + "\\n");
process.exit(2);
`,
		{ mode: 0o755 },
	);
	writeFileSync(statePath, JSON.stringify({ state: start }));
	return {
		path,
		browser: (outcome) => writeFileSync(browserPath, outcome),
		logins: () =>
			existsSync(logPath)
				? readFileSync(logPath, "utf8")
						.split("\n")
						.filter((line) => line.trim() !== "")
						.map((line) => JSON.parse(line) as { args: string[]; stdinIsTTY: boolean; stdoutIsTTY: boolean })
				: [],
		endedBy: () => (existsSync(endedPath) ? readFileSync(endedPath, "utf8") : undefined),
	};
}

/** The window's panel with the fake Claude as `claude.executable`, and Relay's real `relay login claude` steps. */
function windowWith(claude: FakeClaude): Promise<WindowPanel> {
	const authStorage = AuthStorage.inMemory();
	return startWindowPanel(root, {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory({ claude: { executable: claude.path } }),
	});
}

function setupWith(claude: FakeClaude): SetupServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory({ claude: { executable: claude.path } }),
		env: {},
	} as SetupServices;
}

async function view(panel: WindowPanel): Promise<WindowClaudeView> {
	const reply = await get(panel.port, panel.cookie, "/api/window/claude");
	return JSON.parse(reply.text) as WindowClaudeView;
}

async function untilPhase(panel: WindowPanel, phase: WindowClaudeView["phase"]): Promise<WindowClaudeView> {
	let last: WindowClaudeView | undefined;
	await until(async () => {
		last = await view(panel);
		return last.phase === phase;
	}).catch(() => {
		throw new Error(`The Claude sign-in did not reach ${phase}: ${JSON.stringify(last)}`);
	});
	return last as WindowClaudeView;
}

async function sendRaw(
	panel: WindowPanel,
	method: string,
	path: string,
	body: unknown = {},
): Promise<{ status: number; text: string }> {
	const response = await fetch(`http://127.0.0.1:${panel.port}${path}`, {
		method,
		headers: { cookie: panel.cookie, origin: `http://127.0.0.1:${panel.port}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, text: await response.text() };
}

async function send<T = unknown>(panel: WindowPanel, method: string, path: string, body: unknown = {}): Promise<T> {
	const reply = await sendRaw(panel, method, path, body);
	if (reply.status !== 200) throw new Error(`${method} ${path} answered ${reply.status}: ${reply.text}`);
	return JSON.parse(reply.text) as T;
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
	const started = Date.now();
	while (!(await check())) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out.");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
