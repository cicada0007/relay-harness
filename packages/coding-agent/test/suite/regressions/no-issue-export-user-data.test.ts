import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type ExportManifest,
	exportUserData,
	runExportCommand,
	SECRET_PATTERNS,
} from "../../../src/cli/export-command.js";
import { CONFIG_DIR_NAME } from "../../../src/config.js";
import { SessionManager } from "../../../src/core/session-manager.js";

// Made-up keys, built from parts so the repository's secret scan does not flag them.
const ANTHROPIC_KEY = ["sk", "ant", "api03", "A".repeat(40)].join("-");
const OPENAI_KEY = ["sk", "proj", "b".repeat(40)].join("-");
const GITHUB_TOKEN = `ghp_${"c".repeat(36)}`;
const REFRESH = `refresh-${"d".repeat(40)}`;

function write(path: string, content: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function listFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...listFiles(path));
		else out.push(path);
	}
	return out;
}

describe("relay export", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	function machine(): { root: string; agentDir: string; projectDir: string; sessionFile: string } {
		const root = mkdtempSync(join(tmpdir(), "relay-export-"));
		dirs.push(root);
		const agentDir = join(root, "agent");
		const projectDir = join(root, "project");
		// Credentials and things Relay rebuilds.
		write(
			join(agentDir, "auth.json"),
			JSON.stringify({
				anthropic: { type: "api_key", key: ANTHROPIC_KEY },
				openai: { type: "oauth", access: OPENAI_KEY, refresh: REFRESH, expires: 1 },
			}),
		);
		write(join(agentDir, "auth.json.corrupt-2026-10-01T00-00-00-000Z"), `{"anthropic": "${ANTHROPIC_KEY}`);
		write(
			join(agentDir, "relay-account", "producer.pem"),
			"-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
		);
		write(join(agentDir, "relay-account", "account.json"), JSON.stringify({ token: REFRESH }));
		write(join(agentDir, "claude-plan", "workspace", "state.json"), "{}");
		write(join(agentDir, "kernel-venv", "bin", "python"), "#!/bin/sh\n");
		write(join(agentDir, "cache", "models.json"), "{}");
		write(join(agentDir, "models.json"), JSON.stringify({ providers: { mine: { apiKey: OPENAI_KEY } } }));
		write(join(agentDir, "panel-running.key"), "k".repeat(64));
		write(join(agentDir, "mystery.bin"), "unknown");
		// The person's own records.
		const session = SessionManager.create(projectDir, join(agentDir, "sessions"));
		session.appendMessage({ role: "user", content: `use this key ${GITHUB_TOKEN} to open the PR`, timestamp: 1 });
		session.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Opened the PR." }],
			api: "faux",
			provider: "faux",
			model: "faux-1",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		write(join(agentDir, "session-artifacts", session.getSessionId(), "scheduled-jobs.json"), "[]");
		write(
			join(agentDir, "drafts", `${session.getSessionId()}.json`),
			JSON.stringify({ version: 1, editor: { text: "next" } }),
		);
		write(join(agentDir, "settings.json"), JSON.stringify({ defaultModel: "faux-1" }));
		write(join(agentDir, "cron-jobs.json"), "[]");
		write(join(agentDir, "model-health.json"), "{}");
		write(join(agentDir, "plan.json"), JSON.stringify({ plan: { name: "pro" } }));
		write(join(agentDir, "policies.json"), JSON.stringify({ taskUsd: 25, dayUsd: 100 }));
		write(join(agentDir, "audit.jsonl"), '{"action":"queue.pause"}\n');
		const queue = join(agentDir, "supervisor", "acme", "api");
		write(join(queue, "queue.json"), JSON.stringify({ tasks: [{ id: "t1" }] }));
		write(join(queue, "runs", "t1", "events.jsonl"), '{"type":"start"}\n');
		write(join(queue, "reports", "t1.md"), "# Report\n");
		write(join(queue, "worktrees", "t1", "src", "index.ts"), "export {};\n");
		write(join(projectDir, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ theme: "dark" }));
		return { root, agentDir, projectDir, sessionFile: session.getSessionFile()! };
	}

	it("writes an owner-only archive of the person's data with no credential in it, and sessions that open again", async () => {
		const { root, agentDir, projectDir, sessionFile } = machine();
		const out = join(root, "out");
		mkdirSync(out);

		const { archivePath, manifest } = await exportUserData({ output: out, agentDir, projectDir });
		expect(statSync(archivePath).mode & 0o777).toBe(0o600);
		expect(readdirSync(out)).toEqual([archivePath.split("/").at(-1)]);

		const extracted = join(root, "extracted");
		mkdirSync(extracted);
		const tar = spawnSync("tar", ["-xzf", archivePath, "-C", extracted], { encoding: "utf8" });
		expect(tar.status, tar.stderr).toBe(0);
		const [top] = readdirSync(extracted);
		const base = join(extracted, top!);
		const files = listFiles(base).map((path) => relative(base, path).split("\\").join("/"));

		expect(files).toEqual(
			expect.arrayContaining([
				"manifest.json",
				`agent/sessions/${sessionFile.split("/").at(-1)}`,
				"agent/settings.json",
				"agent/cron-jobs.json",
				"agent/model-health.json",
				"agent/plan.json",
				"agent/policies.json",
				"agent/audit.jsonl",
				"agent/supervisor/acme/api/queue.json",
				"agent/supervisor/acme/api/runs/t1/events.jsonl",
				"agent/supervisor/acme/api/reports/t1.md",
				`project/${CONFIG_DIR_NAME}/settings.json`,
			]),
		);
		expect(files.some((file) => file.includes("session-artifacts/"))).toBe(true);
		expect(files.some((file) => file.startsWith("agent/drafts/"))).toBe(true);
		for (const file of files) {
			expect(file).not.toMatch(
				/auth\.json|relay-account|producer\.pem|claude-plan|kernel-venv|cache\/|worktrees|models\.json$|panel-running|mystery/,
			);
		}

		// No credential anywhere in the archive's bytes.
		for (const file of files) {
			const content = readFileSync(join(base, file), "utf8");
			for (const secret of [ANTHROPIC_KEY, OPENAI_KEY, GITHUB_TOKEN, REFRESH, "BEGIN PRIVATE KEY"]) {
				expect(content, file).not.toContain(secret);
			}
			for (const pattern of SECRET_PATTERNS) {
				expect(content.match(new RegExp(pattern.source, pattern.flags.replace("g", ""))), file).toBeNull();
			}
		}

		const written = JSON.parse(readFileSync(join(base, "manifest.json"), "utf8")) as ExportManifest;
		expect(written.included).toEqual(manifest.included);
		const reasons = Object.fromEntries(written.excluded.map((entry) => [entry.path, entry.reason]));
		expect(reasons["agent/auth.json"]).toMatch(/^credential/);
		expect(reasons["agent/auth.json.corrupt-2026-10-01T00-00-00-000Z"]).toMatch(/^credential/);
		expect(reasons["agent/relay-account"]).toMatch(/^credential/);
		expect(reasons["agent/claude-plan"]).toMatch(/^credential/);
		expect(reasons["agent/models.json"]).toMatch(/^credential/);
		expect(reasons["agent/kernel-venv"]).toBeDefined();
		expect(reasons["agent/mystery.bin"]).toMatch(/left out to be safe/);
		expect(reasons["agent/supervisor/acme/api/worktrees"]).toMatch(/copies of your repository/);
		expect(written.redacted).toEqual([{ path: `agent/sessions/${sessionFile.split("/").at(-1)}`, count: 1 }]);

		// The exported session opens with the session manager, as `relay --resume <file>` does.
		const reopened = SessionManager.open(join(base, "agent", "sessions", sessionFile.split("/").at(-1)!));
		const messages = reopened.buildSessionContext().messages;
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		expect(JSON.stringify(messages[0])).toContain("use this key [redacted by relay export] to open the PR");
	});

	it("refuses to overwrite a file or to write inside the agent directory", async () => {
		const { root, agentDir } = machine();
		const existing = join(root, "taken.tar.gz");
		writeFileSync(existing, "mine");
		await expect(exportUserData({ output: existing, agentDir })).rejects.toThrow(/already exists/);
		expect(readFileSync(existing, "utf8")).toBe("mine");
		await expect(exportUserData({ output: join(agentDir, "x.tar.gz"), agentDir })).rejects.toThrow(/outside/);
	});

	it("says where the archive went and what was left out", async () => {
		const { root, agentDir, projectDir } = machine();
		const lines: string[] = [];
		expect(
			await runExportCommand([join(root, "backup.tar.gz")], {
				agentDir,
				cwd: projectDir,
				log: (line) => lines.push(line),
			}),
		).toBe(0);
		expect(lines[0]).toMatch(/^Exported \d+ files \(.+\), 1 of them sessions, to:$/);
		expect(lines[1]).toBe(`  ${join(root, "backup.tar.gz")}`);
		expect(lines.join("\n")).toContain("Left out: every sign-in and key");
		expect(lines.join("\n")).toContain("Blanked 1 key-shaped string inside 1 file");
	});
});
