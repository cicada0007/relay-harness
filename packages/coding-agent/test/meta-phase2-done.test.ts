/**
 * "Done" after the 12-task benchmark (D-115). There a task was verified once tests, lint and test integrity passed, and
 * the run was done once every task was verified: 25 of 70 accepted tasks had a requirement Relay itself had marked "not
 * met", the request check had run on 15 of 171 attempts (Relay's own agent's), and 7 of the 8 runs that ended done had
 * missed a requirement. Now the request check is asked of every attempt, a task with a requirement marked "not met" is
 * partly proven, the combined result is checked once against the whole request, and the run's last words say how many
 * requirements were proven of how many. The shapes are the benchmark's own (py-issue-tracker R6, node-build-runner R4).
 * Real git, the real supervisor, a scripted model, no provider.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	isPartlyProven,
	proofSummary,
	type QueueCommands,
	QueueStore,
	type RequirementsProof,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type SupervisorSummary,
	type TaskRunner,
	writePlanRecord,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MetaTaskRunner } from "../src/core/meta/queue-runner.js";
import type { FinishedAttempt, TaskPiece, VerifierCheck } from "../src/core/meta/types.js";
import {
	createVerify,
	type RepairAttempt,
	renderProof,
	repairSendBackText,
	requirementsProofOf,
} from "../src/core/meta/verify/index.js";
import {
	buildFinalCheckRequest,
	checkFinalDetails,
	FINAL_CHECK_SYSTEM_PROMPT,
	QueueFinalCheck,
} from "../src/core/queue/final-check.js";
import { describeTaskDiff, REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";
import { describeEvent } from "../src/panel/timeline.js";
import { git, type Kit, makeKit } from "./meta-phase2-kit.js";

/** py-issue-tracker, in short: the request the benchmark's t0006 was one piece of. */
const WHOLE = [
	"Extend the issue tracker.",
	"1. `sort:priority` lists the highest priority first.",
	"6. `migrate` rejects a bad record with `cannot migrate issue #N: unknown priority P`.",
].join("\n");

const PIECE: TaskPiece = {
	title: "Migrate old issue files",
	text: "Add `migrate`. A bad record is rejected with `cannot migrate issue #N: unknown priority P`.",
	whole: WHOLE,
	others: [{ id: "t0002", title: "Fix sorting", doneCriteria: ["sort:priority lists the highest first"] }],
};

/** What the benchmark's own proof said of t0006, which was then accepted as verified. */
const UNMET = {
	requirement: "cannot migrate issue #N: unknown priority P",
	problem: "migrate.py raises `unknown priority 0`, without the `cannot migrate issue #N: ` prefix",
};

