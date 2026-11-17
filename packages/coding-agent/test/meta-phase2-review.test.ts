/**
 * The reviewer and the repair rounds after the 12-task benchmark (D-114). There the reviewer refused 141 of 157
 * changes, at least 29 for not doing the other parts of a six-part request while it judged a one-part piece, and its
 * refusal started 37 of 40 repairs, of which 23 did no better. Now a piece is reviewed as that piece, and a reviewer's
 * verdict alone never sends a change back: only a check Relay ran itself, or a requirement marked "not met" with its
 * reason, does, in the first round and the second. Real git, a scripted model, no provider.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FinishedAttempt, MetaTask, TaskPiece, VerifierCheck } from "../src/core/meta/types.js";
import { type RepairAttempt, renderProof } from "../src/core/meta/verify/index.js";
import { CROSS_REVIEW_SYSTEM_PROMPT, reviewedAgainst } from "../src/core/meta/verify/review.js";
import { repairTriggers } from "../src/core/meta/verify/verify.js";
import { describeTaskDiff } from "../src/core/queue/request-check.js";
import { git, type Kit, makeKit } from "./meta-phase2-kit.js";

/** The benchmark's node-package-resolver request, in short: six numbered parts, of which t0004 is the sixth. */
const WHOLE = [
	"Extend tern, a package resolver.",
	"1. Prerelease ranges follow semver.",
	"2. Peer dependencies are validated.",
	"3. Locked versions are kept; add `tern update` and `tern outdated`.",
	"4. `tern why <name>` explains a dependency.",
	"5. Conflicting packages are reselected.",
	"6. `tern.lock` is written as format 2 JSON; a format 1 lockfile is still read.",
].join("\n");

const PIECE: TaskPiece = {
	title: "Implement deterministic lockfile format 2",
	text: "Write `tern.lock` as format 2 JSON and keep reading format 1.\n\nDone when:\n- tern.lock is format 2 JSON",
	whole: WHOLE,
	others: [
		{ id: "t0001", title: "Correct prerelease ranges", doneCriteria: ["prerelease ranges follow semver"] },
		{ id: "t0005", title: "Keep locked selections and add update" },
	],
};

/** What the benchmark's reviewer said of a one-part piece, in its own words. */
const OTHER_PARTS = "This change does not implement the other five large features of the request.";

describe("a piece is reviewed as that piece", () => {
	it("shows the piece and what it must do as the job, and the whole request only as background", () => {
		const shown = reviewedAgainst(
			{ id: "t0004", request: `${PIECE.text}\n\nFrom the request:\n${WHOLE}`, piece: PIECE },
			["tern.lock is written as format 2 JSON", "a format 1 lockfile is still read"],
		);

		expect(shown).toMatch(/^This change is one piece of a larger request\. Review it against this piece alone\./u);
		expect(shown).toContain(
			'The piece, t0004 "Implement deterministic lockfile format 2":\n<piece>\nWrite `tern.lock`',
		);
		expect(shown).toContain(
			"What this piece must do:\n1. tern.lock is written as format 2 JSON\n2. a format 1 lockfile is still read",
		);
		expect(shown).toContain(
			"Background only, NOT this piece's job: the whole request the piece was planned from. Its other parts are other pieces' work. A part of it this change does not do is not a problem with this change.\n<background>\nExtend tern",
		);
		expect(shown).toContain(
			'The other pieces, which cover the rest of the request:\n- t0001 "Correct prerelease ranges", done when: prerelease ranges follow semver\n- t0005 "Keep locked selections and add update"',
		);
		// The whole request is nowhere shown as the request to review against.
		expect(shown).not.toContain("<request>");
		expect(shown.indexOf("<piece>")).toBeLessThan(shown.indexOf("<background>"));
	});

	it("shows a task that is the whole request the request, as before", () => {
		expect(reviewedAgainst({ id: "t0001", request: "Fix the login bug." }, ["R1"])).toBe(
			"The request:\n<request>\nFix the login bug.\n</request>",
		);
	});

	it("tells the reviewer that the rest of the request is never a reason not to merge", () => {
		expect(CROSS_REVIEW_SYSTEM_PROMPT).toContain(
			"Judge the change on its own piece. The rest of the request is other pieces' work: that this change does not do it is never a problem, and never a reason not to merge.",
		);
	});
});

