import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
	ASK_TO_START_CHOICES,
	askToStartOf,
	readAskToStart,
	startsOnItsOwn,
} from "../src/modes/interactive/components/ask-to-start.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(config?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "ask-"));
	made.push(dir);
	execFileSync("git", ["init", "-q"], { cwd: dir });
	if (config !== undefined) {
		mkdirSync(join(dir, ".relay"), { recursive: true });
		writeFileSync(join(dir, ".relay", "config.toml"), config);
	}
	return dir;
}

describe("ask to start", () => {
	test("never is the default: no config, no row, or a value it does not know", () => {
		expect(ASK_TO_START_CHOICES[0]).toBe("never");
		expect(readAskToStart(repo())).toBe("never");
		expect(readAskToStart(repo('[look]\ntheme = "auto"\n'))).toBe("never");
		expect(askToStartOf("sometimes")).toBe("never");
	});

	test("reads [tasks] ask_to_start from the repository's .relay/config.toml, from any folder in it", () => {
		const dir = repo('[look]\nask_to_start = "every"\n\n[tasks]\n# asked first\nask_to_start = "hard"\n');
		mkdirSync(join(dir, "src"));
		expect(readAskToStart(dir)).toBe("hard");
		expect(readAskToStart(join(dir, "src"))).toBe("hard");
		expect(readAskToStart(repo('[tasks]\nask_to_start = "every"\n'))).toBe("every");
	});

	test("hard asks for hard tasks only; every always asks; never never does", () => {
		expect(startsOnItsOwn("never", "hard")).toBe(true);
		expect(startsOnItsOwn("hard", "medium")).toBe(true);
		expect(startsOnItsOwn("hard", "hard")).toBe(false);
		expect(startsOnItsOwn("every", "easy")).toBe(false);
	});
});