describe("the request check is asked of every attempt, whichever agent made it", () => {
	let kit: Kit;
	beforeEach(() => {
		kit = makeKit();
	});
	afterEach(() => kit.dispose());

	const requestChecks = () => kit.calls.filter((call) => call.system === REQUEST_CHECK_SYSTEM_PROMPT);

	it("asks it once of a Codex, a Claude Code and a Relay attempt alike, about this task's part of the request", async () => {
		const attempts = [
			await kit.attempt(kit.arm("a1", "codex"), { "src/migrate.js": "export const a = 1;\n" }),
			await kit.attempt(kit.arm("a2", "claude-code"), { "src/migrate.js": "export const b = 2;\n" }),
			await kit.attempt(kit.arm("a3", "relay"), { "src/migrate.js": "export const c = 3;\n" }),
		];
		const pick = await kit.verifier()(
			kit.task({ id: "t0006", request: `${PIECE.text}\n\nFrom the request:\n${WHOLE}`, piece: PIECE }),
			kit.profile,
			attempts,
		);

		expect(requestChecks()).toHaveLength(3);
		for (const id of ["a1", "a2", "a3"]) {
			expect((pick.checks[id] ?? []).filter((check) => check.kind === "request")).toEqual([
				{
					name: "Request check",
					kind: "request",
					passed: true,
					detail:
						"every detail this task's part of the request states is met, or could not be told from the change",
				},
			]);
		}
		// It is asked as the request check asks a task: the whole request, this task, the other tasks, the change.
		const asked = requestChecks()[0]?.user ?? "";
		expect(asked).toContain(`The request:\n<request>\n${WHOLE}\n</request>`);
		expect(asked).toContain('The task, t0006 "Migrate old issue files":\n<task>\nAdd `migrate`.');
		expect(asked).toContain(
			'The other tasks planned from this request, which cover the rest of it:\n- t0002 "Fix sorting", done when: sort:priority lists the highest first',
		);
		expect(asked).toContain("The task's changes:\n<diff>\ndiff --git a/src/migrate.js b/src/migrate.js");
	});

	it("is asked of an attempt as its arm ends, and not again at the pick", async () => {
		const a1 = await kit.attempt(kit.arm("a1", "codex"), { "src/migrate.js": "export const a = 1;\n" });
		const session = kit.verifier().start?.(kit.task(), kit.profile, { armsHeldUsd: () => 0 });
		if (!session) throw new Error("the verifier checks attempts as they end");
		expect((await session.check(a1)).proven).toBe(true);
		expect(requestChecks()).toHaveLength(1);
		const pick = await session.pick([a1]);
		expect(pick.picked).toBe("a1");
		expect(requestChecks()).toHaveLength(1);
		expect((pick.checks.a1 ?? []).filter((check) => check.kind === "request")).toHaveLength(1);
	});

	it("does not call an attempt proven as its arm ends when the request check found a detail unmet", async () => {
		kit.answers.details = () => [{ ...UNMET, verdict: "not met" }];
		const a1 = await kit.attempt(kit.arm("a1", "codex"), { "src/migrate.js": "export const a = 1;\n" });
		const session = kit.verifier().start?.(kit.task(), kit.profile, { armsHeldUsd: () => 0 });
		if (!session) throw new Error("the verifier checks attempts as they end");
		expect(await session.check(a1)).toMatchObject({ armId: "a1", proven: false });
	});

	it("says so when the check could not be used, and proves nothing by it", async () => {
		kit.answers.details = () => [{ requirement: "", verdict: "met" }];
		const a1 = await kit.attempt(kit.arm("a1", "codex"), { "src/migrate.js": "export const a = 1;\n" });
		const pick = await kit.verifier()(kit.task(), kit.profile, [a1]);

		const check = (pick.checks.a1 ?? []).find((entry) => entry.kind === "request");
		expect(check?.passed).toBeNull();
		expect(check?.detail).toMatch(/^not run: /u);
		expect(pick.notVerified?.some((item) => item.startsWith("Request check (did not run: "))).toBe(true);
		// Its silence is not a pass: the task's requirements list it as not checked, so the run is not called done.
		const proof = requirementsProofOf(pick.checks.a1 ?? []);
		expect(proof).toMatchObject({ proven: 2, total: 3 });
		expect(proof?.unproven).toEqual([
			{
				text: "every detail this task's part of the request states",
				verdict: "not checked",
				reason: expect.stringMatching(/^the request check did not run: /u),
			},
		]);
		expect(isPartlyProven({ requirements: proof as RequirementsProof })).toBe(false);
	});
});

