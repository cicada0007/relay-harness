/**
 * D-86: the first run, setup, the first plan and Home in the terminal, for SSH and machines without a screen.
 *
 * - The words are the Relay window's: every one the terminal draws from `core/window/first-run.ts` is in the window's
 *   own page, so the two cannot drift apart.
 * - Each screen is drawn at 80 and at 120 columns with the guide's five parts: the header at the top, the key hints and
 *   the status line at the bottom, nothing past the last column.
 * - The screens go through the panel's own routes, asked in this process: the About you record, Relay's device sign-in,
 *   setup, the plan job, a run's start, the self record. A real panel server over a scratch folder; no model, no
 *   network, no browser.
 * - The keys: Enter, ↑ ↓, Esc, s, ?, and Tab to the chat with what was typed; Tab on the chat's empty prompt comes
 *   back, and completes as always when there is text.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueStore, TaskSize } from "@relay/supervisor";
import { CURSOR_MARKER, setKeybindings, visibleWidth } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addPlannedTasks } from "../src/cli/queue-command.js";
import { opensWorkScreens } from "../src/cli/window-launch.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import type { DeviceLoginPorts } from "../src/core/relay-account/device-login.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { ABOUT_YOU_SOURCES, changeAboutYou, readAboutYou, writeAboutYou } from "../src/core/self/about-you.js";
import { homeActionRequests, homeActionStartsRun, homeGroups, SET_UP_NEED } from "../src/core/self/home-lines.js";
import { FIRST_RUN_STEPS, FIRST_RUN_WORDS } from "../src/core/window/first-run.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import type { WorkRoute } from "../src/modes/interactive/work/kit.js";
import { panelApi, type WorkPorts } from "../src/modes/interactive/work/ports.js";
import { workScreens } from "../src/modes/interactive/work/screens/index.js";
import { WorkView } from "../src/modes/interactive/work/work-view.js";
import type { ProviderSignInView, SelfRecord } from "../src/panel/api-types.js";
import { CliJobs, type RelayCommandRunner } from "../src/panel/cli-jobs.js";
import { PANEL_WINDOW_JS } from "../src/panel/client-bundle.generated.js";
import { openRepositoryQueue } from "../src/panel/repos.js";
import { ProviderSignIns, RelaySignIn } from "../src/panel/setup.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ESC = "\x1b";
const TAB = "\t";
const ROWS = 40;

let root: string;
let open: WindowPanel | undefined;
let view: WorkView | undefined;
const previousAgentDir = process.env.RELAY_CODING_AGENT_DIR;

/** What each screen looked like, for the pull request: set RELAY_WORK_SCREENS to a file to write them there. */
const shots: string[] = [];

beforeAll(() => {
	initTheme("relay");
	setKeybindings(new KeybindingsManager());
});

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-work-")));
	process.env.RELAY_CODING_AGENT_DIR = join(root, "agent");
});

afterEach(async () => {
	view?.dispose();
	view = undefined;
	await open?.panel.close();
	open = undefined;
	if (previousAgentDir === undefined) delete process.env.RELAY_CODING_AGENT_DIR;
	else process.env.RELAY_CODING_AGENT_DIR = previousAgentDir;
	rmSync(root, { recursive: true, force: true });
	const out = process.env.RELAY_WORK_SCREENS;
	if (out && shots.length > 0) writeFileSync(out, `${shots.join("\n\n")}\n`, { flag: "a" });
	shots.length = 0;
});

interface Work {
	view: WorkView;
	opened: string[];
	chats: Array<string | undefined>;
	connects: string[];
	/** The screen as a person sees it at this width, colours taken off. */
	screen(width?: number): string[];
	text(width?: number): string;
	press(...keys: string[]): void;
	until(ready: (text: string) => boolean, timeoutMs?: number): Promise<void>;
	/** Checks the frame at 80 and 120 columns, and keeps both for the pull request. */
	frames(name: string): void;
}

