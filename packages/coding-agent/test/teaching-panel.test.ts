/**
 * The Learning page's "Share what Relay learned" (D-94) through the panel's own server: absent and 404 with teaching
 * off; with it on, the person's switch, written and audited, and a send that sends nothing without a sign-in.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { teachingPath } from "../src/core/teaching/share.js";
import type { PanelLearning } from "../src/panel/api-types.js";
import { startPanel, type TestPanel } from "./panel-test-server.js";

function send(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown) {
	return new Promise<{ status: number; text: string }>((resolve, reject) => {
		const text = body === undefined ? undefined : JSON.stringify(body);
		const request = httpRequest(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers: {
					host: `127.0.0.1:${port}`,
					...headers,
					...(text === undefined
						? {}
						: { "content-type": "application/json", "content-length": Buffer.byteLength(text) }),
				},
			},
			(response) => {
				const chunks: Buffer[] = [];
				response.on("data", (chunk: Buffer) => chunks.push(chunk));
				response.on("end", () =>
					resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
				);
			},
		);
		request.on("error", reject);
		if (text !== undefined) request.write(text);
		request.end();
	});
}

let root: string;
let agentDir: string;
let test: TestPanel;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
	for (const name of [ENV_AGENT_DIR, "RELAY_TEACHING", "RELAY_LESSONS_URL"]) saved[name] = process.env[name];
	root = realpathSync(mkdtempSync(join(tmpdir(), "teaching-panel-")));
	agentDir = join(root, "agent");
	process.env[ENV_AGENT_DIR] = agentDir;
	delete process.env.RELAY_TEACHING;
	delete process.env.RELAY_LESSONS_URL;
	mkdirSync(join(agentDir, "supervisor"), { recursive: true });
	test = await startPanel(root, join(agentDir, "supervisor"));
});

afterEach(async () => {
	await test.panel.close();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

const writes = () => ({ cookie: test.cookie, origin: `http://127.0.0.1:${test.port}` });

describe("Share what Relay learned on the Learning page", () => {
	it("is not there, and its routes answer 404, with teaching off", async () => {
		const page = await send(test.port, "GET", "/api/learning", { cookie: test.cookie });
		expect((JSON.parse(page.text) as PanelLearning).share).toBeUndefined();
		for (const path of ["share", "share-now", "share-delete"]) {
			expect((await send(test.port, "POST", `/api/learning/${path}`, writes(), { on: true })).status).toBe(404);
		}
		expect(existsSync(teachingPath(agentDir))).toBe(false);
	});

	it("with teaching on, records the person's yes, audits it, and sends nothing without a sign-in", async () => {
		process.env.RELAY_TEACHING = "1";
		const before = JSON.parse(
			(await send(test.port, "GET", "/api/learning", { cookie: test.cookie })).text,
		) as PanelLearning;
		expect(before.share).toMatchObject({ on: false, consent: "lessons-v1", signedIn: false, lines: [] });
		expect(existsSync(teachingPath(agentDir))).toBe(false);
		expect((await send(test.port, "POST", "/api/learning/share", writes(), { on: "yes" })).status).toBe(400);
		const on = await send(test.port, "POST", "/api/learning/share", writes(), { on: true });
		expect(on.status).toBe(200);
		expect((JSON.parse(on.text) as PanelLearning).share?.on).toBe(true);
		const now = JSON.parse(
			(await send(test.port, "POST", "/api/learning/share-now", writes(), {})).text,
		) as PanelLearning;
		expect(now.share?.last?.words).toBe("This machine is not signed in to Relay, so nothing was sent.");
		const audit = readFileSync(join(agentDir, "audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"learning.share"');
		expect(audit).toContain('"action":"learning.share-now"');
	});
});
