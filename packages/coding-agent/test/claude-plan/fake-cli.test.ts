import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SdkSpawnOptions } from "../../src/core/claude-plan/port.js";
import { createFakeClaudeSpawn, type FakeClaudeProcess, loadFixture } from "./fakes/fake-cli.js";

const fixture = loadFixture(fileURLToPath(new URL("./fixtures/tool-roundtrip.jsonl", import.meta.url)));

/** Drives the fake the way the SDK's ProcessTransport does: JSON lines on stdin, JSON lines back on stdout. */
function harness(child: FakeClaudeProcess) {
	const out: Array<Record<string, unknown>> = [];
	let buffer = "";
	let wake: (() => void) | undefined;
	child.stdout.on("data", (chunk: Buffer) => {
		buffer += chunk.toString();
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			out.push(JSON.parse(buffer.slice(0, index)) as Record<string, unknown>);
			buffer = buffer.slice(index + 1);
			index = buffer.indexOf("\n");
		}
		wake?.();
	});
	const write = (frame: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(frame)}\n`);
	const waitFor = async (predicate: (frame: Record<string, unknown>) => boolean, from = 0) => {
		for (let i = 0; i < 100; i++) {
			const hit = out.slice(from).find(predicate);
			if (hit) return hit;
			await new Promise<void>((resolve) => {
				wake = resolve;
				setTimeout(resolve, 10);
			});
		}
		throw new Error("frame never arrived");
	};
	return { out, write, waitFor };
}

function spawnOptions(signal = new AbortController().signal): SdkSpawnOptions {
	return { command: "claude", args: [], env: {}, signal };
}

describe("fake Claude Code child process", () => {
	it("replays a recorded tool round trip, remapping the SDK's control request ids", async () => {
		const fake = createFakeClaudeSpawn(fixture);
		const child = fake.spawn(spawnOptions()) as unknown as FakeClaudeProcess;
		const { out, write, waitFor } = harness(child);

		write({ type: "control_request", request_id: "live-init", request: { subtype: "initialize" } });
		write({ type: "user", message: { role: "user", content: "Compute 1 + 1." }, parent_tool_use_id: null });
		const initResponse = await waitFor((f) => f.type === "control_response");
		expect((initResponse.response as { request_id: string }).request_id).toBe("live-init");

		const toolCall = await waitFor((f) => f.type === "control_request");
		const request = toolCall.request as { subtype: string; message: { method: string; params: Record<string, any> } };
		expect(request.subtype).toBe("mcp_message");
		expect(request.message.method).toBe("tools/call");
		expect(request.message.params._meta["claudecode/toolUseId"]).toBe("toolu_spike_001");

		// The recorded CLI emitted message_stop after asking for the tool, while the handler was parked.
		const index = out.indexOf(toolCall);
		await waitFor((f) => f.type === "stream_event" && (f.event as { type: string }).type === "message_stop", index);
		expect(out.some((f) => f.type === "result")).toBe(false);

		write({
			type: "control_response",
			response: { subtype: "success", request_id: toolCall.request_id, response: { mcp_response: {} } },
		});
		const first = await waitFor((f) => f.type === "result");
		expect(first).toMatchObject({ subtype: "success", result: "The answer is 2.", num_turns: 2 });

		const mark = out.length;
		write({ type: "user", message: { role: "user", content: "And again?" }, parent_tool_use_id: null });
		const second = await waitFor((f) => f.type === "result", mark);
		expect(second).toMatchObject({ subtype: "success", result: "Second turn." });

		const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
		child.stdin.end();
		expect(await exited).toBe(0);
		expect(fake.errors).toEqual([]);
	});

	it("answers control requests the recording does not expect, and dies on kill or abort", async () => {
		const abort = new AbortController();
		const fake = createFakeClaudeSpawn(fixture);
		const child = fake.spawn(spawnOptions(abort.signal)) as unknown as FakeClaudeProcess;
		const { write, waitFor } = harness(child);
		write({ type: "control_request", request_id: "live-init", request: { subtype: "initialize" } });
		write({ type: "control_request", request_id: "extra-1", request: { subtype: "set_model", model: "x" } });
		write({ type: "user", message: { role: "user", content: "go" }, parent_tool_use_id: null });
		const extra = await waitFor(
			(f) => f.type === "control_response" && (f.response as { request_id: string }).request_id === "extra-1",
		);
		expect(extra.response).toEqual({ subtype: "success", request_id: "extra-1", response: {} });

		const exited = new Promise<[number | null, string | null]>((resolve) =>
			child.once("exit", (code, signal) => resolve([code, signal])),
		);
		abort.abort();
		expect(await exited).toEqual([null, "SIGTERM"]);
		expect(child.killed).toBe(true);
		expect(child.kill("SIGKILL")).toBe(false);
	});
});
