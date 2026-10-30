/**
 * T24 · CONFIG (`/config`; wave 2 of the redesign, C-f, 30 Oct 2026). An Esc overlay over this repository's
 * `.relay/config.toml`, the file first run writes (O08) and a team commits to share:
 *
 *     Config · scriptonia  saved to .relay/config.toml · commit it to share with your team
 *     ──────────────────────────────────────────────────────────────────────────────────────
 *     BUDGET  now: claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%
 *     › task five hour pct     25            ←→ change
 *       weekly reserve pct     20
 *       buy extra usage        off
 *     NOTIFY
 *       bell                   on            space on / off
 *     LOOK
 *       motion                 full          enter change
 *     ──────────────────────────────────────────────────────────────────────────────────────
 *     ↑↓ move   space on / off   enter change   ←→ change a number   esc back · changes are saved as you go
 *
 * - **Changes are saved as you go**, one line at a time: only the value on that line changes, so the file's comments
 *   and order stay as the team wrote them. Lists (rules, proof commands) are shown, and changed in the file.
 * - Budgets are plan % (decision 4), never dollars. A motion change applies to this session at once as well.
 * - With no file yet it says so and how one is made; it never writes a file that is not there.
 */

import { matchesKey, setMotionMode } from "@relay/tui";
import { planUsageLine } from "../../../cli/task-words.js";
import { theme } from "../theme/theme.js";
import type { ChatSurfaceHost } from "./chat-surface.js";
import { bodyRows, EscOverlay, frame, hints, keyChar, overlayHeight, scrollTop } from "./overlay-frame.js";
import type { ChatViewContext, OverlayPorts } from "./overlay-ports.js";

/** One `key = value` line of the file. */
export interface ConfigRow {
	section: string;
	key: string;
	/** The value as written: `true`, `25`, `"auto"`, `["a", "b"]`. */
	raw: string;
	/** Which line of the file it is on. */
	line: number;
}

/** The values a known string setting cycles through. */
export const CONFIG_CHOICES: Record<string, readonly string[]> = {
	"look.motion": ["full", "reduced", "off"],
	"look.theme": ["auto", "light", "dark"],
	"look.screen": ["inline", "fullscreen"],
};

/** The numbers ←→ change, and by how much, within 5–100. */
const NUMBER_STEP = 5;

/** The file's `key = value` lines, each with its section. Comments and blank lines are not rows. */
export function parseConfig(text: string): ConfigRow[] {
	const rows: ConfigRow[] = [];
	let section = "";
	text.split("\n").forEach((raw, line) => {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) return;
		const header = /^\[([^\]]+)\]$/u.exec(trimmed);
		if (header) {
			section = header[1]!.trim();
			return;
		}
		const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/u.exec(trimmed);
		if (pair) rows.push({ section, key: pair[1]!, raw: pair[2]!, line });
	});
	return rows;
}

/** The file with one row's value replaced, everything else as it was. */
export function setConfigValue(text: string, row: ConfigRow, raw: string): string {
	const lines = text.split("\n");
	const old = lines[row.line] ?? "";
	const indent = /^\s*/u.exec(old)?.[0] ?? "";
	lines[row.line] = `${indent}${row.key} = ${raw}`;
	return lines.join("\n");
}

/** What a value becomes on space or enter: a flipped boolean, the next choice; undefined when it does not change so. */
export function nextValue(row: ConfigRow): string | undefined {
	if (row.raw === "true") return "false";
	if (row.raw === "false") return "true";
	const choices = CONFIG_CHOICES[`${row.section}.${row.key}`];
	if (choices) {
		const current = row.raw.replace(/^"|"$/gu, "");
		const next = choices[(choices.indexOf(current) + 1) % choices.length]!;
		return JSON.stringify(next);
	}
	return undefined;
}

/** A number one step up or down, within 5–100; undefined for anything that is not a number. */
export function steppedValue(row: ConfigRow, direction: 1 | -1): string | undefined {
	if (!/^\d+$/u.test(row.raw)) return undefined;
	return String(Math.max(NUMBER_STEP, Math.min(100, Number(row.raw) + direction * NUMBER_STEP)));
}

/** A value as the overlay shows it: on/off, a bare word, a list joined with " · ". */
export function shownValue(raw: string): string {
	if (raw === "true") return "on";
	if (raw === "false") return "off";
	if (raw.startsWith("[")) {
		try {
			const list = JSON.parse(raw) as unknown;
			if (Array.isArray(list)) return list.length > 0 ? list.join(" · ") : "none";
		} catch {
			return raw;
		}
	}
	return raw.replace(/^"|"$/gu, "");
}

export class ConfigOverlay extends EscOverlay {
	private text: string | undefined;
	private loaded = false;
	private failure: string | undefined;
	private selected = 0;
	private top = 0;
	private notice: string | undefined;

	constructor(
		host: ChatSurfaceHost,
		private readonly ports: OverlayPorts,
	) {
		super(host);
	}

