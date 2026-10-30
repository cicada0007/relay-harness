/**
 * First run drawn inline (O03, canvas round 2): under the installer's answered block or the shell's `relay`, in place of
 * the chat, never an overlay padded to the screen's height; when it finishes its steps stay above the chat (O09).
 */

import { type Component, Container, Text } from "@relay/tui";
import { describe, expect, it, vi } from "vitest";
import type { OnboardingMenuComponent } from "../src/modes/interactive/components/onboarding-menu.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";

interface InlineHost {
	ui: Container & { setFocus(component: Component | null): void; requestRender(): void; hasOverlay(): boolean };
	editor: Component;
	focusEditor(): void;
	showInlineFirstRun(menu: OnboardingMenuComponent, keep: () => boolean): { hide(): void; focus(): void };
}

function host() {
	const ui = Object.assign(new Container(), {
		focused: undefined as Component | null | undefined,
		setFocus(component: Component | null) {
			ui.focused = component;
		},
		requestRender: vi.fn(),
		hasOverlay: () => false,
	});
	const header = new Text("header", 0, 0);
	const chat = new Text("chat", 0, 0);
	ui.addChild(header);
	ui.addChild(chat);
	const self = Object.create(InteractiveMode.prototype) as InlineHost;
	self.ui = ui;
	self.editor = new Text("editor", 0, 0);
	self.focusEditor = () => ui.setFocus(self.editor);
	const menu = Object.assign(new Text("first run", 0, 0), {
		getHistory: () => ["  ✓ Signed in as sathwik", ""],
	}) as unknown as OnboardingMenuComponent;
	return { self, ui, header, chat, menu };
}

describe("first run inline", () => {
	it("stands in the chat's place, focused, with nothing else drawn", () => {
		const { self, ui, menu } = host();
		self.showInlineFirstRun(menu, () => true);
		expect(ui.children).toEqual([menu]);
		expect(ui.focused).toBe(menu);
	});

	it("finished, keeps its steps above the chat and gives the prompt back", () => {
		const { self, ui, header, chat, menu } = host();
		self.showInlineFirstRun(menu, () => true).hide();
		expect(ui.children.slice(1)).toEqual([header, chat]);
		expect(ui.children[0]?.render(80).map((row) => row.trimEnd())).toEqual(["  ✓ Signed in as sathwik", ""]);
		expect(ui.focused).toBe(self.editor);
	});

	it("put off or left, the chat comes back with nothing of first run above it", () => {
		const { self, ui, header, chat, menu } = host();
		const handle = self.showInlineFirstRun(menu, () => false);
		handle.hide();
		handle.hide();
		expect(ui.children).toEqual([header, chat]);
		// Focus asked for after it ended does not take the prompt away.
		handle.focus();
		expect(ui.focused).toBe(self.editor);
	});
});
