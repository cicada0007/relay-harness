/**
 * D-82: the Relay window in the local panel. Its page, script, stylesheet and fonts are served only while the window's
 * switch is on; off, the panel answers exactly as before. The panel's link lands on the window when it asks to. The
 * look is relayevals.com's: its tokens, its fonts (served by the panel, nothing from another host), and text that meets
 * WCAG AA in both themes.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WINDOW_FONTS } from "../src/panel/client-bundle.generated.js";
import { PANEL_CSP } from "../src/panel/page.js";
import { windowLink } from "../src/panel/running.js";
import { WINDOW_CSS, WINDOW_FONT_FACES } from "../src/panel/window-page.js";
import { get } from "./panel-test-server.js";
import { openWindow } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

const FONTS_DIR = join(import.meta.dirname, "..", "panel-client", "fonts");

let root: string | undefined;
let open: WindowPanel | undefined;

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

async function start(enabled: boolean): Promise<WindowPanel> {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-window-")));
	open = await startWindowPanel(root, { enabled });
	return open;
}

describe("with the window's switch off", () => {
	it("serves none of the window, and the link lands on the panel as before", async () => {
		const { port, cookie } = await start(false);
		for (const path of [
			"/window",
			"/assets/window.js",
			"/assets/window.css",
			"/assets/fonts/geist-sans-latin-400-normal.woff2",
		]) {
			expect((await get(port, cookie, path)).status, path).toBe(404);
		}
		const login = await get(port, "", "/login?token=window-test-token&to=window");
		expect(login.status).toBe(303);
		expect(login.headers.location).toBe("/");
		expect((await get(port, cookie, "/")).text).toContain("/assets/panel.js");
	});
});

describe("with the window's switch on", () => {
	it("lands the window's link on the window, and serves its page and script signed in", async () => {
		const { port, cookie } = await start(true);
		expect(windowLink(port, "abc")).toBe(`http://127.0.0.1:${port}/login?token=abc&to=window`);
		const login = await get(port, "", "/login?token=window-test-token&to=window");
		expect(login.status).toBe(303);
		expect(login.headers.location).toBe("/window");
		// Only the window's own name lands there: anything else is the panel.
		expect((await get(port, "", "/login?token=window-test-token&to=https://example.com")).headers.location).toBe("/");

		const page = await get(port, cookie, "/window");
		expect(page.status).toBe(200);
		expect(page.text).toContain('<script type="module" src="/assets/window.js">');
		expect(page.text).toContain('<link rel="stylesheet" href="/assets/window.css">');
		expect(page.text).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/u);
		const script = await get(port, cookie, "/assets/window.js");
		expect(script.status).toBe(200);
		expect(script.headers["content-type"]).toContain("text/javascript");
		// The panel itself is unchanged.
		expect((await get(port, cookie, "/")).text).toContain("/assets/panel.js");
	});

	it("tells a browser it never signed in to open Relay from the terminal, and gives it no script", async () => {
		const { port } = await start(true);
		const page = await get(port, "", "/window");
		expect(page.status).toBe(401);
		expect(page.text).toContain("Open Relay from your terminal.");
		expect(page.text).not.toContain("window.js");
		expect((await get(port, "", "/assets/window.js")).status).toBe(401);
	});

	it("serves the site's fonts itself, byte for byte, with their licence, and nothing else from that folder", async () => {
		const { port } = await start(true);
		const files = readdirSync(FONTS_DIR).filter((name) => name.endsWith(".woff2"));
		expect(Object.keys(WINDOW_FONTS).sort()).toEqual(files.sort());
		expect(WINDOW_FONT_FACES.map((face) => face.file).sort()).toEqual(files.sort());
		for (const file of files) {
			const reply = await fetchBytes(port, `/assets/fonts/${file}`);
			expect(reply.status).toBe(200);
			expect(reply.type).toBe("font/woff2");
			expect(sha(reply.body)).toBe(sha(readFileSync(join(FONTS_DIR, file))));
		}
		const license = await get(port, "", "/assets/fonts/LICENSE.txt");
		expect(license.text).toContain("SIL OPEN FONT LICENSE Version 1.1");
		for (const name of ["LICENSE-geist-sans.txt", "LICENSE-geist-mono.txt", "LICENSE-geist-pixel.txt"]) {
			expect(license.text).toContain(name);
		}
		expect((await get(port, "", "/assets/fonts/../server.ts")).status).not.toBe(200);
		expect((await get(port, "", "/assets/fonts/toString")).status).toBe(404);
		expect(PANEL_CSP).toContain("font-src 'self'");
		expect(PANEL_CSP).toContain("default-src 'none'");
	});

	it("draws the site's header and answers ? with the keys, from the keyboard", async () => {
		const { port, cookie } = await start(true);
		const page = await openWindow({ port, cookie });
		try {
			await page.until((text) => text.includes("Hi, I'm Relay."));
			expect(page.text()).toContain("RELAY");
			const brand = page.root.findAll((element) => element.getAttribute("aria-label") === "Relay")[0];
			expect(brand?.findAll((element) => element.tagName === "SVG").length).toBe(1);
			page.key("?");
			expect(page.text()).toContain("Keys on this screen");
			page.key("Escape");
			expect(page.text()).not.toContain("Keys on this screen");
		} finally {
			page.close();
		}
	});
});

describe("the window's look", () => {
	const dark = tokens(
		WINDOW_CSS.slice(WINDOW_CSS.indexOf(":root {"), WINDOW_CSS.indexOf("}", WINDOW_CSS.indexOf(":root {"))),
	);
	const lightStart = WINDOW_CSS.indexOf("@media (prefers-color-scheme: light)");
	const light = tokens(WINDOW_CSS.slice(lightStart, WINDOW_CSS.indexOf("}", lightStart + 40)));

	it("is relayevals.com's dark ground, surface, hairlines, outlines, text, greys and accent", () => {
		expect(dark).toMatchObject({
			"rw-bg": "#08080a",
			"rw-surface": "#0f1012",
			"rw-border": "#212227",
			"rw-border-strong": "#383a42",
			"rw-text": "#f2f3f7",
			"rw-text-2": "#acafb9",
			"rw-text-3": "#878a97",
			"rw-accent": "#6ea9ed",
		});
		expect(WINDOW_CSS).toContain('--rw-sans: "Geist Sans"');
		expect(WINDOW_CSS).toContain('--rw-mono: "Geist Mono"');
		expect(WINDOW_CSS).toContain('--rw-pixel: "Geist Pixel"');
		// Square corners everywhere: no radius but none.
		expect([...WINDOW_CSS.matchAll(/border-radius:\s*([^;]+);/gu)].map((match) => match[1])).toEqual(["0", "0"]);
		// Every colour a rule draws is a token; only the token blocks name colours.
		const rules = WINDOW_CSS.replace(/:root \{[^}]*\}/gu, "");
		expect(rules.match(/#[0-9a-f]{3,8}\b|hsl\(|rgba?\(/giu) ?? []).toEqual([]);
	});

	it("meets WCAG AA in both themes: 4.5:1 for text, 3:1 for the focus ring", () => {
		for (const theme of [dark, light]) {
			for (const surface of ["rw-bg", "rw-surface"]) {
				for (const ink of ["rw-text", "rw-text-2", "rw-text-3", "rw-lead", "rw-accent"]) {
					expect(
						contrast(color(theme, ink), color(theme, surface)),
						`${ink} on ${surface}`,
					).toBeGreaterThanOrEqual(4.5);
				}
			}
			// The primary button: the ground's colour on the text's.
			expect(contrast(color(theme, "rw-bg"), color(theme, "rw-text"))).toBeGreaterThanOrEqual(4.5);
			expect(contrast(color(theme, "rw-bg"), color(theme, "rw-primary-hover"))).toBeGreaterThanOrEqual(4.5);
			expect(contrast(color(theme, "rw-accent"), color(theme, "rw-bg"))).toBeGreaterThanOrEqual(3);
		}
	});
});

function tokens(block: string): Record<string, string> {
	return Object.fromEntries(
		[...block.matchAll(/--(rw-[a-z0-9-]+):\s*(#[0-9a-f]{6}|hsl\([^)]*\))/giu)].map((match) => [match[1], match[2]]),
	) as Record<string, string>;
}

/** A token as #rrggbb: the dark theme's are hex, the light theme's the site's own hsl. */
function color(theme: Record<string, string>, name: string): string {
	const value = theme[name];
	if (!value) throw new Error(`No --${name} in the theme.`);
	if (value.startsWith("#")) return value;
	const [h = 0, s = 0, l = 0] = (value.match(/[\d.]+/gu) ?? []).map(Number);
	const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
	const channel = (n: number) => {
		const k = (n + h / 30) % 12;
		const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
		return Math.round(c * 255)
			.toString(16)
			.padStart(2, "0");
	};
	return `#${channel(0)}${channel(8)}${channel(4)}`;
}

function luminance(hex: string): number {
	const [red, green, blue] = [1, 3, 5].map((at) => {
		const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
		return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * (red ?? 0) + 0.7152 * (green ?? 0) + 0.0722 * (blue ?? 0);
}

function contrast(one: string, two: string): number {
	const [high, low] = [luminance(one), luminance(two)].sort((left, right) => right - left);
	return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

function sha(bytes: Buffer): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function fetchBytes(port: number, path: string): Promise<{ status: number; type: string; body: Buffer }> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`);
	return {
		status: response.status,
		type: response.headers.get("content-type") ?? "",
		body: Buffer.from(await response.arrayBuffer()),
	};
}
