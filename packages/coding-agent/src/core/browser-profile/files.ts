/**
 * The files `relay test browser init` writes (D-51). They were run with Playwright 1.63.0 before being copied here;
 * keep them free of backticks and `${` so they stay plain raw strings.
 */

/** The Playwright release the profile pins. Its Chromium is the one sandbox templates install. */
export const PLAYWRIGHT_VERSION = "1.63.0";

export const PLAYWRIGHT_CONFIG = `/**
 * Playwright under Relay's deterministic browser profile, added by "relay test browser init".
 * The settings marked "profile" are what make runs repeatable; see e2e/relay/profile.ts.
 */

import { defineConfig } from "@playwright/test";
import { PROFILE } from "./e2e/relay/profile";

export default defineConfig({
	testDir: "./e2e",
	// profile: results where Relay collects them, and JUnit where the blueprint reads it.
	outputDir: ".relay/browser/results",
	reporter: [["list"], ["junit", { outputFile: ".relay/junit/browser.xml" }]],
	// profile: no retries, so a flaky test fails instead of passing on its second try.
	retries: 0,
	// profile: one test at a time, in file order.
	workers: 1,
	fullyParallel: false,
	forbidOnly: true,
	timeout: 30_000,
	expect: { toHaveScreenshot: { animations: "disabled", caret: "hide", scale: "css" } },
	use: {
		...PROFILE.context,
		baseURL: process.env.RELAY_BROWSER_BASE_URL ?? "http://127.0.0.1:3000",
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		video: "retain-on-failure",
		serviceWorkers: "block",
	},
	projects: [{ name: "chromium", use: { browserName: "chromium" } }],
	// Start the app the tests visit, for example:
	// webServer: {
	// 	command: "npm run start",
	// 	url: "http://127.0.0.1:3000",
	// 	reuseExistingServer: false,
	// },
});
`;

export const PROFILE_MODULE = String.raw`/**
 * Relay's deterministic browser profile, added by "relay test browser init".
 *
 * Import test and expect from this file instead of from @playwright/test. Every test then
 * runs with:
 * - a fixed viewport, locale, time zone and colour scheme, and reduced motion;
 * - animations and transitions finished at once;
 * - the clock frozen at PROFILE.frozenAt, with timers that fire only when the test moves
 *   the clock on;
 * - Math.random and crypto seeded from PROFILE.seed;
 * - third-party requests answered from the fixtures under e2e/fixtures/network, and refused
 *   when there is none. Record them with RELAY_BROWSER_RECORD=1.
 *
 * A failed test keeps its trace, screenshot, video and console log under
 * .relay/browser/results.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test as base, type BrowserContext, expect, type TestInfo } from "@playwright/test";

export const PROFILE = {
	context: {
		viewport: { width: 1280, height: 720 },
		deviceScaleFactor: 1,
		locale: "en-US",
		timezoneId: "UTC",
		colorScheme: "light",
		reducedMotion: "reduce",
	},
	frozenAt: "2026-01-15T12:00:00.000Z",
	seed: 20260115,
} as const;

/** Hosts that belong to the app under test; everything else is third party. */
const OWN_HOSTS = ["localhost", "127\\.0\\.0\\.1", "\\[::1\\]"];

export const test = base.extend<{ fixture: <T>(name: string) => T }>({
	context: async ({ context, baseURL }, use, testInfo) => {
		await freezeClock(context);
		await context.addInitScript(seedRandom, PROFILE.seed);
		await context.addInitScript(finishAnimations);
		await answerThirdParty(context, baseURL, testInfo);
		await use(context);
	},
	page: async ({ page }, use, testInfo) => {
		const lines: string[] = [];
		page.on("console", (message) => lines.push("[" + message.type() + "] " + message.text()));
		page.on("pageerror", (error) => lines.push("[pageerror] " + error.message));
		page.on("requestfailed", (request) => {
			const reason = request.failure()?.errorText ?? "";
			lines.push("[requestfailed] " + request.method() + " " + request.url() + " " + reason);
		});
		await use(page);
		if (testInfo.status !== testInfo.expectedStatus && lines.length > 0) {
			// Beside the trace, where Relay collects it; an attachment would be a second copy.
			writeFileSync(testInfo.outputPath("console.log"), lines.join("\n") + "\n");
		}
	},
	/** Test data by name, from e2e/fixtures/data/<name>.json. */
	fixture: async ({}, use, testInfo) => {
		await use(<T>(name: string): T => {
			const path = join(testInfo.project.testDir, "fixtures", "data", name + ".json");
			return JSON.parse(readFileSync(path, "utf8")) as T;
		});
	},
});

export { expect };

async function freezeClock(context: BrowserContext): Promise<void> {
	const frozenAt = new Date(PROFILE.frozenAt);
	// The fake clock starts an hour early, then jumps to the frozen instant and stays there.
	await context.clock.install({ time: new Date(frozenAt.getTime() - 3_600_000) });
	await context.clock.pauseAt(frozenAt);
}

async function answerThirdParty(
	context: BrowserContext,
	baseURL: string | undefined,
	testInfo: TestInfo,
): Promise<void> {
	const hosts = [...OWN_HOSTS];
	if (baseURL) {
		const host = new URL(baseURL).hostname;
		hosts.push(host.replace(/[^a-z0-9-]/g, (character) => "\\" + character));
	}
	const thirdParty = new RegExp("^https?://(?!(?:" + hosts.join("|") + ")(?::\\d+)?/)");
	const har = networkFixture(testInfo);
	if (process.env.RELAY_BROWSER_RECORD === "1") {
		mkdirSync(dirname(har), { recursive: true });
		await context.routeFromHAR(har, {
			url: thirdParty,
			update: true,
			updateContent: "embed",
			updateMode: "minimal",
		});
	} else if (existsSync(har)) {
		await context.routeFromHAR(har, { url: thirdParty, notFound: "abort" });
	} else {
		await context.route(thirdParty, (route) => route.abort("blockedbyclient"));
	}
}

/** e2e/fixtures/network/<spec file>/<test title>.har */
function networkFixture(testInfo: TestInfo): string {
	const file = basename(testInfo.file).replace(/\.(spec|test)?\.?[cm]?[jt]sx?$/, "");
	const title = testInfo.titlePath
		.slice(1)
		.join(" ")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return join(testInfo.project.testDir, "fixtures", "network", file, title + ".har");
}

/** Runs in the page: Math.random and crypto from a seeded generator (mulberry32). */
function seedRandom(seed: number): void {
	let state = seed >>> 0;
	const next = (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	Math.random = next;
	const fill = <T extends ArrayBufferView | null>(array: T): T => {
		if (array) {
			const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
			for (let index = 0; index < bytes.length; index++) {
				bytes[index] = Math.floor(next() * 256);
			}
		}
		return array;
	};
	crypto.getRandomValues = fill as typeof crypto.getRandomValues;
	if (typeof crypto.randomUUID === "function") {
		crypto.randomUUID = (() => {
			const bytes = fill(new Uint8Array(16));
			bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
			bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
			const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
			const parts = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20)];
			return [...parts, hex.slice(20)].join("-");
		}) as typeof crypto.randomUUID;
	}
}

/** Runs in the page: animations and transitions end at once, and the caret does not blink. */
function finishAnimations(): void {
	const css =
		"*,*::before,*::after{animation-duration:0s!important;" +
		"animation-delay:0s!important;transition-duration:0s!important;" +
		"transition-delay:0s!important;scroll-behavior:auto!important;" +
		"caret-color:transparent!important}";
	const add = (): void => {
		const style = document.createElement("style");
		style.setAttribute("data-relay-profile", "");
		style.textContent = css;
		(document.head ?? document.documentElement).append(style);
	};
	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", add, { once: true });
	} else {
		add();
	}
}
`;

