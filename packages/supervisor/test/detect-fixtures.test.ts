import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectBlueprint } from "../src/blueprint-detect.js";
import {
	type CommandKind,
	type DetectedCommand,
	detectionSources,
	detectProject,
	proposeBlueprint,
} from "../src/detect.js";
import type { WorkflowOrigin } from "../src/github-actions.js";
import { git, initRepo, scratch } from "./helpers.js";

/**
 * Small repositories, one per ecosystem, each with the CI workflow a project of its kind commonly has (§5.6). Their
 * workflows are modelled on common open-source shapes: GitHub's starter workflows, a Rails app's generated CI, a Rust
 * crate's fmt, clippy and test matrix, a pnpm and Turborepo monorepo, a tox library.
 */
const REPOS = fileURLToPath(new URL("./fixtures/repos/", import.meta.url));

/** A candidate as these tests compare it: kind, command, where it came from, how sure, and the CI jobs that run it. */
type Row = [CommandKind, string, string, DetectedCommand["confidence"], string[]];

const rows = (candidates: DetectedCommand[]): Row[] =>
	candidates.map(({ kind, command, origin, confidence, confirmedBy }) => [
		kind,
		command,
		origin,
		confidence,
		(confirmedBy ?? []).map((by) => by.replace(/^\.github\/workflows\/[^ ]+ job /u, "")),
	]);

interface Expected {
	/** Every candidate, in priority order; the jobs are the ids of the CI jobs that confirmed it. */
	candidates: Row[];
	/** The proposed blueprint's four command fields. */
	blueprint: { initialize: string[]; test: string[]; lint: string[]; build: string[] };
	/** Where each command the workflow filled in was read. */
	workflows?: Record<string, WorkflowOrigin>;
	/** The files the blueprint's header names. */
	sources: string[];
}

const PYTEST_JUNIT = "--junitxml=.relay/junit/test.xml";

