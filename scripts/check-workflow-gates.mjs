/**
 * The PR gates' decision logic, exercised against synthetic payloads.
 *
 * WHY THIS EXISTS. The gate is a few lines of JavaScript embedded in a workflow
 * file, and embedded scripts are the least-tested code in most repositories:
 * they run only on GitHub, only on a pull_request event, and a mistake in one
 * is invisible until somebody notices every PR is red — or, worse, until nobody
 * notices because the check silently lets everything through.
 *
 * Both failure modes have already happened here. The step was named "Require a
 * Linear ticket reference or an explicit opt-out" while implementing no opt-out
 * at all, so it failed on every pull request for work without a ticket. Fixing
 * that added a label the gate honours, which is precisely the kind of change
 * that can go the other way and turn the gate into a rubber stamp.
 *
 * The cases below pin both directions: what must pass, and what must NOT.
 * `a different label does NOT bypass` and `ENG- with no number` are the ones
 * that matter — a live pull request can demonstrate the happy path, but nobody
 * opens a PR to prove a near-miss label fails to open the door.
 *
 * THE SCRIPTS ARE EXTRACTED FROM THE WORKFLOWS, never retyped. A copy of the
 * logic here would pass forever while the real gate did something else entirely.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const INDENT = " ".repeat(12);

/**
 * Pull the `script: |` body out of a workflow.
 *
 * Keeps every line that is blank or indented at least as far as the block, and
 * stops at the first shallower line that has content. Dedenting first and then
 * splitting on "the next unindented line" is the obvious approach and it is
 * wrong: a comment that begins at column 0 once dedented is indistinguishable
 * from the next YAML key, so the extraction silently returns one line and every
 * case passes against almost nothing. That happened while writing this, which
 * is why each caller also asserts the text still looks like its gate.
 */
function extractScript(file, mustContain) {
	const lines = readFileSync(join(process.cwd(), ".github", "workflows", file), "utf8").split("\n");
	const at = lines.findIndex((line) => line.trim() === "script: |");
	if (at < 0) {
		console.error(`check-workflow-gates: no \`script: |\` block in ${file}`);
		process.exit(1);
	}
	const body = [];
	for (const line of lines.slice(at + 1)) {
		if (line.trim() === "") {
			body.push("");
			continue;
		}
		if (!line.startsWith(INDENT)) break;
		body.push(line.slice(INDENT.length));
	}
	const source = body.join("\n");
	for (const needle of mustContain) {
		if (!source.includes(needle)) {
			console.error(`check-workflow-gates: ${file} extraction has drifted — no ${needle}`);
			process.exit(1);
		}
	}
	return source;
}

const source = extractScript("linear-ticket.yml", ["setFailed", "no-linear"]);

/** Run the real script against one payload; return null when it allowed the PR. */
function decide(pullRequest) {
	let failure = null;
	const core = {
		info: () => {},
		setFailed: (message) => {
			failure = message;
		},
	};
	const context = { payload: { pull_request: pullRequest } };
	new Function("core", "context", source)(core, context);
	return failure;
}

const pr = (overrides = {}) => ({
	title: "chore: something",
	body: "",
	head: { ref: "chore/something" },
	labels: [],
	...overrides,
});

const cases = [
	["no ticket, no label", pr(), "fail"],
	["no-linear label applied", pr({ labels: [{ name: "no-linear" }] }), "pass"],
	["ENG-1234 in the title", pr({ title: "ENG-1234 do the thing" }), "pass"],
	["eng-77 in the branch name", pr({ head: { ref: "eng-77-do-the-thing" } }), "pass"],
	["linear.app link in the body", pr({ body: "see https://linear.app/relay/issue/eng-9/x" }), "pass"],
	["a different label does NOT bypass", pr({ labels: [{ name: "nolinear" }, { name: "bug" }] }), "fail"],
	["ENG- with no number", pr({ title: "ENG- placeholder" }), "fail"],
	["a null body does not throw", pr({ body: null }), "fail"],
];

