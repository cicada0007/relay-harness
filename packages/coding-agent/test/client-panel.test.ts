/**
 * "What Relay knows about you" (D-96) on the panel's Learning page, through the panel's own server: absent and 404 with
 * the client model off; with it on, every fact with its source, Keep, Forget and Forget everything, audited by id only.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import { learnFromChat } from "../src/core/client/chat.js";
import { clientModelPath, readClientModel } from "../src/core/client/model.js";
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
	for (const name of [ENV_AGENT_DIR, "RELAY_CLIENT_MODEL"]) saved[name] = process.env[name];
	root = realpathSync(mkdtempSync(join(tmpdir(), "client-panel-")));
	agentDir = join(root, "agent");
	process.env[ENV_AGENT_DIR] = agentDir;
	delete process.env.RELAY_CLIENT_MODEL;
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
const learning = async () =>
	JSON.parse((await send(test.port, "GET", "/api/learning", { cookie: test.cookie })).text) as PanelLearning;

describe("What Relay knows about you on the Learning page (D-96)", () => {
	it("is not there, and its routes answer 404, with the client model off", async () => {
		expect((await learning()).client).toBeUndefined();
		for (const path of ["client-keep", "client-forget", "client-forget-all"]) {
			expect((await send(test.port, "POST", `/api/learning/${path}`, writes(), { id: "f_x" })).status).toBe(404);
		}
		expect(existsSync(clientModelPath(agentDir))).toBe(false);
	});

	it("with it on, lists every fact with its source, and keeps, forgets and forgets everything", async () => {
		process.env.RELAY_CLIENT_MODEL = "1";
		learnFromChat("I like small PRs", { agentDir, cwd: root });
		learnFromChat(`${"pasted line\n".repeat(20)}Always run the linter first`, { agentDir, cwd: root });

		const page = await learning();
		expect(page.client?.words).toContain("Kept on this computer only");
		expect(
			page.client?.facts.map((fact) => [fact.text, fact.kind, fact.held === undefined ? "in use" : "waits"]),
		).toEqual([
			["Always run the linter first", "rule", "waits"],
			["Keep pull requests small", "preference", "in use"],
		]);
		expect(page.client?.facts[1]?.source).toMatch(/^You said "I like small PRs" in chat, /u);
		const [held, small] = page.client?.facts ?? [];

		const kept = JSON.parse(
			(await send(test.port, "POST", "/api/learning/client-keep", writes(), { id: held?.id })).text,
		) as PanelLearning;
		expect(kept.client?.facts.every((fact) => fact.held === undefined)).toBe(true);
		expect((await send(test.port, "POST", "/api/learning/client-keep", writes(), { id: held?.id })).status).toBe(400);

		const forgot = JSON.parse(
			(await send(test.port, "POST", "/api/learning/client-forget", writes(), { id: small?.id })).text,
		) as PanelLearning;
		expect(forgot.client?.facts.map((fact) => fact.text)).toEqual(["Always run the linter first"]);

		const cleared = JSON.parse(
			(await send(test.port, "POST", "/api/learning/client-forget-all", writes(), {})).text,
		) as PanelLearning;
		expect(cleared.client?.facts).toEqual([]);
		expect(readClientModel(agentDir).person).toEqual([]);

		const audit = readFileSync(join(agentDir, "audit.jsonl"), "utf8");
		expect(audit).toContain('"action":"client.keep"');
		expect(audit).toContain('"action":"client.forget"');
		expect(audit).toContain('"action":"client.forget-all"');
		expect(audit).not.toContain("small");
		expect(audit).not.toContain("linter");
	});
});