describe("detectProject on fixture repositories and their CI workflows", () => {
	it.each<[string, string, Expected]>([
		[
			"yarn",
			"a yarn project whose CI confirms every command, and whose release job is not read",
			{
				candidates: [
					["setup", "yarn install --frozen-lockfile", "yarn.lock", "high", ["test", "build"]],
					["test", "yarn run test", "package.json scripts.test", "high", ["test"]],
					["lint", "yarn run lint", "package.json scripts.lint", "high", ["test"]],
					["build", "yarn run build", "package.json scripts.build", "high", ["build"]],
				],
				blueprint: {
					initialize: ["yarn install --frozen-lockfile"],
					test: ["yarn run test"],
					lint: ["yarn run lint"],
					build: ["yarn run build"],
				},
				sources: ["yarn.lock", "package.json scripts"],
			},
		],
		[
			"bun",
			"a bun project whose CI fills the type check; `bun test` runs bun's own runner, not the script",
			{
				candidates: [
					["setup", "bun install --frozen-lockfile", "bun.lock", "high", ["lint", "typecheck", "test", "build"]],
					["test", "bun run test", "package.json scripts.test", "high", []],
					["lint", "bun run lint", "package.json scripts.lint", "high", ["lint"]],
					["build", "bun run build", "package.json scripts.build", "high", ["build"]],
					["typecheck", "bunx tsc --noEmit", ".github/workflows/ci.yml job typecheck", "medium", []],
				],
				blueprint: {
					initialize: ["bun install --frozen-lockfile"],
					test: ["bun run test"],
					lint: ["bun run lint", "bunx tsc --noEmit"],
					build: ["bun run build"],
				},
				workflows: { "bunx tsc --noEmit": { file: ".github/workflows/ci.yml", job: "typecheck" } },
				sources: ["bun.lock", "package.json scripts", ".github/workflows/ci.yml"],
			},
		],
		[
			"monorepo",
			"a pnpm and Turborepo monorepo whose steps in a package neither confirm the root's commands nor replace them",
			{
				candidates: [
					["setup", "pnpm install --frozen-lockfile", "pnpm-lock.yaml", "high", ["lint", "test", "e2e", "build"]],
					["test", "pnpm run test", "package.json scripts.test", "high", ["test"]],
					["lint", "pnpm run lint", "package.json scripts.lint", "high", ["lint"]],
					["build", "pnpm run build", "package.json scripts.build", "high", ["build"]],
					[
						"typecheck",
						"cd apps/web && pnpm exec tsc --noEmit",
						".github/workflows/ci.yml job typecheck",
						"medium",
						[],
					],
				],
				blueprint: {
					initialize: ["pnpm install --frozen-lockfile"],
					test: ["pnpm run test"],
					lint: ["pnpm run lint", "cd apps/web && pnpm exec tsc --noEmit"],
					build: ["pnpm run build"],
				},
				workflows: {
					"cd apps/web && pnpm exec tsc --noEmit": {
						file: ".github/workflows/ci.yml",
						job: "typecheck",
						workingDirectory: "apps/web",
					},
				},
				sources: ["pnpm-lock.yaml", "package.json scripts", ".github/workflows/ci.yml"],
			},
		],
		[
			"failing-test",
			"an npm project on GitHub's Node.js starter workflow, with a node:test suite",
			{
				candidates: [
					["setup", "npm ci", "package-lock.json", "high", ["build"]],
					["test", "npm run test", "package.json scripts.test", "high", ["build"]],
					["lint", "npm run lint", "package.json scripts.lint", "high", ["build"]],
					["build", "npm run build", "package.json scripts.build", "high", ["build"]],
				],
				blueprint: {
					initialize: ["npm ci"],
					test: [
						'mkdir -p .relay/junit && NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=.relay/junit/test.xml" npm run test',
					],
					lint: ["npm run lint"],
					build: ["npm run build"],
				},
				sources: ["package-lock.json", "package.json scripts"],
			},
		],
		[
			"poetry",
			"a Poetry project whose CI confirms every configured tool, `mypy src` included",
			{
				candidates: [
					["setup", "poetry install", "poetry.lock", "high", ["test", "lint"]],
					["test", "poetry run pytest", "pyproject.toml [tool.pytest.ini_options]", "high", ["test"]],
					["lint", "poetry run ruff check .", "pyproject.toml [tool.ruff]", "high", ["lint"]],
					["typecheck", "poetry run mypy .", "pyproject.toml [tool.mypy]", "high", ["lint"]],
				],
				blueprint: {
					initialize: ["poetry install"],
					test: [`poetry run pytest ${PYTEST_JUNIT}`],
					lint: ["poetry run ruff check .", "poetry run mypy ."],
					build: [],
				},
				sources: ["poetry.lock", "pytest", "ruff config", "mypy config"],
			},
		],
		[
			"pip",
			"requirements files on GitHub's Python application workflow, whose flake8 fills lint",
			{
				candidates: [
					[
						"setup",
						"python -m pip install -r requirements.txt -r requirements-dev.txt",
						"requirements.txt",
						"medium",
						[],
					],
					["test", "python -m pytest", "requirements-dev.txt", "high", ["build"]],
					// The second flake8 line passes `--exit-zero`, so it checks nothing and is left out.
					[
						"lint",
						"flake8 . --count --select=E9,F63,F7,F82 --show-source --statistics",
						".github/workflows/python-app.yml job build",
						"medium",
						[],
					],
				],
				blueprint: {
					initialize: ["python -m pip install -r requirements.txt -r requirements-dev.txt"],
					test: [`python -m pytest ${PYTEST_JUNIT}`],
					lint: ["flake8 . --count --select=E9,F63,F7,F82 --show-source --statistics"],
					build: [],
				},
				workflows: {
					"flake8 . --count --select=E9,F63,F7,F82 --show-source --statistics": {
						file: ".github/workflows/python-app.yml",
						job: "build",
						step: "Lint with flake8",
					},
				},
				sources: ["requirements.txt", "pytest", ".github/workflows/python-app.yml"],
			},
		],
		[
			"tox",
			"a tox library whose lint job runs one value of its matrix, not one command per value",
			{
				candidates: [
					["setup", "python -m pip install -e .", "pyproject.toml", "medium", []],
					// The folder's guess stays the default: CI's `tox` only fills a gap, and runs pytest its own way.
					["test", "python -m pytest", "tests/ folder", "low", []],
					["lint", "tox -e lint", ".github/workflows/tests.yml job checks", "medium", []],
				],
				blueprint: {
					initialize: ["python -m pip install -e ."],
					test: [`python -m pytest ${PYTEST_JUNIT}`],
					lint: ["tox -e lint"],
					build: [],
				},
				workflows: {
					"tox -e lint": {
						file: ".github/workflows/tests.yml",
						job: "checks",
						// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
						jobName: "${{ matrix.toxenv }}",
						matrix: { toxenv: ["lint", "typing"] },
						matrixChoice: { toxenv: "lint" },
					},
				},
				sources: ["pyproject.toml", "pytest", ".github/workflows/tests.yml"],
			},
		],
		[
			"rust",
			"a Rust crate whose fmt and clippy jobs fill lint, and whose docs job is not read",
			{
				candidates: [
					["setup", "cargo fetch", "Cargo.toml", "high", []],
					["test", "cargo test", "Cargo.toml", "high", ["test"]],
					["typecheck", "cargo check --all-targets", "Cargo.toml", "high", []],
					["build", "cargo build", "Cargo.toml", "high", ["test"]],
					["lint", "cargo fmt --all -- --check", ".github/workflows/ci.yml job fmt", "medium", []],
					[
						"lint",
						"cargo clippy --all-targets --all-features -- -D warnings",
						".github/workflows/ci.yml job clippy",
						"medium",
						[],
					],
				],
				blueprint: {
					initialize: ["cargo fetch"],
					test: ["cargo test"],
					lint: ["cargo fmt --all -- --check", "cargo check --all-targets"],
					build: ["cargo build"],
				},
				workflows: {
					"cargo fmt --all -- --check": { file: ".github/workflows/ci.yml", job: "fmt", jobName: "Rustfmt" },
					"cargo clippy --all-targets --all-features -- -D warnings": {
						file: ".github/workflows/ci.yml",
						job: "clippy",
						jobName: "Clippy",
					},
				},
				sources: ["Cargo.toml", ".github/workflows/ci.yml"],
			},
		],
		[
			"go",
			"a Go module on GitHub's Go starter workflow, whose golangci-lint runs as an action",
			{
				candidates: [
					["setup", "go mod download", "go.mod", "high", ["build"]],
					["test", "go test ./...", "go.mod", "high", ["build"]],
					["lint", "go vet ./...", "go.mod", "high", ["build"]],
					["build", "go build ./...", "go.mod", "high", ["build"]],
				],
				blueprint: {
					initialize: ["go mod download"],
					test: ["go test ./..."],
					lint: ["go vet ./..."],
					build: ["go build ./..."],
				},
				sources: ["go.mod"],
			},
		],
		[
			"rails",
			"a Rails app on its generated CI: `bin/rubocop -f github` confirms rubocop, the tests fill a gap, the scans are not read",
			{
				candidates: [
					["setup", "bundle install", "Gemfile.lock", "high", []],
					["lint", "bundle exec rubocop", ".rubocop.yml", "high", ["lint"]],
					[
						"test",
						"bin/rails db:test:prepare test test:system",
						".github/workflows/ci.yml job test",
						"medium",
						[],
					],
				],
				blueprint: {
					initialize: ["bundle install"],
					test: ["bin/rails db:test:prepare test test:system"],
					lint: ["bundle exec rubocop"],
					build: [],
				},
				workflows: {
					"bin/rails db:test:prepare test test:system": {
						file: ".github/workflows/ci.yml",
						job: "test",
						step: "Run tests",
					},
				},
				sources: ["Gemfile.lock", ".github/workflows/ci.yml"],
			},
		],
	])("%s: %s", async (repo, _shape, expected) => {
		const detection = await detectProject(join(REPOS, repo));

		expect(rows(detection.candidates)).toEqual(expected.candidates);
		const { initialize, test, lint, build } = proposeBlueprint(detection);
		expect({ initialize, test, lint, build }).toEqual(expected.blueprint);
		expect(detectionSources(detection)).toEqual(expected.sources);
		const fromWorkflows = detection.candidates.filter((candidate) => candidate.workflow);
		expect(Object.fromEntries(fromWorkflows.map((candidate) => [candidate.command, candidate.workflow]))).toEqual(
			expected.workflows ?? {},
		);
		// Every workflow these repositories have contributed something.
		expect(detection.ci).toHaveLength(1);
	});

	it("notes a workspace monorepo's commands run from the root", async () => {
		const detection = await detectProject(join(REPOS, "monorepo"));

		expect(detection.notes).toEqual(["Workspaces detected; commands run from the repository root."]);
	});
});

