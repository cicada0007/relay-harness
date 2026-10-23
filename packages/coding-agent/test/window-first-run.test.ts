/**
 * D-82: the Relay window's first run, screens 1 to 5, and the person's About you record.
 *
 * - The record: one small file per person, each answer with where it came from and when; "what I heard" is the person's
 *   own sentences said back to them, never a model's reading; Relay's self record shows it as `aboutYou` while the
 *   window is on, and not at all while it is off.
 * - The routes: `GET /api/window` and `PUT /api/window/about-you`, and Claude Pro/Max through `relay login claude`'s own
 *   steps, all absent with the switch off.
 * - The screens, by keyboard and mouse, against a real panel server: welcome, sign in through Relay's device sign-in
 *   (the code shown, relayevals.com's page opened), connect an AI through the panel's sign-ins, about you, the idea, and
 *   the About you page, where any answer can be changed. Nothing reaches a network or a model.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import {
	ABOUT_YOU_SOURCES,
	aboutYouPath,
	changeAboutYou,
	nameFromIdea,
	readAboutYou,
	whatIHeard,
	writeAboutYou,
} from "../src/core/self/about-you.js";
import type { ProviderSignInView, SelfAboutYou, SelfRecord, WindowState } from "../src/panel/api-types.js";
import { ProviderSignIns, RelaySignIn } from "../src/panel/setup.js";
import { claudeFailureWords } from "../src/panel/window-routes.js";
import { get } from "./panel-test-server.js";
import { dispatch, openWindow, press } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

let root: string;
let open: WindowPanel | undefined;
const previousAgentDir = process.env.RELAY_CODING_AGENT_DIR;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-window-run-")));
	// A device sign-in saves the account under the agent folder: this test's.
	process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	if (previousAgentDir === undefined) delete process.env.RELAY_CODING_AGENT_DIR;
	else process.env.RELAY_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
});

describe("the About you record", () => {
	it("keeps each answer with where it came from and when, in a file only its person can read", async () => {
		const agentDir = join(root, "agent");
		expect(await readAboutYou(agentDir)).toEqual({ version: 1 });
		let record = changeAboutYou({ version: 1 }, { goal: "build" }, { source: ABOUT_YOU_SOURCES.firstRun, now: 1000 });
		record = changeAboutYou(
			record,
			{
				idea: "A booking page for my yoga classes. Students pick a time, pay, and get a reminder.",
				have: "fresh",
			},
			{ source: ABOUT_YOU_SOURCES.firstRun, now: 2000 },
		);
		await writeAboutYou(agentDir, record);
		expect(statSync(aboutYouPath(agentDir)).mode & 0o777).toBe(0o600);
		const read = await readAboutYou(agentDir);
		expect(read.goal).toEqual({ value: "build", source: ABOUT_YOU_SOURCES.firstRun, at: 1000 });
		expect(read.idea?.heard).toEqual([
			"a booking page for your yoga classes",
			"students pick a time, pay, and get a reminder",
		]);
		expect(read.have).toEqual({ value: "fresh", source: ABOUT_YOU_SOURCES.firstRun, at: 2000 });
		// The name is the idea's first sentence until the person names it themselves.
		expect(read.name).toEqual({
			value: "A booking page for your yoga classes",
			source: ABOUT_YOU_SOURCES.name,
			at: 2000,
		});
		const named = changeAboutYou(read, { name: "Yoga booking" }, { source: ABOUT_YOU_SOURCES.changed, now: 3000 });
		const again = changeAboutYou(named, { idea: "A shop for my pottery." }, { source: "x", now: 4000 });
		expect(again.name?.value).toBe("Yoga booking");
	});

	it("refuses an answer it cannot keep, with what to do", () => {
		const now = { source: "test", now: 1 };
		expect(() => changeAboutYou({ version: 1 }, { goal: "conquer" }, now)).toThrow(/Choose one of/u);
		expect(() => changeAboutYou({ version: 1 }, { idea: "   " }, now)).toThrow(/your own words/u);
		expect(() => changeAboutYou({ version: 1 }, { idea: "x".repeat(4001) }, now)).toThrow(/under 4000/u);
		expect(() => changeAboutYou({ version: 1 }, { have: "github" }, now)).toThrow(/owner\/name/u);
		expect(() => changeAboutYou({ version: 1 }, { have: "folder" }, now)).toThrow(/folder/u);
		expect(() => changeAboutYou({ version: 1 }, { have: "cloud" }, now)).toThrow(/Say where it starts/u);
		expect(() => changeAboutYou({ version: 1 }, { name: "" }, now)).toThrow(/name/u);
	});

	it("hears only the person's own sentences, in the second person", () => {
		expect(whatIHeard("I'm a teacher; I want my students to see their marks.\nWe use Google Sheets today!")).toEqual([
			"you're a teacher",
			"you want your students to see their marks",
			"you use Google Sheets today",
		]);
		expect(whatIHeard("API docs for my team.")).toEqual(["API docs for your team"]);
		expect(whatIHeard("...")).toEqual([]);
		expect(
			nameFromIdea("A tool that sends every new customer a welcome email with their first invoice attached."),
		).toBe("A tool that sends every new customer a welcome…");
	});

	it("is a typed record a newer or broken file cannot pass for", async () => {
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(aboutYouPath(agentDir), JSON.stringify({ version: 2 }));
		await expect(readAboutYou(agentDir)).rejects.toThrow(/not an About you record/u);
	});
});

describe("the window's routes", () => {
	it("are not there with the switch off, and the self record has no aboutYou part", async () => {
		const repo = gitRepo(join(root, "notes"));
		open = await startWindowPanel(root, { enabled: false });
		expect((await get(open.port, open.cookie, "/api/window")).status).toBe(404);
		const self = JSON.parse(
			(await get(open.port, open.cookie, `/api/self?path=${encodeURIComponent(repo)}`)).text,
		) as SelfRecord;
		expect(self.aboutYou).toBeUndefined();
		expect(self.unread.some((line) => line.parts.includes("aboutYou"))).toBe(false);
	});

	it("say where the window should open, and keep each change with its source, never the words in the audit", async () => {
		const repo = gitRepo(join(root, "notes"));
		open = await startWindowPanel(root, { cwd: join(repo) });
		const state = await windowState(open);
		expect(state.relay.signedIn).toBe(false);
		expect(state.ai.connected).toBe(false);
		expect(state.here.repository).toEqual({ name: "notes", path: repo });
		expect(state.aboutYou.goal).toBeUndefined();

		const before = JSON.parse(
			(await get(open.port, open.cookie, `/api/self?path=${encodeURIComponent(repo)}`)).text,
		) as SelfRecord;
		expect(before.aboutYou?.source).toContain("about-you.json");
		expect(before.unread).toContainEqual(
			expect.objectContaining({ parts: ["aboutYou"], why: expect.stringContaining("first run") }),
		);

		const saved = await put<SelfAboutYou>(open, "/api/window/about-you", {
			idea: "A booking page for my yoga classes.",
			have: "github",
			github: "maya/yoga",
		});
		expect(saved.idea?.heard).toEqual(["a booking page for your yoga classes"]);
		expect(saved.have).toMatchObject({ value: "github", github: "maya/yoga", source: ABOUT_YOU_SOURCES.firstRun });
		const changed = await put<SelfAboutYou>(open, "/api/window/about-you", { goal: "learn", from: "about-you" });
		expect(changed.goal).toMatchObject({
			value: "learn",
			words: "Learn to build",
			source: ABOUT_YOU_SOURCES.changed,
		});

		const refused = await send(open, "PUT", "/api/window/about-you", { goal: "nothing" });
		expect(refused.status).toBe(400);
		expect((await send(open, "PUT", "/api/window/about-you", {})).status).toBe(400);

		const after = JSON.parse(
			(await get(open.port, open.cookie, `/api/self?path=${encodeURIComponent(repo)}`)).text,
		) as SelfRecord;
		expect(after.aboutYou?.goal?.value).toBe("learn");
		expect(after.aboutYou?.idea?.words).toBe("A booking page for my yoga classes.");
		expect(after.unread.some((line) => line.parts.includes("aboutYou"))).toBe(false);

		const audit = readFileSync(join(open.agentDir, "audit.jsonl"), "utf8");
		expect(audit).toContain("window.about-you");
		expect(audit).not.toContain("yoga");
	});

	it("connect Claude through relay login claude's own steps, its browser sign-in run from the window (D-85)", async () => {
		const calls: Array<{ interactive: boolean; runLogin: boolean }> = [];
		open = await startWindowPanel(root, {
			overrides: {
				window: {
					enabled: true,
					cwd: root,
					claudeLogin: async (options) => {
						calls.push({ interactive: options.interactive, runLogin: typeof options.runLogin === "function" });
						options.log?.("✓ Signed in with your Claude account (Max).");
						return 0;
					},
				},
			},
		});
		expect((await send(open, "POST", "/api/window/claude", {})).status).toBe(200);
		await until(
			async () => (await getJson<{ phase: string }>(open as WindowPanel, "/api/window/claude")).phase === "done",
		);
		expect(calls).toEqual([{ interactive: false, runLogin: true }]);
		expect(
			claudeFailureWords("Claude isn't signed in. Run relay login claude in a terminal to open the sign-in page."),
		).toBe("Claude isn't signed in yet. Try again, and finish signing in on the page that opens.");
		expect(claudeFailureWords("Couldn't get Claude ready.")).toBe("Couldn't get Claude ready.");
	});
});

describe("the first run, screen by screen", () => {
	it("goes from Start to the About you page by keyboard and mouse, with the device code shown and its page opened", async () => {
		const signIns = new FakeProviderSignIns();
		open = await startWindowPanel(root, {
			overrides: { relaySignIn: new RelaySignIn(fakeDevicePorts()), providerSignIns: signIns },
		});
		const page = await openWindow({ port: open.port, cookie: open.cookie });
		try {
			// 1 · Welcome
			await page.until((text) => text.includes("Let's build your idea."));
			expect(page.text()).toContain("Hi, I'm Relay.");
			expect(page.text()).toContain("About a minute. Four questions.");
			press(page.button("Start"), "Enter");

			// 2 · Sign in: three ways, each Relay's device sign-in.
			await page.until((text) => text.includes("First, who are you?"));
			for (const way of ["GitHub", "Google", "Agent ID"]) expect(page.text()).toContain(way);
			expect(page.text()).toContain("Step 1 of 4");
			page.button(/^GitHub/u).click();
			// relayevals.com's page opens with the code in it; the window shows the same code to compare.
			await page.until((text) => text.includes("RLAY-TEST-CODE") || text.includes("Now pick the AI"));
			expect(page.opened[0]).toBe("https://relay.test/device?code=RLAY-TEST-CODE");

			// 3 · Connect your AI: signed in, the AI step is next.
			await page.until((text) => text.includes("Now pick the AI that does the thinking."));
			expect(page.text()).toContain("You're in, octo.");
			for (const name of ["ChatGPT", "GitHub Copilot", "A key", "I don't have one"]) {
				expect(page.text()).toContain(name);
			}
			page.button(/^ChatGPT/u).click();
			await page.until((text) => text.includes("What would you like to do?"));
			expect(signIns.started).toEqual(["openai-codex"]);
			expect(page.opened).toContain("https://auth.example/chatgpt");

			// 4 · About you, by keyboard: down to "Improve what I have", Enter.
			const first = page.button(/^Build my idea/u);
			first.focus();
			page.key("ArrowDown");
			const focused = page.document.activeElement;
			expect(focused?.textContent).toContain("Improve what I have");
			if (focused) press(focused, "Enter");

			// 5 · The idea, in their own words, with what Relay heard.
			await page.until((text) => text.includes("Tell me your idea, in your own words."));
			const box = page.root.findAll((element) => element.tagName === "TEXTAREA")[0] as unknown as {
				value: string;
			};
			box.value = "A booking page for my yoga classes. Students pick a time and pay.";
			const textarea = page.root.findAll((element) => element.tagName === "TEXTAREA")[0];
			if (textarea) dispatch(textarea, "input");
			expect(page.text()).toContain("What I heard");
			expect(page.text()).toContain("a booking page for your yoga classes");
			expect(page.text()).toContain("students pick a time and pay");
			page.button("Yes, it's on GitHub").click();
			const where = page.root.findAll((element) => element.getAttribute("id") === "rw-where")[0] as unknown as {
				value: string;
			};
			where.value = "maya/yoga";
			page.button("Continue").click();

			// On to Relay setting itself up; the About you page has every answer, with where it came from.
			await page.until(() => page.route() === "setup");
			await page.go("about-you");
			await page.until((text) => text.includes("What Relay knows about you."));
			expect(page.text()).toContain("Improve what I have");
			expect(page.text()).toContain("On GitHub: maya/yoga");
			expect(page.text()).toContain(ABOUT_YOU_SOURCES.firstRun);
			const record = await readAboutYou(open.agentDir);
			expect(record.goal?.value).toBe("improve");
			expect(record.have).toMatchObject({ value: "github", github: "maya/yoga" });
		} finally {
			page.close();
		}
	});

	it("passes over the sign-in and the AI when this computer already has them, and Esc goes back", async () => {
		const authStorage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } });
		saveRelayAccount(
			{ server: "https://relay.test", producerId: "p1", token: "t", githubLogin: "maya", linkedAt: "2026-10-23" },
			relayAccountPath(join(root, "agent")),
		);
		open = await startWindowPanel(root, { authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) });
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "welcome" });
		try {
			await page.until((text) => text.includes("Let's build your idea."));
			page.button("Start").click();
			await page.until((text) => text.includes("What would you like to do?"));
			expect(page.text()).toContain("maya");
			expect(page.text()).toContain("Anthropic connected");
			page.key("Escape");
			await page.until((text) => text.includes("Let's build your idea."));
		} finally {
			page.close();
		}
	});

	it("adds a key through the masked field, and says the easiest way to get an AI", async () => {
		const signIns = new FakeProviderSignIns();
		open = await startWindowPanel(root, { overrides: { providerSignIns: signIns } });
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "connect" });
		try {
			await page.until((text) => text.includes("Now pick the AI"));
			page.button(/^I don't have one/u).click();
			await page.until((text) => text.includes("The easiest way to get one."));
			expect(page.text()).toContain("chatgpt.com");
			page.key("Escape");
			await page.until((text) => text.includes("Now pick the AI"));
			page.button(/^A key/u).click();
			await page.until((text) => text.includes("Add your key."));
			const field = page.root.findAll((element) => element.getAttribute("id") === "rw-key")[0];
			expect(field?.getAttribute("type")).toBe("password");
			(field as unknown as { value: string }).value = "sk-test";
			page.button("Add the key").click();
			await page.until((text) => text.includes("What would you like to do?"));
			expect(signIns.keys).toEqual([["anthropic", "sk-test"]]);
			// The field was emptied as the key left it.
			expect((field as unknown as { value: string }).value).toBe("");
		} finally {
			page.close();
		}
	});
});

/** Provider sign-ins that answer at once, as a finished, tested sign-in. */
class FakeProviderSignIns extends ProviderSignIns {
	readonly started: string[] = [];
	readonly keys: Array<[string, string]> = [];
	private readonly views = new Map<string, ProviderSignInView>();

