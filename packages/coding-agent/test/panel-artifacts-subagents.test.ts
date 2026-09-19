/**
 * DASH-12: a run's artifacts by digest and an attempt's subagent tree (DASHBOARD §4 Runs, §8, §10, §12.2).
 *
 * - Artifacts: a file a check kept opens by its digest only when the run's log names it, at the supervisor's own path
 *   inside the run's folder, as a plain file whose bytes still match; `..`, an absolute path, a link, a folder linked
 *   out, a changed file, an oversized one and a digest the log does not name are refused. A text answers as text/plain
 *   (HTML too), cut to fit and saying so; anything else only as a download; every route needs the cookie.
 * - Subagents: the tree is read from the nested session folders three levels deep, each agent with its own model,
 *   turns, tokens, cost and how it ended; a child's folder or session file linked out of its parent's is listed,
 *   refused and never opened; each child's session opens through the same route.
 * - The page, the committed bundle in the headless harness: a check's line opens its file under it and closes it by
 *   keyboard, a JUnit file shows its tests, a binary one only a download, and the Session view draws the tree and opens
 *   a child's own session.
 */

import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENV_LEGACY_SESSION_DIR, ENV_SESSION_DIR } from "../src/config.js";
import type {
	PanelArtifactView,
	PanelSessionEvents,
	PanelSessionText,
	PanelSubagentNode,
	PanelSubagentTree,
} from "../src/panel/api-types.js";
import { ARTIFACT_TEXT_BYTES, artifactRefOf } from "../src/panel/artifact-refs.js";
import { bytes } from "../src/panel/format.js";
import { openContained } from "../src/panel/session-log.js";
import { describeEvent } from "../src/panel/timeline.js";
import {
	ARTIFACT_QUEUE,
	ARTIFACT_RUNS,
	type ArtifactScene,
	HTML_CONSOLE,
	JUNIT,
	LONG_CONSOLE,
	PNG,
	SVG_SHOT,
	writeArtifactScene,
} from "./panel-artifact-fixtures.js";
import { openPanel, press, type StubElement } from "./panel-headless.js";
import { get, getJson, startPanel, type TestPanel } from "./panel-test-server.js";

let root: string;
let scene: ArtifactScene;
let server: TestPanel;
const previousEnv: Record<string, string | undefined> = {};
const RUN = `/api/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}`;
const SESSION = `${RUN}/sessions/t0001/1`;
const api = <T>(path: string) => getJson<T>(server.port, server.cookie, path);
const fetchPath = (path: string, cookie = server.cookie) => get(server.port, cookie, path);

beforeAll(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-panel-dash12-")));
	for (const name of [ENV_SESSION_DIR, ENV_LEGACY_SESSION_DIR]) {
		previousEnv[name] = process.env[name];
		delete process.env[name];
	}
	scene = await writeArtifactScene(root);
	server = await startPanel(root, scene.home);
}, 60_000);

