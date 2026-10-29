import assert from "node:assert";
import { describe, it } from "node:test";
import { setOutputStyle } from "../src/output-filter.js";
import { ProcessTerminal } from "../src/terminal.js";
import { getTerminalFocus, onTerminalFocusChange, setTerminalFocus } from "../src/terminal-focus.js";

function restoreProperty(object: object, key: PropertyKey, descriptor: PropertyDescriptor | undefined): void {
	if (descriptor) {
		Object.defineProperty(object, key, descriptor);
	} else {
		Reflect.deleteProperty(object, key);
	}
}

/** Run `body` with stdout captured and stdin stubbed as a raw-capable TTY. */
function withFakeTty(body: (writes: string[]) => void): void {
	const originalWrite = process.stdout.write;
	const descriptors = {
		isRaw: Object.getOwnPropertyDescriptor(process.stdin, "isRaw"),
		setRawMode: Object.getOwnPropertyDescriptor(process.stdin, "setRawMode"),
		resume: Object.getOwnPropertyDescriptor(process.stdin, "resume"),
		pause: Object.getOwnPropertyDescriptor(process.stdin, "pause"),
		stdinTTY: Object.getOwnPropertyDescriptor(process.stdin, "isTTY"),
		stdoutTTY: Object.getOwnPropertyDescriptor(process.stdout, "isTTY"),
	};
	const writes: string[] = [];
	Object.defineProperty(process.stdin, "isRaw", { configurable: true, get: () => false });
	Object.defineProperty(process.stdin, "setRawMode", { configurable: true, value: () => process.stdin });
	Object.defineProperty(process.stdin, "resume", { configurable: true, value: () => process.stdin });
	Object.defineProperty(process.stdin, "pause", { configurable: true, value: () => process.stdin });
	Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
	process.stdout.write = ((...args: Parameters<typeof process.stdout.write>): boolean => {
		const chunk = args[0];
		writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		const callback = args.find((arg): arg is (error?: Error | null) => void => typeof arg === "function");
		callback?.();
		return true;
	}) as typeof process.stdout.write;
	try {
		body(writes);
	} finally {
		process.stdout.write = originalWrite;
		restoreProperty(process.stdin, "isRaw", descriptors.isRaw);
		restoreProperty(process.stdin, "setRawMode", descriptors.setRawMode);
		restoreProperty(process.stdin, "resume", descriptors.resume);
		restoreProperty(process.stdin, "pause", descriptors.pause);
		restoreProperty(process.stdin, "isTTY", descriptors.stdinTTY);
		restoreProperty(process.stdout, "isTTY", descriptors.stdoutTTY);
		setTerminalFocus("unknown");
	}
}

describe("ProcessTerminal window title (M03)", () => {
	it("writes OSC 2, saves the person's title first, and restores it on stop", () => {
		withFakeTty((writes) => {
			const terminal = new ProcessTerminal();
			terminal.start(
				() => {},
				() => {},
			);
			terminal.setTitle("1 working — scriptonia — relay");
			terminal.setTitle("scriptonia — relay");
			terminal.stop();

			const push = writes.indexOf("\x1b[22;2t");
			const first = writes.indexOf("\x1b]2;1 working — scriptonia — relay\x07");
			const pop = writes.indexOf("\x1b[23;2t");
			assert.ok(push >= 0 && first > push && pop > first, JSON.stringify(writes));
			assert.equal(writes.filter((w) => w === "\x1b[22;2t").length, 1);
			assert.ok(!writes.some((w) => w.startsWith("\x1b]0;")), "no OSC 0");
		});
	});

	it("keeps control bytes out of the title", () => {
		withFakeTty((writes) => {
			const terminal = new ProcessTerminal();
			terminal.setTitle("evil\x07\x1b]0;x");
			assert.ok(writes.includes("\x1b]2;evil  ]0;x\x07"), JSON.stringify(writes));
			terminal.stop();
		});
	});
});

describe("ProcessTerminal focus reports", () => {
	it("turns focus reporting on at start and off at stop", () => {
		withFakeTty((writes) => {
			const terminal = new ProcessTerminal();
			terminal.start(
				() => {},
				() => {},
			);
			assert.ok(writes.includes("\x1b[?1004h"));
			terminal.stop();
			assert.ok(writes.includes("\x1b[?1004l"));
		});
	});

	it("turns CSI I / CSI O into focus state, not keys, and re-probes colours on focus-in", () => {
		withFakeTty((writes) => {
			const inputs: string[] = [];
			const seen: string[] = [];
			const off = onTerminalFocusChange((focus) => seen.push(focus));
			const terminal = new ProcessTerminal();
			terminal.start(
				(data) => inputs.push(data),
				() => {},
			);
			process.stdin.emit("data", "\x1b[O");
			assert.equal(getTerminalFocus(), "unfocused");
			const before = writes.filter((w) => w === "\x1b]11;?\x1b\\").length;
			process.stdin.emit("data", "\x1b[I");
			assert.equal(getTerminalFocus(), "focused");
			assert.equal(writes.filter((w) => w === "\x1b]11;?\x1b\\").length, before + 1);
			process.stdin.emit("data", "x");
			terminal.stop();
			off();

			assert.deepEqual(inputs, ["x"]);
			assert.deepEqual(seen, ["unfocused", "focused"]);
		});
	});
});

describe("ProcessTerminal output style", () => {
	it("applies NO_COLOR and --ascii to every write", () => {
		withFakeTty((writes) => {
			const terminal = new ProcessTerminal();
			setOutputStyle({ color: false, ascii: true });
			try {
				terminal.write("\x1b[32m✓ proven\x1b[39m │ \x1b[7m? needs you\x1b[27m");
			} finally {
				setOutputStyle({ color: true, ascii: false });
			}
			assert.equal(writes.at(-1), "v proven | \x1b[7m? needs you\x1b[27m");
			terminal.stop();
		});
	});
});

describe("ProcessTerminal exit safety net", () => {
	it("holds an exit hook while started (to pop Kitty flags and focus reports) and drops it on stop", () => {
		withFakeTty(() => {
			const terminal = new ProcessTerminal();
			const before = process.listenerCount("exit");
			terminal.start(
				() => {},
				() => {},
			);
			assert.equal(process.listenerCount("exit"), before + 1);
			terminal.stop();
			assert.equal(process.listenerCount("exit"), before);
		});
	});
});
