/**
 * SKILL PACKS (D-94): skills any agent can load, in the Agent Skills format the harness already reads.
 *
 * A pack is a folder:
 *
 *     <name>/
 *       skill-pack.json        the manifest: the pack's name, when and by what it was made, and each skill's name,
 *                              description, folder, file count and sha256
 *       skills/<skill>/SKILL.md  each skill exactly as Agent Skills defines it (frontmatter `name` equal to its folder,
 *       skills/<skill>/...       and `description`), with every file it ships
 *
 * Nothing else: no README at the pack's root, because Relay reads a root `.md` file given with `--skill` as a skill.
 * The format needs nothing beyond Agent Skills: each `skills/<skill>/` folder can be copied into any agent's skills
 * folder (`~/.relay/agent/skills`, `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`), and Relay loads the whole
 * pack as a package (`relay package install <pack>`, the `skills/` folder by convention), with `--skill <pack>`, or
 * from a settings `skills` entry. The manifest is for checking: a skill's sha256 is computed over its files the way
 * relay.arch hashes the skills Relay ships (D-91), so a packed base skill can be checked against the release.
 *
 * `relay skills pack <name>` builds one from accepted skills: Relay's base skills (each reached Relay through the
 * gate), and, by name, skills in the person's own skills folder.
 */

import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadSkillsFromDir, type Skill } from "../skills.js";

export const PACK_MANIFEST = "skill-pack.json";
export const PACK_SKILLS_DIR = "skills";

export interface PackedSkill {
	name: string;
	description: string;
	/** The skill's folder inside the pack, `skills/<name>`. */
	path: string;
	files: number;
	/** sha256 over the skill's files, as relay.arch hashes a shipped skill. */
	sha256: string;
	/** `base`: shipped with Relay; `yours`: from the person's own skills folder. */
	from: "base" | "yours";
}

export interface SkillPackManifest {
	schema: 1;
	format: "agent-skills";
	name: string;
	createdAt: string;
	createdBy: string;
	skills: PackedSkill[];
}

/** A skill that may go in a pack: one Relay loads from a folder of its own. */
export interface AcceptedSkill {
	name: string;
	description: string;
	dir: string;
	from: "base" | "yours";
}

/** What a skill folder can hold that is not the skill, as relay.arch leaves out: caches, environments, lock files. */
const JUNK = new Set(["__pycache__", ".venv", "node_modules", ".DS_Store", "uv.lock"]);

function isJunk(name: string): boolean {
	return JUNK.has(name) || name.endsWith(".pyc") || name.endsWith(".egg-info");
}

/** Every file of a skill, relative to its folder and sorted. Symbolic links are not followed or copied. */
function skillFiles(dir: string, under = ""): string[] {
	return readdirSync(join(dir, under), { withFileTypes: true })
		.flatMap((entry) => {
			if (isJunk(entry.name)) return [];
			const path = under ? `${under}/${entry.name}` : entry.name;
			if (entry.isDirectory()) return skillFiles(dir, path);
			return entry.isFile() ? [path] : [];
		})
		.sort();
}

/** The skill's hash: each file's path, a NUL, its bytes, a NUL, in path order (relay.arch's scheme, D-91). */
export function skillFolderHash(dir: string): { files: string[]; sha256: string } {
	const files = skillFiles(dir);
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(file);
		hash.update("\0");
		hash.update(readFileSync(join(dir, file)));
		hash.update("\0");
	}
	return { files, sha256: hash.digest("hex") };
}

/** A pack's name, by the rules for a skill's: lowercase letters, digits and single hyphens, at most 64. */
export function checkPackName(name: string): void {
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) || name.length > 64) {
		throw new Error(
			`A pack's name is lowercase letters, digits and single hyphens, at most 64 characters, like "relay-base". Not "${name}".`,
		);
	}
}

function folderSkills(skills: readonly Skill[], from: AcceptedSkill["from"]): AcceptedSkill[] {
	return skills
		.filter((skill) => skill.filePath.endsWith("/SKILL.md") || skill.filePath.endsWith("\\SKILL.md"))
		.map((skill) => ({ name: skill.name, description: skill.description, dir: skill.baseDir, from }));
}

/**
 * The skills a pack may hold: the base skills in `bundledDir`, and the person's own folder skills in
 * `<agentDir>/skills`. A skill that does not load (no description, a name that is not its folder's) is not one.
 */
export function acceptedSkills(input: { bundledDir: string; agentDir: string }): {
	base: AcceptedSkill[];
	yours: AcceptedSkill[];
} {
	const base = loadSkillsFromDir({ dir: input.bundledDir, source: "builtin" }).skills.filter(
		(skill) => skill.name === skill.baseDir.split(/[\\/]/u).pop(),
	);
	const yours = loadSkillsFromDir({ dir: join(input.agentDir, "skills"), source: "user" }).skills.filter(
		(skill) => skill.name === skill.baseDir.split(/[\\/]/u).pop(),
	);
	return { base: folderSkills(base, "base"), yours: folderSkills(yours, "yours") };
}

