/**
 * DASH-12: a run whose checks kept files, and an attempt whose session started subagents, made in the test rather than
 * committed.
 *
 * - The run's files are kept as the supervisor keeps them (`storeCheckFiles`): `runs/<id>/artifacts/<sha256><ext>`,
 *   named in the run's log by `check.tests` and `check.artifact` with their digest. Beside the good ones is one of every
 *   kind the panel must refuse, each of which exists, so only the check stands between it and the page.
 * - The attempt's session keeps its subagents where the harness does (`_createChildRlmSessionDir`):
 *   `<queue>/session-artifacts/<session id>/sub-<8 hex>/<child id>.jsonl`, and a child's own below its folder. Three
 *   levels deep: the attempt's session, two children, and a grandchild under the first. Beside them, a child whose folder
 *   is a link out and one whose session file is.
 * Nothing is random and no clock is read.
 */

import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { QueueStore } from "@relay/supervisor";
import type { PanelEvent } from "../src/panel/api-types.js";
import { SESSION_START, SessionWriter, writeRunEvents } from "./panel-session-fixtures.js";

export const ARTIFACT_QUEUE = "local/art-5678abcd";
export const ARTIFACT_RUNS = {
	run: "20260919T100000Z-0001",
	linked: "20260919T100000Z-0002",
	outside: "20260919T100000Z-0003",
};

/** The JUnit a gate wrote: one test passes, one fails, one is skipped. */
export const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="health">
    <testcase classname="test/health.test.ts" name="answers 200" time="0.012"/>
    <testcase classname="test/health.test.ts" name="answers JSON" time="1.5"><failure message="expected JSON, got HTML">at health.test.ts:9</failure></testcase>
    <testcase classname="test/health.test.ts" name="later" time="0"><skipped/></testcase>
  </testsuite>
</testsuites>
`;
/** Console output that is HTML: the panel must show it as text, never draw it. */
export const HTML_CONSOLE = `<!doctype html><html><body><script>document.title = "PWNED"</script><img src=x onerror="alert(1)"></body></html>\n`;
/** An SVG screenshot with a script in it: only ever a download. */
export const SVG_SHOT = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>`;
/** The first bytes of a PNG, and a NUL. */
export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
/** A console log over the 256 KB the viewer shows: 12,000 lines of 28 bytes. */
export const LONG_CONSOLE = Array.from(
	{ length: 12_000 },
	(_, n) => `console line ${String(n).padStart(14, "0")}\n`,
).join("");