describe("a requirement marked not met makes the task partly proven", () => {
	let kit: Kit;
	let sent: VerifierCheck[][];
	beforeEach(() => {
		kit = makeKit();
		sent = [];
	});
	afterEach(() => kit.dispose());

	/** A repair in a copy that writes `source`, as the arm's second go. */
	const repairWith =
		(source: string): RepairAttempt =>
		async (before: FinishedAttempt, failures) => {
			sent.push(failures);
			const copy = join(kit.root, `repair-${sent.length}`);
			git(kit.repo, "worktree", "add", "-q", "--detach", copy, before.baseCommit);
			writeFileSync(join(copy, "src", "index.js"), source);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, before.baseCommit, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.1,
			};
		};

	it("sends the change back naming the unmet detail, and hands it over once the detail is met", async () => {
		kit.answers.details = (user) => (user.includes("cannot migrate issue") ? [] : [{ ...UNMET, verdict: "not met" }]);
		const a1 = await kit.attempt(kit.arm("a1", "codex"), {
			"src/index.js": 'throw new Error("unknown priority 0");\n',
		});
		const fixed = 'throw new Error("cannot migrate issue #" + n + ": unknown priority " + p);\n';
		const pick = await kit.verifier({ repair: repairWith(fixed) })(
			kit.task({ request: "Add migrate." }),
			kit.profile,
			[a1],
		);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.map((check) => check.kind)).toEqual(["request"]);
		expect(repairSendBackText(sent[0] ?? [])).toContain(
			`- A check of your change against the request found details it does not meet. For each, read that part of the request again and match it exactly: not met: "${UNMET.requirement}": ${UNMET.problem}`,
		);
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
		expect(requirementsProofOf(pick.checks.a1 ?? [])).toEqual({ proven: 2, total: 2, unproven: [] });
		expect(renderProof(pick, [a1])).toContain("**Proven L1 of 3**");
	});

	it("counts a requirement and the request check naming the same fault once, and sends both back", async () => {
		// relay.arch allows one failed check for a repair try. The same fault is read twice here, as the benchmark's
		// py-issue-tracker t0006 was: a requirement marked not met, and the request check's unmet detail.
		kit.answers.details = (user) => (user.includes("cannot migrate issue") ? [] : [{ ...UNMET, verdict: "not met" }]);
		kit.answers.verdicts = (user, count) =>
			Array.from({ length: count }, (_, index) =>
				index === 0 && !user.includes("cannot migrate issue")
					? { verdict: "not met" as const, evidence: "the message has no `cannot migrate issue #N: ` prefix" }
					: { verdict: "met" as const, evidence: "src/index.js does it" },
			);
		const a1 = await kit.attempt(kit.arm("a1", "codex"), {
			"src/index.js": 'throw new Error("unknown priority 0");\n',
		});
		const fixed = 'throw new Error("cannot migrate issue #" + n + ": unknown priority " + p);\n';
		const pick = await kit.verifier({ repair: repairWith(fixed) })(
			kit.task({ request: "Add migrate." }),
			kit.profile,
			[a1],
		);

		expect(sent).toHaveLength(1);
		expect(sent[0]?.map((check) => check.kind)).toEqual(["requirement", "request"]);
		expect(pick.repaired).toBe(true);
		expect(requirementsProofOf(pick.checks.a1 ?? [])).toEqual({ proven: 2, total: 2, unproven: [] });
	});

	it("keeps the change when the detail is still unmet, as partly proven, never as proven", async () => {
		kit.answers.details = () => [{ ...UNMET, verdict: "not met" }];
		const a1 = await kit.attempt(kit.arm("a1", "codex"), {
			"src/index.js": 'throw new Error("unknown priority 0");\n',
		});
		const pick = await kit.verifier({ repair: repairWith('throw new Error("unknown priority 1");\n') })(
			kit.task({ request: "Add migrate." }),
			kit.profile,
			[a1],
		);

		// The project's checks pass, so the work is kept; what Relay's own check found is not dropped on the way.
		expect(pick.picked).toBe("a1");
		expect(pick.reason).toContain(
			`the request check found a detail of the request not met ("${UNMET.requirement}": ${UNMET.problem})`,
		);
		const proof = requirementsProofOf(pick.checks.a1 ?? []);
		expect(proof).toEqual({
			proven: 2,
			total: 3,
			unproven: [{ text: UNMET.requirement, verdict: "not met", reason: `the request check: ${UNMET.problem}` }],
		});
		expect(isPartlyProven({ requirements: proof as RequirementsProof })).toBe(true);
		const body = renderProof(pick, [a1]);
		expect(body).toContain(
			"**Partly proven: 2 of 3 requirements proven.** The project's checks pass on a clean copy of the change, but Relay's own checks marked this requirement not met:",
		);
		expect(body).toContain(`- "${UNMET.requirement}": the request check: ${UNMET.problem}`);
		expect(body).not.toContain("**Proven L1 of 3**");
		expect(body).toContain(
			"| Request check: every detail this task's part of the request states | details not met |",
		);
	});

	it("counts requirements met, not met and not judged, and the request check's details beside them", () => {
		const checks: VerifierCheck[] = [
			{ name: "`npm test`", kind: "project", passed: true, detail: "passed" },
			{
				name: "sorting is by priority",
				kind: "requirement",
				requirement: "R1",
				passed: true,
				detail: "met: sorting.py",
			},
			{
				name: "the highest priority is first",
				kind: "requirement",
				requirement: "R2",
				passed: false,
				detail: "not met: sorting.py reverses the entire key sort",
			},
			{
				name: "ties keep their order",
				kind: "requirement",
				requirement: "R3",
				passed: null,
				detail: "unsure: the diff shown was cut short",
			},
			{ name: "Request check", kind: "request", passed: false, detail: "not met: …", unmet: [UNMET] },
			{ name: "review", kind: "review", passed: false, detail: "would not merge: other parts are missing" },
		];
		const proof = requirementsProofOf(checks);
		expect(proof).toEqual({
			proven: 1,
			total: 4,
			unproven: [
				{
					id: "R2",
					text: "the highest priority is first",
					verdict: "not met",
					reason: "sorting.py reverses the entire key sort",
				},
				{ id: "R3", text: "ties keep their order", verdict: "not checked", reason: "the diff shown was cut short" },
				{ text: UNMET.requirement, verdict: "not met", reason: `the request check: ${UNMET.problem}` },
			],
		});
		// Not judged alone does not make a task partly proven; it is still listed as not proven.
		expect(
			isPartlyProven({ requirements: { proven: 1, total: 2, unproven: [proof?.unproven[1]] } as RequirementsProof }),
		).toBe(false);
		// The stand-in verifier holds an attempt to no requirement: nothing is claimed either way.
		expect(requirementsProofOf([{ name: "npm test", kind: "project", passed: true, detail: "" }])).toBeUndefined();
		expect(isPartlyProven({})).toBe(false);
	});
});