	async load(): Promise<void> {
		try {
			this.text = await this.ports.readConfig();
		} catch (error) {
			this.failure = error instanceof Error ? error.message : String(error);
		}
		this.loaded = true;
		this.host.requestRender();
	}

	protected override onOpen(): void {
		void this.load();
	}

	rows(): ConfigRow[] {
		return this.text === undefined ? [] : parseConfig(this.text);
	}

	protected handleKey(data: string): boolean {
		const rows = this.rows();
		if (matchesKey(data, "up")) {
			this.selected = Math.max(0, this.selected - 1);
			return true;
		}
		if (matchesKey(data, "down")) {
			this.selected = Math.min(Math.max(0, rows.length - 1), this.selected + 1);
			return true;
		}
		const row = rows[this.selected];
		if (!row) return keyChar(data) !== undefined;
		if (matchesKey(data, "space") || keyChar(data) === " " || matchesKey(data, "enter")) {
			const next = nextValue(row);
			if (next !== undefined) void this.save(row, next);
			else this.notice = theme.fg("dim", `${label(row.key)} is changed in ${this.ports.configPath()}.`);
			return true;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			const next = steppedValue(row, matchesKey(data, "right") ? 1 : -1);
			if (next !== undefined) void this.save(row, next);
			return true;
		}
		return keyChar(data) !== undefined;
	}

	/** Writes one value now, and says so. */
	async save(row: ConfigRow, raw: string): Promise<void> {
		if (this.text === undefined) return;
		const text = setConfigValue(this.text, row, raw);
		try {
			await this.ports.writeConfig(text);
			this.text = text;
			if (row.section === "look" && row.key === "motion") {
				const mode = shownValue(raw);
				if (mode === "full" || mode === "reduced" || mode === "off") setMotionMode(mode);
			}
			this.notice = theme.fg("muted", `${label(row.key)} is ${shownValue(raw)} · saved`);
		} catch (error) {
			this.notice = theme.fg("warning", error instanceof Error ? error.message : String(error));
		}
		this.host.requestRender();
	}

	render(width: number): string[] {
		const rows = this.rows();
		const body: string[] = [];
		let selectedLine = 0;
		const usage = this.host.board()?.planUsage;
		if (!this.loaded) body.push(theme.fg("dim", "  Reading .relay/config.toml…"));
		else if (this.failure) body.push(theme.fg("warning", `  ${this.failure}`));
		else if (this.text === undefined) {
			body.push(
				theme.fg("text", "  This repository has no .relay/config.toml yet."),
				theme.fg(
					"dim",
					"  Relay's first run in a repository writes it, with the safe defaults; commit it to share them.",
				),
			);
		} else {
			let section = "";
			const keyWidth = Math.min(26, Math.max(12, ...rows.map((row) => label(row.key).length + 2)));
			rows.forEach((row, index) => {
				if (row.section !== section) {
					section = row.section;
					const now =
						section === "budget" && usage && usage.length > 0
							? `  ${theme.fg("dim", `now: ${planUsageLine(usage)}`)}`
							: "";
					body.push(`${theme.fg("muted", section.toUpperCase())}${now}`);
				}
				const selected = index === this.selected;
				if (selected) selectedLine = body.length;
				const mark = selected ? theme.fg("accent", "›") : " ";
				const editable = nextValue(row) !== undefined || steppedValue(row, 1) !== undefined;
				const value = theme.fg(editable ? "text" : "muted", shownValue(row.raw));
				const how =
					selected && editable
						? theme.fg("dim", `   ${/^\d+$/u.test(row.raw) ? "←→ change" : "enter change"}`)
						: "";
				body.push(`${mark}   ${theme.fg("text", label(row.key).padEnd(keyWidth))}${value}${how}`);
			});
		}
		const height = overlayHeight(this.host, body.length + 6);
		const room = bodyRows(height, 1);
		this.top = scrollTop(this.top, selectedLine, room, body.length);
		const repo = this.host.board()?.repo;
		return frame({
			width,
			title: `${theme.bold(`Config${repo ? ` · ${repo}` : ""}`)}  ${theme.fg("dim", "saved to .relay/config.toml · commit it to share with your team")}`,
			body: body.slice(this.top, this.top + room),
			footer: [this.notice ? `  ${this.notice}` : ""],
			keys: `${hints([
				["↑↓", "move"],
				["space", "on / off"],
				["enter", "change"],
				["←→", "a number"],
				["esc", "back"],
			])}   ${theme.fg("dim", "changes are saved as you go")}`,
		}).slice(0, height);
	}
}

/** "task_five_hour_pct" as a person reads it: "task five hour pct". */
function label(key: string): string {
	return key.replace(/_/gu, " ");
}

/** Opens it in the chat (`/config`), for the overlays part and any other part that offers it. */
export function openConfig(context: ChatViewContext): void {
	new ConfigOverlay(context.host, context.ports).open(false);
}
