/**
 * Advice must name the command this binary actually installs.
 *
 * The command was `relay`, became `relay-worker` in 0.6.72, and is `relay` again
 * from 0.6.82 — which is exactly why this rule is enforced rather than
 * remembered. Each time, strings kept naming the previous one.
 *
 * The 0.6.72 rename happened because `relay` was then a DIFFERENT PRODUCT on the
 * same machine: relayevals installed a binary by that name, so advice naming
 * `relay` did not fail — it silently ran something else and printed its help. A
 * user following the instruction to the letter got `error: unknown command
 * 'shutdown'` from a program they were not using.
 *
 * That collision is gone. relayevals withdrew its `relay` alias, deliberately,
 * to hand the name back, and nothing claimed it for two releases. The agent is
 * the product a customer installs and `relay` is what they type, so it takes the
 * name; `relay-worker` remains as a second binary so that nothing already typed
 * or scripted breaks.
 *
 * So the rule is not "keep the strings updated". It is that a command name is
 * derived from the one place that declares it, and this test is what makes the
 * derivation load-bearing rather than a convention.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_NAME } from "../src/config.js";

const SRC = join(import.meta.dirname, "..", "src");

function sourceFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
		else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) out.push(full);
	}
	return out;
}

/** Comments are prose about the code, not instructions a user will type. */
function withoutComments(source: string): string {
	return source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/^\s*\/\/.*$/gmu, " ");
}

/**
 * A bare command name followed by one of this CLI's own subcommands.
 *
 * `relay-worker shutdown` does not match: the boundary after "relay" is a
 * hyphen, not the whitespace this looks for. That is the whole point — the
 * correct spelling has to pass.
 */
const SUBCOMMANDS = "shutdown|update|help|agents|package|ps|doctor|serve";
const STALE = new RegExp(`\\brelay[ \\t]+(?:${SUBCOMMANDS})\\b`, "u");

describe("advice names the command that is actually installed", () => {
	it("never tells a user to run `relay <subcommand>`, which is another product", () => {
		const offenders: string[] = [];
		for (const file of sourceFiles(SRC)) {
			const code = withoutComments(readFileSync(file, "utf8"));
			if (STALE.test(code)) offenders.push(file.slice(SRC.length + 1));
		}
		expect(offenders, `these files name a command this binary does not install: ${offenders.join(", ")}`).toEqual([]);
	});

	it("knows what the command is, so the rule above has something to be right about", () => {
		// Guards the guard: if APP_NAME ever came back "pi" or undefined, every
		// derived string would be wrong and nothing above would notice.
		expect(APP_NAME).toBe("relay");
	});
});