function work(
	panel: WindowPanel,
	start: WorkRoute,
	options: { noBrowser?: boolean; connect?: (id: string) => void } = {},
): Work {
	const opened: string[] = [];
	const chats: Array<string | undefined> = [];
	const connects: string[] = [];
	const ports: WorkPorts = {
		api: panelApi(panel.panel),
		connect: async (id) => {
			connects.push(id);
			options.connect?.(id);
			return { connected: true };
		},
		openUrl: (url) => opened.push(url),
		...(options.noBrowser ? { noBrowser: "This is an SSH session, so no browser opens here." } : {}),
		toChat: (draft) => chats.push(draft),
		exit: () => {},
		requestRender: () => {},
		rows: () => ROWS,
	};
	const shown = new WorkView(ports, workScreens, start);
	view = shown;
	const screen = (width = 80) => shown.render(width).map(plainLine);
	const text = (width = 80) => screen(width).join("\n");
	return {
		view: shown,
		opened,
		chats,
		connects,
		screen,
		text,
		press: (...keys) => {
			for (const key of keys) shown.handleInput(key);
		},
		async until(ready, timeoutMs = 8000) {
			const started = Date.now();
			while (!ready(text())) {
				if (Date.now() - started > timeoutMs) throw new Error(`The screen never got there. It shows:\n${text()}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		},
		frames(name) {
			for (const width of [80, 120]) {
				const lines = shown.render(width);
				expect(lines).toHaveLength(ROWS);
				for (const line of lines) expect(visibleWidth(line), stripAnsi(line)).toBeLessThanOrEqual(width);
				const plain = lines.map(plainLine);
				// The guide's frame: the header first, the key hints and the status line last.
				expect(plain[0]).toMatch(/^◉ relay/u);
				expect(plain.at(-1)?.trimEnd()).toMatch(/\? keys$/u);
				expect(plain.at(-2)?.trim()).not.toBe("");
				shots.push(`── ${name}, ${width} columns ──\n${trimFrame(plain).join("\n")}`);
			}
		},
	};
}

/** A line as a person reads it: no colours, and no marker where the terminal puts its cursor. */
function plainLine(line: string): string {
	return stripAnsi(line.replaceAll(CURSOR_MARKER, ""));
}

/** Lets a screen's first reads land, as a person's first key press would. */
function settle(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 150));
}

/** The frame without the blank rows between the body and the key hints, as a screenshot would be cropped. */
function trimFrame(lines: string[]): string[] {
	const out = lines.map((line) => line.trimEnd());
	const bottom = out.slice(-2);
	const body = out.slice(0, -3);
	while (body.length > 0 && body.at(-1) === "") body.pop();
	return [...body, "", ...bottom];
}

describe("the words", () => {
	it("are the window's: every one the terminal draws is in the window's own page", () => {
		// The page is minified with every character past ASCII escaped: \xB7 and \u2026 are read back as · and ….
		const page = PANEL_WINDOW_JS.replace(
			/\\(?:u([0-9a-f]{4})|x([0-9a-f]{2}))/giu,
			(_whole, long?: string, short?: string) => String.fromCharCode(Number.parseInt(long ?? short ?? "", 16)),
		);
		const words: string[] = [];
		const walk = (value: unknown) => {
			if (typeof value === "string") words.push(value);
			else if (value && typeof value === "object") for (const each of Object.values(value)) walk(each);
		};
		walk(FIRST_RUN_WORDS);
		walk(FIRST_RUN_STEPS);
		expect(words.length).toBeGreaterThan(60);
		const missing = words.filter((word) => !page.includes(word));
		expect(missing).toEqual([]);
	});
});

describe("Home's lines, which the window and the terminal both draw", () => {
	it("say a new project's set-up task that was set aside in the window's line, with Try again, and start nothing after it (D-84)", () => {
		const record = {
			project: {
				name: "notes",
				path: "/p",
				source: "git",
				at: 0,
				queue: { key: "local/notes", baseBranch: "main", source: "q", at: 0 },
			},
			relayVersion: "0",
			builtAt: 0,
			lookingAt: [],
			doing: [],
			needsYou: [
				{
					task: { id: "t0001", title: "Set the project up" },
					needs: "needs_input",
					action: "Unblock t0001",
					key: "k1",
					reportId: "r1",
					setUp: true,
					source: "report",
					at: 0,
				},
			],
			lately: { days: 30, since: 0 },
			worthDoing: [],
			knows: { lessons: [], source: "", at: 0 },
			waiting: [{ task: { id: "t0002", title: "Add booking" }, source: "q", at: 0 }],
			unread: [],
		} as unknown as SelfRecord;
		const groups = homeGroups(record, { attached: true }, () => "now");
		const needs = groups.find((group) => group.id === "needs")?.lines ?? [];
		expect(needs.map((line) => line.label)).toEqual([SET_UP_NEED]);
		const action = needs[0]?.action;
		expect(action).toMatchObject({ kind: "set-up", label: "Try again" });
		if (!action) throw new Error("no action");
		expect(homeActionRequests(action).map((request) => request.path)).toEqual([
			"queues/local/notes/tasks/t0001/retry",
			"queues/local/notes/run",
		]);
		expect(homeActionStartsRun(action)).toBe("Try it again");
		const next = groups.find((group) => group.id === "next")?.lines ?? [];
		expect(next[0]?.action).toBeUndefined();
		expect(next[0]?.right).toBe("waiting");
	});
});

describe("when relay opens the terminal's screens", () => {
	it("is where the window cannot open, or the person stayed in the terminal", () => {
		expect(opensWorkScreens({ open: true })).toBe(true);
		expect(opensWorkScreens({ open: false, reason: "ssh" })).toBe(true);
		expect(opensWorkScreens({ open: false, reason: "no-screen" })).toBe(true);
		for (const reason of ["switch-off", "arguments", "ci", "no-terminal"] as const) {
			expect(opensWorkScreens({ open: false, reason })).toBe(false);
		}
	});
});

describe("the first run in the terminal", () => {
	it("goes from Start to the setup by keyboard, with the sign-in's code shown and its page opened", async () => {
		open = await startWindowPanel(root, { overrides: { relaySignIn: new RelaySignIn(fakeDevicePorts()) } });
		const panel = open;
		const shown = work(panel, "welcome", {
			connect: () => panel.authStorage.set("anthropic", { type: "api_key", key: "test-key" }),
		});

		// 1 · Welcome
		await shown.until((text) => text.includes("Hi, I'm Relay."));
		expect(shown.text()).toContain("Let's build your idea.");
		expect(shown.text()).toContain("About a minute. Four questions.");
		expect(shown.screen()[0]).toMatch(/^◉ relay\s+First run$/u);
		shown.frames("Welcome");
		shown.press(ENTER);

		// 2 · Sign in: the three ways, each Relay's device sign-in; the code to compare, and the page opened.
		await shown.until((text) => text.includes("First, who are you?"));
		await settle();
		for (const way of ["GitHub", "Google", "Agent ID"]) expect(shown.text()).toContain(way);
		expect(shown.text()).toContain("Step 1 of 4");
		shown.frames("Sign in");
		shown.press(ENTER);
		await shown.until((text) => text.includes("RLAY-TEST-CODE"));
		expect(shown.opened).toEqual(["https://relay.test/device?code=RLAY-TEST-CODE"]);
		expect(shown.text()).toContain("It should match this one.");
		shown.frames("Sign in, waiting for the browser");

		// 3 · Connect your AI, once the machine is linked.
		await shown.until(
			(text) => text.includes("Now pick the AI that does the thinking.") && text.includes("You're in, octo."),
			15_000,
		);
		for (const name of ["ChatGPT", "GitHub Copilot", "A key", "I don't have one"]) {
			expect(shown.text()).toContain(name);
		}
		shown.frames("Connect your AI");
		// ChatGPT, after Claude while the Claude plan's route is on: the chat's own sign-in connects it.
		if (shown.text().includes("your Claude Pro or Max plan")) shown.press(DOWN);
		shown.press(ENTER);
		await shown.until((text) => text.includes("What would you like to do?"));
		expect(shown.connects).toEqual(["openai-codex"]);

		// 4 · About you, by keyboard: down to "Improve what I have".
		expect(shown.text()).toContain("Step 3 of 4");
		shown.frames("About you");
		shown.press(DOWN, ENTER);

		// 5 · The idea, in their own words, with what Relay heard.
		await shown.until((text) => text.includes("Tell me your idea, in your own words."));
		shown.press("A booking page for my yoga classes. Students pick a time and pay.");
		expect(shown.text()).toContain("What I heard");
		expect(shown.text()).toContain("a booking page for your yoga classes");
		expect(shown.text()).toContain("students pick a time and pay");
		shown.frames("Your idea");
		shown.press(ENTER, DOWN, ENTER);
		expect(shown.text()).toContain("Which repository on GitHub");
		shown.press("maya/yoga", ENTER);

		await shown.until(() => shown.view.current() === "setup");
		const record = await readAboutYou(panel.agentDir);
		expect(record.goal?.value).toBe("improve");
		expect(record.idea?.words).toBe("A booking page for my yoga classes. Students pick a time and pay.");
		expect(record.have).toMatchObject({ value: "github", github: "maya/yoga" });
		// Every answer says it was given in the terminal.
		expect(record.goal?.source).toBe(ABOUT_YOU_SOURCES.terminal);
		expect(record.have?.source).toBe(ABOUT_YOU_SOURCES.terminal);
	}, 40_000);

	it("passes over the sign-in and the AI this computer already has; Esc goes back; over SSH the page is shown, not opened", async () => {
		const authStorage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } });
		saveRelayAccount(
			{ server: "https://relay.test", producerId: "p1", token: "t", githubLogin: "maya", linkedAt: "2026-10-23" },
			relayAccountPath(join(root, "agent")),
		);
		open = await startWindowPanel(root, { authStorage, modelRegistry: ModelRegistry.inMemory(authStorage) });
		const shown = work(open, "welcome", { noBrowser: true });
		await shown.until((text) => text.includes("Let's build your idea."));
		shown.press(ENTER);
		await shown.until((text) => text.includes("What would you like to do?") && text.includes("✓ maya"));
		expect(shown.text()).toContain("Anthropic connected");
		shown.press(ESC);
		await shown.until((text) => text.includes("Let's build your idea."));
		expect(shown.opened).toEqual([]);
	});

	it("adds a key through the window's own route, masked, and tests it", async () => {
		const signIns = new FakeKeySignIns();
		open = await startWindowPanel(root, { overrides: { providerSignIns: signIns } });
		const shown = work(open, "key");
		await shown.until((text) => text.includes("Add your key.") && text.includes("Anthropic"));
		shown.press(ENTER);
		shown.press("sk-test-secret");
		expect(shown.text()).toContain("**************");
		expect(shown.text()).not.toContain("sk-test-secret");
		shown.frames("A key");
		shown.press(ENTER);
		await shown.until(() => shown.view.current() === "about");
		expect(signIns.keys).toEqual([["anthropic", "sk-test-secret"]]);
	});

	it("shows the easiest ways to get an AI, and goes back to the list", async () => {
		open = await startWindowPanel(root);
		const shown = work(open, "no-ai");
		await shown.until((text) => text.includes("The easiest way to get one."));
		for (const site of ["chatgpt.com", "claude.ai", "github.com/features/copilot"])
			expect(shown.text()).toContain(site);
		shown.frames("I don't have one");
		shown.press(DOWN, ENTER);
		expect(shown.opened).toEqual(["https://chatgpt.com"]);
		shown.press(UP, ENTER);
		await shown.until(() => shown.view.current() === "connect");
	});
});

describe("setup, the first plan and Home in the terminal", () => {
	it("sets the project up, plans it, starts it on a second Enter on Free, and opens Home", async () => {
		const repo = gitRepo(join(root, "notes"), {
			"package.json": JSON.stringify({ name: "notes", scripts: { test: "node --test" } }),
			"notes.test.mjs": "import test from 'node:test';\ntest('works', () => {});\n",
		});
		const home = join(root, "supervisor");
		const planned: string[] = [];
		const started: string[] = [];
		const runner: RelayCommandRunner = async (args, cwd) => {
			if (args[0] !== "queue" || args[1] !== "plan") return 1;
			planned.push(await readFile(args[3] ?? "", "utf8"));
			const { store, dir } = await openRepositoryQueue(home, cwd);
			await addPlannedTasks({
				store,
				dir,
				request: "words",
				decider: "test/planner",
				costUsd: 0,
				calls: 1,
				tasks: [
					plannedTask("a", "A page that shows your classes", "S"),
					plannedTask("b", "Students book a spot", "M"),
				],
			});
			return 0;
		};
		open = await startWindowPanel(root, {
			home,
			cwd: repo,
			overrides: {
				cliJobs: new CliJobs(runner),
				startRun: async (input) => {
					started.push(input.repoPath);
					return { pid: 4242, logFile: join(root, "run.log") };
				},
			},
		});
		const { store } = await openRepositoryQueue(home, repo);
		await finishedTasks(store, "S", [10, 15, 20]);
		await answer(open, {
			goal: "build",
			idea: "A booking page for my yoga classes.",
			have: "folder",
			folder: repo,
			name: "Yoga booking",
		});

		// 6 · Relay sets itself up: what it will do, then each line as it is done.
		const shown = work(open, "setup");
		await shown.until(
			(text) => text.includes("Here's what I'll set up for yoga booking.") && text.includes("Set it up"),
		);
		for (const title of ["A home for it", "Every version saved", "A memory", "Checks", "A spending limit"]) {
			expect(shown.text()).toContain(title);
		}
		expect(shown.text()).not.toMatch(/skills|apps it will need/iu);
		shown.frames("Relay sets itself up");
		shown.press(DOWN, ENTER);
		expect(shown.text()).toContain("the per-task and per-day ceilings");
		shown.press(UP, ENTER);

		// 7 · The first plan: the queue's plan job on the person's words, with times this computer can back.
		await shown.until((text) => text.includes("Here's my plan for the first version."), 20_000);
		expect(planned).toEqual(["A booking page for my yoga classes.\n"]);
		expect(shown.text()).toContain("A page that shows your classes");
		expect(shown.text()).toContain("about 15 min");
		expect(shown.text()).toContain("a medium step");
		expect(shown.text()).toContain("I'll check every step with npm run test before it counts.");
		expect(shown.text(120)).toContain(
			"Set up: a home for it, every version saved, a memory, checks and a spending limit",
		);
		expect(shown.screen()[0]).toMatch(/^◉ relay {3}Yoga booking/u);
		shown.frames("The first plan");

		// Start on Free says what it means first; the second Enter starts it, and Home opens.
		shown.press(ENTER);
		expect(shown.text()).toContain("On Free, Relay works on this while it's open in this terminal.");
		expect(started).toEqual([]);
		shown.frames("The first plan, starting on Free");
		shown.press(ENTER);
		await shown.until(() => started.length === 1);
		expect(started).toEqual([repo]);

		// 8 · Home, the checklist.
		await shown.until((text) => text.includes("NEXT") && text.includes("A page that shows your classes"));
		for (const group of ["NOW", "NEEDS YOU", "DONE", "NEXT"]) expect(shown.text()).toContain(group);
		expect(shown.text()).toContain("Nothing is being worked on right now.");
		expect(shown.text()).toContain("Finished S 1");
		expect(shown.text()).toContain("npm run test");
		expect(shown.text()).not.toContain(".relay/junit");
		expect(shown.text()).toContain("at most $25 a task");
		shown.frames("Home");

		// s says where the selected line came from, and when.
		shown.press("s");
		expect(shown.text()).toMatch(/From {2}\//u);
		expect(shown.text().replace(/\n\s*/gu, "")).toContain("queue.json");
		expect(shown.text()).toMatch(/When {2}/u);
		shown.frames("Home, where a line came from");
		shown.press("?");
		expect(shown.text()).toContain("Keys on this screen");
		expect(shown.text()).toContain("where the line came from, and when");
		shown.press(ESC);

		// Tab goes to the chat.
		shown.press(TAB);
		expect(shown.chats).toEqual([undefined]);
	}, 60_000);

	it("keeps what was typed when Tab goes to the chat", async () => {
		open = await startWindowPanel(root);
		const shown = work(open, "idea");
		await shown.until((text) => text.includes("Tell me your idea, in your own words."));
		shown.press("A notes app that syncs");
		shown.press(TAB);
		expect(shown.chats).toEqual(["A notes app that syncs"]);
	});
});

class FakeKeySignIns extends ProviderSignIns {
	readonly keys: Array<[string, string]> = [];
	private readonly views = new Map<string, ProviderSignInView>();

	constructor() {
		super(AuthStorage.inMemory(), () => {});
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

/** relayevals.com's device sign-in, answered here: a code, a while pending, then the grant. */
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
				// Pending long enough for the screen, which asks once a second, to show the code.
				polls++;
				if (polls < 120) return answer(400, { error: "authorization_pending" });
				return answer(200, { access_token: "tok", producer_id: "p1", github_login: "octo" });
			}
			return answer(404, {});
		}) as typeof fetch,
	};
}

function plannedTask(key: string, title: string, size: TaskSize) {
	return {
		key,
		title,
		brief: title,
		files: [],
		doneCriteria: [`${title} works`],
		profile: {
			size,
			risk: "low" as const,
			kind: "code" as const,
			crossFile: false,
			singleLanguage: true,
			testsExist: true,
		},
		suggestedTier: "fast" as const,
	};
}

/** Verified tasks of one size that took these many minutes, as this computer's history. */
async function finishedTasks(store: QueueStore, size: TaskSize, minutes: number[]): Promise<void> {
	let index = 0;
	for (const took of minutes) {
		index++;
		const { task } = await store.addTask({
			title: `Finished ${size} ${index}`,
			brief: "done",
			profile: { size, risk: "low", kind: "code", crossFile: false, singleLanguage: true, testsExist: true },
		});
		const now = Date.now();
		await store.update(task.id, (each) => {
			each.status = "verified";
			each.finishedAt = now;
			each.history = [{ attempt: 1, startedAt: now - took * 60_000, finishedAt: now, outcome: "verified" }];
		});
	}
}

async function answer(panel: WindowPanel, change: Record<string, string>): Promise<void> {
	let record = await readAboutYou(panel.agentDir);
	record = changeAboutYou(record, change, { source: ABOUT_YOU_SOURCES.terminal, now: Date.now() - 1000 });
	await writeAboutYou(panel.agentDir, record);
}

function gitRepo(path: string, files: Record<string, string>): string {
	mkdirSync(path, { recursive: true });
	const run = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	run("init", "-q", "-b", "main");
	run("config", "user.name", "Test");
	run("config", "user.email", "test@example.com");
	for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
	run("add", ...Object.keys(files));
	run("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return realpathSync(path);
}
