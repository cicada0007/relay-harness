import { resetCapabilitiesCache, setCapabilities, setKeybindings, type TUI } from "@relay/tui";
import stripAnsi from "strip-ansi";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { LoginDialogComponent } from "../src/modes/interactive/components/login-dialog.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

const mocks = vi.hoisted(() => ({
	copyToClipboard: vi.fn(),
	execFile: vi.fn(),
}));

vi.mock("child_process", () => ({
	execFile: mocks.execFile,
}));

vi.mock("../src/utils/clipboard.js", () => ({
	copyToClipboard: mocks.copyToClipboard,
}));

function createFakeTui(): TUI {
	return {
		requestRender: vi.fn(),
	} as unknown as TUI;
}

describe("LoginDialogComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
		mocks.copyToClipboard.mockReset();
		mocks.copyToClipboard.mockResolvedValue(undefined);
		mocks.execFile.mockClear();
	});

	afterEach(() => {
		resetCapabilitiesCache();
	});

	it("renders browser login without legacy border chrome", () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");

		dialog.showAuth("https://example.com/oauth?client_id=test", "Complete login in your browser.");
		const output = stripAnsi(dialog.render(88).join("\n"));

		expect(output).toContain("Sign in to Anthropic");
		expect(output).toContain("Browser sign-in");
		expect(output).toContain("Sign-in link");
		expect(output).toContain("https://example.com/oauth?client_id=test");
		expect(output).toContain("C copy");
		expect(output).toContain("Next step");
		expect(output).toContain("Complete login in your browser.");
		expect(output).not.toContain("click to open");
		expect(output).not.toContain("─");
		expect(output).not.toContain("> ");
	});

	it("copies the raw sign-in URL with the configured shortcut", async () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");
		const url = "https://example.com/oauth?client_id=test&redirect_uri=https%3A%2F%2Flocalhost%2Fcallback";

		dialog.showAuth(url);
		dialog.handleInput("c");

		await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledWith(url));
		expect(stripAnsi(dialog.render(48).join("\n"))).toContain("Copied sign-in link");
	});

	it("honors a customized login URL copy shortcut", async () => {
		setKeybindings(new KeybindingsManager({ "app.clipboard.copyLoginUrl": "ctrl+y" }));
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");
		const url = "https://example.com/oauth";

		dialog.showAuth(url);
		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("Ctrl+Y copy");
		dialog.handleInput("c");
		expect(mocks.copyToClipboard).not.toHaveBeenCalled();

		dialog.handleInput("\x19");
		await vi.waitFor(() => expect(mocks.copyToClipboard).toHaveBeenCalledWith(url));
	});

	it.each([
		["darwin", []],
		["linux", []],
		["win32", ["url.dll,FileProtocolHandler"]],
	] as const)("passes hostile URLs as a single argument on %s", (platform, prefixArgs) => {
		const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
		try {
			const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");
			const url = "https://example.com/oauth?state=$(touch /tmp/pwned);whoami&pipe=|id";
			const command =
				platform === "darwin"
					? "open"
					: platform === "linux"
						? "xdg-open"
						: `${process.env.SystemRoot ?? String.raw`C:\Windows`}\\System32\\rundll32.exe`;

			dialog.showAuth(url);

			expect(mocks.execFile).toHaveBeenCalledWith(command, [...prefixArgs, url], expect.any(Function));
		} finally {
			platformSpy.mockRestore();
		}
	});

	it("renders sign-in URLs as OSC 8 hyperlinks when supported", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");
		const url = "https://example.com/oauth?client_id=test";

		dialog.showAuth(url, "Complete login in your browser.");
		const rawOutput = dialog.render(88).join("\n");

		expect(rawOutput).toContain(`\x1b]8;;${url}\x07`);
		expect(rawOutput).toContain("\x1b]8;;\x07");
		expect(stripAnsi(rawOutput)).toContain(url);
	});

	it("renders plain sign-in URLs when OSC 8 hyperlinks are unsupported", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic");
		const url = "https://example.com/oauth?client_id=test";

		dialog.showAuth(url, "Complete login in your browser.");
		const rawOutput = dialog.render(88).join("\n");

		expect(rawOutput).not.toContain("\x1b]8;;");
		expect(stripAnsi(rawOutput)).toContain(url);
	});

	it("renders API key prompts without shell input markers", () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "openai", () => {}, "OpenAI");

		void dialog.showPrompt("Enter API key:");
		const output = stripAnsi(dialog.render(88).join("\n"));

		expect(output).toContain("Sign in to OpenAI");
		expect(output).toContain("Enter API key:");
		expect(output).not.toContain("─");
		expect(output).not.toContain("> ");
	});

	it("masks a secret prompt's answer and shows its note", async () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "openai", () => {}, "OpenAI");
		dialog.focused = true;
		const key = "fake-key-value-1234";

		const answer = dialog.showPrompt("Enter API key:", undefined, { masked: true, note: "A note under the title." });
		dialog.handleInput(`\x1b[200~${key}\x1b[201~`);
		const output = stripAnsi(dialog.render(88).join("\n"));

		expect(output).toContain("A note under the title.");
		expect(output).toContain("*".repeat(key.length));
		expect(output).not.toContain(key);
		dialog.handleInput("\r");
		await expect(answer).resolves.toBe(key);
	});

	it("shows the next, ordinary prompt's answer after a masked one", () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "github-copilot", () => {}, "GitHub Copilot");
		dialog.focused = true;

		void dialog.showPrompt("Enter API key:", undefined, { masked: true });
		dialog.handleInput("\r");
		void dialog.showPrompt("GitHub Enterprise URL/domain (blank for github.com)");
		dialog.handleInput("\x1b[200~company.ghe.com\x1b[201~");

		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("company.ghe.com");
	});

	/* PROV-06: device codes and machines with no browser. */
	it("opens nothing where no browser can be used, and says to open the link on any device", () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "anthropic", () => {}, "Anthropic", undefined, {
			openBrowser: false,
		});

		dialog.showAuth("https://example.com/oauth", "Complete login.");
		const output = stripAnsi(dialog.render(88).join("\n")).replace(/\s+/g, " ");

		expect(mocks.execFile).not.toHaveBeenCalled();
		expect(output).toContain("Open the link below in a browser on any device. No browser opens here.");
		expect(output).not.toContain("should already be opening");
	});

	it("shows a device code as its own sign-in and says once it is on the clipboard", () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "github-copilot", () => {}, "GitHub Copilot");

		dialog.showAuth("https://github.com/login/device", "Enter code: ABCD-1234");
		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("Device code sign-in");
		expect(stripAnsi(dialog.render(88).join("\n"))).not.toContain("clipboard");

		// A copy that lands after a new code replaced the old one must not vouch for the new one.
		dialog.noteCodeCopied("OLD0-0000", "system");
		expect(stripAnsi(dialog.render(88).join("\n"))).not.toContain("clipboard");
		dialog.noteCodeCopied("ABCD-1234", "system");
		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("Code copied to the clipboard.");
	});

	it("asks for a new code on r or Enter once a code ended", async () => {
		const dialog = new LoginDialogComponent(createFakeTui(), "github-copilot", () => {}, "GitHub Copilot");

		const onR = dialog.showDeviceCodeEnded(["The code ABCD-1234 expired before it was approved."]);
		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("expired before it was approved");
		dialog.handleInput("x");
		dialog.handleInput("r");
		await expect(onR).resolves.toBe(true);
		expect(stripAnsi(dialog.render(88).join("\n"))).toContain("Asking for a new code");

		const onEnter = dialog.showDeviceCodeEnded(["The code EFGH-5678 was declined."]);
		dialog.handleInput("\r");
		await expect(onEnter).resolves.toBe(true);
		expect(dialog.signal.aborted).toBe(false);
	});

	it("stops the sign-in on Esc once a code ended", async () => {
		const onComplete = vi.fn();
		const dialog = new LoginDialogComponent(createFakeTui(), "github-copilot", onComplete, "GitHub Copilot");

		const answer = dialog.showDeviceCodeEnded(["The code ABCD-1234 expired before it was approved."]);
		dialog.handleInput("\x1b");

		await expect(answer).resolves.toBe(false);
		expect(dialog.signal.aborted).toBe(true);
		expect(onComplete).toHaveBeenCalledWith(false, "Login cancelled");
	});
});
