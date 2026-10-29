import { execSync, spawn } from "child_process";
import { platform } from "os";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { copyToClipboard, describeCopy } from "../src/utils/clipboard.js";

const mocks = vi.hoisted(() => {
	return {
		clipboard: {
			setText: vi.fn<(text: string) => Promise<void>>(),
		},
		execSync: vi.fn(),
		spawn: vi.fn(),
		platform: vi.fn<() => NodeJS.Platform>(),
		isWaylandSession: vi.fn<() => boolean>(),
	};
});

vi.mock("../src/utils/clipboard-native.js", () => {
	return {
		clipboard: mocks.clipboard,
	};
});

vi.mock("child_process", () => {
	return {
		execSync: mocks.execSync,
		spawn: mocks.spawn,
	};
});

vi.mock("os", () => {
	return {
		platform: mocks.platform,
	};
});

vi.mock("../src/utils/clipboard-image.js", () => {
	return {
		isWaylandSession: mocks.isWaylandSession,
	};
});

const mockedExecSync = vi.mocked(execSync);
const mockedSpawn = vi.mocked(spawn);
const mockedPlatform = vi.mocked(platform);

let originalWrite: typeof process.stdout.write;
let stdoutWrites: string[];
let nativeResolved = false;

function osc52Writes(): string[] {
	return stdoutWrites.filter((write) => write.startsWith("\x1b]52;c;"));
}

beforeEach(() => {
	vi.unstubAllEnvs();
	vi.stubEnv("SSH_CONNECTION", "");
	vi.stubEnv("SSH_CLIENT", "");
	vi.stubEnv("MOSH_CONNECTION", "");
	vi.stubEnv("TMUX", "");
	stdoutWrites = [];
	nativeResolved = false;
	mocks.clipboard.setText.mockReset();
	mocks.execSync.mockReset();
	mocks.spawn.mockReset();
	mocks.platform.mockReset();
	mocks.isWaylandSession.mockReset();
	mockedPlatform.mockReturnValue("darwin");
	mocks.isWaylandSession.mockReturnValue(false);
	mocks.clipboard.setText.mockImplementation(async () => {
		await new Promise((resolve) => setTimeout(resolve, 1));
		nativeResolved = true;
	});
	originalWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((...args: Parameters<typeof process.stdout.write>) => {
		const [chunk] = args;
		if (typeof chunk === "string" && (chunk.startsWith("\x1b]52;c;") || chunk.startsWith("\x1bPtmux;"))) {
			stdoutWrites.push(chunk);
			return true;
		}
		return originalWrite(...args);
	}) as typeof process.stdout.write;
});

afterEach(() => {
	process.stdout.write = originalWrite;
	vi.unstubAllEnvs();
});

describe("copyToClipboard", () => {
	test("local native success skips OSC 52 and shell fallbacks", async () => {
		await expect(copyToClipboard("hello")).resolves.toBe("system");

		expect(mocks.clipboard.setText).toHaveBeenCalledWith("hello");
		expect(osc52Writes()).toHaveLength(0);
		expect(mockedExecSync).not.toHaveBeenCalled();
		expect(mockedSpawn).not.toHaveBeenCalled();
	});

	test("remote native success emits OSC 52 after native write", async () => {
		vi.stubEnv("SSH_CONNECTION", "client server");
		mocks.clipboard.setText.mockImplementation(async () => {
			await new Promise((resolve) => setTimeout(resolve, 1));
			expect(osc52Writes()).toHaveLength(0);
			nativeResolved = true;
		});

		// Over SSH the terminal's clipboard is the person's, so that is where the copy is said to have gone.
		await expect(copyToClipboard("hello")).resolves.toBe("terminal");

		expect(nativeResolved).toBe(true);
		expect(osc52Writes()).toHaveLength(1);
		expect(mockedExecSync).not.toHaveBeenCalled();
	});

	test("local shell fallback success skips OSC 52", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockReturnValue(Buffer.alloc(0));

		await expect(copyToClipboard("hello")).resolves.toBe("system");

		expect(mockedExecSync).toHaveBeenCalledWith("pbcopy", {
			input: "hello",
			stdio: ["pipe", "ignore", "ignore"],
			timeout: 5000,
		});
		expect(osc52Writes()).toHaveLength(0);
	});

	test("uses OSC 52 fallback when native and shell tools fail", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(() => {
			throw new Error("pbcopy failed");
		});

		await expect(copyToClipboard("hello")).resolves.toBe("terminal");

		expect(osc52Writes()).toHaveLength(1);
	});

	test("does not emit oversized OSC 52 payloads", async () => {
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(() => {
			throw new Error("pbcopy failed");
		});

		await expect(copyToClipboard("x".repeat(80_000))).rejects.toThrow("Failed to copy to clipboard");
		expect(osc52Writes()).toHaveLength(0);
	});
});

describe("clipboard chain (M07 §05)", () => {
	test("inside tmux with no native tool, the copy lands in the tmux buffer", async () => {
		vi.stubEnv("TMUX", "/tmp/tmux-1/default,1,0");
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(((command: string) => {
			if (command === "tmux load-buffer -w -") return Buffer.alloc(0);
			throw new Error(`${command} failed`);
		}) as typeof execSync);

		await expect(copyToClipboard("hello")).resolves.toBe("tmux");
		expect(mockedExecSync).toHaveBeenCalledWith("tmux load-buffer -w -", expect.objectContaining({ input: "hello" }));
		expect(stdoutWrites).toHaveLength(0);
	});

	test("inside tmux, OSC 52 goes through tmux's passthrough when the buffer fails", async () => {
		vi.stubEnv("TMUX", "/tmp/tmux-1/default,1,0");
		mocks.clipboard.setText.mockRejectedValue(new Error("native failed"));
		mockedExecSync.mockImplementation(() => {
			throw new Error("failed");
		});

		await expect(copyToClipboard("hi")).resolves.toBe("terminal");
		expect(stdoutWrites).toEqual([`\x1bPtmux;\x1b\x1b]52;c;${Buffer.from("hi").toString("base64")}\x07\x1b\\`]);
	});

	test("a local native copy never reaches tmux or OSC 52", async () => {
		vi.stubEnv("TMUX", "/tmp/tmux-1/default,1,0");
		await expect(copyToClipboard("hello")).resolves.toBe("system");
		expect(mockedExecSync).not.toHaveBeenCalled();
		expect(stdoutWrites).toHaveLength(0);
	});

	test("the toast names the path", () => {
		expect(describeCopy("a\nb\n", "system")).toBe("copied 2 lines · system clipboard");
		expect(describeCopy("one", "tmux")).toBe("copied 1 line · tmux buffer");
		expect(describeCopy("x\ny", "terminal")).toBe("copied 2 lines · OSC 52");
	});
});
