import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@relay/ai";
import { describe, expect, it } from "vitest";
import { closeInFlightToolCalls, findInFlightToolCalls, IN_FLIGHT_TOOL_RESULT } from "../src/core/in-flight-tools.js";
import { SessionManager } from "../src/core/session-manager.js";

type SessionMessage = Parameters<SessionManager["appendMessage"]>[0];

function result(toolCallId: string, toolName = "bash"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text: "ok" }],
		isError: false,
		timestamp: 0,
	};
}

function sessionWith(...messages: SessionMessage[]): SessionManager {
	const session = SessionManager.inMemory("/work");
	session.appendMessage({ role: "user", content: "Do the task.", timestamp: 0 });
	for (const message of messages) {
		session.appendMessage(message);
	}
	return session;
}

describe("tool calls a stopped process left in flight (D-18)", () => {
	it("closes each call of the last assistant message that has no result, as outcome unknown", () => {
		const session = sessionWith(
			fauxAssistantMessage(
				[
					fauxToolCall("bash", { command: "npm test" }, { id: "call-1" }),
					fauxToolCall("read", { path: "src/a.ts" }, { id: "call-2" }),
				],
				{ stopReason: "toolUse" },
			),
			result("call-1"),
		);

		expect(closeInFlightToolCalls(session, 5)).toEqual([{ toolCallId: "call-2", toolName: "read" }]);

		const last = session.getBranch().at(-1);
		expect(last?.type === "message" ? last.message : undefined).toEqual({
			role: "toolResult",
			toolCallId: "call-2",
			toolName: "read",
			content: [{ type: "text", text: IN_FLIGHT_TOOL_RESULT }],
			isError: true,
			timestamp: 5,
		});
		expect(findInFlightToolCalls(session)).toEqual([]);
	});

	it("leaves alone a finished turn, a stream that was stopped, and a conversation that moved on", () => {
		const call = (id: string) => [fauxToolCall("bash", { command: "ls" }, { id })];

		expect(
			findInFlightToolCalls(
				sessionWith(fauxAssistantMessage(call("done"), { stopReason: "toolUse" }), result("done")),
			),
		).toEqual([]);
		expect(findInFlightToolCalls(sessionWith(fauxAssistantMessage(call("cut"), { stopReason: "aborted" })))).toEqual(
			[],
		);
		expect(
			findInFlightToolCalls(
				sessionWith(fauxAssistantMessage(call("old"), { stopReason: "toolUse" }), {
					role: "user",
					content: "Carry on.",
					timestamp: 1,
				}),
			),
		).toEqual([]);
		expect(findInFlightToolCalls(sessionWith())).toEqual([]);
	});
});