describe("the run's last words are never a bare done", () => {
	const base: SupervisorSummary = {
		verified: 6,
		parked: 0,
		retried: 0,
		interrupted: 0,
		costUsd: 1,
		stopReason: "drained",
	};
	const unproven = [
		{
			taskId: "t0006",
			text: UNMET.requirement,
			verdict: "not met" as const,
			reason: `the request check: ${UNMET.problem}`,
		},
		{
			taskId: "t0002",
			id: "R3",
			text: "ties keep their order",
			verdict: "not checked" as const,
			reason: "cut short",
		},
	];

	it("says done only with every requirement proven, no task set aside and a clean final check", () => {
		const summary: SupervisorSummary = {
			...base,
			requirements: { proven: 31, total: 31, unproven: [] },
			finalChecks: [
				{
					planId: "plan-1",
					request: "Extend the issue tracker.",
					met: 12,
					total: 12,
					unmet: [],
					unsure: 0,
					setAside: [],
				},
			],
		};
		expect(proofSummary(summary)).toEqual({
			done: true,
			lines: [
				"Done: 31 of 31 requirements proven by Relay's own checks.",
				'Final check of the combined result against the whole request ("Extend the issue tracker."): 12 of 12 stated details met.',
			],
		});
	});

	it("says N of M and lists each unproven requirement with its task and the reason", () => {
		const summary: SupervisorSummary = {
			...base,
			partlyProven: 1,
			requirements: { proven: 29, total: 31, unproven },
		};
		expect(proofSummary(summary)).toEqual({
			done: false,
			lines: [
				"Not done: 29 of 31 requirements proven by Relay's own checks.",
				`  not proven: t0006 "${UNMET.requirement}" (not met: the request check: ${UNMET.problem})`,
				'  not proven: t0002 R3 "ties keep their order" (not checked: cut short)',
			],
		});
	});

	it("is not done with a task set aside, a detail the final check found unmet, or a final check that could not be used", () => {
		const proven = { proven: 31, total: 31, unproven: [] };
		const aside = proofSummary({
			...base,
			verified: 5,
			parked: 1,
			requirements: { proven: 26, total: 26, unproven: [] },
		});
		expect(aside.done).toBe(false);
		expect(aside.lines).toEqual([
			"Not done: 26 of 26 requirements proven by Relay's own checks.",
			"  1 task was set aside: its part of the request is not proven.",
		]);
		// node-build-runner R4: every task verified, every requirement Relay listed met, and the summary line still wrong.
		const missed = proofSummary({
			...base,
			requirements: proven,
			finalChecks: [
				{
					planId: "plan-1",
					request: "Extend kiln, a build runner.",
					met: 11,
					total: 13,
					unmet: [
						{
							requirement: "without --keep-going the summary ends `, 4 not run`",
							problem: "summary.js prints `kiln: 0 ran, 0 up to date, 1 failed` with no not-run count",
						},
					],
					unsure: 1,
					setAside: ["t0004"],
				},
			],
		});
		expect(missed.done).toBe(false);
		expect(missed.lines).toEqual([
			"Not done: 31 of 31 requirements proven by Relay's own checks.",
			'Final check of the combined result against the whole request ("Extend kiln, a build runner."): 11 of 13 stated details met, 1 could not be judged.',
			'  not met: "without --keep-going the summary ends `, 4 not run`" (summary.js prints `kiln: 0 ran, 0 up to date, 1 failed` with no not-run count)',
			"  not in the result: t0004, set aside with nothing handed over",
		]);
		const unusable = proofSummary({
			...base,
			requirements: proven,
			finalChecks: [
				{
					planId: "p",
					request: "Extend kiln.",
					met: 0,
					total: 0,
					unmet: [],
					unsure: 0,
					setAside: [],
					note: "refused",
				},
			],
		});
		expect(unusable.done).toBe(false);
		expect(unusable.lines[1]).toBe('Final check of the whole request ("Extend kiln.") could not be used: refused');
		// A run whose tasks were held to no requirement claims nothing, and is not called done.
		expect(proofSummary(base)).toEqual({ done: false, lines: [] });
		// Nor one that stopped before the queue was empty.
		expect(proofSummary({ ...base, stopReason: "spend_cap", requirements: proven }).done).toBe(false);
	});
});

