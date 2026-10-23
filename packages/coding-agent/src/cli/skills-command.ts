/**
 * `relay skills pack <name>` (D-94): builds a skill pack, a folder any agent can load, from accepted skills: Relay's
 * base skills, or the ones named with `--skill` (the person's own skill by that name when they have one). Only while
 * teaching is switched on (`RELAY_TEACHING`); with it off there is no `relay skills` command.
 */

import { parseArgs } from "node:util";
import { APP_NAME, getAgentDir, getBundledSkillsDir, VERSION } from "../config.js";
import { acceptedSkills, buildSkillPack, chooseSkills } from "../core/teaching/skill-pack.js";

export interface SkillsCommandOptions {
	cwd?: string;
	agentDir?: string;
	bundledDir?: string;
	print?: (line: string) => void;
	now?: number;
}

export async function runSkillsCommand(args: string[], options: SkillsCommandOptions = {}): Promise<number> {
	const print = options.print ?? ((line: string) => console.log(line));
	const [command, ...rest] = args;
	if (command !== "pack") {
		throw new Error(
			`${command ? `Unknown skills command "${command}".` : "Missing skills command."} Usage: ${APP_NAME} skills pack <name> [--skill <name>]... [--out <dir>] [--json]`,
		);
	}
	const { values, positionals } = parseArgs({
		args: rest,
		strict: true,
		allowPositionals: true,
		options: { skill: { type: "string", multiple: true }, out: { type: "string" }, json: { type: "boolean" } },
	});
	const [name, extra] = positionals;
	if (!name || extra !== undefined) {
		throw new Error(`Usage: ${APP_NAME} skills pack <name> [--skill <name>]... [--out <dir>] [--json]`);
	}
	const accepted = acceptedSkills({
		bundledDir: options.bundledDir ?? getBundledSkillsDir(),
		agentDir: options.agentDir ?? getAgentDir(),
	});
	const skills = chooseSkills(accepted, values.skill ?? []);
	const { dir, manifest } = buildSkillPack({
		name,
		parent: values.out ?? options.cwd ?? process.cwd(),
		skills,
		createdBy: `Relay ${VERSION}`,
		now: options.now,
	});
	if (values.json) {
		print(JSON.stringify({ dir, manifest }, null, 2));
		return 0;
	}
	print(`Packed ${manifest.skills.length === 1 ? "1 skill" : `${manifest.skills.length} skills`} into ${dir}:`);
	for (const skill of manifest.skills)
		print(`  ${skill.name}  ${skill.from === "base" ? "base" : "yours"}, ${skill.files} files`);
	print(
		`Load it in Relay with ${APP_NAME} package install ${dir}, or copy a folder under ${dir}/skills into any agent's skills folder.`,
	);
	return 0;
}