export function sha256(content: string | Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

export interface ArtifactScene {
	home: string;
	dir: string;
	runDir: string;
	/** The attempt's session, and its subagents' session files by folder path. */
	session: string;
	subagents: Record<"a" | "b" | "c", string>;
	/** Each artifact's digest, good and refused. */
	digests: Record<
		| "junit"
		| "png"
		| "html"
		| "svg"
		| "trace"
		| "long"
		| "dotdot"
		| "absolute"
		| "link"
		| "linkedFolder"
		| "changed"
		| "huge"
		| "unnamed"
		| "otherPath",
		string
	>;
}

/** Writes a file and its folder. */
function put(file: string, content: string | Buffer): string {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

/** A reply of `model` with the fixtures' use (10,000 tokens, $0.004), ending with `stop`. */
function reply(writer: SessionWriter, model: string, text: string, stop = "stop"): string {
	writer.message({
		role: "assistant",
		content: [{ type: "text", text }],
		provider: "p",
		model,
		usage: {
			input: 1200,
			output: 300,
			cacheRead: 8000,
			cacheWrite: 500,
			totalTokens: 10_000,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.0005, cacheWrite: 0.0005, total: 0.004 },
		},
		stopReason: stop,
	});
	return String(writer.entries.at(-1)?.id);
}

/** What `times` replies of the fixtures' use add up to. */
function use(times: number): Record<string, unknown> {
	return {
		input: 1200 * times,
		output: 300 * times,
		cacheRead: 8000 * times,
		cacheWrite: 500 * times,
		totalTokens: 10_000 * times,
		cost: { total: 0.004 * times },
	};
}

/** A subagent's session as the harness starts one: its header, its name, and its task from its parent. */
function child(id: string, depth: number, name: string, task: string, parent: string): SessionWriter {
	return new SessionWriter("/work/art", { id, rlmDepth: depth, parentSession: parent })
		.entry("session_info", { name })
		.entry("custom_message", {
			customType: "agent_message",
			content: `[task from parent]\n\n${task}`,
			display: true,
			details: { id: `spawn:${name}`, message: task, fromRelationship: "parent" },
		});
}

export async function writeArtifactScene(root: string): Promise<ArtifactScene> {
	const home = join(root, "agent", "supervisor");
	const dir = join(home, ARTIFACT_QUEUE);
	const store = await QueueStore.init(dir, {
		repo: { owner: "local", name: "art-5678abcd", path: join(root, "art") },
		baseBranch: "main",
	});
	await store.addTask({ title: "Add a health route", brief: "Add a health route." });

	// THE RUN'S FILES
	const runDir = join(dir, "runs", ARTIFACT_RUNS.run);
	const outside = join(root, "elsewhere");
	const keep = (content: string | Buffer, extension: string) => {
		const digest = sha256(content);
		put(join(runDir, "artifacts", `${digest}${extension}`), content);
		return digest;
	};
	const junit = keep(JUNIT, ".xml");
	const png = keep(PNG, ".png");
	const html = keep(HTML_CONSOLE, ".html");
	const svg = keep(SVG_SHOT, ".svg");
	const trace = keep(
		Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(" a zipped trace"), Buffer.from([0])]),
		".zip",
	);
	const long = keep(LONG_CONSOLE, ".log");
	// Named by the log, each at a path the panel must refuse.
	const secret = put(join(outside, "secret.txt"), "SECRET-OUTSIDE\n");
	const dotdot = sha256("SECRET-OUTSIDE\n");
	const secretToo = put(join(outside, "secret-2.txt"), "SECRET-ABSOLUTE\n");
	const absolute = sha256("SECRET-ABSOLUTE\n");
	const linked = "SECRET-LINKED\n";
	const link = sha256(linked);
	put(join(outside, "linked.txt"), linked);
	symlinkSync(join(outside, "linked.txt"), join(runDir, "artifacts", `${link}.txt`));
	const changed = sha256("as the check kept it\n");
	put(join(runDir, "artifacts", `${changed}.log`), "SECRET-CHANGED since the check kept it\n");
	const huge = sha256("fifty-one megabytes");
	put(join(runDir, "artifacts", `${huge}.webm`), "");
	truncateSync(join(runDir, "artifacts", `${huge}.webm`), 51 * 1024 * 1024);
	// In the folder with its own digest, but no record names it.
	const unnamed = keep("SECRET-UNNAMED\n", ".txt");
	// A record whose path names another digest's file.
	const otherPath = sha256("another\n");

	const at = (minute: number) => new Date(SESSION_START + minute * 60_000).toISOString();
	const artifact = (minute: number, kind: string, digest: string, path: string, extra: Record<string, unknown> = {}) =>
		({
			ts: at(minute),
			type: "check.artifact",
			taskId: "t0001",
			attempt: 1,
			command: "npx playwright test",
			kind,
			path: `.relay/browser/results/${kind}`,
			digest,
			artifact: path,
			bytes: 1,
			...extra,
		}) satisfies PanelEvent;
	writeRunEvents(dir, ARTIFACT_RUNS.run, [
		{ ts: at(0), type: "run.started", model: "p/worker", base: "main" },
		{ ts: at(1), type: "attempt.started", taskId: "t0001", attempt: 1, branch: "relay/t0001", base: "main" },
		{
			ts: at(1),
			type: "attempt.session",
			taskId: "t0001",
			attempt: 1,
			sessionFile: join(dir, "sessions", "root-1.jsonl"),
		},
		{
			ts: at(5),
			type: "check.tests",
			taskId: "t0001",
			attempt: 1,
			command: "npm test",
			artifact: `artifacts/${junit}.xml`,
			digest: junit,
			tests: 3,
			failed: 1,
			skipped: 1,
		},
		artifact(5, "screenshot", png, `artifacts/${png}.png`),
		artifact(5, "console", html, `artifacts/${html}.html`),
		artifact(5, "screenshot", svg, `artifacts/${svg}.svg`),
		artifact(5, "trace", trace, `artifacts/${trace}.zip`),
		artifact(5, "console", long, `artifacts/${long}.log`),
		// Both lead to a file that is there, with the bytes the digest names.
		artifact(6, "console", dotdot, `artifacts/../${relative(runDir, secret)}`),
		artifact(6, "console", absolute, secretToo),
		artifact(6, "console", link, `artifacts/${link}.txt`),
		artifact(6, "console", changed, `artifacts/${changed}.log`),
		artifact(6, "video", huge, `artifacts/${huge}.webm`),
		artifact(6, "console", otherPath, `artifacts/${unnamed}.txt`),
		{
			ts: at(7),
			type: "attempt.finished",
			taskId: "t0001",
			attempt: 1,
			outcome: "gates_failed",
			turns: 2,
			costUsd: 0.2,
		},
		{ ts: at(8), type: "run.finished", verified: 0, parked: 1, costUsd: 0.2, stopReason: "drained" },
	]);
	// A second run, whose whole artifacts folder is a link out of it: the file is a plain file with the right bytes, and
	// only the real path's containment refuses it.
	const linkedFolder = sha256("SECRET-LINKED-FOLDER\n");
	put(join(outside, "artifacts", `${linkedFolder}.txt`), "SECRET-LINKED-FOLDER\n");
	writeRunEvents(dir, ARTIFACT_RUNS.linked, [
		{ ts: at(10), type: "run.started", model: "p/worker", base: "main" },
		artifact(11, "console", linkedFolder, `artifacts/${linkedFolder}.txt`),
	]);
	symlinkSync(join(outside, "artifacts"), join(dir, "runs", ARTIFACT_RUNS.linked, "artifacts"));
	// A third run whose whole folder is a link out of the queue's: its log and its file are there, and match.
	const away = join(outside, "run-away");
	writeRunEvents(away, ARTIFACT_RUNS.outside, [
		{ ts: at(12), type: "run.started", model: "p/worker", base: "main" },
		artifact(13, "console", linkedFolder, `artifacts/${linkedFolder}.txt`),
	]);
	put(join(away, "runs", ARTIFACT_RUNS.outside, "artifacts", `${linkedFolder}.txt`), "SECRET-LINKED-FOLDER\n");
	symlinkSync(join(away, "runs", ARTIFACT_RUNS.outside), join(dir, "runs", ARTIFACT_RUNS.outside));

	// THE ATTEMPT'S SESSION AND ITS SUBAGENTS
	const session = join(dir, "sessions", "root-1.jsonl");
	const folder = join(dir, "session-artifacts", "root-1");
	const grand = child(
		"grand-b",
		2,
		"fixture-checker",
		"Check the fixtures.",
		join(folder, "sub-aaaaaaaa", "child-a.jsonl"),
	);
	reply(grand, "grand-model", "The fixtures are fine.");
	const b = grand.write(join(folder, "sub-aaaaaaaa", "sub-bbbbbbbb", "grand-b.jsonl"));
	const first = child("child-a", 1, "api-reviewer", "Review the API for breaking changes.", session);
	reply(first, "child-model", "Looking.", "toolUse");
	const spawner = reply(first, "child-model", "Asked a checker.");
	first.entry("child_usage_attributed", { targetId: spawner, childUsage: use(1), aggregateUsage: use(2) });
	first.user("SECRET-CHILD-PROMPT is only in the child's own session");
	const a = first.write(join(folder, "sub-aaaaaaaa", "child-a.jsonl"));
	const failing = child("child-c", 1, "doc-writer", "Write the docs.", session);
	reply(failing, "child-model", "", "error");
	const c = failing.write(join(folder, "sub-cccccccc", "child-c.jsonl"));

	const parent = new SessionWriter("/work/art", { id: "root-1" })
		.queue({ type: "attempt.started", taskId: "t0001", attempt: 1, branch: "relay/t0001" })
		.user("Add a health route.");
	parent.reply({
		text: "Starting two subagents.",
		calls: [{ name: "ipython", arguments: { code: "h = await rlm('Review the API', name='api-reviewer')" } }],
	});
	const started = String(parent.entries.at(-1)?.id);
	parent.result("ipython", "{'rlm_child_id': 'sub-aaaaaaaa'}");
	parent.entry("child_usage_attributed", { targetId: started, childUsage: use(3), aggregateUsage: use(4) });
	parent.entry("custom_message", {
		customType: "rlm_child_failure",
		content: "RLM child doc-writer (sub-cccccccc) failed: Overloaded",
		display: true,
		details: { childId: "sub-cccccccc", sessionName: "doc-writer", error: "Overloaded" },
	});
	parent.turn(2);
	parent.queue({
		type: "check.tests",
		taskId: "t0001",
		attempt: 1,
		command: "npm test",
		artifact: `artifacts/${junit}.xml`,
		digest: junit,
		tests: 3,
		failed: 1,
		skipped: 1,
	});
	parent.queue({ ...artifact(5, "screenshot", png, `artifacts/${png}.png`) });
	parent.write(session);

	// Refused: a child's folder linked out of the parent's, and a child's session file linked out.
	put(join(outside, "sub", "evil.jsonl"), new SessionWriter().user("SECRET-LINKED-CHILD").text());
	symlinkSync(join(outside, "sub"), join(folder, "sub-dddddddd"));
	mkdirSync(join(folder, "sub-eeeeeeee"));
	symlinkSync(join(outside, "sub", "evil.jsonl"), join(folder, "sub-eeeeeeee", "evil.jsonl"));
	// Not a subagent's folder: another name, and a plain file.
	mkdirSync(join(folder, "notes"));
	put(join(folder, "sub-ffffffff"), "a file, not a folder");

	return {
		home,
		dir,
		runDir,
		session,
		subagents: { a, b, c },
		digests: {
			junit,
			png,
			html,
			svg,
			trace,
			long,
			dotdot,
			absolute,
			link,
			linkedFolder,
			changed,
			huge,
			unnamed,
			otherPath,
		},
	};
}