describe("the panel's timeline says partly proven, and what the final check found", () => {
	const at = (type: string, fields: Record<string, unknown>) => ({ ts: "2026-11-17T10:00:00.000Z", type, ...fields });

	it("has words for a partly proven task, a run with one, and the final check", () => {
		const requirements = { proven: 2, total: 3, unproven: [] };
		expect(describeEvent(at("task.verified", { taskId: "t0002", partlyProven: true, requirements }))).toBe(
			"Partly proven: 2 of 3 requirements proven",
		);
		expect(describeEvent(at("task.verified", { taskId: "t0001", requirements: { proven: 3, total: 3 } }))).toBe(
			"Verified",
		);
		expect(
			describeEvent(
				at("run.finished", {
					verified: 2,
					partlyProven: 1,
					parked: 0,
					retried: 0,
					costUsd: 1.2,
					stopReason: "drained",
					requirements: { proven: 5, total: 6, unproven: [] },
				}),
			),
		).toBe(
			"Run finished: 1 verified, 1 partly proven, 0 parked, 0 retried, $1.20, 5 of 6 requirements proven (drained)",
		);
		expect(describeEvent(at("check.final", { met: 1, total: 2, unmet: [UNMET], unsure: 0, setAside: [] }))).toBe(
			"Final check of the request: 1 of 2 stated details met, 1 not met",
		);
		expect(describeEvent(at("check.final", { met: 0, total: 0, unmet: [], note: "the provider refused it" }))).toBe(
			"Final check of the request could not be used: the provider refused it",
		);
	});
});