afterAll(async () => {
	await server?.panel.close();
	for (const [name, value] of Object.entries(previousEnv)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

// ARTIFACTS BY DIGEST

describe("a run's artifacts by digest", () => {
	const at = (digest: string, rest = "") => `${RUN}/artifacts/${digest}${rest}`;

	it("opens a JUnit file the log names as its tests, its text and its download", async () => {
		const view = await api<PanelArtifactView>(at(scene.digests.junit, "/view"));
		expect(view).toMatchObject({
			digest: scene.digests.junit,
			kind: "junit",
			name: `junit-${scene.digests.junit.slice(0, 12)}.xml`,
			command: "npm test",
			attempt: 1,
			bytes: Buffer.byteLength(JUNIT),
			binary: false,
			truncated: false,
			lines: JUNIT.split("\n").length - 1,
			text: JUNIT,
			totals: { tests: 3, failed: 1, skipped: 1 },
		});
		// The supervisor's own reading of the file: its suites, names, results, times and first message.
		expect(view.tests).toEqual([
			{ suite: "test/health.test.ts", name: "answers 200", status: "pass", durationMs: 12 },
			{
				suite: "test/health.test.ts",
				name: "answers JSON",
				status: "fail",
				durationMs: 1500,
				message: "expected JSON, got HTML",
			},
			{ suite: "test/health.test.ts", name: "later", status: "skipped", durationMs: 0 },
		]);
		const raw = await fetchPath(at(scene.digests.junit));
		expect(raw.status).toBe(200);
		expect(raw.headers["content-type"]).toBe("text/plain; charset=utf-8");
		expect(raw.headers["x-relay-truncated"]).toBe("false");
		expect(raw.text).toBe(JUNIT);
		const download = await fetchPath(at(scene.digests.junit, "?download=1"));
		expect(download.headers["content-type"]).toBe("application/octet-stream");
		expect(download.headers["content-disposition"]).toBe(`attachment; filename="${view.name}"`);
		expect(download.text).toBe(JUNIT);
		// Nothing names where the file is on this machine.
		expect(JSON.stringify([view, raw.headers, download.headers])).not.toContain(root);
	});

	it("offers a file that is not text only as a download, and never shows its bytes", async () => {
		for (const [digest, kind] of [
			[scene.digests.png, "screenshot"],
			[scene.digests.trace, "trace"],
		] as const) {
			const view = await api<PanelArtifactView>(at(digest, "/view"));
			expect(view).toMatchObject({ kind, binary: true, truncated: false });
			expect(view.text).toBeUndefined();
			const raw = await fetchPath(at(digest));
			expect(raw.headers["content-type"]).toBe("application/octet-stream");
			expect(raw.headers["content-disposition"]).toMatch(/^attachment; filename="[a-z]+-[0-9a-f]{12}\.(png|zip)"$/u);
		}
		const png = await fetchPath(at(scene.digests.png));
		expect(Buffer.from(png.text, "latin1").length).toBeGreaterThan(0);
		expect(Number(png.headers["x-relay-bytes"])).toBe(PNG.length);
	});

	it("never serves HTML or SVG to be drawn: HTML as text, SVG as a download, every answer sandboxed", async () => {
		const html = await fetchPath(at(scene.digests.html));
		expect(html.status).toBe(200);
		expect(html.headers["content-type"]).toBe("text/plain; charset=utf-8");
		expect(html.headers["x-content-type-options"]).toBe("nosniff");
		expect(html.headers["content-security-policy"]).toBe("default-src 'none'; sandbox");
		expect(html.text).toBe(HTML_CONSOLE);
		const view = await api<PanelArtifactView>(at(scene.digests.html, "/view"));
		expect(view).toMatchObject({ kind: "console", binary: false, text: HTML_CONSOLE });
		const svg = await fetchPath(at(scene.digests.svg));
		expect(svg.headers["content-type"]).toBe("application/octet-stream");
		expect(svg.headers["content-disposition"]).toMatch(/^attachment; /u);
		expect(svg.text).toBe(SVG_SHOT);
		for (const digest of Object.values(scene.digests).slice(0, 6)) {
			for (const path of [at(digest), at(digest, "?download=1")]) {
				const reply = await fetchPath(path);
				expect(String(reply.headers["content-type"]), path).not.toMatch(/html|svg|xml/u);
				expect(reply.headers["content-security-policy"], path).toBe("default-src 'none'; sandbox");
			}
		}
	});

	it("cuts a text over 256 KB, says so, and counts every line of it", async () => {
		const view = await api<PanelArtifactView>(at(scene.digests.long, "/view"));
		expect(view).toMatchObject({ truncated: true, bytes: LONG_CONSOLE.length, lines: 12_000 });
		expect(view.text?.length).toBe(ARTIFACT_TEXT_BYTES);
		expect(LONG_CONSOLE.startsWith(view.text ?? "x")).toBe(true);
		const raw = await fetchPath(at(scene.digests.long));
		expect(raw.headers["x-relay-truncated"]).toBe("true");
		expect(raw.text.length).toBe(ARTIFACT_TEXT_BYTES);
		// The download is the whole file.
		expect((await fetchPath(at(scene.digests.long, "?download=1"))).text).toBe(LONG_CONSOLE);
	});

	it("refuses a file over the 50 MB a check keeps, without reading it", async () => {
		const reply = await fetchPath(at(scene.digests.huge, "/view"));
		expect(reply.status).toBe(413);
		expect(reply.text).toContain("in the run's folder");
		expect((await fetchPath(at(scene.digests.huge))).status).toBe(413);
	});

	it("answers only a digest the run's log names, and only one written as a SHA-256", async () => {
		// A file with its own digest in the artifacts folder, but no record names it.
		const unnamed = await fetchPath(at(scene.digests.unnamed));
		expect(unnamed.status).toBe(404);
		expect(unnamed.text).toContain("names no artifact with that digest");
		expect(unnamed.text).not.toContain("SECRET");
		const none = await fetchPath(at("0".repeat(64), "/view"));
		expect([none.status, none.text.includes("names no artifact with that digest")]).toEqual([404, true]);
		// Another run's log does not name this run's files.
		expect(
			(
				await fetchPath(
					`/api/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.linked}/artifacts/${scene.digests.junit}/view`,
				)
			).status,
		).toBe(404);
		for (const bad of [
			scene.digests.junit.toUpperCase(),
			scene.digests.junit.slice(0, 12),
			`${scene.digests.junit}0`,
			"%2e%2e%2fevents.jsonl",
			`${scene.digests.junit.slice(0, 63)}g`,
		]) {
			const reply = await fetchPath(at(bad, "/view"));
			expect(reply.status, bad).toBe(400);
			expect(reply.text, bad).toContain("64 hex digits");
		}
		// A `..` in the address is resolved before any route sees it, and reaches none.
		expect((await fetchPath(at("..", "/view"))).status).toBe(404);
		expect((await fetchPath(at(scene.digests.junit, "/other"))).status).toBe(404);
		expect((await fetchPath(`${RUN}/artifacts`)).status).toBe(404);
		expect((await fetchPath(`/api/queues/${ARTIFACT_QUEUE}/runs/nope/artifacts/${scene.digests.junit}`)).status).toBe(
			404,
		);
	});

	it("refuses a record's `..`, an absolute path, a link, a folder linked out, and another digest's file", async () => {
		for (const [what, digest, why] of [
			["a path with ..", scene.digests.dotdot, "names a path outside the run's folder"],
			["an absolute path outside the run", scene.digests.absolute, "names a path outside the run's folder"],
			["a link to a file outside", scene.digests.link, "is a link or not a plain file"],
			["another digest's file", scene.digests.otherPath, "does not name that digest's file"],
		] as const) {
			for (const path of [at(digest, "/view"), at(digest), at(digest, "?download=1")]) {
				const reply = await fetchPath(path);
				expect(reply.status, `${what} ${path}`).toBe(403);
				expect(reply.text, what).toContain(why);
				expect(reply.text, what).not.toContain("SECRET");
				expect(reply.text, what).not.toContain(root);
			}
		}
		// The whole artifacts folder of the other run is a link out: its file is plain and its bytes match, so only the
		// real path's containment in the run's folder refuses it.
		const linked = `/api/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.linked}/artifacts/${scene.digests.linkedFolder}`;
		for (const path of [`${linked}/view`, linked, `${linked}?download=1`]) {
			const reply = await fetchPath(path);
			expect(reply.status, path).toBe(403);
			expect(reply.text).toContain("outside the run's folder");
			expect(reply.text).not.toContain("SECRET");
		}
		// A run whose whole folder is a link out of its queue's: its log reads, and its file is inside it, but the run is
		// not the queue's own.
		const away = `/api/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.outside}/artifacts/${scene.digests.linkedFolder}`;
		const reply = await fetchPath(`${away}/view`);
		expect(reply.status).toBe(403);
		expect(reply.text).toContain("outside its queue's");
	});

	it("opens a contained file only by the real path it was checked at, never through a folder linked on the way", async () => {
		const folder = join(root, "contained");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "a.jsonl"), "{}\n");
		symlinkSync(folder, join(root, "via"));
		const handle = await openContained(join(folder, "a.jsonl"), "artifact");
		await handle.close();
		// The last name is a plain file, which O_NOFOLLOW alone would open: the folder on the way is a link.
		await expect(openContained(join(root, "via", "a.jsonl"), "artifact")).rejects.toMatchObject({ status: 403 });
	});

	it("refuses a file whose bytes no longer match its digest, and one that is gone", async () => {
		const reply = await fetchPath(at(scene.digests.changed, "/view"));
		expect(reply.status).toBe(409);
		expect(reply.text).toContain("no longer match its digest");
		expect(reply.text).not.toContain("SECRET");
		expect((await fetchPath(at(scene.digests.changed))).status).toBe(409);
		// Changed after the panel first showed it.
		const file = join(scene.runDir, "artifacts", `${scene.digests.junit}.xml`);
		writeFileSync(file, JUNIT.replace("answers 200", "answers 500"));
		try {
			expect((await fetchPath(at(scene.digests.junit, "/view"))).status).toBe(409);
		} finally {
			writeFileSync(file, JUNIT);
		}
		expect((await fetchPath(at(scene.digests.junit, "/view"))).status).toBe(200);
		// Gone since: the log still names it, and the panel says it is not on this machine.
		renameSync(file, `${file}.away`);
		try {
			const gone = await fetchPath(at(scene.digests.junit, "/view"));
			expect([gone.status, gone.text.includes("no longer on this machine")]).toEqual([404, true]);
		} finally {
			renameSync(`${file}.away`, file);
		}
	});

	it("asks for the panel's sign-in on every artifact route", async () => {
		for (const path of [
			at(scene.digests.junit),
			at(scene.digests.junit, "/view"),
			at(scene.digests.png, "?download=1"),
		]) {
			for (const cookie of ["", "relay_panel=forged"]) {
				const reply = await fetchPath(path, cookie);
				expect(reply.status, `${path} ${cookie}`).toBe(401);
				expect(reply.text).not.toContain("health");
			}
			expect((await fetchPath(path)).status, path).toBe(200);
		}
	});

	it("names a file on a check's line, the run's own or the one in a session, and on no other line", () => {
		const record = {
			ts: "",
			type: "check.tests",
			digest: scene.digests.junit,
			artifact: `artifacts/${scene.digests.junit}.xml`,
		};
		expect(artifactRefOf(record)).toMatchObject({ kind: "junit", label: "Show the test results" });
		expect(artifactRefOf({ ts: "", type: "session.check", queue: record })).toMatchObject({ kind: "junit" });
		expect(
			artifactRefOf({ ts: "", type: "check.artifact", kind: "constructor", digest: scene.digests.png }),
		).toMatchObject({ kind: "file", label: "Show the file" });
		for (const event of [
			{ ts: "", type: "check.tests", digest: "abc" },
			{ ts: "", type: "check.tests", digest: scene.digests.junit.toUpperCase() },
			{ ts: "", type: "attempt.finished", digest: scene.digests.junit },
			{ ts: "", type: "session.observation", digest: scene.digests.junit },
			{ ts: "", type: "session.check", queue: { type: "session.check", digest: scene.digests.junit } },
		]) {
			expect(artifactRefOf(event), JSON.stringify(event)).toBeUndefined();
		}
	});
});

// THE SUBAGENT TREE

function node(tree: PanelSubagentTree, path: string): PanelSubagentNode | undefined {
	const walk = (each: PanelSubagentNode): PanelSubagentNode | undefined =>
		each.path === path ? each : each.children.map(walk).find(Boolean);
	return walk(tree.root);
}

describe("an attempt's subagent tree", () => {
	const tokens = (times: number) => ({
		input: 1200 * times,
		output: 300 * times,
		cacheRead: 8000 * times,
		cacheWrite: 500 * times,
	});

	it("reads the nested session folders three levels deep, each agent with its own model, turns, tokens, cost and end", async () => {
		const tree = await api<PanelSubagentTree>(`${SESSION}/tree`);
		const shape = (each: PanelSubagentNode): unknown => [each.path, each.readable, each.children.map(shape)];
		expect(shape(tree.root)).toEqual([
			"",
			true,
			[
				["sub-aaaaaaaa", true, [["sub-aaaaaaaa/sub-bbbbbbbb", true, []]]],
				["sub-cccccccc", true, []],
				["sub-dddddddd", false, []],
				["sub-eeeeeeee", false, []],
			],
		]);
		expect(tree).toMatchObject({ shown: 6, truncated: false });
		// The root's own use: its two replies, less what its children used.
		expect(tree.root).toMatchObject({
			name: "This attempt's session",
			model: "p/worker-1",
			turns: 2,
			tokens: tokens(2),
			outcome: "unfinished",
		});
		expect(tree.root.costUsd).toBeCloseTo(0.008, 10);
		expect(node(tree, "sub-aaaaaaaa")).toMatchObject({
			id: "sub-aaaaaaaa",
			name: "api-reviewer",
			model: "p/child-model",
			turns: 2,
			tokens: tokens(2),
			outcome: "done",
		});
		expect(node(tree, "sub-aaaaaaaa")?.costUsd).toBeCloseTo(0.008, 10);
		expect(node(tree, "sub-aaaaaaaa/sub-bbbbbbbb")).toMatchObject({
			name: "fixture-checker",
			model: "p/grand-model",
			turns: 1,
			tokens: tokens(1),
			outcome: "done",
		});
		// The parent's own session names the child that failed, and why.
		expect(node(tree, "sub-cccccccc")).toMatchObject({
			name: "doc-writer",
			outcome: "failed",
			notice: "failed: Overloaded",
		});
		// Only names and numbers: not a child's prompt, and not where anything is.
		const text = JSON.stringify(tree);
		expect(text).not.toContain("SECRET");
		expect(text).not.toContain(root);
		expect(text).not.toContain(".jsonl");
	});

	it("lists a child whose folder or session file is linked out of its parent's, refused, and never opens it", async () => {
		const tree = await api<PanelSubagentTree>(`${SESSION}/tree`);
		expect(node(tree, "sub-dddddddd")).toMatchObject({ readable: false, turns: 0, outcome: "none" });
		expect(node(tree, "sub-dddddddd")?.note).toMatch(/link or not a folder/u);
		expect(node(tree, "sub-eeeeeeee")?.note).toMatch(/link or not a plain file/u);
		for (const agent of ["sub-dddddddd", "sub-eeeeeeee"]) {
			for (const path of [`${SESSION}/events?agent=${agent}`, `${SESSION}/record?agent=${agent}&at=0&part=0`]) {
				const reply = await fetchPath(path);
				expect(reply.status, path).toBe(403);
				expect(reply.text).not.toContain("SECRET");
			}
		}
	});

	it("opens each child's session through the same route, and refuses a path that is not one of its folders", async () => {
		const child = await api<PanelSessionEvents>(`${SESSION}/events?agent=sub-aaaaaaaa`);
		const words = child.records.map((record) => describeEvent(record.event));
		expect(words[0]).toBe("Session started in /work/art, a subagent's own session");
		expect(words).toContain("Named “api-reviewer”");
		expect(words).toContain("Turn 2 · child-model · 10k tokens · <$0.01");
		expect(words.some((line) => line.startsWith("A subagent's model call"))).toBe(true);
		const grand = await api<PanelSessionEvents>(
			`${SESSION}/events?agent=${encodeURIComponent("sub-aaaaaaaa/sub-bbbbbbbb")}`,
		);
		expect(grand.records.map((record) => describeEvent(record.event))).toContain(
			"Turn 1 · grand-model · 10k tokens · <$0.01",
		);
		const at = child.records.find(
			(record) => record.event.type === "session.context" && record.event.what === "prompt",
		)?.event.at;
		const prompt = await api<PanelSessionText>(`${SESSION}/record?agent=sub-aaaaaaaa&at=${at}&part=0`);
		expect(prompt.text).toContain("SECRET-CHILD-PROMPT");
		for (const [agent, status] of [
			["../sub-aaaaaaaa", 400],
			["sub-aaaaaaaa/..", 400],
			["sub-zzzzzzzz", 400],
			["/tmp/x", 400],
			["sub-aaaaaaaa//sub-bbbbbbbb", 400],
			[Array.from({ length: 9 }, () => "sub-aaaaaaaa").join("/"), 400],
			["sub-99999999", 404],
			["sub-ffffffff", 403],
			["sub-cccccccc/sub-bbbbbbbb", 404],
		] as const) {
			expect((await fetchPath(`${SESSION}/events?agent=${encodeURIComponent(agent)}`)).status, agent).toBe(status);
		}
		// Every route needs the sign-in.
		expect((await fetchPath(`${SESSION}/tree`, "")).status).toBe(401);
		expect((await fetchPath(`${SESSION}/events?agent=sub-aaaaaaaa`, "")).status).toBe(401);
	});

	it("refuses a subagents folder reached through a link, and lists no child of it", async () => {
		const other = `/api/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}/sessions/t0001/1/tree?file=0`;
		expect((await api<PanelSubagentTree>(other)).root.children.length).toBeGreaterThan(0);
		// The same folder, reached through a link: the tree says why and lists no child.
		const folder = join(scene.dir, "session-artifacts", "root-1");
		const moved = join(root, "elsewhere", "moved-artifacts");
		renameSync(folder, moved);
		symlinkSync(moved, folder);
		try {
			const tree = await api<PanelSubagentTree>(other);
			expect(tree.root.children).toEqual([]);
			expect(tree.root.note).toMatch(/link or not a folder/u);
			expect((await fetchPath(`${SESSION}/events?agent=sub-aaaaaaaa`)).status).toBe(403);
		} finally {
			unlinkSync(folder);
			renameSync(moved, folder);
		}
		expect((await api<PanelSubagentTree>(other)).root.children.length).toBe(4);
	});
});

// THE PAGE

describe("the artifact viewer and the subagent tree in the page", () => {
	const button = (view: StubElement, text: string | RegExp) =>
		view.findAll(
			(element) =>
				element.tagName === "BUTTON" &&
				(typeof text === "string" ? element.textContent === text : text.test(element.textContent)),
		);

	it("opens a check's file under its line on the run page by Enter, puts the keyboard on it, and closes it by Space", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			const [open] = button(page.view, "Show the test results");
			if (!open) throw new Error(`No Show the test results. The page shows: ${page.view.textContent.slice(0, 400)}`);
			expect(open.getAttribute("aria-expanded")).toBe("false");
			press(open, "Enter");
			await page.idle();
			expect(
				page.requests.filter((request) => request.endsWith(`artifacts/${scene.digests.junit}/view`)),
			).toHaveLength(1);
			expect(open.getAttribute("aria-expanded")).toBe("true");
			expect(open.textContent).toBe("Hide the test results");
			const viewer = page.document.activeElement as StubElement;
			expect(viewer.className).toBe("artifact stack");
			expect(viewer.getAttribute("role")).toBe("region");
			const box = page.view.findAll((element) => element.id === open.getAttribute("aria-controls"))[0];
			expect(box?.hidden).toBe(false);
			// The tests, failing first, then the rest in the file's order, and the totals.
			const rows = viewer.findAll((element) => element.tagName === "TR").slice(1);
			expect(rows.map((row) => row.textContent)).toEqual([
				"failedtest/health.test.ts › answers JSON2sexpected JSON, got HTML",
				"passedtest/health.test.ts › answers 20012 ms",
				"skippedtest/health.test.ts › later0 ms",
			]);
			expect(viewer.textContent).toContain("3 tests: 1 passed, 1 failed, 1 skipped");
			expect(viewer.textContent).toContain(
				`JUnit test results · ${bytes(Buffer.byteLength(JUNIT))} · 8 lines · attempt 1 · npm test`,
			);
			const download = viewer.findAll((element) => element.tagName === "A")[0];
			expect(download?.getAttribute("href")).toBe(`${RUN}/artifacts/${scene.digests.junit}?download=1`);
			expect(download?.getAttribute("download")).toBe(`junit-${scene.digests.junit.slice(0, 12)}.xml`);
			// Copy puts the file's text on the clipboard.
			const [copy] = button(viewer, "Copy");
			if (!copy) throw new Error("No Copy.");
			press(copy, "Enter");
			await page.idle();
			expect(page.clipboard).toEqual([JUNIT]);
			// Space on the same button closes it, and nothing more is asked.
			press(open, " ");
			await page.idle();
			expect(open.getAttribute("aria-expanded")).toBe("false");
			expect(box?.hidden).toBe(true);
			expect(page.requests.filter((request) => request.includes("/artifacts/"))).toHaveLength(1);
		} finally {
			page.close();
		}
	});

	it("shows a text as text, HTML included, and a binary file only as a download", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await page.idle();
			const consoles = button(page.view, "Show the console output");
			const shots = button(page.view, "Show the screenshot");
			expect(consoles.length).toBeGreaterThanOrEqual(2);
			expect(shots.length).toBeGreaterThanOrEqual(2);
			// The HTML console: its words, as text in a terminal block.
			const [html] = consoles;
			if (!html) throw new Error("No console line.");
			press(html, "Enter");
			await page.idle();
			const text = (page.document.activeElement as StubElement).findAll(
				(element) => element.className === "term log",
			)[0];
			expect(text?.textContent).toBe(HTML_CONSOLE);
			expect(text?.html).toBe("");
			// The screenshot: a download, and no text box.
			const [png] = shots;
			if (!png) throw new Error("No screenshot line.");
			press(png, "Enter");
			await page.idle();
			const shown = page.document.activeElement as StubElement;
			expect(shown.textContent).toContain("The panel does not open it in the page");
			expect(shown.findAll((element) => element.className === "term log")).toEqual([]);
			expect(shown.findAll((element) => element.tagName === "IMG")).toEqual([]);
			expect(shown.findAll((element) => element.tagName === "A")[0]?.getAttribute("href")).toMatch(/\?download=1$/u);
			// The long console says it is cut.
			const long = consoles[1];
			if (!long) throw new Error("No long console line.");
			press(long, "Enter");
			await page.idle();
			expect((page.document.activeElement as StubElement).textContent).toContain(
				`The first 256 KB of ${bytes(LONG_CONSOLE.length)}; Download has all of it.`,
			);
		} finally {
			page.close();
		}
	});

	it("draws the Session view's subagent tree, opens a check's file inline, and opens a child's own session", async () => {
		const page = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: `#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}/sessions/t0001/1`,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		let childHref = "";
		try {
			await page.idle();
			const tree = page.view.findAll((element) => element.className === "card subagents stack")[0];
			if (!tree) throw new Error(`No subagent tree. The page shows: ${page.view.textContent.slice(0, 400)}`);
			expect(tree.getAttribute("aria-label")).toBe("Subagents");
			const links = tree.findAll((element) => element.tagName === "A");
			expect(links.map((link) => link.textContent)).toEqual([
				"This attempt's session",
				"api-reviewer",
				"fixture-checker",
				"doc-writer",
			]);
			expect(links[0]?.getAttribute("aria-current")).toBe("page");
			childHref = links[1]?.getAttribute("href") ?? "";
			expect(childHref).toBe(
				`#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}/sessions/t0001/1?file=0&agent=sub-aaaaaaaa`,
			);
			expect(links[2]?.getAttribute("href")).toContain(`agent=${encodeURIComponent("sub-aaaaaaaa/sub-bbbbbbbb")}`);
			expect(tree.textContent).toContain("sub-aaaaaaaa · child-model · 2 turns · 20k tokens · <$0.01 · ended");
			expect(tree.textContent).toContain("its parent says it failed: Overloaded");
			expect(tree.textContent).toContain("That subagent's folder is a link or not a folder");
			// The check the supervisor wrote into the session opens the run's file, as on the run page.
			const [open] = button(page.view, "Show the test results");
			if (!open) throw new Error("No Show the test results in the session.");
			press(open, "Enter");
			await page.idle();
			expect((page.document.activeElement as StubElement).textContent).toContain("3 tests: 1 passed, 1 failed");
		} finally {
			page.close();
		}
		const child = await openPanel({
			port: server.port,
			cookie: server.cookie,
			hash: childHref,
			ready: (view) => view.findAll((element) => element.className === "timeline").length === 1,
		});
		try {
			await child.idle();
			expect(child.view.findAll((element) => element.tagName === "H1")[0]?.textContent).toBe("api-reviewer");
			expect(child.view.textContent).toContain("Started by attempt 1 of Add a health route");
			const lines = child.view.findAll(
				(element) => element.tagName === "LI" && element.className.startsWith("event"),
			);
			expect(lines.some((line) => line.textContent.includes("Turn 2 · child-model"))).toBe(true);
			// Its lines, and never the parent's.
			expect(lines.some((line) => line.textContent.includes("Starting two subagents"))).toBe(false);
			expect(child.requests.some((request) => request.includes("/events?file=0&agent=sub-aaaaaaaa"))).toBe(true);
			const current = child.view.findAll((element) => element.getAttribute("aria-current") === "page");
			expect(current.map((element) => element.textContent)).toEqual(["api-reviewer"]);
			const up = child.view.findAll(
				(element) => element.tagName === "A" && element.textContent === "The attempt's session",
			);
			expect(up[0]?.getAttribute("href")).toBe(
				`#/queues/${ARTIFACT_QUEUE}/runs/${ARTIFACT_RUNS.run}/sessions/t0001/1?file=0`,
			);
		} finally {
			child.close();
		}
	});
});