export const PROFILE_SPEC = `/**
 * Checks that Relay's browser profile is in force. Safe to delete once the suite has tests
 * of its own.
 */

import { expect, PROFILE, test } from "./relay/profile";

const PAGE = "data:text/html,<!doctype html><title>profile</title><p>profile</p>";

test("pages see the profile's clock, zone, screen and motion settings", async ({ page }) => {
	await page.goto(PAGE);
	const seen = await page.evaluate(() => ({
		now: Date.now(),
		iso: new Date().toISOString(),
		zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		language: navigator.language,
		width: window.innerWidth,
		height: window.innerHeight,
		reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
		dark: window.matchMedia("(prefers-color-scheme: dark)").matches,
	}));
	expect(seen).toEqual({
		now: Date.parse(PROFILE.frozenAt),
		iso: PROFILE.frozenAt,
		zone: "UTC",
		language: "en-US",
		width: 1280,
		height: 720,
		reducedMotion: true,
		dark: false,
	});
});

test("timers wait for the test to move the clock", async ({ page }) => {
	await page.goto(PAGE);
	await page.evaluate(() => {
		setTimeout(() => document.body.setAttribute("data-fired", "yes"), 5_000);
	});
	await expect(page.locator("body")).not.toHaveAttribute("data-fired", "yes");
	await page.clock.runFor(5_000);
	await expect(page.locator("body")).toHaveAttribute("data-fired", "yes");
});

test("random numbers repeat from page to page", async ({ context, page }) => {
	const draw = () => [
		Math.random(),
		Math.random(),
		Array.from(crypto.getRandomValues(new Uint8Array(4))),
	];
	await page.goto(PAGE);
	const first = await page.evaluate(draw);
	const other = await context.newPage();
	await other.goto(PAGE);
	expect(await other.evaluate(draw)).toEqual(first);
});

test("third-party requests without a recorded fixture are refused", async ({ page }) => {
	await page.goto(PAGE);
	const outcome = await page.evaluate(() =>
		fetch("https://example.com/").then(
			() => "answered",
			() => "refused",
		),
	);
	expect(outcome).toBe("refused");
});
`;

export const FIXTURES_README = `# Browser test fixtures

Relay's browser profile (e2e/relay/profile.ts) reads two kinds of fixture from here.

- **network/<spec file>/<test title>.har**: the third-party responses a test gets. A test's
  requests to hosts other than the app's are answered from its file, and refused when the
  file has none. Record a test's file by running it with RELAY_BROWSER_RECORD=1, then commit it.
- **data/<name>.json**: test data a test asks for by name, with the fixture function:
  fixture("customer").
`;