describe("detectBlueprint on a repository with a failing test", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("detect-fixture-");
		repo = join(root, "repo");
		initRepo(repo);
		cpSync(join(REPOS, "failing-test"), repo, { recursive: true });
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "project");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("verifies install, lint and build, and leaves the failing test command out with its reason", async () => {
		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 120_000,
		});

		expect(detected.blueprint.initialize).toEqual(["npm ci"]);
		expect(detected.blueprint.test).toEqual([]);
		expect(detected.blueprint.lint).toEqual(["npm run lint"]);
		expect(detected.blueprint.build).toEqual(["npm run build"]);
		expect(detected.blueprint.junit).toEqual({});
		expect(detected.omitted).toEqual([
			{
				field: "test",
				command: "npm run test",
				reason: expect.stringMatching(/^exited 1 in a clean checkout of main/u),
			},
		]);
		expect(detected.sources).toEqual(["package-lock.json", "package.json scripts"]);
		// REPO-11: the JUnit variant's failing tests are kept on the plain command's line, which failed the same way.
		expect(detected.steps.find((step) => step.field === "test")).toMatchObject({
			command: "npm run test",
			outcome: "failed",
			tests: { tests: 2, failed: 1, skipped: 0 },
			failing: [{ name: "takes the discount off once", file: "test/checks.js" }],
		});
	});
});
