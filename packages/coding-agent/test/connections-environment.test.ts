/**
 * The environment store (Connections §4) and `relay env`: where it is and how private, which names it takes, the
 * repository-over-global precedence, the commands a session starts getting it as it is now, the kernel being told
 * where it is, and `relay env` never taking or printing a value on the command line.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runEnvCommand } from "../src/cli/env-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	environmentFor,
	environmentForFolder,
	environmentPath,
	envNameProblem,
	kernelEnvironmentPointer,
	listEnvironment,
	mcpTokenEnvName,
	readEnvironmentStore,
	removeEnvironmentValue,
	repoOfFolder,
	setEnvironmentValue,
} from "../src/core/connections/environment.js";
import { runMcpManagementCommand } from "../src/core/mcp/mcp-command.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createLocalBashOperations } from "../src/core/tools/bash.js";

let root: string;
let agentDir: string;
const savedAgentDir = process.env[ENV_AGENT_DIR];

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-env-")));
	agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
	if (savedAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = savedAgentDir;
	rmSync(root, { recursive: true, force: true });
});

function gitRepo(name: string, remote?: string): string {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: dir });
	if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
	return dir;
}

describe("the environment store", () => {
	it("keeps values in a private file, with times beside them, and lists names only", () => {
		setEnvironmentValue(agentDir, { scope: "global", name: "STRIPE_SECRET_KEY", value: "sk_test_global", now: 1000 });
		setEnvironmentValue(agentDir, {
			scope: "octo/app",
			name: "DATABASE_URL",
			value: "postgres://u:p@db/app",
			now: 2000,
		});
		expect(statSync(environmentPath(agentDir)).mode & 0o777).toBe(0o600);
		const file = JSON.parse(readFileSync(environmentPath(agentDir), "utf8"));
		expect(file.global).toEqual({ STRIPE_SECRET_KEY: "sk_test_global" });
		expect(file.repos).toEqual({ "octo/app": { DATABASE_URL: "postgres://u:p@db/app" } });
		expect(file.updatedAt.repos["octo/app"].DATABASE_URL).toBe(new Date(2000).toISOString());
		const listed = listEnvironment(agentDir);
		expect(listed).toEqual([
			{ name: "STRIPE_SECRET_KEY", scope: "global", updatedAt: new Date(1000).toISOString() },
			{ name: "DATABASE_URL", scope: "octo/app", updatedAt: new Date(2000).toISOString() },
		]);
		expect(JSON.stringify(listed)).not.toContain("sk_test_global");
	});

	it("puts the repository's value over the global one, and matches the repository without case", () => {
		setEnvironmentValue(agentDir, { scope: "global", name: "DATABASE_URL", value: "global-db" });
		setEnvironmentValue(agentDir, { scope: "global", name: "ONLY_GLOBAL", value: "g" });
		setEnvironmentValue(agentDir, { scope: "Octo/App", name: "DATABASE_URL", value: "repo-db" });
		expect(environmentFor(agentDir, "octo/app")).toEqual({ DATABASE_URL: "repo-db", ONLY_GLOBAL: "g" });
		expect(environmentFor(agentDir, "other/repo")).toEqual({ DATABASE_URL: "global-db", ONLY_GLOBAL: "g" });
		expect(environmentFor(agentDir, undefined)).toEqual({ DATABASE_URL: "global-db", ONLY_GLOBAL: "g" });
	});

	it("removes a variable, and the repository's scope with its last one", () => {
		setEnvironmentValue(agentDir, { scope: "octo/app", name: "A", value: "1" });
		expect(removeEnvironmentValue(agentDir, { scope: "octo/app", name: "A" })).toBe(true);
		expect(removeEnvironmentValue(agentDir, { scope: "octo/app", name: "A" })).toBe(false);
		expect(readEnvironmentStore(agentDir).repos).toEqual({});
		expect(readEnvironmentStore(agentDir).updatedAt.repos).toEqual({});
	});

	it("refuses names the shell or Relay depends on, and bad names, scopes and values, in plain words", () => {
		expect(envNameProblem("PATH")).toContain("belongs to this machine's shell");
		expect(envNameProblem("RELAY_CODING_AGENT_DIR")).toContain("one of Relay's own settings");
		// The MCP token is Relay's to write, never a person's.
		expect(envNameProblem(mcpTokenEnvName("docs-server"), { mcpToken: true })).toBeUndefined();
		expect(envNameProblem(mcpTokenEnvName("docs-server"))).toContain("one of Relay's own settings");
		expect(mcpTokenEnvName("docs-server")).toBe("RELAY_MCP_DOCS_SERVER_TOKEN");
		expect(envNameProblem("1BAD")).toContain("not a variable name");
		expect(envNameProblem("A".repeat(65))).toContain("at most 64");
		expect(() => setEnvironmentValue(agentDir, { scope: "octo", name: "A", value: "1" })).toThrow("owner/name");
		expect(() => setEnvironmentValue(agentDir, { scope: "../x", name: "A", value: "1" })).toThrow("owner/name");
		expect(() => setEnvironmentValue(agentDir, { scope: "global", name: "A", value: "" })).toThrow("empty");
		expect(() => setEnvironmentValue(agentDir, { scope: "global", name: "A", value: "a\0b" })).toThrow("NUL");
	});

	it("reads a damaged or hand-edited file as what is valid in it", () => {
		const path = environmentPath(agentDir);
		execFileSync("sh", [
			"-c",
			`printf '%s' '{"global":{"OK":"1","PATH":"/x","bad name":"2","N":3},"repos":{"nope":{"A":"1"}}}' > '${path}'`,
		]);
		expect(readEnvironmentStore(agentDir).global).toEqual({ OK: "1" });
		expect(readEnvironmentStore(agentDir).repos).toEqual({});
		execFileSync("sh", ["-c", `printf 'not json' > '${path}'`]);
		expect(environmentFor(agentDir, "octo/app")).toEqual({});
	});
});

describe("what a session's commands start with", () => {
	it("knows a folder's GitHub repository from its origin", () => {
		expect(repoOfFolder(gitRepo("a", "https://github.com/octo/app.git"))).toBe("octo/app");
		expect(repoOfFolder(gitRepo("b", "git@github.com:Octo/Other.git"))).toBe("Octo/Other");
		expect(repoOfFolder(gitRepo("c"))).toBeUndefined();
		expect(repoOfFolder(join(root, "nowhere"))).toBeUndefined();
	});

	it("gives a shell command the store as it is when it starts", async () => {
		process.env[ENV_AGENT_DIR] = agentDir;
		const repo = gitRepo("app", "https://github.com/octo/app.git");
		setEnvironmentValue(agentDir, { scope: "global", name: "TEST_GLOBAL_VALUE", value: "g1" });
		setEnvironmentValue(agentDir, {
			scope: "octo/app",
			name: "RELAY_MCP_X_TOKEN",
			value: "repo-only",
			mcpToken: true,
		});
		const run = async (cwd: string) => {
			let out = "";
			await createLocalBashOperations().exec('printf "%s|%s" "$TEST_GLOBAL_VALUE" "$RELAY_MCP_X_TOKEN"', cwd, {
				onData: (data) => {
					out += data.toString();
				},
			});
			return out;
		};
		expect(await run(repo)).toBe("g1|repo-only");
		expect(await run(root)).toBe("g1|");
		setEnvironmentValue(agentDir, { scope: "global", name: "TEST_GLOBAL_VALUE", value: "g2" });
		expect(await run(repo)).toBe("g2|repo-only");
		// The process itself never gets them: Relay's own sign-ins read its own environment.
		expect(process.env.TEST_GLOBAL_VALUE).toBeUndefined();
	});

	it("tells a kernel where the store is and which repository it works on, never a value", () => {
		setEnvironmentValue(agentDir, { scope: "global", name: "SECRET_THING", value: "do-not-pass" });
		const repo = gitRepo("k", "https://github.com/octo/app.git");
		const pointer = kernelEnvironmentPointer(agentDir, repo);
		expect(pointer).toEqual({
			RELAY_ENVIRONMENT_FILE: environmentPath(agentDir),
			RELAY_ENVIRONMENT_REPO: "octo/app",
		});
		expect(JSON.stringify(pointer)).not.toContain("do-not-pass");
		expect(kernelEnvironmentPointer(agentDir, root)).toEqual({ RELAY_ENVIRONMENT_FILE: environmentPath(agentDir) });
		expect(environmentForFolder(join(root, "no-agent"), repo)).toEqual({});
	});
});

describe("relay env", () => {
	function io(value?: string) {
		const out: string[] = [];
		const err: string[] = [];
		return {
			out,
			err,
			options: {
				agentDir,
				log: (line: string) => out.push(line),
				error: (line: string) => err.push(line),
				readValue: async () => value,
				now: () => Date.parse("2026-10-03T12:00:00Z"),
			},
		};
	}

	it("sets from the prompt, lists names and scopes, and removes, never printing a value", async () => {
		const set = io("postgres://user:hunter2@db/app");
		expect(await runEnvCommand(["set", "DATABASE_URL", "--repo", "octo/app"], set.options)).toBe(0);
		expect(set.out.join("\n")).toContain("Saved DATABASE_URL for octo/app.");
		const global = io("sk_test_123");
		expect(await runEnvCommand(["set", "STRIPE_SECRET_KEY"], global.options)).toBe(0);
		expect(global.out.join("\n")).toContain("for all repositories");
		const replaced = io("sk_test_456");
		await runEnvCommand(["set", "STRIPE_SECRET_KEY"], replaced.options);
		expect(replaced.out.join("\n")).toContain("Replaced STRIPE_SECRET_KEY");
		const list = io();
		expect(await runEnvCommand(["list"], list.options)).toBe(0);
		const listed = list.out.join("\n");
		expect(listed).toMatch(/STRIPE_SECRET_KEY\s+all repos/);
		expect(listed).toMatch(/DATABASE_URL\s+octo\/app/);
		expect(listed).toContain("Values are never shown.");
		const everything = [...set.out, ...set.err, ...global.out, ...replaced.out, ...list.out].join("\n");
		for (const secret of ["hunter2", "sk_test_123", "sk_test_456"]) expect(everything).not.toContain(secret);
		const removed = io();
		expect(await runEnvCommand(["rm", "DATABASE_URL", "--repo", "octo/app"], removed.options)).toBe(0);
		expect(removed.out.join("\n")).toContain("Removed DATABASE_URL from octo/app.");
		const again = io();
		await runEnvCommand(["rm", "DATABASE_URL", "--repo", "octo/app"], again.options);
		expect(again.out.join("\n")).toContain("DATABASE_URL is not set for octo/app.");
	});

	it("never takes the value as an argument", async () => {
		const run = io("unused");
		expect(await runEnvCommand(["set", "TOKEN=abc123"], run.options)).toBe(1);
		expect(run.err.join("\n")).toContain("Give the name only: relay env set TOKEN");
		expect(run.err.join("\n")).not.toContain("abc123");
		expect(listEnvironment(agentDir)).toEqual([]);
		expect(await runEnvCommand(["set", "A", "B"], io("x").options)).toBe(1);
	});

	it("refuses a bad name, scope or empty value, and saves nothing when the prompt is abandoned", async () => {
		const path = io("x");
		expect(await runEnvCommand(["set", "PATH"], path.options)).toBe(1);
		expect(path.err.join("\n")).toContain("belongs to this machine's shell");
		const scope = io("x");
		expect(await runEnvCommand(["set", "A", "--repo", "nope"], scope.options)).toBe(1);
		expect(scope.err.join("\n")).toContain("owner/name");
		const empty = io("");
		expect(await runEnvCommand(["set", "A"], empty.options)).toBe(1);
		expect(empty.err.join("\n")).toContain("empty");
		const abandoned = io(undefined);
		expect(await runEnvCommand(["set", "A"], abandoned.options)).toBe(1);
		expect(abandoned.err.join("\n")).toContain("Nothing saved.");
		expect(listEnvironment(agentDir)).toEqual([]);
		const unknown = io();
		expect(await runEnvCommand(["show"], unknown.options)).toBe(1);
		expect(unknown.err.join("\n")).toContain("Unknown env command: show");
	});
});

describe("relay mcp remove", () => {
	it("removes the token a server added from relayevals.com kept in the store, and leaves a variable you named", async () => {
		const settings = SettingsManager.inMemory({
			mcpServers: {
				docs: { type: "http", url: "https://docs.test/mcp", bearerTokenEnvVar: "RELAY_MCP_DOCS_TOKEN" },
				mine: { type: "http", url: "https://mine.test/mcp", bearerTokenEnvVar: "MY_TOKEN" },
			},
		});
		setEnvironmentValue(agentDir, { scope: "global", name: "RELAY_MCP_DOCS_TOKEN", value: "t1", mcpToken: true });
		setEnvironmentValue(agentDir, { scope: "global", name: "MY_TOKEN", value: "t2" });
		const auth = AuthStorage.inMemory();
		await runMcpManagementCommand(["remove", "docs"], settings, auth, agentDir);
		await runMcpManagementCommand(["remove", "mine"], settings, auth, agentDir);
		expect(readEnvironmentStore(agentDir).global).toEqual({ MY_TOKEN: "t2" });
	});
});

describe("names that change how programs start", () => {
	const startup = [
		"NODE_OPTIONS",
		"BASH_ENV",
		"ENV",
		"ZDOTDIR",
		"PROMPT_COMMAND",
		"PYTHONSTARTUP",
		"PYTHONHOME",
		"PERL5OPT",
		"RUBYOPT",
		"DYLD_INSERT_LIBRARIES",
		"DYLD_LIBRARY_PATH",
		"LD_PRELOAD",
		"LD_LIBRARY_PATH",
	];

	it("are refused by the store, in plain words, and so is every RELAY_ name a person tries", () => {
		for (const name of startup) {
			expect(envNameProblem(name), name).toBe(`${name} changes how programs start; Relay does not set it for you.`);
			expect(() => setEnvironmentValue(agentDir, { scope: "global", name, value: "x" }), name).toThrow(
				"changes how programs start",
			);
		}
		for (const name of ["RELAY_SERVER", "RELAY_MCP_DOCS_TOKEN", "PI_OFFLINE"]) {
			expect(envNameProblem(name), name).toContain("one of Relay's own settings");
		}
		// Names that only look alike are a product's own.
		for (const name of ["ENVIRONMENT", "NODE_ENV", "LDAP_URL", "PYTHONPATH_EXTRA", "MY_LD_PRELOAD"]) {
			expect(envNameProblem(name), name).toBeUndefined();
		}
		expect(listEnvironment(agentDir)).toEqual([]);
	});

	it("are refused by relay env set before the value is even asked for", async () => {
		for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "RELAY_MCP_DOCS_TOKEN"]) {
			const err: string[] = [];
			let asked = false;
			const code = await runEnvCommand(["set", name], {
				agentDir,
				log: () => undefined,
				error: (line) => err.push(line),
				readValue: async () => {
					asked = true;
					return "x";
				},
			});
			expect(code, name).toBe(1);
			expect(asked, name).toBe(false);
			expect(err.join("\n"), name).toMatch(/changes how programs start|one of Relay's own settings/u);
		}
		expect(listEnvironment(agentDir)).toEqual([]);
	});

	it("are never read from a store file that holds them", () => {
		execFileSync("sh", [
			"-c",
			`printf '%s' '{"global":{"NODE_OPTIONS":"--require x","LD_PRELOAD":"x","RELAY_MCP_DOCS_TOKEN":"t","OK":"1"}}' > '${environmentPath(agentDir)}'`,
		]);
		expect(environmentFor(agentDir, undefined)).toEqual({ RELAY_MCP_DOCS_TOKEN: "t", OK: "1" });
	});
});
