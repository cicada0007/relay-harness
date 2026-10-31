/**
 * The canvas's own sample data for the front-door screens (C01, T03, T04, T23, P3), as `TaskView`s: the names,
 * numbers and times each screen draws, so the golden tests render exactly what the design shows.
 */

import type { Component } from "@relay/tui";
import type { TaskBoard } from "../../../src/cli/task-verbs.js";
import { formatPlanMeter, type MeterRole } from "../../../src/core/plan-usage/status.js";
import type { PlanReading } from "../../../src/core/plan-usage/types.js";
import type { ArmView, TaskView } from "../../../src/core/tasks/view.js";
import type { ChatHeaderData } from "../../../src/modes/interactive/components/chat-header.js";
import { ChatSurface, type ChatSurfaceHost } from "../../../src/modes/interactive/components/chat-surface.js";
import { StatusLineComponent } from "../../../src/modes/interactive/components/status-line.js";
import { theme } from "../../../src/modes/interactive/theme/theme.js";

/** The canvas's "now": 30 Oct 2026, 09:30 local. */
export const NOW = new Date(2026, 9, 30, 9, 30).getTime();
const MIN = 60_000;

export function arm(name: "claude" | "codex", extra: Partial<ArmView> = {}): ArmView {
	return {
		name,
		model: name === "claude" ? "claude-opus-5-5" : "gpt-6.1-sol",
		plan: { provider: name },
		sandbox: name === "codex" ? "a" : "b",
		...extra,
	};
}

export function task(view: Partial<TaskView> & Pick<TaskView, "id" | "name" | "title" | "state">): TaskView {
	return {
		repo: "scriptonia",
		branch: `relay/${view.id}`,
		requirements: [],
		arms: [],
		times: { createdAt: NOW - 60 * MIN, updatedAt: NOW - 30 * MIN },
		...view,
	};
}

export function board(views: TaskView[]): TaskBoard {
	return { repo: "scriptonia", views };
}

export const header: ChatHeaderData = {
	version: "0.7.0",
	cwd: () => `${process.env.HOME ?? "/Users/sathwik"}/code/scriptonia`,
	branch: () => "main",
	agents: () => [
		{ name: "claude", ready: true, plan: "Claude Max" },
		{ name: "codex", ready: true, plan: "ChatGPT Pro" },
	],
};

/** The plan meter's readings, as each screen draws them. */
export function readings(claude: [number, number], codex: [number, number]): PlanReading[] {
	return [
		{ provider: "claude", fiveHourPct: claude[0], weekPct: claude[1], resetsAt: undefined, at: NOW },
		{ provider: "codex", fiveHourPct: codex[0], weekPct: codex[1], resetsAt: undefined, at: NOW },
	];
}

const ROLES: Record<MeterRole, "dim" | "muted" | "warning" | "error" | "text"> = {
	quiet: "muted",
	warn: "warning",
	alert: "error",
	dim: "muted",
	bright: "text",
};

/** The status line as the chat builds it (interactive-mode's `renderPlanMeter`). */
export function statusLine(views: TaskView[] | undefined, meter: PlanReading[], surface = new ChatSurface()) {
	return new StatusLineComponent(surface, {
		cwd: () => "/Users/sathwik/code/scriptonia",
		branch: () => "main",
		board: () => (views ? board(views) : undefined),
		planMeter: (columns, room) =>
			formatPlanMeter(meter, { columns, room, now: NOW, paint: (role, text) => theme.fg(ROLES[role], text) }),
	});
}

/** A chat host for one block, at a size. */
export function hostFor(
	columns: number,
	rows: number,
	views: TaskView[] | undefined,
): ChatSurfaceHost & { chat: Component[] } {
	const chat: Component[] = [];
	return {
		chat,
		requestRender: () => {},
		columns: () => columns,
		rows: () => rows,
		cwd: () => "/Users/sathwik/code/scriptonia",
		now: () => NOW,
		board: () => (views ? board(views) : undefined),
		refreshBoard: async () => (views ? board(views) : undefined),
		appendToChat: (component) => chat.push(component),
		isLatestInChat: (component) => chat[chat.length - 1] === component,
		focus: (component) => {
			(component as { focused?: boolean }).focused = true;
		},
		focusEditor: () => {},
		editorText: () => "",
		setEditorText: () => {},
		typeIntoEditor: () => {},
		openUrl: () => {},
		runTaskVerb: async () => {},
		showOverlay: () => ({
			hide() {},
			setHidden() {},
			isHidden: () => false,
			focus() {},
			unfocus() {},
			isFocused: () => false,
		}),
		showStatus: () => {},
		isStreaming: () => false,
	};
}

// ── T04: a normal day ──

export const exportTimezones = task({
	id: "230",
	name: "#230",
	title: "Export timezones",
	state: "needs-answer",
	question: { text: "UTC or the viewer's timezone?", choices: [], arm: "claude", askedAt: NOW - 12 * MIN },
	arms: [arm("claude", { usage5hPct: 4 })],
	times: { createdAt: NOW - 40 * MIN, updatedAt: NOW - 12 * MIN },
});

export const loginLoops = task({
	id: "214",
	name: "#214",
	title: "Login loops on Safari",
	state: "stopped",
	stop: { cause: "your snapshot has no WebKit" },
	times: { createdAt: NOW - 90 * MIN, updatedAt: NOW - 20 * MIN },
});

export const uploadLimits = task({
	id: "upload-limits",
	name: "upload-limits",
	title: "upload-limits",
	state: "proven",
	proof: {
		by: "codex",
		checks: [],
		notVerified: [],
		tests: { passed: 14, failed: 0 },
		scope: { files: 4, added: 74, removed: 2 },
	},
	arms: [arm("codex", { usage5hPct: 8, ended: { ending: "finished", picked: true, proven: true } })],
	pullRequest: { number: 231, url: "https://github.com/scriptonia/scriptonia/pull/231" },
	times: { createdAt: NOW - 120 * MIN, updatedAt: NOW - 25 * MIN },
});

export const streamExports = task({
	id: "stream-exports",
	name: "stream-exports",
	title: "Stream exports",
	state: "running",
	arms: [
		arm("codex", {
			usage5hPct: 5,
			phase: "verifying",
			checks: [{ name: "pnpm test", kind: "project", passed: null }],
		}),
		arm("claude", {
			usage5hPct: 8,
			phase: "stalled",
			step: { index: 3, of: 7, text: "writing the test for chunked export" },
		}),
	],
	times: { createdAt: NOW - 10 * MIN, startedAt: NOW - (6 * MIN + 3_000), updatedAt: NOW - 90_000 },
});

export const darkMode = task({
	id: "219",
	name: "#219",
	title: "Dark mode flicker",
	state: "queued",
	times: { createdAt: NOW - 5 * MIN, updatedAt: NOW - 5 * MIN },
});

export const T04_VIEWS = [exportTimezones, loginLoops, uploadLimits, streamExports, darkMode];
