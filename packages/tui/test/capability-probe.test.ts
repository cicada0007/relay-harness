import assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	CAPABILITY_PROBE_QUERY,
	CapabilityProbe,
	capabilityCacheKey,
	parseProbeReply,
	runCapabilityProbe,
	shouldProbe,
} from "../src/capability-probe.js";
import { StdinBuffer } from "../src/stdin-buffer.js";
import { missingTmuxOptions, wrapTmuxPassthrough } from "../src/tmux.js";

const REPLIES = ["\x1b[?2026;2$y", "\x1b[?2027;0$y", "\x1b[?1u", "\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\", "\x1b[?62;22c"];

describe("startup capability probe (M07 §02)", () => {
	it("asks all five questions in one write, DA1 last", () => {
		assert.strictEqual(CAPABILITY_PROBE_QUERY, "\x1b[?2026$p\x1b[?2027$p\x1b[?u\x1b]11;?\x1b\\\x1b[c");
		assert.ok(CAPABILITY_PROBE_QUERY.endsWith("\x1b[c"));
	});

	it("reads each reply; DECRQM 1–3 is supported, 0 or 4 is not", () => {
		const probe = new CapabilityProbe();
		for (const reply of REPLIES) assert.ok(probe.feed(reply), `swallows ${JSON.stringify(reply)}`);
		assert.ok(probe.done);
		const caps = probe.result();
		assert.strictEqual(caps.syncOutput, true);
		assert.strictEqual(caps.graphemes, false);
		assert.strictEqual(caps.kittyKeyboard, true);
		assert.deepStrictEqual(caps.background, { r: 0x1e, g: 0x1e, b: 0x1e });
		assert.strictEqual(parseProbeReply("a"), undefined, "typed input is not a reply");
		assert.strictEqual(parseProbeReply("\x1b[?2026;4$y")?.kind, "decrqm");
	});

	it("treats anything unanswered before DA1 as unsupported", () => {
		const probe = new CapabilityProbe();
		probe.feed("\x1b[?64;1c");
		assert.deepStrictEqual(probe.result(), {
			syncOutput: false,
			graphemes: false,
			kittyKeyboard: false,
			source: "probe",
		});
	});

	it("receives replies as whole sequences from the stdin buffer", async () => {
		const buffer = new StdinBuffer({ timeout: 10 });
		const seen: string[] = [];
		buffer.on("data", (s) => seen.push(s));
		buffer.process(REPLIES.join(""));
		await new Promise((r) => setTimeout(r, 30));
		assert.deepStrictEqual(seen, REPLIES);
	});

	it("runs end to end: one write, replies swallowed, answers cached per TERM_PROGRAM and version", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "probe-"));
		const cachePath = path.join(dir, "caps.json");
		const env = { TERM: "xterm-256color", TERM_PROGRAM: "ghostty", TERM_PROGRAM_VERSION: "1.2.0" };
		const writes: string[] = [];
		let listener: ((s: string) => boolean) | undefined;
		const swallowed: boolean[] = [];
		const result = await runCapabilityProbe({
			env,
			isTTY: true,
			cachePath,
			write: (data) => {
				writes.push(data);
				queueMicrotask(() => {
					for (const reply of REPLIES) swallowed.push(listener!(reply));
					swallowed.push(listener!("x"));
				});
			},
			listen: (fn) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
		});
		assert.deepStrictEqual(writes, [CAPABILITY_PROBE_QUERY]);
		assert.strictEqual(result.source, "probe");
		assert.strictEqual(result.syncOutput, true);
		assert.deepStrictEqual(swallowed, [true, true, true, true, true, false]);
		assert.strictEqual(capabilityCacheKey(env), "ghostty@1.2.0");
		const cached = JSON.parse(fs.readFileSync(cachePath, "utf8"));
		assert.deepStrictEqual(cached["ghostty@1.2.0"], { syncOutput: true, graphemes: false, kittyKeyboard: true });
		assert.ok(!JSON.stringify(cached).includes("1e1e"), "the background colour is never cached");

		const again = await runCapabilityProbe({
			env,
			isTTY: true,
			cachePath,
			write: () => assert.fail("a cache hit asks nothing"),
			listen: () => () => {},
		});
		assert.strictEqual(again.source, "cache");
		fs.rmSync(dir, { recursive: true });
	});

	it("gives up after 200 ms and assumes nothing", async () => {
		const started = Date.now();
		const result = await runCapabilityProbe({
			env: { TERM: "xterm" },
			isTTY: true,
			timeoutMs: 50,
			write: () => {},
			listen: () => () => {},
		});
		assert.strictEqual(result.source, "timeout");
		assert.strictEqual(result.syncOutput, false);
		assert.ok(Date.now() - started < 1000);
	});

	it("is skipped under TERM=dumb or when stdout is not a terminal", async () => {
		assert.ok(!shouldProbe({ isTTY: true, env: { TERM: "dumb" } }));
		assert.ok(!shouldProbe({ isTTY: false, env: {} }));
		const result = await runCapabilityProbe({
			env: { TERM: "dumb" },
			isTTY: true,
			write: () => assert.fail("nothing is written"),
			listen: () => () => {},
		});
		assert.strictEqual(result.source, "skipped");
	});
});

describe("tmux (M07 §04)", () => {
	it("wraps a sequence for passthrough, doubling inner escapes", () => {
		assert.strictEqual(wrapTmuxPassthrough("\x1b]52;c;aGk=\x07"), "\x1bPtmux;\x1b\x1b]52;c;aGk=\x07\x1b\\");
	});

	it("names the options that are off", async () => {
		const values: Record<string, string | undefined> = {
			"allow-passthrough": "off",
			"extended-keys": "on",
			"focus-events": undefined,
		};
		assert.deepStrictEqual(await missingTmuxOptions(async (name) => values[name]), [
			"allow-passthrough",
			"focus-events",
		]);
		assert.deepStrictEqual(
			await missingTmuxOptions(async (name) => (name === "allow-passthrough" ? "all" : "on")),
			[],
		);
	});
});
