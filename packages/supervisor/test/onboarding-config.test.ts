import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyBlueprint, type Blueprint, loadBlueprint, saveBlueprint } from "../src/onboarding/blueprint.js";
import {
	blueprintPath,
	clearGitHubToken,
	githubTokenFile,
	harnessHome,
	loadConfig,
	repoCheckoutPath,
	resolveGitHubToken,
	saveConfig,
	saveGitHubToken,
} from "../src/onboarding/config.js";
import type { QueueFile } from "../src/types.js";

describe("harness config", () => {
	let home: string;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "harness-home-"));
	});

	afterEach(() => {
		rmSync(home, { recursive: true, force: true });
	});

	it("resolves paths under the harness home", () => {
		expect(harnessHome({ RELAY_HARNESS_HOME: "/x/h" })).toBe("/x/h");
		expect(harnessHome({})).toMatch(/\.relay\/harness$/);
		expect(repoCheckoutPath("/h", "acme/app")).toBe("/h/repos/acme/app");
		expect(blueprintPath("/h", "acme/app")).toBe("/h/blueprints/acme/app.yaml");
	});

	it("starts empty and round-trips a private config file", async () => {
		expect(await loadConfig(home)).toEqual({ version: 1, repos: {} });

		await saveConfig(home, {
			version: 1,
			github: { source: "gh", login: "octocat" },
			repos: { "acme/app": { fullName: "acme/app", path: "/r", defaultBranch: "main", addedAt: 1 } },
			lastRepo: "acme/app",
		});

		expect((await loadConfig(home)).github?.login).toBe("octocat");
		expect(statSync(join(home, "config.json")).mode & 0o777).toBe(0o600);
	});

	it("rejects a config it does not understand", async () => {
		writeFileSync(join(home, "config.json"), JSON.stringify({ version: 9 }));
		await expect(loadConfig(home)).rejects.toThrow("Unrecognized harness config");
	});

	it("stores device and pasted tokens privately and reads env tokens fresh", async () => {
		await saveGitHubToken(home, "  gho_device  ");

		expect(await resolveGitHubToken(home, "device")).toBe("gho_device");
		expect(await resolveGitHubToken(home, "token")).toBe("gho_device");
		expect(statSync(githubTokenFile(home)).mode & 0o777).toBe(0o600);

		await clearGitHubToken(home);
		expect(await resolveGitHubToken(home, "device")).toBeUndefined();

		const previous = process.env.RELAY_GITHUB_TOKEN;
		process.env.RELAY_GITHUB_TOKEN = "ghp_env";
		try {
			expect(await resolveGitHubToken(home, "env")).toBe("ghp_env");
		} finally {
			if (previous === undefined) delete process.env.RELAY_GITHUB_TOKEN;
			else process.env.RELAY_GITHUB_TOKEN = previous;
		}
	});
});

describe("blueprints", () => {
	let dir: string;

	const blueprint: Blueprint = {
		version: 1,
		repo: "acme/app",
		runtime: "node 22",
		setup: ["pnpm install --frozen-lockfile"],
		gates: ["pnpm run test", "pnpm run lint"],
		build: "pnpm run build",
		services: ["postgres (compose.yaml)"],
		secrets: ["DATABASE_URL"],
		notes: ["Integration tests need postgres."],
		verifiedAt: "2026-09-14T10:00:00.000Z",
	};

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "blueprint-"));
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("round-trips through YAML and applies to a queue", async () => {
		const path = join(dir, "acme", "app.yaml");
		await saveBlueprint(path, blueprint);

		const loaded = await loadBlueprint(path);
		const queue: QueueFile = { version: 1, baseBranch: "origin/main", defaultGates: [], nextId: 1, tasks: [] };
		applyBlueprint(queue, loaded as Blueprint);

		expect(loaded).toEqual(blueprint);
		expect(queue.setup).toEqual(["pnpm install --frozen-lockfile"]);
		expect(queue.defaultGates).toEqual(["pnpm run test", "pnpm run lint"]);
	});

	it("returns undefined when missing and rejects malformed files", async () => {
		expect(await loadBlueprint(join(dir, "missing.yaml"))).toBeUndefined();

		writeFileSync(join(dir, "bad.yaml"), "version: 1\nrepo: acme/app\ngates: pnpm test\n");
		await expect(loadBlueprint(join(dir, "bad.yaml"))).rejects.toThrow("Invalid blueprint");
	});
});
