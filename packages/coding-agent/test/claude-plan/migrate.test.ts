/**
 * 0.6.103's one-time migration off Relay's removed Claude Pro/Max sign-in, on a scratch agent folder: only the stored
 * `anthropic` sign-in is deleted, auth.json stays 0600, the version-refusal holds on anthropic/* are lifted, and the
 * notice is shown once.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTHROPIC_SIGN_IN_REMOVED, ANTHROPIC_SIGN_IN_REMOVED_FILE } from "../../src/core/anthropic-subscription.js";
import { migrateRemovedAnthropicSignIn, takeAnthropicSignInRemovedNotice } from "../../src/core/claude-plan/migrate.js";
import { ModelHealth } from "../../src/core/model-team.js";

const SIGN_IN = { type: "oauth", access: "test-access", refresh: "test-refresh", expires: 1 };
const OPENAI_KEY = { type: "api_key", key: "test-openai-key" };
const CODEX_SIGN_IN = { type: "oauth", access: "codex-access", refresh: "codex-refresh", expires: 2 };

describe("removing the stored Claude sign-in", () => {
	let agentDir: string;
	let authPath: string;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "relay-migrate-"));
		authPath = join(agentDir, "auth.json");
	});

	afterEach(() => {
		rmSync(agentDir, { recursive: true, force: true });
	});

	function writeAuth(data: unknown, mode = 0o600): void {
		writeFileSync(authPath, JSON.stringify(data, null, 2), { mode });
	}

	function readAuth(): Record<string, unknown> {
		return JSON.parse(readFileSync(authPath, "utf8"));
	}

	it("deletes only the anthropic sign-in, keeps every other credential, and leaves the file 0600", () => {
		writeAuth({ anthropic: SIGN_IN, openai: OPENAI_KEY, "openai-codex": CODEX_SIGN_IN }, 0o644);

		const result = migrateRemovedAnthropicSignIn(agentDir, () => new Date("2026-10-01T00:00:00Z"));

		expect(result).toEqual({ removedSignIn: true, releasedHolds: [] });
		expect(readAuth()).toEqual({ openai: OPENAI_KEY, "openai-codex": CODEX_SIGN_IN });
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE), "utf8"))).toEqual({
			removedAt: "2026-10-01T00:00:00.000Z",
			noticeShown: false,
		});
	});

	it("leaves an Anthropic API key alone, and says nothing", () => {
		const key = { type: "api_key", key: "test-anthropic-key" };
		writeAuth({ anthropic: key });
		const before = readFileSync(authPath, "utf8");

		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(readFileSync(authPath, "utf8")).toBe(before);
		expect(existsSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE))).toBe(false);
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();
	});

	it("does nothing the second time, and nothing without an auth.json", () => {
		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(existsSync(authPath)).toBe(false);

		writeAuth({ anthropic: SIGN_IN });
		expect(migrateRemovedAnthropicSignIn(agentDir).removedSignIn).toBe(true);
		expect(migrateRemovedAnthropicSignIn(agentDir).removedSignIn).toBe(false);
		expect(readAuth()).toEqual({});
	});

	it("leaves an auth.json it cannot read as it is", () => {
		writeFileSync(authPath, "{ not json", { mode: 0o600 });
		expect(migrateRemovedAnthropicSignIn(agentDir)).toEqual({ removedSignIn: false, releasedHolds: [] });
		expect(readFileSync(authPath, "utf8")).toBe("{ not json");
	});

	it("shows the notice once, after a sign-in was deleted", () => {
		writeAuth({ anthropic: SIGN_IN });
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();

		migrateRemovedAnthropicSignIn(agentDir);
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBe(ANTHROPIC_SIGN_IN_REMOVED);
		expect(takeAnthropicSignInRemovedNotice(agentDir)).toBeUndefined();
		// The record stays, so later runs that would have used the sign-in still get the fix.
		expect(existsSync(join(agentDir, ANTHROPIC_SIGN_IN_REMOVED_FILE))).toBe(true);
	});

	it("lifts the holds Anthropic's version refusals left on anthropic/* models, and only those", () => {
		const until = Date.now() + 3_600_000;
		const health = ModelHealth.create(agentDir);
		health.markRefused(
			"anthropic/claude-fable-5-1",
			"Claude Code 2.1.75 does not support this model; version 2.1.251 or newer is required.",
			until,
		);
		health.markRefused("anthropic/claude-opus-5-5", "Claude Code 2.1.75 does not support this model", until);
		health.markRefused("anthropic/claude-opus-5", "model is overloaded, try later", until);
		health.markRefused(
			"openrouter/anthropic/claude-opus-5-5",
			"Claude Code 2.1.75 does not support this model",
			until,
		);

		const result = migrateRemovedAnthropicSignIn(agentDir);

		expect(result.releasedHolds.sort()).toEqual(["anthropic/claude-fable-5-1", "anthropic/claude-opus-5-5"]);
		const after = ModelHealth.create(agentDir);
		expect(after.refusal("anthropic/claude-fable-5-1")).toBeUndefined();
		expect(after.refusal("anthropic/claude-opus-5-5")).toBeUndefined();
		expect(after.refusal("anthropic/claude-opus-5")).toBe("model is overloaded, try later");
		expect(after.refusal("openrouter/anthropic/claude-opus-5-5")).toBeDefined();
		expect(statSync(join(agentDir, "model-health.json")).mode & 0o777).toBe(0o600);
		expect(migrateRemovedAnthropicSignIn(agentDir).releasedHolds).toEqual([]);
	});
});
