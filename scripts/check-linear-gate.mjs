/**
 * The Linear ticket gate's decision logic, exercised against synthetic payloads.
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
 * THE SCRIPT IS EXTRACTED FROM THE WORKFLOW, never retyped. A copy of the logic
 * here would pass forever while the real gate did something else entirely.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

const workflow = join(process.cwd(), ".github", "workflows", "linear-ticket.yml");
const lines = readFileSync(workflow, "utf8").split("\n");

const at = lines.findIndex((line) => line.trim() === "script: |");
if (at < 0) {
	console.error("check-linear-gate: no `script: |` block in linear-ticket.yml");
	process.exit(1);
}

/**
 * Keep every line that is blank or indented at least as far as the block, and
 * stop at the first shallower line that has content.
 *
 * Dedenting first and then splitting on "the next unindented line" is the
 * obvious approach and it is wrong: a comment that begins at column 0 once
 * dedented is indistinguishable from the next YAML key, so the extraction
 * silently returns one line and every case passes against almost nothing.
 */
const INDENT = " ".repeat(12);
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

if (!source.includes("setFailed") || !source.includes("no-linear")) {
	console.error("check-linear-gate: extracted script does not look like the gate — extraction has drifted");
	process.exit(1);
}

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
	console.error(`\ncheck-linear-gate: ${wrong} case(s) behave differently from the specification above.`);
	process.exit(1);
}
console.log(`Linear gate check passed (${cases.length} cases).`);
