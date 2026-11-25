/**
 * Utilities for formatting keybinding hints in the UI.
 */

import { getKeybindings, type Keybinding, type KeyId } from "@relay/tui";
import { KEYBINDINGS } from "../../../core/keybindings.js";
import { theme } from "../theme/theme.js";

export interface KeyTextOptions {
	primaryOnly?: boolean;
}

function normalizeKeyPart(part: string): string {
	return part === "escape" ? "esc" : part;
}

function formatArrowKey(part: string): string | undefined {
	switch (part) {
		case "up":
			return "↑";
		case "down":
			return "↓";
		case "left":
			return "←";
		case "right":
			return "→";
		default:
			return undefined;
	}
}

function formatKeyPart(part: string, platform: NodeJS.Platform): string {
	const normalized = normalizeKeyPart(part);
	const arrow = formatArrowKey(normalized);
	if (arrow) return arrow;
	// Terminals send the literal Control key on macOS, so never label it Cmd.
	if (platform === "darwin" && normalized === "alt") {
		return "Option";
	}
	return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

export function formatKeyText(key: string, platform: NodeJS.Platform = process.platform): string {
	return key
		.split("/")
		.map((binding) =>
			binding
				.split("+")
				.map((part) => formatKeyPart(part, platform))
				.join("+"),
		)
		.join("/");
}

function formatKeys(keys: KeyId[], options: KeyTextOptions = {}): string {
	const displayKeys = options.primaryOnly ? keys.slice(0, 1) : keys;
	if (displayKeys.length === 0) return "";
	if (displayKeys.length === 1) return formatKeyText(displayKeys[0]!);
	return formatKeyText(displayKeys.join("/"));
}

export function keyText(keybinding: Keybinding, options: KeyTextOptions = {}): string {
	return formatKeys(getKeybindings().getKeys(keybinding), options);
}

export function keyHint(keybinding: Keybinding, description: string, options: KeyTextOptions = {}): string {
	return theme.fg("dim", keyText(keybinding, options)) + theme.fg("muted", ` ${description}`);
}

/**
 * The chat's one wording for a key that opens or closes details (TUI craft spec §6, 25 Nov 2026): "Option+U shows
 * details" / "Option+U hides details", with the key the person's keybindings actually use. Fully dim; no brackets.
 */
export function detailsHint(keybinding: Keybinding, expanded: boolean): string {
	return theme.fg("dim", detailsHintText(detailsKey(keybinding), expanded));
}

/**
 * The key a details hint names: the person's own binding, else the app's default for it, so the hint never reads
 * " shows details" with no key.
 */
export function detailsKey(keybinding: Keybinding): string {
	const bound = keyText(keybinding, { primaryOnly: true });
	if (bound) return bound;
	const defaults = (KEYBINDINGS as Record<string, { defaultKeys?: string | readonly string[] } | undefined>)[
		keybinding
	]?.defaultKeys;
	const first = typeof defaults === "string" ? defaults : defaults?.[0];
	return first ? formatKeyText(first) : "";
}

/** `detailsHint`'s words for an already formatted key. */
export function detailsHintText(key: string, expanded: boolean): string {
	return `${key} ${expanded ? "hides" : "shows"} details`;
}

/**
 * The row that says each key's details hint (TUI craft spec §6: "The expand key is said once per session, not on every
 * row"). Rows outside the tool rows, whose latest row says it (`selectLatestToolExpandHint`), ask here: the first row
 * to ask keeps the hint for as long as it lives, so it never moves while the person reads; once that row is gone from
 * memory (a cleared or rebuilt chat), the next row to ask takes it.
 */
const hintOwners = new Map<string, WeakRef<object>>();

/** Whether `owner` is the one row that says the hint for `keybinding` (see `hintOwners`). */
export function saysDetailsHint(keybinding: Keybinding | string, owner: object): boolean {
	const current = hintOwners.get(keybinding)?.deref();
	if (current === undefined) {
		hintOwners.set(keybinding, new WeakRef(owner));
		return true;
	}
	return current === owner;
}

/** Forgets which rows said the hints, so the next row to ask says each one again (a new session; tests). */
export function resetDetailsHints(): void {
	hintOwners.clear();
}

export function rawKeyHint(key: string, description: string): string {
	return theme.fg("dim", formatKeyText(key)) + theme.fg("muted", ` ${description}`);
}