/**
 * Which skills `relay skills pack` takes: every base skill, or the ones named, each from the person's own folder when
 * they have one by that name (as Relay itself loads it), else the base one.
 */
export function chooseSkills(
	accepted: { base: AcceptedSkill[]; yours: AcceptedSkill[] },
	names: readonly string[],
): AcceptedSkill[] {
	if (names.length === 0) return [...accepted.base].sort((left, right) => left.name.localeCompare(right.name));
	const chosen: AcceptedSkill[] = [];
	const unknown: string[] = [];
	for (const name of [...new Set(names)]) {
		const skill =
			accepted.yours.find((entry) => entry.name === name) ?? accepted.base.find((entry) => entry.name === name);
		if (skill) chosen.push(skill);
		else unknown.push(name);
	}
	if (unknown.length > 0) {
		const all = [...new Set([...accepted.base, ...accepted.yours].map((skill) => skill.name))].sort();
		throw new Error(`No accepted skill is called ${unknown.join(", ")}. The ones there are: ${all.join(", ")}.`);
	}
	return chosen.sort((left, right) => left.name.localeCompare(right.name));
}

/** Writes `<parent>/<name>/`: the manifest and each skill's files. Refuses a folder that is already there. */
export function buildSkillPack(input: {
	name: string;
	parent: string;
	skills: readonly AcceptedSkill[];
	createdBy: string;
	now?: number;
}): { dir: string; manifest: SkillPackManifest } {
	checkPackName(input.name);
	if (input.skills.length === 0) throw new Error("A pack needs at least one skill.");
	const dir = resolve(input.parent, input.name);
	if (existsSync(dir)) throw new Error(`${dir} is already there. Choose another name or folder, or remove it first.`);
	const packed: PackedSkill[] = [];
	for (const skill of input.skills) {
		const { files, sha256 } = skillFolderHash(skill.dir);
		const target = join(dir, PACK_SKILLS_DIR, skill.name);
		for (const file of files) {
			mkdirSync(join(target, file, ".."), { recursive: true });
			copyFileSync(join(skill.dir, file), join(target, file));
		}
		packed.push({
			name: skill.name,
			description: skill.description,
			path: `${PACK_SKILLS_DIR}/${skill.name}`,
			files: files.length,
			sha256,
			from: skill.from,
		});
	}
	const manifest: SkillPackManifest = {
		schema: 1,
		format: "agent-skills",
		name: input.name,
		createdAt: new Date(input.now ?? Date.now()).toISOString(),
		createdBy: input.createdBy,
		skills: packed,
	};
	writeFileSync(join(dir, PACK_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
	return { dir, manifest };
}

/**
 * Reads a pack and checks it: the manifest's shape, and that each skill it lists is there, loads as an Agent Skill
 * under its own name, and still has the files and hash the manifest says. `problems` is empty for a sound pack.
 */
export function readSkillPack(dir: string): { manifest?: SkillPackManifest; problems: string[] } {
	const problems: string[] = [];
	let manifest: SkillPackManifest | undefined;
	try {
		manifest = JSON.parse(readFileSync(join(dir, PACK_MANIFEST), "utf8")) as SkillPackManifest;
	} catch {
		return { problems: [`${PACK_MANIFEST} is missing or is not JSON.`] };
	}
	if (manifest?.schema !== 1 || manifest.format !== "agent-skills" || !Array.isArray(manifest.skills)) {
		return { problems: [`${PACK_MANIFEST} is not a schema 1 agent-skills pack.`] };
	}
	const loaded = new Map(
		loadSkillsFromDir({ dir: join(dir, PACK_SKILLS_DIR), source: "path" }).skills.map((skill) => [skill.name, skill]),
	);
	for (const entry of manifest.skills) {
		const skillDir = join(dir, entry.path);
		if (relative(dir, skillDir).startsWith("..") || entry.path !== `${PACK_SKILLS_DIR}/${entry.name}`) {
			problems.push(`${entry.name}: its path ${entry.path} is not skills/${entry.name}.`);
			continue;
		}
		if (!existsSync(join(skillDir, "SKILL.md"))) {
			problems.push(`${entry.name}: there is no ${entry.path}/SKILL.md.`);
			continue;
		}
		if (!loaded.has(entry.name)) problems.push(`${entry.name}: it does not load as an Agent Skill.`);
		const { files, sha256 } = skillFolderHash(skillDir);
		if (files.length !== entry.files || sha256 !== entry.sha256) {
			problems.push(`${entry.name}: its files are not the ones the manifest lists.`);
		}
	}
	for (const name of loaded.keys()) {
		if (!manifest.skills.some((entry) => entry.name === name))
			problems.push(`${name}: in the pack, not in the manifest.`);
	}
	return { manifest, problems };
}