describe("the final check reads the whole request against the combined result", () => {
	it("shows the request, each verified task's own change, and each task set aside", () => {
		const task = (id: string, title: string, status: "verified" | "parked") =>
			({ id, title, brief: `Do ${title}.`, status }) as Parameters<
				typeof buildFinalCheckRequest
			>[0]["tasks"][number]["task"];
		const text = buildFinalCheckRequest({
			request: WHOLE,
			tasks: [
				{ task: task("t0002", "Fix sorting", "verified"), diff: "diff --git a/sorting.py b/sorting.py\n+key" },
				{ task: task("t0006", "Migrate old issue files", "parked"), diff: "" },
			],
		});
		expect(text).toContain(`The request:\n<request>\n${WHOLE}\n</request>`);
		expect(text).toContain(
			'Task t0002 "Fix sorting", its changes:\n<diff>\ndiff --git a/sorting.py b/sorting.py\n+key\n</diff>',
		);
		expect(text).toContain('Task t0006 "Migrate old issue files" was SET ASIDE: nothing it did is in the result.');
	});

	it("keeps every detail with its verdict, and refuses an answer that names no detail or gives no reason", () => {
		expect(
			checkFinalDetails({
				details: [
					{ requirement: "sort:priority lists the highest first", verdict: "met" },
					{ ...UNMET, verdict: "Not Met" },
					{ requirement: "ties keep their order", verdict: "unsure", problem: "ignored" },
				],
			}),
		).toEqual({
			ok: true,
			value: [
				{ requirement: "sort:priority lists the highest first", verdict: "met" },
				{ ...UNMET, verdict: "not met" },
				{ requirement: "ties keep their order", verdict: "unsure" },
			],
		});
		expect(checkFinalDetails({ details: [] }).ok).toBe(false);
		expect(checkFinalDetails({ details: [{ requirement: "x", verdict: "not met" }] }).ok).toBe(false);
		expect(checkFinalDetails("done").ok).toBe(false);
		expect(FINAL_CHECK_SYSTEM_PROMPT).toContain(
			"Check the whole request against the combined changes, detail by detail:",
		);
	});
});