	constructor() {
		super(AuthStorage.inMemory(), () => {});
	}

	override start(providerId: string): ProviderSignInView {
		this.started.push(providerId);
		const view: ProviderSignInView = {
			id: `s${this.started.length}`,
			provider: providerId,
			phase: "open",
			url: "https://auth.example/chatgpt",
			acceptsCode: false,
		};
		this.views.set(view.id, { ...view, phase: "done" });
		return view;
	}

	override saveKey(providerId: string, key: string): ProviderSignInView {
		this.keys.push([providerId, key]);
		const view: ProviderSignInView = {
			id: `k${this.keys.length}`,
			provider: providerId,
			phase: "testing",
			acceptsCode: false,
		};
		this.views.set(view.id, { ...view, phase: "done" });
		return view;
	}

	override current(id: string): ProviderSignInView | undefined {
		return this.views.get(id);
	}
}

function fakeDevicePorts(): DeviceLoginPorts {
	const answer = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	let polls = 0;
	return {
		env: { RELAY_SERVER: "https://relay.test" },
		now: Date.now,
		sleep: () => new Promise((resolve) => setTimeout(resolve, 20)),
		fetch: (async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/api/device/challenge")) return answer(200, { nonce: "n1" });
			if (url.endsWith("/api/device/start")) {
				return answer(200, {
					device_code: "dc",
					user_code: "RLAY-TEST-CODE",
					verification_uri: "https://relay.test/device",
					verification_uri_complete: "https://relay.test/device?code=RLAY-TEST-CODE",
					expires_in: 600,
					interval: 1,
				});
			}
			if (url.endsWith("/api/device/token")) {
				// Pending for a while, so the window shows the code before the grant.
				polls++;
				if (polls < 40) return answer(400, { error: "authorization_pending" });
				return answer(200, { access_token: "tok", producer_id: "p1", github_login: "octo" });
			}
			return answer(404, {});
		}) as typeof fetch,
	};
}