let wrong = 0;
for (const [name, payload, expected] of cases) {
	const actual = decide(payload) === null ? "pass" : "fail";
	if (actual !== expected) {
		console.error(`  WRONG  ${name}: expected the gate to ${expected}, it ${actual}ed`);
		wrong += 1;
	}
}

if (wrong > 0) {
	console.error(`\ncheck-workflow-gates: ${wrong} Linear-gate case(s) behave differently from the specification above.`);
	process.exit(1);
}
console.log(`Linear gate: ${cases.length} cases behave as specified.`);

/* ------------------------------------------------------------------------ *
 * The changelog-fragment gate.
 *
 * Four rules live in this script and none of them is obvious from the outside:
 * a fragment must be ADDED rather than modified, must have additions > 0, must
 * be a DIRECT child of .changes/ (release.mjs ignores nested paths), and must
 * not be a README. Each is a way for a pull request to look like it carries a
 * changelog entry and silently not, so each gets a case.
 *
 * It is async and calls github.paginate, so the runner supplies a stub that
 * returns the file list the case describes.
 * ------------------------------------------------------------------------ */

const changelogSource = extractScript("changelog-fragment.yml", ["setFailed", "no-changelog", "listFiles"]);
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

async function decideChangelog(pullRequest, files) {
	let failure = null;
	const core = {
		info: () => {},
		setFailed: (message) => {
			failure = message;
		},
	};
	const github = {
		paginate: async () => files,
		rest: { pulls: { listFiles: () => {} } },
	};
	const context = { payload: { pull_request: pullRequest }, repo: { owner: "o", repo: "r" } };
	await new AsyncFunction("core", "context", "github", changelogSource)(core, context, github);
	return failure;
}

const cpr = (overrides = {}) => ({ number: 1, changed_files: 2, labels: [], ...overrides });
const src = { filename: "packages/ai/src/thing.ts", status: "modified", additions: 3 };
const fragment = { filename: "packages/ai/.changes/branch.md", status: "added", additions: 1 };

const changelogCases = [
	["src changed with a fragment", cpr(), [src, fragment], "pass"],
	["src changed with no fragment", cpr(), [src], "fail"],
	["no-changelog label applied", cpr({ labels: [{ name: "no-changelog" }] }), [src], "pass"],
	["nothing under src changed", cpr(), [{ filename: "packages/ai/test/a.test.ts", status: "modified", additions: 1 }], "pass"],
	["over the 3000-file listFiles cap", cpr({ changed_files: 3001 }), [src], "fail"],
	/* The four quiet ways a fragment can fail to count. */
	["fragment nested under .changes/", cpr(), [src, { ...fragment, filename: "packages/ai/.changes/sub/x.md" }], "fail"],
	["fragment is a README", cpr(), [src, { ...fragment, filename: "packages/ai/.changes/README.md" }], "fail"],
	["fragment modified, not added", cpr(), [src, { ...fragment, status: "modified" }], "fail"],
	["fragment added but empty", cpr(), [src, { ...fragment, additions: 0 }], "fail"],
	/* A rename out of src still counts as touching src. */
	[
		"file renamed out of src",
		cpr(),
		[{ filename: "packages/ai/other/thing.ts", status: "renamed", previous_filename: "packages/ai/src/thing.ts", additions: 0 }],
		"fail",
	],
	/* One package short of a fragment must fail even when another has one. */
	[
		"two packages, one missing its fragment",
		cpr(),
		[src, fragment, { filename: "packages/tui/src/x.ts", status: "modified", additions: 1 }],
		"fail",
	],
];

let changelogWrong = 0;
for (const [name, pullRequest, files, expected] of changelogCases) {
	const actual = (await decideChangelog(pullRequest, files)) === null ? "pass" : "fail";
	if (actual !== expected) {
		console.error(`  WRONG  ${name}: expected the gate to ${expected}, it ${actual}ed`);
		changelogWrong += 1;
	}
}

if (changelogWrong > 0) {
	console.error(`\ncheck-workflow-gates: ${changelogWrong} changelog-gate case(s) behave differently from the specification above.`);
	process.exit(1);
}
console.log(`Changelog gate: ${changelogCases.length} cases behave as specified.`);
