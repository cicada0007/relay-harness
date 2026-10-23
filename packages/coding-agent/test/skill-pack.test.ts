/**
 * Skill packs (D-94): a pack built from accepted skills is a folder of Agent Skills plus a manifest, and it loads back
 * in the harness the ways a person loads skills: `--skill <pack>`, and a local package. Its hashes are relay.arch's.
 */

import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runSkillsCommand } from "../src/cli/skills-command.js";
import { getBundledSkillsDir } from "../src/config.js";
import { relayArch } from "../src/core/arch/arch.js";
import { DefaultPackageManager } from "../src/core/package-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { loadSkills } from "../src/core/skills.js";
import {
	acceptedSkills,
	buildSkillPack,
	chooseSkills,
	PACK_MANIFEST,
	readSkillPack,
	type SkillPackManifest,
} from "../src/core/teaching/skill-pack.js";

let scratch: string;
let agentDir: string;
let cwd: string;

beforeEach(() => {
	scratch = realpathSync(mkdtempSync(join(tmpdir(), "skill-pack-")));
	agentDir = join(scratch, "agent");
	cwd = join(scratch, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	rmSync(scratch, { recursive: true, force: true });
});

function writeSkill(dir: string, name: string, description = `What ${name} does.`): void {
	mkdirSync(join(dir, name), { recursive: true });
	writeFileSync(
		join(dir, name, "SKILL.md"),
		`---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nSteps.\n`,
	);
}

function packBase(name = "relay-base"): { dir: string; manifest: SkillPackManifest } {
	const accepted = acceptedSkills({ bundledDir: getBundledSkillsDir(), agentDir });
	return buildSkillPack({
		name,
		parent: scratch,
		skills: chooseSkills(accepted, []),
		createdBy: "Relay test",
		now: 0,
	});
}

describe("a skill pack", () => {
	it("holds every base skill, with relay.arch's hash for each", () => {
		const { dir, manifest } = packBase();
		const shipped = relayArch().skills;
		expect(manifest).toMatchObject({
			schema: 1,
			format: "agent-skills",
			name: "relay-base",
			createdBy: "Relay test",
		});
		expect(manifest.skills.map((skill) => skill.name)).toEqual(shipped.map((skill) => skill.name));
		for (const skill of manifest.skills) {
			const arch = shipped.find((entry) => entry.name === skill.name)!;
			expect({ files: skill.files, sha256: skill.sha256 }).toEqual({ files: arch.files, sha256: arch.sha256 });
			expect(skill).toMatchObject({ path: `skills/${skill.name}`, from: "base" });
		}
		// The pack's root holds the manifest and the skills, and no Markdown a `--skill` load would read as a skill.
		expect(readdirSync(dir).sort()).toEqual([PACK_MANIFEST, "skills"]);
		expect(readSkillPack(dir).problems).toEqual([]);
	});

	it("loads back in the harness with --skill, every skill under its own name and words", () => {
		const { dir, manifest } = packBase();
		const loaded = loadSkills({ cwd, agentDir, skillPaths: [dir], includeDefaults: false });
		expect(loaded.diagnostics.filter((diagnostic) => diagnostic.type !== "collision")).toEqual([]);
		expect(loaded.skills.map((skill) => [skill.name, skill.description]).sort()).toEqual(
			manifest.skills.map((skill) => [skill.name, skill.description]).sort(),
		);
		for (const skill of loaded.skills) expect(skill.baseDir).toBe(join(dir, "skills", skill.name));
	});

	it("loads back in the harness as a local package", async () => {
		const { dir, manifest } = packBase();
		const settingsManager = SettingsManager.inMemory({ packages: [dir] });
		const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager, bundledSkillsDir: null });
		const resolved = await packageManager.resolve();
		const fromPack = resolved.skills.filter((skill) => skill.path.startsWith(join(dir, "skills")) && skill.enabled);
		expect(fromPack.map((skill) => skill.path).sort()).toEqual(
			manifest.skills.map((skill) => join(dir, skill.path, "SKILL.md")).sort(),
		);
	});

	it("says when a skill's files are not the ones the manifest lists", () => {
		const { dir, manifest } = packBase();
		const first = manifest.skills[0]!;
		appendFileSync(join(dir, first.path, "SKILL.md"), "\nOne more line.\n");
		expect(readSkillPack(dir).problems).toEqual([`${first.name}: its files are not the ones the manifest lists.`]);
	});

	it("takes the person's own skill by name over the base one, and refuses a name nobody has", () => {
		writeSkill(join(agentDir, "skills"), "websearch", "My own search.");
		writeSkill(join(agentDir, "skills"), "deploy-notes");
		const accepted = acceptedSkills({ bundledDir: getBundledSkillsDir(), agentDir });
		const chosen = chooseSkills(accepted, ["websearch", "deploy-notes", "skill-creator"]);
		expect(chosen.map((skill) => [skill.name, skill.from])).toEqual([
			["deploy-notes", "yours"],
			["skill-creator", "base"],
			["websearch", "yours"],
		]);
		expect(() => chooseSkills(accepted, ["no-such-skill"])).toThrow("No accepted skill is called no-such-skill.");
	});

	it("refuses a folder that is already there and a name that is not a skill's", () => {
		packBase();
		expect(() => packBase()).toThrow("is already there");
		expect(() => packBase("Relay Base")).toThrow("A pack's name is lowercase letters");
	});
});

describe("relay skills pack", () => {
	it("builds a pack of the named skills and says how to load it", async () => {
		writeSkill(join(agentDir, "skills"), "deploy-notes");
		const lines: string[] = [];
		const code = await runSkillsCommand(["pack", "my-tools", "--skill", "deploy-notes", "--out", scratch], {
			agentDir,
			print: (line) => lines.push(line),
			now: 0,
		});
		expect(code).toBe(0);
		expect(lines[0]).toBe(`Packed 1 skill into ${join(scratch, "my-tools")}:`);
		expect(lines[1]).toBe("  deploy-notes  yours, 1 files");
		const { manifest, problems } = readSkillPack(join(scratch, "my-tools"));
		expect(problems).toEqual([]);
		expect(manifest?.skills.map((skill) => skill.name)).toEqual(["deploy-notes"]);
	});

	it("refuses anything but pack", async () => {
		await expect(runSkillsCommand(["list"], { agentDir })).rejects.toThrow('Unknown skills command "list"');
	});
});