function gitRepo(path: string): string {
	mkdirSync(path, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(path, "README.md"), "# notes\n");
	git("add", "README.md");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return realpathSync(path);
}

async function windowState(panel: WindowPanel): Promise<WindowState> {
	return getJson<WindowState>(panel, "/api/window");
}

async function getJson<T>(panel: WindowPanel, path: string): Promise<T> {
	const reply = await get(panel.port, panel.cookie, path);
	if (reply.status !== 200) throw new Error(`GET ${path} answered ${reply.status}: ${reply.text}`);
	return JSON.parse(reply.text) as T;
}

async function send(
	panel: WindowPanel,
	method: string,
	path: string,
	body: unknown,
): Promise<{ status: number; text: string }> {
	const response = await fetch(`http://127.0.0.1:${panel.port}${path}`, {
		method,
		headers: { cookie: panel.cookie, origin: `http://127.0.0.1:${panel.port}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, text: await response.text() };
}

async function put<T>(panel: WindowPanel, path: string, body: unknown): Promise<T> {
	const reply = await send(panel, "PUT", path, body);
	if (reply.status !== 200) throw new Error(`PUT ${path} answered ${reply.status}: ${reply.text}`);
	return JSON.parse(reply.text) as T;
}

async function until(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
	const started = Date.now();
	while (!(await check())) {
		if (Date.now() - started > timeoutMs) throw new Error("Timed out.");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