describe("a queue run keeps the verdicts on its tasks and checks the whole request once", () => {
	let kit: Kit;
	let stateDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	let lines: string[];
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["test -d src"] };

	beforeEach(async () => {
		kit = makeKit();
		stateDir = join(kit.root, "state");
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "tern", path: kit.repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(kit.root, "run"), "run-1");
		lines = [];
	});
	afterEach(() => kit.dispose());

	const logged = () =>
		readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });

	/** Two tasks of one planned request, the second on top of the first. */
	async function plan(): Promise<void> {
		const first = await store.addTask({ title: "Fix sorting", brief: "Fix sort:priority.", planId: "plan-p2" });
		await store.addTask({
			title: "Migrate old issue files",
			brief: PIECE.text,
			planId: "plan-p2",
			dependsOn: first.task.id,
		});
		await writePlanRecord(stateDir, {
			id: "plan-p2",
			createdAt: 1,
			prompt: WHOLE,
			decider: "faux/strong",
			costUsd: 0,
			calls: 1,
			taskIds: ["t0001", "t0002"],
		});
	}

	/** A worker that writes one file, and says what the verifier proved of the task's requirements. */
	const worker = (
		proofs: Record<string, RequirementsProof | undefined>,
		fails: readonly string[] = [],
	): TaskRunner => ({
		run: async (request: RunRequest): Promise<RunResult> => {
			if (fails.includes(request.task.id)) return { error: "no attempt was good enough to hand over" };
			writeFileSync(join(request.cwd, "src", `${request.task.id}.js`), `export const id = "${request.task.id}";\n`);
			const requirements = proofs[request.task.id];
			return requirements ? { requirements } : {};
		},
	});

	it("marks the task partly proven, says N of M at the end, and asks the final check once with both tasks' changes", async () => {
		await plan();
		kit.answers.final = () => [
			{ requirement: "sort:priority lists the highest priority first", verdict: "met" },
			{ ...UNMET, verdict: "not met" },
		];
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: worker({
				t0001: { proven: 3, total: 3, unproven: [] },
				t0002: {
					proven: 2,
					total: 3,
					unproven: [
						{ text: UNMET.requirement, verdict: "not met", reason: `the request check: ${UNMET.problem}` },
					],
				},
			}),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			finalChecker: new QueueFinalCheck({ call: () => kit.call() }),
			log: (line) => lines.push(line),
		});

		expect(summary).toMatchObject({ verified: 2, partlyProven: 1, parked: 0 });
		expect(summary.requirements).toEqual({
			proven: 5,
			total: 6,
			unproven: [
				{
					taskId: "t0002",
					text: UNMET.requirement,
					verdict: "not met",
					reason: `the request check: ${UNMET.problem}`,
				},
			],
		});
		// The queue keeps the change (later tasks build on it) and the verdicts with it.
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => [task.id, task.status, isPartlyProven(task)])).toEqual([
			["t0001", "verified", false],
			["t0002", "verified", true],
		]);
		expect(tasks[1]?.requirements?.unproven[0]?.text).toBe(UNMET.requirement);
		expect(lines).toContain(
			`t0002 partly proven: 2 of 3 requirements proven, 1 not met ("${UNMET.requirement}": the request check: ${UNMET.problem}); its change is kept at ${tasks[1]?.branch} (${tasks[1]?.commit?.slice(0, 10)})`,
		);
		expect(lines.some((line) => line.startsWith("t0001 verified: "))).toBe(true);
		const verified = logged().filter((event) => event.type === "task.verified");
		expect(verified.map((event) => [event.taskId, event.partlyProven])).toEqual([
			["t0001", undefined],
			["t0002", true],
		]);
		// One final check, of the whole request, with each task's own change.
		const finals = kit.calls.filter((call) => call.system === FINAL_CHECK_SYSTEM_PROMPT);
		expect(finals).toHaveLength(1);
		expect(finals[0]?.user).toContain(`The request:\n<request>\n${WHOLE}\n</request>`);
		expect(finals[0]?.user).toContain(
			'Task t0001 "Fix sorting", its changes:\n<diff>\ndiff --git a/src/t0001.js b/src/t0001.js',
		);
		expect(finals[0]?.user).toContain('Task t0002 "Migrate old issue files", its changes:');
		expect(finals[0]?.user).toContain("+++ b/src/t0002.js");
		// A task's diff is its own: the first task's file is not shown again under the second.
		expect(finals[0]?.user.match(/\+\+\+ b\/src\/t0001\.js/gu)).toHaveLength(1);
		expect(summary.finalChecks).toEqual([
			{
				planId: "plan-p2",
				request: "Extend the issue tracker.",
				met: 1,
				total: 2,
				unmet: [UNMET],
				unsure: 0,
				setAside: [],
			},
		]);
		expect(logged().find((event) => event.type === "check.final")).toMatchObject({
			planId: "plan-p2",
			met: 1,
			total: 2,
		});
		// The final check's call is the run's spend.
		expect(summary.costUsd).toBeCloseTo(0.01, 6);
		expect(proofSummary(summary)).toEqual({
			done: false,
			lines: [
				"Not done: 5 of 6 requirements proven by Relay's own checks.",
				`  not proven: t0002 "${UNMET.requirement}" (not met: the request check: ${UNMET.problem})`,
				'Final check of the combined result against the whole request ("Extend the issue tracker."): 1 of 2 stated details met.',
				`  not met: "${UNMET.requirement}" (${UNMET.problem})`,
			],
		});
	});

	it("says done when every requirement is proven and the final check finds nothing unmet", async () => {
		await plan();
		const all = { proven: 3, total: 3, unproven: [] };
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: worker({ t0001: all, t0002: all }),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			finalChecker: new QueueFinalCheck({ call: () => kit.call() }),
		});
		expect(summary.partlyProven).toBeUndefined();
		expect(proofSummary(summary)).toEqual({
			done: true,
			lines: [
				"Done: 6 of 6 requirements proven by Relay's own checks.",
				'Final check of the combined result against the whole request ("Extend the issue tracker."): 1 of 1 stated details met.',
			],
		});
	});

	it("names a task that was set aside to the final check, and is then not done", async () => {
		await plan();
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: worker({ t0001: { proven: 3, total: 3, unproven: [] } }, ["t0002"]),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			finalChecker: new QueueFinalCheck({ call: () => kit.call() }),
		});
		expect(summary).toMatchObject({ verified: 1, parked: 1 });
		const final = kit.calls.find((call) => call.system === FINAL_CHECK_SYSTEM_PROMPT);
		expect(final?.user).toContain(
			'Task t0002 "Migrate old issue files" was SET ASIDE: nothing it did is in the result.',
		);
		expect(summary.finalChecks?.[0]?.setAside).toEqual(["t0002"]);
		expect(proofSummary(summary).done).toBe(false);
	});

	it("asks no final check of a task that came from no plan, and none without a checker", async () => {
		await store.addTask({ title: "Fix sorting", brief: "Fix sort:priority." });
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: worker({ t0001: { proven: 1, total: 1, unproven: [] } }),
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			finalChecker: new QueueFinalCheck({ call: () => kit.call() }),
		});
		expect(summary.finalChecks).toBeUndefined();
		expect(kit.calls.filter((call) => call.system === FINAL_CHECK_SYSTEM_PROMPT)).toHaveLength(0);
		expect(proofSummary(summary).lines).toEqual(["Done: 1 of 1 requirement proven by Relay's own checks."]);
	});

	it("carries the verifier's verdicts from a meta-harness attempt to the task, end to end", async () => {
		await store.addTask({ title: "Migrate old issue files", brief: "Add migrate.", budgets: { turns: 3, usd: 5 } });
		kit.answers.requirements = () => ["migrate rejects a bad record", "the message names the issue"];
		kit.answers.details = () => [{ ...UNMET, verdict: "not met" }];
		const arm: TaskRunner = {
			run: async (request) => {
				writeFileSync(join(request.cwd, "src", "migrate.js"), 'throw new Error("unknown priority 0");\n');
				request.onCost?.(0.2);
				return {};
			},
		};
		const meta = new MetaTaskRunner({
			repo: kit.repo,
			projectKey: "local/tern",
			queueDir: stateDir,
			commands,
			fallback: arm,
			relayRunner: () => arm,
			worktreesDir: join(stateDir, "worktrees"),
			e2b: false,
			// The real verifier, on the scripted model, with the queue's own check machine.
			real: {
				forAttempt: (context) => ({
					verify: createVerify({
						call: kit.call(),
						...(context.checkRunner ? { runner: context.checkRunner } : {}),
						...(context.commands ? { commands: context.commands } : {}),
						...(context.worktreesDir ? { worktreesDir: context.worktreesDir } : {}),
					}),
				}),
			},
			log: (line) => lines.push(line),
		});
		const summary = await runSupervisor({
			repo: kit.repo,
			store,
			runner: meta,
			commands,
			worktreesDir: join(stateDir, "worktrees"),
			events,
			log: (line) => lines.push(line),
		});

		expect(summary).toMatchObject({ verified: 1, partlyProven: 1 });
		const [task] = (await store.read()).tasks;
		expect(task?.requirements).toEqual({
			proven: 2,
			total: 3,
			unproven: [{ text: UNMET.requirement, verdict: "not met", reason: `the request check: ${UNMET.problem}` }],
		});
		expect(lines).toContain("t0001 is partly proven: 2 of 3 requirements proven on a1's change");
		expect(proofSummary(summary).lines[0]).toBe("Not done: 2 of 3 requirements proven by Relay's own checks.");
		// The records the task view reads keep the kinds it knows; the request check's verdict is on `task.verified`.
		const checks = logged().find((event) => event.type === "meta.checks")?.checks as Record<string, VerifierCheck[]>;
		expect(checks.a1?.map((check) => check.kind)).not.toContain("request");
		expect(logged().find((event) => event.type === "task.verified")).toMatchObject({ partlyProven: true });
	});
});
