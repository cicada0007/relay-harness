import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClientPromptStashStore, PromptDraftFiles } from "../../../src/modes/interactive/prompt-stash-state.js";

const IMAGE = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };

describe("unsent prompts survive the process that held them", () => {
	const dirs: string[] = [];
	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});
	function draftsDir(): string {
		const dir = mkdtempSync(join(tmpdir(), "relay-drafts-"));
		dirs.push(dir);
		return join(dir, "drafts");
	}

	it("restores the editor text, its paste and its image into a new process, ahead of the stash", () => {
		const dir = draftsDir();
		const before = new ClientPromptStashStore(new PromptDraftFiles(dir));
		const state = before.forSession("s-1");
		state.stash = { text: "stashed earlier" };
		before.saveDraft("s-1", {
			editor: {
				text: "half-written prompt [image #1] [paste #1 +12 lines]",
				expandedText: "half-written prompt [image #1] long pasted text",
				pasteSnapshot: { pastes: [[1, "long pasted text"]], pasteCounter: 1 },
				images: [[1, IMAGE]],
			},
			state,
			cwd: "/work/repo",
			sessionFile: "/sessions/s-1.jsonl",
		});

		const files = readdirSync(dir);
		expect(files).toEqual(["s-1.json"]);
		expect(statSync(join(dir, "s-1.json")).mode & 0o777).toBe(0o600);
		expect(statSync(dir).mode & 0o777).toBe(0o700);

		// A crash, a closed terminal or an update restart: a new process opens the same session.
		const after = new ClientPromptStashStore(new PromptDraftFiles(dir)).forSession("s-1");
		expect(after.stash).toMatchObject({
			text: "half-written prompt [image #1] [paste #1 +12 lines]",
			pasteSnapshot: { pastes: [[1, "long pasted text"]], pasteCounter: 1 },
			images: [[1, IMAGE]],
			restoreOnOpen: true,
		});
		expect(after.queuedStashes).toEqual([{ text: "stashed earlier" }]);
	});

	it("removes the saved draft once nothing is left unsent", () => {
		const dir = draftsDir();
		const store = new ClientPromptStashStore(new PromptDraftFiles(dir));
		store.saveDraft("s-2", { editor: { text: "typing" }, state: {} });
		expect(readdirSync(dir)).toEqual(["s-2.json"]);

		store.saveDraft("s-2", { editor: { text: "   " }, state: {} });
		expect(readdirSync(dir)).toEqual([]);
		expect(new ClientPromptStashStore(new PromptDraftFiles(dir)).forSession("s-2")).toEqual({});
	});

	it("gives an unsent draft from a chat that never sent a prompt to the next new chat in that folder", () => {
		const dir = draftsDir();
		const files = new PromptDraftFiles(dir);
		files.save("never-used", {
			editor: { text: "draft in a chat that was closed" },
			state: {},
			cwd: "/work/repo",
			sessionFile: join(dir, "missing.jsonl"),
		});
		files.save("other-folder", { editor: { text: "elsewhere" }, state: {}, cwd: "/work/other" });

		const store = new ClientPromptStashStore(files);
		expect(store.adoptOrphanDraft("fresh", "/work/repo")?.stash).toMatchObject({
			text: "draft in a chat that was closed",
			restoreOnOpen: true,
		});
		expect(readdirSync(dir).sort()).toEqual(["fresh.json", "other-folder.json"]);
		expect(store.adoptOrphanDraft("in-other", "/work/other")?.stash?.text).toBe("elsewhere");
		expect(store.adoptOrphanDraft("empty-folder", "/work/none")).toBeUndefined();
	});

	it("does not take a draft another running Relay is still editing", () => {
		const dir = draftsDir();
		const files = new PromptDraftFiles(dir);
		files.save("other-terminal", { editor: { text: "typed in another terminal" }, state: {}, cwd: "/work/repo" });
		const path = join(dir, "other-terminal.json");
		const live = { ...JSON.parse(readFileSync(path, "utf8")), pid: process.ppid };
		writeFileSync(path, JSON.stringify(live));

		expect(new ClientPromptStashStore(files).adoptOrphanDraft("fresh", "/work/repo")).toBeUndefined();
		expect(readdirSync(dir)).toEqual(["other-terminal.json"]);
	});

	it("leaves a draft whose session exists for that session to restore", () => {
		const dir = draftsDir();
		const sessionFile = join(dirs[0]!, "s-3.jsonl");
		writeFileSync(sessionFile, "{}\n");
		const files = new PromptDraftFiles(dir);
		files.save("s-3", { editor: { text: "reply to the agent" }, state: {}, cwd: "/work/repo", sessionFile });

		expect(new ClientPromptStashStore(files).adoptOrphanDraft("fresh", "/work/repo")).toBeUndefined();
		expect(JSON.parse(readFileSync(join(dir, "s-3.json"), "utf8")).editor.text).toBe("reply to the agent");
	});

	it("keeps drafts in memory only without a drafts directory", () => {
		const store = new ClientPromptStashStore();
		expect(store.persistsDrafts).toBe(false);
		store.saveDraft("s-4", { editor: { text: "x" }, state: {} });
		expect(store.forSession("s-4")).toEqual({});
	});
});
