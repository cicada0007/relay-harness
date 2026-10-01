/**
 * S9's session-side pieces: providerState persisted with the message and restored on load, the
 * `claude_plan_conversation` entries AgentSession records, transcript deletion with the Relay session, and the
 * compaction reserve on the Claude plan route.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { deleteClaudePlanTranscripts } from "../../src/core/claude-plan/cleanup.js";
import {
	CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE,
	claudePlanSessionIdsIn,
	emitClaudePlanConversationEvent,
} from "../../src/core/claude-plan/conversation-events.js";
import { CLAUDE_PLAN_STATE_KIND, readClaudePlanState } from "../../src/core/claude-plan/lineage.js";
import {
	CLAUDE_PLAN_COMPACTION_RESERVE_EXTRA_TOKENS,
	compactionSettingsForModel,
	DEFAULT_COMPACTION_SETTINGS,
} from "../../src/core/compaction/index.js";
import { deleteSessionFile } from "../../src/core/session-file-actions.js";
import { SessionManager } from "../../src/core/session-manager.js";
import { assistantMsg, createTestSession, userMsg } from "../utilities.js";

const SDK_SESSION = "0f6b7f0e-5d2c-4c1f-9b55-3f1f5a7c2e11";

function claudeReply(): AssistantMessage {
	return {
		...assistantMsg("It is 42."),
		api: "claude-agent-sdk",
		provider: "claude-plan",
		model: "claude-sonnet-5-5",
		providerState: {
			kind: CLAUDE_PLAN_STATE_KIND,
			sdkSessionId: SDK_SESSION,
			leafUuid: "a3c0d9e2-1111-4222-8333-444455556666",
			cliVersion: "2.1.286",
			lineageHash: "abc",
			systemPromptHash: "p",
			toolsHash: "t",
		},
	} as AssistantMessage;
}

describe("claude-plan session state", () => {
	it("persists providerState with the message and restores it on load; older messages load unchanged", () => {
		const dir = mkdtempSync(join(tmpdir(), "cp-session-"));
		try {
			const session = SessionManager.create(join(dir, "project"), join(dir, "sessions"));
			session.appendMessage(userMsg("hello"));
			session.appendMessage(assistantMsg("an older reply without state"));
			session.appendMessage(userMsg("6*7?"));
			session.appendMessage(claudeReply());
			const reopened = SessionManager.open(session.getSessionFile()!, join(dir, "sessions"));
			const messages = reopened.buildSessionContext().messages;
			expect(messages).toHaveLength(4);
			expect((messages[1] as AssistantMessage).providerState).toBeUndefined();
			expect(readClaudePlanState(messages[3] as AssistantMessage)).toEqual(claudeReply().providerState);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("AgentSession records a claude_plan_conversation entry for each start, resume or reseed of its own session", () => {
		const { session, sessionManager, cleanup } = createTestSession({ inMemory: true });
		try {
			const event = {
				relaySessionId: session.sessionId,
				action: "resume" as const,
				reason: "rewind",
				sdkSessionId: SDK_SESSION,
				resumeAt: "leaf",
				dropsTurn: "turn",
				cliVersion: "2.1.286",
				sdkVersion: "0.3.286",
				timestamp: 1,
			};
			emitClaudePlanConversationEvent(event);
			emitClaudePlanConversationEvent({ ...event, relaySessionId: "another-session" });
			const entries = sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				data: {
					action: "resume",
					reason: "rewind",
					sdkSessionId: SDK_SESSION,
					cliVersion: "2.1.286",
					sdkVersion: "0.3.286",
				},
			});
			session.dispose();
			emitClaudePlanConversationEvent(event);
			expect(
				sessionManager
					.getEntries()
					.filter((entry) => entry.type === "custom" && entry.customType === CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE),
			).toHaveLength(1);
		} finally {
			cleanup();
		}
	});

	it("deletes the Claude Code transcripts a session used when the session is deleted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "cp-delete-"));
		try {
			const session = SessionManager.create(join(dir, "project"), join(dir, "sessions"));
			session.appendMessage(userMsg("6*7?"));
			session.appendMessage(claudeReply());
			session.appendCustomEntry(CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE, {
				action: "reseed",
				sdkSessionId: "9d1c2b3a-0000-4000-8000-000000000001",
			});
			const file = session.getSessionFile()!;
			const removed: string[][] = [];
			const result = await deleteSessionFile(file, {
				deleteClaudePlanTranscripts: async (ids) => removed.push(ids),
			});
			expect(result.ok).toBe(true);
			expect(existsSync(file)).toBe(false);
			expect(removed).toEqual([[SDK_SESSION, "9d1c2b3a-0000-4000-8000-000000000001"]]);

			// A session that never used the route asks for nothing.
			const plain = SessionManager.create(join(dir, "project"), join(dir, "sessions"));
			plain.appendMessage(userMsg("hi"));
			plain.appendMessage(assistantMsg("hello"));
			await deleteSessionFile(plain.getSessionFile()!, {
				deleteClaudePlanTranscripts: async (ids) => removed.push(ids),
			});
			expect(removed).toHaveLength(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deleteClaudePlanTranscripts calls the SDK's deleteSession in the workspace and ignores failures", async () => {
		const a = "0a0a0a0a-1111-4222-8333-444455556666";
		const b = "0b0b0b0b-1111-4222-8333-444455556666";
		const empty = mkdtempSync(join(tmpdir(), "cp-config-"));
		try {
			const calls: Array<[string, unknown]> = [];
			const deleted = await deleteClaudePlanTranscripts([a, b, "not-a-session-id"], {
				agentDir: "/agent",
				configDir: empty,
				loadDeleteSession: async () => async (id, options) => {
					calls.push([id, options]);
					if (id === b) throw new Error("not found");
				},
			});
			expect(deleted).toEqual([a]);
			expect(calls).toEqual([
				[a, { dir: join("/agent", "claude-plan", "workspace") }],
				[b, { dir: join("/agent", "claude-plan", "workspace") }],
			]);
			expect(
				await deleteClaudePlanTranscripts([a], { configDir: empty, loadDeleteSession: async () => undefined }),
			).toEqual([]);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
		expect(claudePlanSessionIdsIn(`{"sdkSessionId":"${SDK_SESSION}"} {"sdkSessionId":"${SDK_SESSION}"}`)).toEqual([
			SDK_SESSION,
		]);
	});

	it("removes the transcript folder and its tool-result images when the SDK cannot (route off, no runtime, empty transcript)", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "cp-config-"));
		try {
			const project = join(configDir, "projects", "-agent-claude-plan-workspace");
			const gone = "0c0c0c0c-1111-4222-8333-444455556666";
			const kept = "0d0d0d0d-1111-4222-8333-444455556666";
			for (const id of [gone, kept]) {
				mkdirSync(join(project, id, "tool-results"), { recursive: true });
				writeFileSync(join(project, id, "tool-results", "mcp-relay-blob-1.png"), "png");
				writeFileSync(join(project, `${id}.jsonl`), "");
			}
			// No runtime: nothing to ask the SDK, and the leftovers are removed directly.
			expect(
				await deleteClaudePlanTranscripts([gone], { configDir, loadDeleteSession: async () => undefined }),
			).toEqual([gone]);
			expect(existsSync(join(project, gone))).toBe(false);
			expect(existsSync(join(project, `${gone}.jsonl`))).toBe(false);
			// The SDK skips an empty transcript ("not found") and leaves its folder: it is removed after it.
			expect(
				await deleteClaudePlanTranscripts([kept], {
					configDir,
					loadDeleteSession: async () => async () => {
						throw new Error("Session not found in project directory");
					},
				}),
			).toEqual([kept]);
			expect(existsSync(join(project, kept, "tool-results"))).toBe(false);
			expect(readdirSync(project)).toEqual([]);
		} finally {
			rmSync(configDir, { recursive: true, force: true });
		}
	});

	it("reserves 8k more tokens before compaction on the Claude plan route only", () => {
		expect(compactionSettingsForModel(DEFAULT_COMPACTION_SETTINGS, { api: "claude-agent-sdk" }).reserveTokens).toBe(
			DEFAULT_COMPACTION_SETTINGS.reserveTokens + CLAUDE_PLAN_COMPACTION_RESERVE_EXTRA_TOKENS,
		);
		expect(CLAUDE_PLAN_COMPACTION_RESERVE_EXTRA_TOKENS).toBe(8192);
		expect(compactionSettingsForModel(DEFAULT_COMPACTION_SETTINGS, { api: "anthropic-messages" })).toBe(
			DEFAULT_COMPACTION_SETTINGS,
		);
		expect(compactionSettingsForModel(DEFAULT_COMPACTION_SETTINGS, undefined)).toBe(DEFAULT_COMPACTION_SETTINGS);
	});
});
