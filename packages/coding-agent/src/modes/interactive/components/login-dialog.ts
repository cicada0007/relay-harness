import { getOAuthProviders } from "@relay/ai/oauth";
import {
	Container,
	type Focusable,
	getCapabilities,
	getKeybindings,
	type SelectItem,
	SelectList,
	Spacer,
	Text,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@relay/tui";
import { type ClipboardTarget, copyToClipboard } from "../../../utils/clipboard.js";
import { describeCodeCopy } from "../../../utils/device-code-clipboard.js";
import { openUrl } from "../../../utils/open-url.js";
import { getSelectListTheme, theme } from "../theme/theme.js";
import { formatKeyText, keyHint, rawKeyHint } from "./keybinding-hints.js";
import { MenuPanel, MenuSearchInput } from "./menu-panel.js";
import { shouldTreatAsBack } from "./modal-back.js";

function _centeredLine(text: string, width: number): string {
	const safeWidth = Math.max(1, width);
	const content = truncateToWidth(text, safeWidth, "");
	const padding = Math.max(0, safeWidth - visibleWidth(content));
	const left = Math.floor(padding / 2);
	return " ".repeat(left) + content + " ".repeat(padding - left);
}

function isTextEntryKeybinding(key: string): boolean {
	const parts = key.toLowerCase().split("+");
	const keyPart = parts.at(-1);
	return !parts.includes("ctrl") && !parts.includes("alt") && (keyPart === "space" || keyPart?.length === 1);
}

function isPrintableInput(data: string): boolean {
	return data.length === 1 && data >= " " && data !== "\x7f";
}

/** The code in a device sign-in's instructions ("Enter code: ABCD-1234"), or undefined when they carry none. */
export function deviceCodeFrom(instructions: string | undefined): string | undefined {
	const match = /^(?:Code|Enter code):\s*(.+)$/i.exec(instructions?.trim() ?? "");
	return match?.[1]?.trim() || undefined;
}

export interface LoginDialogOptions {
	/**
	 * False where no browser can be used (SSH, CI, no display, or `/login --device`): the link is shown to open on any
	 * device and nothing is opened here, which over SSH would be somebody else's screen. True unless said otherwise.
	 */
	openBrowser?: boolean;
}

export interface LoginPromptOptions {
	/** Draw what is typed as `*`: the answer is a secret, such as an API key. */
	masked?: boolean;
	/** A muted line under the prompt's title. */
	note?: string;
}

/** The "Testing…" line while a connection test runs: it names the model once known and counts the seconds. */
export interface ConnectionTestClock {
	setModel(modelId: string): void;
	stop(): void;
}

/**
 * Login dialog component - replaces editor during OAuth login flow
 */
export class LoginDialogComponent extends Container implements Focusable {
	private contentContainer: Container;
	private input: MenuSearchInput;
	private tui: TUI;
	private abortController = new AbortController();
	private inputResolver?: (value: string) => void;
	private inputRejecter?: (error: Error) => void;
	// True only while the editable paste field is actually shown in the panel.
	// Tracks visibility directly rather than inferring it from inputResolver,
	// which can outlive the field when a new screen clears the content.
	private inputVisible = false;
	private continueResolver?: () => void;
	private continueRejecter?: (error: Error) => void;
	private authUrl?: string;
	private authActions?: Text;
	/** The device code on screen, and the line under it that says where a copy of it went. */
	private deviceCode?: string;
	private deviceCodeNote?: Text;
	// Set while an expired or declined device code asks whether to get a new one.
	private codeEndedResolver?: (again: boolean) => void;
	private readonly openBrowser: boolean;
	// Set while a failed connection test asks what to do next; every key goes to it.
	private choiceList?: SelectList;

	// Focusable implementation - propagate to input for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		providerId: string,
		private onComplete: (success: boolean, message?: string) => void,
		providerNameOverride?: string,
		titleOverride?: string,
		options: LoginDialogOptions = {},
	) {
		super();
		this.tui = tui;
		this.openBrowser = options.openBrowser ?? true;

		const providerInfo = getOAuthProviders().find((p) => p.id === providerId);
		const providerName = providerNameOverride || providerInfo?.name || providerId;
		// "Sign in" for providers, as for Relay; "connect" is for repositories (PLAN §9).
		const title = titleOverride ?? `Sign in to ${providerName}`;

		const panel = new MenuPanel({
			title,
			subtitle: "Complete this step to continue setup.",
		});
		this.addChild(panel);

		// Dynamic content area
		this.contentContainer = new Container();
		panel.addChild(this.contentContainer);

		// Input (always present, used when needed)
		this.input = new MenuSearchInput("Paste value");
		this.input.onSubmit = () => {
			if (this.inputResolver) {
				this.inputResolver(this.input.getValue());
				this.inputResolver = undefined;
				this.inputRejecter = undefined;
			}
		};
	}

	get signal(): AbortSignal {
		return this.abortController.signal;
	}

	private cancel(): void {
		this.abortController.abort();
		if (this.inputRejecter) {
			this.inputRejecter(new Error("Login cancelled"));
			this.inputResolver = undefined;
			this.inputRejecter = undefined;
		}
		if (this.continueRejecter) {
			this.continueRejecter(new Error("Login cancelled"));
			this.continueResolver = undefined;
			this.continueRejecter = undefined;
		}
		this.onComplete(false, "Login cancelled");
	}

	/**
	 * Called by onAuth callback - show URL and optional instructions
	 */
	showAuth(url: string, instructions?: string): void {
		this.startContent();
		this.authUrl = url;
		const code = deviceCodeFrom(instructions);
		this.addSectionTitle(code ? "Device code sign-in" : "Browser sign-in");
		if (!this.openBrowser) {
			this.addMutedText(
				code
					? "Open the link below in a browser on any device, sign in, and enter the code."
					: "Open the link below in a browser on any device. No browser opens here.",
			);
		} else {
			this.addMutedText("The sign-in page should already be opening. If it did not open, use the link below.");
		}
		this.contentContainer.addChild(new Spacer(1));
		this.addLabel("Sign-in link");
		const linkedUrl = getCapabilities().hyperlinks ? `\x1b]8;;${url}\x07${url}\x1b]8;;\x07` : url;
		this.contentContainer.addChild(new Text(theme.fg("text", linkedUrl), 0, 0));
		this.authActions = new Text(this.getAuthActionsText(), 0, 0);
		this.contentContainer.addChild(this.authActions);

		if (instructions) {
			this.contentContainer.addChild(new Spacer(1));
			this.addInstructions(instructions);
		}

		if (this.openBrowser) openUrl(url);

		this.tui.requestRender();
	}

	/**
	 * Says, under the code, that a copy of it is on the clipboard. Only while that code is still the one on screen: a copy
	 * that finishes after a new code replaced it must not vouch for the new one.
	 */
	noteCodeCopied(code: string, target: ClipboardTarget): void {
		if (this.deviceCode !== code || !this.deviceCodeNote) return;
		this.deviceCodeNote.setText(theme.fg("success", describeCodeCopy(target)));
		this.tui.requestRender();
	}

	/**
	 * A device code that expired or was declined: what happened, what the code was asking for, and one key for a new one
	 * (PLAN §8). Enter or r resolves true; Esc cancels the sign-in and resolves false.
	 */
	showDeviceCodeEnded(lines: string[]): Promise<boolean> {
		this.startContent();
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 0, 0));
		}
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(
			new Text(
				`${rawKeyHint("r", "new code")}  ${keyHint("tui.select.confirm", "new code")}  ${keyHint("tui.select.cancel", "stop")}`,
				0,
				0,
			),
		);
		this.tui.requestRender();
		return new Promise((resolve) => {
			this.codeEndedResolver = resolve;
		});
	}

	/**
	 * Show input for manual code/URL entry (for callback server providers)
	 */
	showManualInput(prompt: string): Promise<string> {
		this.addSectionSpacer();
		this.addSectionTitle("Manual fallback");
		this.addMutedText(prompt);
		// A redirect URL is not a secret, and seeing it helps spot a bad paste.
		this.input.masked = false;
		this.contentContainer.addChild(this.input);
		this.inputVisible = true;
		this.authActions?.setText(this.getAuthActionsText());
		this.contentContainer.addChild(new Text(theme.fg("muted", keyHint("tui.select.cancel", "cancel")), 0, 0));
		this.tui.requestRender();

		return this.waitForInput();
	}

	/**
	 * Wait for the next submission of the already-visible input.
	 */
	waitForInput(): Promise<string> {
		return new Promise((resolve, reject) => {
			this.inputResolver = resolve;
			this.inputRejecter = reject;
		});
	}

	/**
	 * Called by onPrompt callback - show prompt and wait for input
	 * Note: Does NOT clear content, appends to existing (preserves URL from showAuth)
	 */
	showPrompt(message: string, placeholder?: string, options: LoginPromptOptions = {}): Promise<string> {
		this.addSectionSpacer();
		this.addSectionTitle(message);
		if (options.note) {
			this.addMutedText(options.note);
		}
		if (placeholder) {
			this.contentContainer.addChild(new Text(theme.fg("muted", `e.g., ${placeholder}`), 0, 0));
		}
		// Set on every prompt: the one input serves every step, and a masked API key must not leave the next,
		// ordinary prompt masked too.
		this.input.masked = options.masked ?? false;
		this.contentContainer.addChild(this.input);
		this.inputVisible = true;
		this.authActions?.setText(this.getAuthActionsText());
		this.contentContainer.addChild(
			new Text(
				theme.fg("muted", `${keyHint("tui.select.confirm", "submit")}  ${keyHint("tui.select.cancel", "cancel")}`),
				0,
			),
		);

		this.input.setValue("");
		this.tui.requestRender();

		return this.waitForInput();
	}

	/**
	 * Show informational text without prompting for input.
	 */
	showInfo(lines: string[]): void {
		this.startContent();
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 0, 0));
		}
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("muted", keyHint("tui.select.cancel", "close")), 0, 0));
		this.tui.requestRender();
	}

	showContinueInfo(lines: string[]): Promise<void> {
		this.startContent();
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 0, 0));
		}
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(
			new Text(
				theme.fg(
					"muted",
					`${keyHint("tui.select.confirm", "continue")}  ${keyHint("tui.select.cancel", "cancel")}`,
				),
				0,
				0,
			),
		);
		this.tui.requestRender();

		return new Promise((resolve, reject) => {
			this.continueResolver = resolve;
			this.continueRejecter = reject;
		});
	}

	/**
	 * Show waiting message (for polling flows like GitHub Copilot)
	 */
	showWaiting(message: string): void {
		this.addSectionSpacer();
		this.contentContainer.addChild(new Text(theme.fg("accent", message), 0, 0));
		this.contentContainer.addChild(new Text(theme.fg("muted", keyHint("tui.select.cancel", "cancel")), 0, 0));
		this.tui.requestRender();
	}

	/**
	 * Called by onProgress callback
	 */
	showProgress(message: string, sectionTitle = "Preparing authentication"): void {
		if (this.contentContainer.children.length === 0) {
			this.startContent();
			this.addSectionTitle(sectionTitle);
		}
		this.contentContainer.addChild(new Text(theme.fg("muted", message), 0, 0));
		this.tui.requestRender();
	}

	/**
	 * The connection test after a sign-in or a key (PROV-03): "Testing claude-haiku-4-5… 3 s", counting while the one
	 * request is out. Esc stops it; the credential is already saved either way.
	 */
	showConnectionTest(providerName: string, timeoutMs: number): ConnectionTestClock {
		// A browser sign-in can finish while the paste field still waits. The sign-in is over, so that wait is dropped
		// rather than rejected: an Esc during the test must not reach a sign-in that already ended.
		this.inputResolver = undefined;
		this.inputRejecter = undefined;
		this.startContent();
		this.addSectionTitle("Testing the connection");
		const line = new Text("", 0, 0);
		this.contentContainer.addChild(line);
		this.addMutedText(
			`One short request checks that ${providerName} answers. It stops waiting after ${Math.round(timeoutMs / 1000)} s.`,
		);
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(new Text(theme.fg("muted", keyHint("tui.select.cancel", "skip the test")), 0, 0));
		const startedAt = Date.now();
		let model: string | undefined;
		const draw = () => {
			const seconds = Math.floor((Date.now() - startedAt) / 1000);
			line.setText(theme.fg("accent", `Testing${model ? ` ${model}` : ""}… ${seconds} s`));
			this.tui.requestRender();
		};
		draw();
		const timer = setInterval(draw, 1000);
		// The clock is only for the screen; it must never keep the process alive.
		timer.unref?.();
		return {
			setModel: (modelId) => {
				model = modelId;
				draw();
			},
			stop: () => clearInterval(timer),
		};
	}

	/**
	 * A test that did not pass, or a sign-in that did not finish: what happened, in the provider's words, and what to do
	 * next. Resolves with the chosen value, or with `escapeValue` on Esc, which the hint names as `escapeLabel`. The
	 * dialog stays open until the caller closes it.
	 */
	showConnectionTestFailed(
		lines: string[],
		choices: SelectItem[],
		escapeValue: string,
		escapeLabel = "keep it and continue",
	): Promise<string> {
		this.startContent();
		for (const line of lines) {
			this.contentContainer.addChild(new Text(line, 0, 0));
		}
		this.contentContainer.addChild(new Spacer(1));
		const list = new SelectList(choices, choices.length, getSelectListTheme(), { showItemDescription: true });
		this.contentContainer.addChild(list);
		this.contentContainer.addChild(new Spacer(1));
		this.contentContainer.addChild(
			new Text(
				theme.fg(
					"muted",
					`${rawKeyHint("↑↓", "choose")}  ${keyHint("tui.select.confirm", "select")}  ${keyHint("tui.select.cancel", escapeLabel)}`,
				),
				0,
				0,
			),
		);
		this.tui.requestRender();
		return new Promise((resolve) => {
			const settle = (value: string) => {
				this.choiceList = undefined;
				this.startContent();
				this.tui.requestRender();
				resolve(value);
			};
			list.onSelect = (item) => settle(item.value);
			list.onCancel = () => settle(escapeValue);
			this.choiceList = list;
		});
	}

	private startContent(): void {
		this.contentContainer.clear();
		this.authUrl = undefined;
		this.authActions = undefined;
		this.deviceCode = undefined;
		this.deviceCodeNote = undefined;
		// The cleared panel no longer shows the paste field.
		this.inputVisible = false;
		this.contentContainer.addChild(new Spacer(1));
	}

	private addSectionSpacer(): void {
		if (this.contentContainer.children.length === 0) {
			this.startContent();
			return;
		}
		this.contentContainer.addChild(new Spacer(1));
	}

	private addInstructions(instructions: string): void {
		const code = deviceCodeFrom(instructions);
		if (code) {
			this.addLabel("Verification code");
			this.contentContainer.addChild(new Text(theme.bold(theme.fg("text", code)), 0, 0));
			this.deviceCode = code;
			this.deviceCodeNote = new Text("", 0, 0);
			this.contentContainer.addChild(this.deviceCodeNote);
			return;
		}
		this.addLabel("Next step");
		this.contentContainer.addChild(new Text(theme.fg("text", instructions), 0, 0));
	}

	private addSectionTitle(text: string): void {
		this.contentContainer.addChild(new Text(theme.bold(theme.fg("text", text)), 0, 0));
	}

	private addLabel(text: string): void {
		this.contentContainer.addChild(new Text(theme.fg("muted", text), 0, 0));
	}

	private addMutedText(text: string): void {
		this.contentContainer.addChild(new Text(theme.fg("muted", text), 0, 0));
	}

	private getAuthActionsText(status?: "copied" | "failed"): string {
		const configuredCopyKeys = getKeybindings().getKeys("app.clipboard.copyLoginUrl");
		const copyKeys = this.inputVisible
			? configuredCopyKeys.filter((key) => !isTextEntryKeybinding(key))
			: configuredCopyKeys.slice(0, 1);
		const copyHint =
			copyKeys.length > 0
				? theme.fg("dim", formatKeyText(copyKeys.join("/"))) +
					theme.fg("muted", ` ${status === "failed" ? "retry" : "copy"}`)
				: undefined;
		const statusText =
			status === "copied"
				? theme.fg("success", "Copied sign-in link")
				: status === "failed"
					? theme.fg("error", "Failed to copy sign-in link")
					: undefined;
		return [statusText, copyHint, keyHint("tui.select.cancel", "cancel")]
			.filter((part): part is string => part !== undefined)
			.join("  ");
	}

	private async copyAuthUrl(): Promise<void> {
		const url = this.authUrl;
		const actions = this.authActions;
		if (!url || !actions) return;

		try {
			await copyToClipboard(url);
			if (this.authUrl === url && this.authActions === actions) {
				actions.setText(this.getAuthActionsText("copied"));
				this.tui.requestRender();
			}
		} catch {
			if (this.authUrl === url && this.authActions === actions) {
				actions.setText(this.getAuthActionsText("failed"));
				this.tui.requestRender();
			}
		}
	}

	handleInput(data: string): void {
		if (this.choiceList) {
			this.choiceList.handleInput(data);
			return;
		}
		const kb = getKeybindings();

		if (this.codeEndedResolver) {
			const resolve = this.codeEndedResolver;
			if (data === "r" || data === "R" || kb.matches(data, "tui.select.confirm")) {
				this.codeEndedResolver = undefined;
				this.startContent();
				this.addMutedText("Asking for a new code…");
				this.tui.requestRender();
				resolve(true);
			} else if (kb.matches(data, "tui.select.cancel") || shouldTreatAsBack(data)) {
				this.codeEndedResolver = undefined;
				this.cancel();
				resolve(false);
			}
			return;
		}

		if (
			this.authUrl &&
			kb.matches(data, "app.clipboard.copyLoginUrl") &&
			(!this.inputVisible || !isPrintableInput(data))
		) {
			void this.copyAuthUrl();
			return;
		}

		// Left arrow acts as "back" like Esc. While the editable field is actually
		// shown, only treat it as back at the start of the text so left still moves
		// the cursor mid-edit; on info/continue screens there is no field to guard.
		const backGuardInput = this.inputVisible ? this.input : undefined;
		if (kb.matches(data, "tui.select.cancel") || shouldTreatAsBack(data, backGuardInput)) {
			this.cancel();
			return;
		}

		if (this.continueResolver && kb.matches(data, "tui.select.confirm")) {
			const resolve = this.continueResolver;
			this.continueResolver = undefined;
			this.continueRejecter = undefined;
			resolve();
			return;
		}

		// Pass to input
		this.input.handleInput(data);
	}
}
