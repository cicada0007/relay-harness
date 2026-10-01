/**
 * A skill (or prompt, or theme) warning is said once for the file as it is, not on every start: the founder's TUI
 * printed "[Skill warning] ... description is required" at each start for a file he had not touched.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeUnshownResourceWarnings } from "../src/core/shown-resource-warnings.js";
import { loadSkillsFromDir } from "../src/core/skills.js";

let dir: string;
let agentDir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "rl-warn-"));
	agentDir = join(dir, "agent");
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function skillWithoutDescription(): string {
	const skillDir = join(dir, "skills", "pinloop");
	mkdirSync(skillDir, { recursive: true });
	const path = join(skillDir, "SKILL.md");
	writeFileSync(path, "---\nname: pinloop\n---\n\nLoop until the pin holds.\n");
	return path;
}

describe("a skill with no description", () => {
	it("says what to add and where, and that the skill is not loaded", () => {
		const path = skillWithoutDescription();
		const { skills, diagnostics } = loadSkillsFromDir({ dir: join(dir, "skills"), source: "user" });
		expect(skills).toEqual([]);
		expect(diagnostics).toEqual([
			{
				type: "warning",
				path,
				message:
					'description is required, so this skill is not loaded. Add a line like "description: what it does and when to use it" to the frontmatter between the --- lines at the top of this file.',
			},
		]);
	});

	it("is said on the first start only while the file is unchanged, and again once it changes", () => {
		const path = skillWithoutDescription();
		const load = () => loadSkillsFromDir({ dir: join(dir, "skills"), source: "user" }).diagnostics;
		expect(takeUnshownResourceWarnings(load(), agentDir)).toHaveLength(1);
		expect(takeUnshownResourceWarnings(load(), agentDir)).toEqual([]);
		expect(takeUnshownResourceWarnings(load(), agentDir)).toEqual([]);
		// Edited (still without a description): said again, once.
		writeFileSync(path, "---\nname: pinloop\n---\n\nLoop until the pin holds, twice.\n");
		utimesSync(path, new Date(), new Date(Date.now() + 5_000));
		expect(takeUnshownResourceWarnings(load(), agentDir)).toHaveLength(1);
		expect(takeUnshownResourceWarnings(load(), agentDir)).toEqual([]);
	});

	it("never holds back an error, and shows a warning fixed and brought back again", () => {
		const error = { type: "error", message: "failed to parse", path: join(dir, "x.md") };
		const warning = { type: "warning", message: "name is odd", path: join(dir, "y.md") };
		expect(takeUnshownResourceWarnings([error, warning], agentDir)).toEqual([error, warning]);
		expect(takeUnshownResourceWarnings([error, warning], agentDir)).toEqual([error]);
		// Fixed: nothing to say, and the record forgets it.
		expect(takeUnshownResourceWarnings([], agentDir)).toEqual([]);
		expect(takeUnshownResourceWarnings([warning], agentDir)).toEqual([warning]);
	});

	it("shows every warning when the record cannot be written", () => {
		const warning = { type: "warning", message: "name is odd" };
		writeFileSync(join(dir, "not-a-dir"), "");
		const unwritable = join(dir, "not-a-dir", "agent");
		expect(takeUnshownResourceWarnings([warning], unwritable)).toEqual([warning]);
		expect(takeUnshownResourceWarnings([warning], unwritable)).toEqual([warning]);
	});
});
