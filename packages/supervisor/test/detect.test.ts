import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY } from "../src/blueprint.js";
import { detectBlueprint } from "../src/blueprint-detect.js";
import { defaultCommands, detectionSources, detectProject, proposeBlueprint } from "../src/detect.js";
import { git, initRepo, scratch } from "./helpers.js";

describe("detectProject", () => {
	let dir: string;

	const write = (path: string, content: string) => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	};

	const defaults = async () => {
		const chosen = defaultCommands(await detectProject(dir));
		return Object.fromEntries(Object.entries(chosen).map(([kind, candidate]) => [kind, candidate?.command]));
	};

	beforeEach(() => {
		dir = scratch("detect-");
	});

	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads a pnpm project's scripts, lockfile and node version", async () => {
		write(
			"package.json",
			JSON.stringify({
				scripts: { test: "vitest run", lint: "eslint .", typecheck: "tsc --noEmit", build: "tsup" },
			}),
		);
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write(".nvmrc", "v22.3.0\n");

		const detection = await detectProject(dir);

		expect(detection.stack).toEqual(["Node (pnpm)"]);
		expect(detection.runtime).toBe("node 22.3.0");
		expect(await defaults()).toEqual({
			setup: "pnpm install --frozen-lockfile",
			test: "pnpm run test",
			lint: "pnpm run lint",
			typecheck: "pnpm run typecheck",
			build: "pnpm run build",
		});
	});

	it("proposes a blueprint: setup initializes, and a type check joins lint", async () => {
		write(
			"package.json",
			JSON.stringify({
				scripts: { test: "vitest run", lint: "eslint .", typecheck: "tsc --noEmit", build: "tsup" },
			}),
		);
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write(".nvmrc", "22\n");
		write(".env.example", "DATABASE_URL=postgres://localhost\n");

		const detection = await detectProject(dir);

		expect(proposeBlueprint(detection)).toEqual({
			runtime: "node 22",
			initialize: ["pnpm install --frozen-lockfile"],
			maintenance: [],
			test: ["pnpm run test"],
			lint: ["pnpm run lint", "pnpm run typecheck"],
			build: ["pnpm run build"],
			services: [],
			secrets: ["DATABASE_URL"],
			scope: { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
			junit: {},
		});
		expect(detectionSources(detection)).toEqual(["pnpm-lock.yaml", "package.json scripts"]);
	});

	it("ignores npm's placeholder test script and uses npm ci with a lockfile", async () => {
		write("package.json", JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
		write("package-lock.json", "{}");

		expect(await defaults()).toEqual({ setup: "npm ci" });
	});

	it("prefers Makefile targets the team already uses", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "jest" } }));
		write("Makefile", "install:\n\tnpm ci\n\ntest: install\n\tnpm test\n\nVERSION := 1\n");

		const chosen = await defaults();

		expect(chosen.test).toBe("make test");
		expect(chosen.setup).toBe("make install");
	});

	it("detects a uv project with pytest and ruff", async () => {
		write("pyproject.toml", '[project]\ndependencies = ["pytest"]\n\n[tool.ruff]\nline-length = 100\n');
		write("uv.lock", "version = 1\n");
		write(".python-version", "3.12\n");

		const detection = await detectProject(dir);

		expect(detection.runtime).toBe("python 3.12");
		expect(await defaults()).toEqual({ setup: "uv sync", test: "uv run pytest", lint: "uv run ruff check ." });
	});

	it("detects Go modules", async () => {
		write("go.mod", "module example.com/app\n\ngo 1.22\n");

		const detection = await detectProject(dir);

		expect(detection.runtime).toBe("go 1.22");
		expect((await defaults()).test).toBe("go test ./...");
	});

	it("falls back to CI workflow steps and skips expressions", async () => {
		write(
			".github/workflows/ci.yml",
			[
				"jobs:",
				"  check:",
				"    steps:",
				"      - uses: actions/checkout@v4",
				"      - run: |",
				"          echo starting",
				"          ./scripts/lint.sh",
				"          ./gradlew test",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
				"      - run: ./deploy ${{ matrix.target }} build",
			].join("\n"),
		);

		const detection = await detectProject(dir);

		expect(await defaults()).toEqual({ lint: "./scripts/lint.sh", test: "./gradlew test" });
		expect(detection.candidates.every((candidate) => candidate.source === ".github/workflows/ci.yml")).toBe(true);
	});

	it("ranks CI commands after the package manifest", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "vitest" } }));
		write(".github/workflows/ci.yml", "jobs:\n  t:\n    steps:\n      - run: npm test -- --coverage\n");

		const detection = await detectProject(dir);

		expect((await defaults()).test).toBe("npm run test");
		expect(detection.candidates.filter((candidate) => candidate.kind === "test")).toHaveLength(2);
	});

	it("lists compose services and secret names without values", async () => {
		write("compose.yaml", "services:\n  postgres:\n    image: postgres:16\n  redis:\n    image: redis\n");
		write(".env.example", "# comment\nDATABASE_URL=postgres://localhost\nexport STRIPE_KEY=\nlowercase=ignored\n");

		const detection = await detectProject(dir);

		expect(detection.services).toEqual(["postgres (compose.yaml)", "redis (compose.yaml)"]);
		expect(detection.secrets).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
	});

	it("returns an empty detection for an unknown project", async () => {
		write("notes.txt", "hello\n");

		const detection = await detectProject(dir);

		expect(detection.candidates).toEqual([]);
		expect(detection.stack).toEqual([]);
	});
});

describe("detectBlueprint", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("detect-blueprint-");
		repo = join(root, "repo");
		initRepo(repo);
		writeFileSync(
			join(repo, "Makefile"),
			[
				"install:",
				"\ttrue",
				"",
				"test:",
				"\ttrue",
				"",
				"lint:",
				"\t@echo lint is broken on main; false",
				"",
				"build:",
				"\ttrue",
				"",
			].join("\n"),
		);
		git(repo, "add", "Makefile");
		git(repo, "commit", "-q", "-m", "makefile");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("keeps each detected command that passes on the base branch, and says why the others were left out", async () => {
		const scratchDir = join(root, "scratch");

		const detected = await detectBlueprint({ repo, baseBranch: "main", scratchDir, timeoutMs: 60_000 });

		expect(detected.blueprint.initialize).toEqual(["make install"]);
		expect(detected.blueprint.test).toEqual(["make test"]);
		expect(detected.blueprint.lint).toEqual([]);
		expect(detected.blueprint.build).toEqual(["make build"]);
		expect(detected.omitted).toHaveLength(1);
		expect(detected.omitted[0]?.field).toBe("lint");
		expect(detected.omitted[0]?.command).toBe("make lint");
		expect(detected.omitted[0]?.reason).toMatch(/^exited \d+ in a clean checkout of main/u);
		expect(detected.sources).toEqual(["Makefile"]);
		// The throwaway checkout is gone, from disk and from git's list of worktrees.
		expect(existsSync(scratchDir) ? readdirSync(scratchDir) : []).toEqual([]);
		expect(
			execFileSync("git", ["worktree", "list"], { cwd: repo, encoding: "utf8" }).trim().split("\n"),
		).toHaveLength(1);
	});
});
