/** The words the task cards give the status line, in place of the counts. */

import stripAnsi from "strip-ansi";
import { beforeAll, describe, expect, test } from "vitest";
import type { TaskView } from "../../../src/core/tasks/view.js";
import { ChatSurface } from "../../../src/modes/interactive/components/chat-surface.js";
import { cardFocusWords, taskCardsPart } from "../../../src/modes/interactive/components/task-cards.js";
import { initTheme } from "../../../src/modes/interactive/theme/theme.js";
import { NOW } from "./design-data.js";
import { fakeChat } from "./results-kit.js";
import { t12View, t13View, t15View, t22View } from "./results-views.js";

beforeAll(() => {
	initTheme("relay");
});

/** A chat with the task cards part installed and one card put in by a board that arrives after the chat opened. */
function withCard(views: TaskView[], latest: string): ChatSurface {
	const { host } = fakeChat(NOW);
	let current: TaskView[] = views.map((view) => (view.id === latest ? { ...view, state: "queued" as const } : view));
	const surface = new ChatSurface();
	surface.attach({ ...host, board: () => ({ repo: "scriptonia", views: current }) }, [taskCardsPart]);
	surface.publishBoard({ repo: "scriptonia", views: current });
	current = views;
	surface.publishBoard({ repo: "scriptonia", views: current });
	return surface;
}

describe("the status line, T-pages form", () => {
	test("the focus words a card's task gives, in place of the counts", () => {
		expect(cardFocusWords(t12View, 7)).toMatch(/^upload-limits [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●] verifying$/u);
		expect(cardFocusWords(t15View, 0)).toBe("#214 stopped");
		expect(cardFocusWords(t22View, 0)).toBe("tests failing on main");
		expect(cardFocusWords(t13View, 0)).toBeUndefined();
	});

	test("the task cards part says the last card's task on the status line", () => {
		const surface = withCard([t15View], t15View.id);
		const words = surface
			.statusSegments("left")
			.filter((segment) => segment.focus)
			.map((segment) =>
				stripAnsi(segment.render({ columns: 137, board: { repo: "scriptonia", views: [t15View] } }) ?? ""),
			);
		expect(words).toContain("#214 stopped");
	});
});