describe("what the verifier asks the reviewer, and what sends a change back", () => {
	let kit: Kit;
	let sent: VerifierCheck[][];

	beforeEach(() => {
		kit = makeKit();
		sent = [];
	});
	afterEach(() => kit.dispose());

	const pieceTask = (extra: Partial<MetaTask> = {}) =>
		kit.task({ request: `${PIECE.text}\n\nFrom the request:\n${WHOLE}`, piece: PIECE, ...extra });

	/** A repair in a copy of the attempt's worktree, which writes `source` as the arm's second go. */
	const repairWith =
		(...sources: string[]): RepairAttempt =>
		async (before: FinishedAttempt, failures) => {
			sent.push(failures);
			const copy = join(kit.root, `repair-${sent.length}`);
			git(kit.repo, "worktree", "add", "-q", "--detach", copy, before.baseCommit);
			writeFileSync(join(copy, "src", "index.js"), sources[sent.length - 1] ?? "export const again = 1;\n");
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, before.baseCommit, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.1,
			};
		};

	it("reviews a piece against the piece, with the requirements it is held to", async () => {
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const lockfileFormat = () => 2;\n" });
		await kit.verifier()(pieceTask(), kit.profile, [a1]);

		const review = kit.calls.find((call) => call.system === CROSS_REVIEW_SYSTEM_PROMPT);
		expect(review?.user).toMatch(/^This change is one piece of a larger request\./u);
		expect(review?.user).toContain("1. tern.lock is written as format 2 JSON\n2. a format 1 lockfile is still read");
		expect(review?.user).toContain("Background only, NOT this piece's job");
		expect(review?.user).not.toContain("The request:\n<request>");
		expect(review?.user).toContain("Attempt A:\n<diff>");
	});

	it("starts no repair when only the reviewer refuses, and keeps its notes in the reason and the proof", async () => {
		kit.answers.reviews = (_user, letters) =>
			letters.map(() => ({ verdict: "do not merge" as const, problems: [OTHER_PARTS] }));
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const lockfileFormat = () => 2;\n" });
		const pick = await kit.verifier({ repair: repairWith() })(pieceTask(), kit.profile, [a1]);

		expect(sent).toEqual([]);
		expect(pick.repairTry).toBeUndefined();
		expect(pick.picked).toBe("a1");
		expect(pick.reason).not.toContain("one more try");
		expect(pick.reason).toContain(`but a reviewer would not merge it as it is (would not merge: ${OTHER_PARTS})`);
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "review")).toMatchObject({
			passed: false,
			detail: `would not merge: ${OTHER_PARTS}`,
		});
		expect(renderProof(pick, [a1])).toContain(`would not merge: ${OTHER_PARTS}`);
		expect(repairTriggers({ checks: pick.checks.a1 ?? [], suspect: new Map() })).toEqual([]);
	});

	it("sends a change back for a requirement marked not met with its reason, and never tells it the reviewer's verdict", async () => {
		kit.answers.reviews = (_user, letters) =>
			letters.map(() => ({ verdict: "do not merge" as const, problems: [OTHER_PARTS] }));
		kit.answers.verdicts = (user, count) =>
			Array.from({ length: count }, (_, index) =>
				index === 0 && !user.includes("lockfileVersion")
					? { verdict: "not met" as const, evidence: "src/index.js still writes the format 1 text" }
					: { verdict: "met" as const, evidence: "src/index.js does it" },
			);
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const format = () => 1;\n" });
		const pick = await kit.verifier({ repair: repairWith("export const lockfileVersion = 2;\n") })(
			pieceTask(),
			kit.profile,
			[a1],
		);

		// One round, for the requirement alone; the reviewer still refuses afterwards, and that starts no second round.
		expect(sent).toHaveLength(1);
		expect(sent[0]?.map((check) => [check.kind, check.requirement, check.detail])).toEqual([
			["requirement", "R1", "not met: src/index.js still writes the format 1 text"],
		]);
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
		expect((pick.checks.a1 ?? []).find((check) => check.kind === "review")?.passed).toBe(false);
		expect(pick.reason).toContain(
			'a1 does not meet R1 "tern.lock is written as format 2 JSON", so it was given the failures and one more try',
		);
	});

	it("sends a change back for a check Relay ran itself, the reviewer's refusal beside it not counted", async () => {
		kit.answers.reviews = (_user, letters) =>
			letters.map(() => ({ verdict: "do not merge" as const, problems: ["The locked version is re-resolved."] }));
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const format = () => { BROKEN };\n" });
		const fixed = "export const lockfileVersion = 2;\n";
		// `npm test` fails on the commit that holds the broken file.
		kit.machine.passes = (request) => !git(kit.repo, "show", `${request.head}:src/index.js`).includes("BROKEN");
		const pick = await kit.verifier({ repair: repairWith(fixed) })(kit.task(), kit.profile, [a1]);

		// Two failed checks, one of them the reviewer's: relay.arch allows one of Relay's own, and there is one.
		expect(sent).toHaveLength(1);
		expect(sent[0]?.map((check) => check.kind)).toEqual(["project"]);
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
	});

	it("starts no repair for a requirement marked not met with no reason given", async () => {
		kit.answers.verdicts = (_user, count) =>
			Array.from({ length: count }, (_, index) => ({
				verdict: index === 0 ? ("not met" as const) : ("met" as const),
				evidence: "",
			}));
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const format = () => 1;\n" });
		const pick = await kit.verifier({ repair: repairWith() })(kit.task(), kit.profile, [a1]);

		expect(sent).toEqual([]);
		expect((pick.checks.a1 ?? []).find((check) => check.requirement === "R1")).toMatchObject({
			passed: false,
			detail: "not met: no evidence given",
		});
	});

	it("holds the second round to the same rule: a reviewer who still refuses does not start it", async () => {
		// The first round fixes the failing check; afterwards only the reviewer refuses.
		kit.answers.reviews = (_user, letters) =>
			letters.map(() => ({ verdict: "do not merge" as const, problems: [OTHER_PARTS] }));
		kit.machine.passes = (request) => !git(kit.repo, "show", `${request.head}:src/index.js`).includes("BROKEN");
		const a1 = await kit.attempt(kit.arm("a1"), { "src/index.js": "export const format = () => { BROKEN };\n" });
		const pick = await kit.verifier({ repair: repairWith("export const lockfileVersion = 2;\n", "never asked\n") })(
			pieceTask(),
			kit.profile,
			[a1],
		);

		expect(sent).toHaveLength(1);
		expect(pick.repairTry).toMatchObject({ armId: "a1", stands: true });
		expect(pick.reason).not.toContain("second try");
	});
});
