/**
 * Connect AI, found not chosen (D-81, amended 24 Oct 2026): the order an AI already on this computer is offered in,
 * the one question's words, and the two probes against stand-ins: a `claude` on the PATH that answers `auth status`
 * as Claude Code does, and a Codex home with or without a login. No Claude, Codex, key or network is used.
 */

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	claudeLoginOnThisComputer,
	codexLoginExists,
	type FindAiPorts,
	findExistingAi,
	foundAiLine,
	foundAiName,
} from "../src/core/found-ai.js";

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function scratch(): string {
	const dir = mkdtempSync(join(tmpdir(), "relay-found-"));
	dirs.push(dir);
	return dir;
}

function ports(overrides: Partial<FindAiPorts> = {}): FindAiPorts {
	return {
		claudePlanActive: true,
		claudeLogin: async () => undefined,
		chatgptInRelay: false,
		codexSignedIn: () => false,
		environmentKeys: [],
		...overrides,
	};
}

describe("findExistingAi", () => {
	it("offers Claude Pro/Max first, named for its plan", async () => {
		const found = await findExistingAi(
			ports({
				claudeLogin: async () => ({ account: true, subscriptionType: "max" }),
				codexSignedIn: () => true,
				environmentKeys: [{ provider: "anthropic", providerName: "Anthropic", envVar: "ANTHROPIC_API_KEY" }],
			}),
		);
		expect(found).toEqual({ kind: "claude-plan", plan: "Max" });
		expect(foundAiLine(found!)).toBe("Found Claude Max signed in on this computer.");
		expect(foundAiName(found!)).toBe("Claude Max");
	});

	it("does not offer Claude when its route is off, or when Claude Code runs on a key rather than a Claude account", async () => {
		expect(
			await findExistingAi(
				ports({ claudePlanActive: false, claudeLogin: async () => ({ account: true, subscriptionType: "pro" }) }),
			),
		).toBeUndefined();
		expect(await findExistingAi(ports({ claudeLogin: async () => ({ account: false }) }))).toBeUndefined();
		expect(
			await findExistingAi(
				ports({
					claudeLogin: async () => {
						throw new Error("claude did not answer");
					},
				}),
			),
		).toBeUndefined();
	});

	it("then ChatGPT: Relay's own sign-in, else a Codex login", async () => {
		expect(await findExistingAi(ports({ chatgptInRelay: true, codexSignedIn: () => true }))).toEqual({
			kind: "chatgpt",
			source: "relay",
		});
		const codex = await findExistingAi(ports({ codexSignedIn: () => true }));
		expect(codex).toEqual({ kind: "chatgpt", source: "codex" });
		expect(foundAiLine(codex!)).toBe("Found ChatGPT (Codex) signed in on this computer.");
	});

	it("then a key in the environment, and nothing when there is nothing", async () => {
		const key = await findExistingAi(
			ports({ environmentKeys: [{ provider: "openai", providerName: "OpenAI", envVar: "OPENAI_API_KEY" }] }),
		);
		expect(key).toEqual({ kind: "key", provider: "openai", providerName: "OpenAI", envVar: "OPENAI_API_KEY" });
		expect(foundAiLine(key!)).toBe("Found OpenAI in your environment (OPENAI_API_KEY).");
		expect(
			await findExistingAi(
				ports({
					codexSignedIn: () => {
						throw new Error("unreadable");
					},
				}),
			),
		).toBeUndefined();
	});
});

describe("the probes", () => {
	it("reads Claude Code's own `auth status` from the claude on the PATH, keeping only the account kind and plan", async () => {
		const bin = scratch();
		const agentDir = scratch();
		const claude = join(bin, "claude");
		writeFileSync(
			claude,
			`#!/bin/sh\necho '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","subscriptionType":"max","email":"dana@example.com"}'\n`,
		);
		chmodSync(claude, 0o755);
		const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: scratch() };
		expect(await claudeLoginOnThisComputer({ env, agentDir })).toEqual({ account: true, subscriptionType: "max" });

		writeFileSync(claude, `#!/bin/sh\necho '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}'\n`);
		expect(await claudeLoginOnThisComputer({ env, agentDir })).toEqual({ account: false });
	});

	it("finds no Claude where there is none", async () => {
		expect(await claudeLoginOnThisComputer({ env: { PATH: scratch(), HOME: scratch() }, agentDir: scratch() })).toBe(
			undefined,
		);
	});

	it("sees a Codex login only by its file, under CODEX_HOME or ~/.codex", () => {
		const home = scratch();
		expect(codexLoginExists({ HOME: home })).toBe(false);
		mkdirSync(join(home, ".codex"));
		writeFileSync(join(home, ".codex", "auth.json"), "{}");
		expect(codexLoginExists({ HOME: home })).toBe(true);
		const codexHome = scratch();
		expect(codexLoginExists({ HOME: home, CODEX_HOME: codexHome })).toBe(false);
	});
});
