/**
 * A chat's link, `http://127.0.0.1:<port>/sessions/<id>`, which relayevals.com's chat list opens ("Open in Relay
 * panel"). Signed in, it is that chat's read-only view; a browser that may only be holding its cookie back gets one
 * more try from the panel itself; one the panel never signed in is told how to open it, and lands on the chat once it
 * does. The panel's own sign-in is unchanged: only its link signs a browser in.
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_NAME } from "../src/config.js";
import { chatLockedPage } from "../src/panel/page.js";
import { get, startPanel, type TestPanel } from "./panel-test-server.js";

const CHAT = "0199a001-0000-7000-8000-000000000000";

describe("a chat's link into the panel", () => {
	let root: string;
	let panel: TestPanel;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-chat-link-")));
		const sessions = join(root, "agent", "sessions");
		mkdirSync(sessions, { recursive: true });
		writeFileSync(
			join(sessions, `${CHAT}.jsonl`),
			`${[
				{ type: "session", version: 3, id: CHAT, timestamp: "2026-10-02T09:00:00.000Z", cwd: "/srv/app" },
				{
					type: "message",
					id: "e1",
					parentId: null,
					timestamp: "2026-10-02T09:00:01.000Z",
					message: { role: "user", content: "SENTINEL-PROMPT" },
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n")}\n`,
		);
		panel = await startPanel(root, join(root, "agent", "supervisor"));
	});

	afterEach(async () => {
		await panel.panel.close();
		rmSync(root, { recursive: true, force: true });
	});

	it("opens the chat's read-only view in a signed-in browser", async () => {
		const reply = await get(panel.port, panel.cookie, `/sessions/${CHAT}`);
		expect(reply.status).toBe(303);
		expect(reply.headers.location).toBe(`/#/sessions/${CHAT}`);
		// The view it lands on reads the chat through the signed-in API, as the Sessions page does.
		const page = await get(panel.port, panel.cookie, `/api/sessions/${CHAT}`);
		expect(page.status).toBe(200);
		expect(page.text).toContain("SENTINEL-PROMPT");
	});

	it("tries once more from the panel itself, since a browser holds a strict cookie back on a link from another site", async () => {
		const reply = await get(panel.port, "", `/sessions/${CHAT}`);
		expect(reply.status).toBe(200);
		expect(reply.headers["content-type"]).toContain("text/html");
		expect(reply.text).toContain(`<meta http-equiv="refresh" content="0;url=/sessions/${CHAT}?checked=1">`);
		expect(reply.headers["set-cookie"]).toBeUndefined();
		expect(reply.text).not.toContain("SENTINEL");
		// The same browser, now sending its cookie, opens the chat.
		const again = await get(panel.port, panel.cookie, `/sessions/${CHAT}?checked=1`);
		expect(again.status).toBe(303);
		expect(again.headers.location).toBe(`/#/sessions/${CHAT}`);
	});

	it("tells a browser the panel never signed in how to open it, and lands it on the chat once the panel's link does", async () => {
		const locked = await get(panel.port, "", `/sessions/${CHAT}?checked=1`);
		expect(locked.status).toBe(401);
		expect(locked.text).toContain("Relay's panel is locked to the browser you opened it from.");
		expect(locked.text).toContain(`Run <code>${APP_NAME} panel</code> on`);
		expect(locked.text).not.toContain("SENTINEL");
		const remembered = String(locked.headers["set-cookie"]);
		expect(remembered).toContain(`relay_panel_next=${CHAT}`);
		expect(remembered).toContain("HttpOnly");
		expect(remembered).toContain("SameSite=Strict");

		// Remembering the chat signs nothing in.
		const next = remembered.split(";")[0] ?? "";
		expect((await get(panel.port, next, `/api/sessions/${CHAT}`)).status).toBe(401);
		expect((await get(panel.port, next, "/")).status).toBe(401);
		expect((await get(panel.port, next, "/login?token=wrong")).status).toBe(403);

		const login = await get(panel.port, next, "/login?token=test-token");
		expect(login.status).toBe(303);
		expect(login.headers.location).toBe(`/#/sessions/${CHAT}`);
		const cookies = login.headers["set-cookie"] as string[];
		expect(cookies.some((cookie) => cookie.startsWith("relay_panel="))).toBe(true);
		expect(cookies.some((cookie) => cookie.startsWith("relay_panel_next=;") && cookie.includes("Max-Age=0"))).toBe(
			true,
		);
	});

	it("lands a plain sign-in on the overview, and ignores a remembered chat that is not a chat's id", async () => {
		const plain = await get(panel.port, "", "/login?token=test-token");
		expect(plain.headers.location).toBe("/");
		const odd = await get(panel.port, "relay_panel_next=..%2F..%2Fapi", "/login?token=test-token");
		expect(odd.headers.location).toBe("/");
	});

	it("matches only a chat's id, so any other path keeps the panel's usual answers", async () => {
		expect((await get(panel.port, "", "/sessions/..%2Fsecret")).status).toBe(401);
		expect((await get(panel.port, "", "/sessions/a/b")).status).toBe(401);
		expect((await get(panel.port, panel.cookie, "/sessions/a/b")).status).toBe(404);
		// The API behind the view still needs the cookie.
		expect((await get(panel.port, "", `/api/sessions/${CHAT}`)).status).toBe(401);
	});

	it("names the machine the way its person knows it", () => {
		expect(chatLockedPage("darwin")).toContain("on this Mac, then click the link again.");
		expect(chatLockedPage("linux")).toContain("on this computer, then click the link again.");
	});
});
