import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SCOPE_ALLOW, DEFAULT_SCOPE_DENY, renderBlueprint } from "../src/blueprint.js";
import { detectBlueprint } from "../src/blueprint-detect.js";
import {
	blueprintPackageManager,
	defaultCommands,
	describeDetection,
	detectionSources,
	detectProject,
	proposeBlueprint,
} from "../src/detect.js";
import { git, initRepo, scratch } from "./helpers.js";

const VITEST_JUNIT = "pnpm run test --reporter=default --reporter=junit --outputFile.junit=.relay/junit/test.xml";
const NODE_TEST_JUNIT =
	'mkdir -p .relay/junit && NODE_OPTIONS="--test-reporter=spec --test-reporter-destination=stdout --test-reporter=junit --test-reporter-destination=.relay/junit/test.xml" npm run test';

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

	it("runs a browser suite under Relay's profile after the tests, and only with a Playwright config (D-51)", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "jest", "test:browser": "playwright test" } }));

		expect((await defaults()).browser).toBeUndefined();

		write("playwright.config.ts", "export default {};\n");
		const proposal = proposeBlueprint(await detectProject(dir));

		expect(proposal.test).toEqual(["npm run test", "npm run test:browser"]);
		expect(proposal.junit).toEqual({ "npm run test:browser": ".relay/junit/browser.xml" });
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
			version: 1,
			runtime: "node 22",
			packageManager: "pnpm",
			initialize: ["pnpm install --frozen-lockfile"],
			maintenance: [],
			test: [VITEST_JUNIT],
			lint: ["pnpm run lint", "pnpm run typecheck"],
			build: ["pnpm run build"],
			browserTests: [],
			services: [],
			secrets: ["DATABASE_URL"],
			scope: { allow: [...DEFAULT_SCOPE_ALLOW], deny: [...DEFAULT_SCOPE_DENY] },
			junit: { [VITEST_JUNIT]: ".relay/junit/test.xml" },
		});
		expect(detectionSources(detection)).toEqual(["pnpm-lock.yaml", "package.json scripts"]);
	});

	it("asks Node's test runner, Vitest and pytest to write JUnit output, and no other runner (D-45)", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "node --test test/*.test.js" } }));
		write("package-lock.json", "{}");
		expect(defaultCommands(await detectProject(dir)).test?.junit).toEqual({
			command: NODE_TEST_JUNIT,
			path: ".relay/junit/test.xml",
		});

		write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
		expect(defaultCommands(await detectProject(dir)).test?.junit?.command).toBe(
			"npm run test -- --reporter=default --reporter=junit --outputFile.junit=.relay/junit/test.xml",
		);

		write("package.json", JSON.stringify({ scripts: { test: "jest" } }));
		expect(defaultCommands(await detectProject(dir)).test?.junit).toBeUndefined();

		rmSync(join(dir, "package.json"));
		rmSync(join(dir, "package-lock.json"));
		write("requirements.txt", "pytest\n");
		expect(defaultCommands(await detectProject(dir)).test?.junit).toEqual({
			command: "python -m pytest --junitxml=.relay/junit/test.xml",
			path: ".relay/junit/test.xml",
		});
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

	it("finds unittest tests in plain Python with no manifest, and beside a manifest without pytest (20 Nov 2026)", async () => {
		// The e2e's demo-calc: calc.py, test_calc.py and a README saying "python3 -m unittest".
		write("calc.py", "def add(a, b):\n    return a + b\n");
		write("test_calc.py", "import unittest\n");
		expect(await defaults()).toEqual({ test: "python3 -m unittest" });
		expect((await detectProject(dir)).testFramework).toBe("unittest");

		write("requirements.txt", "requests\n");
		expect((await defaults()).test).toBe("python -m unittest");
		write("uv.lock", "version = 1\n");
		write("pyproject.toml", '[project]\nname = "calc"\n');
		expect((await defaults()).test).toBe("uv run python -m unittest");
	});

	it("runs pytest-style tests with pytest, not unittest, which finds none in them (24 Nov 2026)", async () => {
		// A customer's repo: `def test_add(): assert ...`. `python3 -m unittest` said "Ran 0 tests ... OK" and setup
		// called main green while two tests failed.
		write("calc.py", "def add(a, b):\n    return a - b\n");
		write("test_calc.py", "from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n");
		expect(await defaults()).toEqual({ test: "python3 -m pytest" });
		expect((await detectProject(dir)).testFramework).toBe("pytest");

		write("requirements.txt", "requests\n");
		expect((await defaults()).test).toBe("python -m pytest");
	});

	it("runs pytest when one test file imports it, and in a tests folder that is not a package", async () => {
		write("app.py", "x = 1\n");
		write("tests/test_app.py", "import pytest\n\n@pytest.fixture\ndef x():\n    return 1\n");
		expect((await defaults()).test).toBe("python3 -m pytest");
	});

	it("finds unittest tests in a tests package, and none without one", async () => {
		write("calc.py", "x = 1\n");
		write("tests/test_calc.py", "import unittest\n");
		// Not a package: unittest's own discovery would not look in it.
		expect((await defaults()).test).toBeUndefined();
		write("tests/__init__.py", "");
		expect((await defaults()).test).toBe("python3 -m unittest");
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

	it("keeps the manifest's command first, and a CI step that runs it confirms it rather than adding a second", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "vitest" } }));
		// A job whose id and name say nothing about checking the code is not read (§5.1).
		write(".github/workflows/ci.yml", "jobs:\n  t:\n    steps:\n      - run: npm test -- --coverage\n");

		let detection = await detectProject(dir);

		expect(defaultCommands(detection).test?.confirmedBy).toBeUndefined();
		expect(detection.ci).toEqual([]);

		write(".github/workflows/ci.yml", "jobs:\n  test:\n    steps:\n      - run: npm test -- --coverage\n");
		detection = await detectProject(dir);

		expect((await defaults()).test).toBe("npm run test");
		expect(detection.candidates.filter((candidate) => candidate.kind === "test")).toEqual([
			expect.objectContaining({ command: "npm run test", confirmedBy: [".github/workflows/ci.yml job test"] }),
		]);
	});

	it("lists compose services and secret names without values", async () => {
		write("compose.yaml", "services:\n  postgres:\n    image: postgres:16\n  redis:\n    image: redis\n");
		write(".env.example", "# comment\nDATABASE_URL=postgres://localhost\nexport STRIPE_KEY=\nlowercase=ignored\n");

		const detection = await detectProject(dir);

		expect(detection.services).toEqual([
			{ name: "postgres", file: "compose.yaml" },
			{ name: "redis", file: "compose.yaml" },
		]);
		expect(detection.secrets).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
		// REPO-08: each becomes a service the blueprint starts from its own file.
		expect(proposeBlueprint(detection).services).toEqual([
			{ name: "postgres", start: "docker compose -f compose.yaml up -d postgres" },
			{ name: "redis", start: "docker compose -f compose.yaml up -d redis" },
		]);
	});

	it("reads the runtime from .tool-versions after .nvmrc, and before package.json engines", async () => {
		write(".tool-versions", "# asdf and mise read this\nruby 3.3.0\nnodejs 22.9.0 20.11.0\n");
		expect((await detectProject(dir)).runtime).toBeUndefined();

		write("package.json", JSON.stringify({ engines: { node: ">=20" } }));
		let detection = await detectProject(dir);
		expect([detection.runtime, detection.runtimeSource]).toEqual(["node 22.9.0", ".tool-versions"]);

		write(".nvmrc", "v22.3.0\n");
		detection = await detectProject(dir);
		expect([detection.runtime, detection.runtimeSource]).toEqual(["node 22.3.0", ".nvmrc"]);

		rmSync(join(dir, ".nvmrc"));
		rmSync(join(dir, ".tool-versions"));
		detection = await detectProject(dir);
		expect([detection.runtime, detection.runtimeSource]).toEqual(["node >=20", "package.json engines"]);
	});

	it.each([
		[
			"pyproject's requires-python",
			{ "pyproject.toml": '[project]\nname = "app"\nrequires-python = ">=3.11"\n' },
			"python >=3.11",
			"pyproject.toml requires-python",
		],
		[
			".tool-versions before requires-python",
			{ "pyproject.toml": '[project]\nrequires-python = ">=3.11"\n', ".tool-versions": "python 3.12.4\n" },
			"python 3.12.4",
			".tool-versions",
		],
		["the Pipfile", { Pipfile: '[packages]\n\n[requires]\npython_version = "3.11"\n' }, "python 3.11", "Pipfile"],
		[
			"rust-toolchain.toml",
			{
				"Cargo.toml": "[package]\n",
				"rust-toolchain.toml": '[toolchain]\nchannel = "1.79.0"\ncomponents = ["clippy"]\n',
			},
			"rust 1.79.0",
			"rust-toolchain.toml",
		],
		[
			"the older rust-toolchain",
			{ "Cargo.toml": "[package]\n", "rust-toolchain": "nightly-2026-09-01\n" },
			"rust nightly-2026-09-01",
			"rust-toolchain",
		],
		[
			".ruby-version before the Gemfile",
			{ Gemfile: 'source "https://rubygems.org"\nruby "3.2.0"\n', ".ruby-version": "ruby-3.3.1\n" },
			"ruby 3.3.1",
			".ruby-version",
		],
		["the Gemfile", { Gemfile: "source 'https://rubygems.org'\nruby '~> 3.2'\n" }, "ruby ~> 3.2", "Gemfile"],
		[
			"global.json",
			{ "global.json": JSON.stringify({ sdk: { version: "8.0.401", rollForward: "latestFeature" } }) },
			"dotnet 8.0.401",
			"global.json",
		],
		[
			".tool-versions when go.mod has no go line",
			{ "go.mod": "module example.com/app\n", ".tool-versions": "golang 1.23.1\n" },
			"go 1.23.1",
			".tool-versions",
		],
	])("reads the runtime from %s", async (_where, files: Record<string, string>, runtime, source) => {
		for (const [path, content] of Object.entries(files)) write(path, content);

		const detection = await detectProject(dir);

		expect(detection.runtimeSource).toBe(source);
		expect(proposeBlueprint(detection).runtime).toBe(runtime);
	});

	it("detects bundler from Gemfile.lock, with rspec and rubocop where the project uses them", async () => {
		write("Gemfile", 'source "https://rubygems.org"\ngem "rails"\ngroup :test do\n  gem "rspec-rails"\nend\n');
		write("Gemfile.lock", "GEM\n  specs:\n    rspec-rails (6.1.0)\n");
		write(".rubocop.yml", "AllCops:\n  NewCops: enable\n");

		const detection = await detectProject(dir);

		expect(detection.stack).toEqual(["Ruby (bundler)"]);
		expect(detection.packageManager).toEqual({ name: "bundler", source: "Gemfile.lock" });
		expect(detection.testFramework).toBe("rspec");
		expect(await defaults()).toEqual({
			setup: "bundle install",
			test: "bundle exec rspec",
			lint: "bundle exec rubocop",
		});

		write("Gemfile", 'source "https://rubygems.org"\ngem "minitest"\n');
		rmSync(join(dir, "Gemfile.lock"));
		rmSync(join(dir, ".rubocop.yml"));
		write("Rakefile", 'require "rake/testtask"\nRake::TestTask.new(:test)\n');
		expect(await defaults()).toEqual({ setup: "bundle install", test: "bundle exec rake test" });
		expect(defaultCommands(await detectProject(dir)).setup?.confidence).toBe("medium");
	});

	it("installs with pipenv when Pipfile.lock is there, and from a Pipfile alone only when nothing else says how", async () => {
		write("Pipfile", '[dev-packages]\npytest = "*"\n');
		write("Pipfile.lock", "{}");
		write("requirements.txt", "flask\n");

		const detection = await detectProject(dir);

		expect(detection.packageManager).toEqual({ name: "pipenv", source: "Pipfile.lock" });
		expect(await defaults()).toEqual({ setup: "pipenv sync --dev", test: "pipenv run pytest" });

		rmSync(join(dir, "Pipfile.lock"));
		expect((await defaults()).setup).toBe("python -m pip install -r requirements.txt");

		rmSync(join(dir, "requirements.txt"));
		expect((await defaults()).setup).toBe("pipenv install --dev");

		write("pyproject.toml", '[project]\nname = "app"\n');
		expect(await defaults()).toEqual({ setup: "python -m pip install -e .", test: "python -m pytest" });
	});

	it("says setup.py installs a project that has no pyproject.toml, and keeps the header it always wrote", async () => {
		write("setup.py", "from setuptools import setup\nsetup()\n");

		const detection = await detectProject(dir);

		expect(detection.packageManager).toEqual({ name: "pip", source: "setup.py" });
		expect(defaultCommands(detection).setup).toMatchObject({
			command: "python -m pip install -e .",
			origin: "setup.py",
		});
		expect(detectionSources(detection)).toEqual(["pyproject.toml"]);
	});

	it("installs every requirements file for development and tests, and no other", async () => {
		write("requirements.txt", "flask\n");
		write("requirements-dev.txt", "ruff\n");
		write("requirements_test.txt", "pytest\n");
		write("requirements-docs.txt", "mkdocs\n");

		const detection = await detectProject(dir);

		expect(detection.packageManager).toEqual({ name: "pip", source: "requirements.txt" });
		expect(defaultCommands(detection).setup?.command).toBe(
			"python -m pip install -r requirements.txt -r requirements-dev.txt -r requirements_test.txt",
		);
		expect(defaultCommands(detection).test?.origin).toBe("requirements_test.txt");
	});

	it("reads pytest, mypy and pyright configuration, and lets pdm scripts fill the gaps they leave", async () => {
		write(
			"pyproject.toml",
			[
				"[project]",
				'name = "app"',
				"",
				"[tool.pytest.ini_options]",
				'addopts = "-q"',
				"",
				"[tool.pyright]",
				'include = ["src"]',
				"",
				"[tool.pdm.scripts]",
				'lint = "ruff check ."',
				'test.cmd = "pytest -x"',
				"",
				"[tool.pdm.scripts.build]",
				'shell = "python -m build"',
				"",
			].join("\n"),
		);
		write("pdm.lock", "# pdm lock\n");
		write("setup.cfg", "[mypy]\nstrict = True\n");

		const detection = await detectProject(dir);

		expect(detection.packageManager).toEqual({ name: "pdm", source: "pdm.lock" });
		expect(await defaults()).toEqual({
			setup: "pdm install",
			test: "pdm run pytest",
			lint: "pdm run lint",
			typecheck: "pdm run mypy .",
			build: "pdm run build",
		});
		expect(defaultCommands(detection).test?.junit?.command).toBe("pdm run pytest --junitxml=.relay/junit/test.xml");
		expect(
			detection.candidates.filter((candidate) => candidate.kind === "test").map(({ command }) => command),
		).toEqual(["pdm run pytest", "pdm run test"]);
		expect(
			detection.candidates.filter(
				(candidate) => candidate.source.endsWith("config") || candidate.source === "pytest",
			),
		).toEqual([
			expect.objectContaining({ command: "pdm run pytest", origin: "pyproject.toml [tool.pytest.ini_options]" }),
			expect.objectContaining({ command: "pdm run mypy .", origin: "setup.cfg [mypy]" }),
			expect.objectContaining({ command: "pdm run pyright", origin: "pyproject.toml [tool.pyright]" }),
		]);
	});

	it("keeps pytest the default for a hatch project, whose scripts fill only the gaps", async () => {
		write(
			"pyproject.toml",
			[
				"[project]",
				'name = "app"',
				"",
				"[tool.hatch.envs.default]",
				'dependencies = ["pytest"]',
				"",
				"[tool.hatch.envs.default.scripts]",
				'test = "pytest {args}"',
				'"type-check" = "mypy src"',
				"",
			].join("\n"),
		);

		const detection = await detectProject(dir);

		// The pip install does not install hatch, so a hatch script ranked first could cost the project its test gate.
		expect(await defaults()).toEqual({
			setup: "python -m pip install -e .",
			test: "python -m pytest",
			typecheck: "hatch run type-check",
		});
		expect(defaultCommands(detection).test?.junit?.command).toBe("python -m pytest --junitxml=.relay/junit/test.xml");
		expect(detection.candidates.filter((candidate) => candidate.kind === "test")).toEqual([
			expect.objectContaining({ command: "python -m pytest" }),
			expect.objectContaining({
				command: "hatch run test",
				origin: "pyproject.toml [tool.hatch.envs.default.scripts] test",
				confidence: "high",
			}),
		]);
	});

	it("reads justfile recipes after the package manifest's own commands, so they fill its gaps", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
		write("package-lock.json", "{}");
		write(
			"justfile",
			[
				'set shell := ["bash", "-c"]',
				'version := "1.0"',
				"alias t := test",
				"",
				"# Run the tests",
				"test *args:",
				"\tnpm test {{args}}",
				"",
				"@lint: deps",
				"\tnpx eslint .",
				"",
			].join("\n"),
		);

		const detection = await detectProject(dir);

		expect(await defaults()).toEqual({ setup: "npm ci", test: "npm run test", lint: "just lint" });
		expect(detection.candidates.filter((candidate) => candidate.source === "justfile")).toEqual([
			expect.objectContaining({ command: "just test", origin: "justfile target test", confidence: "high" }),
			expect.objectContaining({ command: "just lint", origin: "justfile target lint", confidence: "high" }),
		]);
		expect(detection.taskRunners).toEqual(["justfile"]);
	});

	it("reads the Taskfile's tasks a person can call", async () => {
		write(
			"Taskfile.yml",
			[
				"version: '3'",
				"tasks:",
				"  build:",
				"    cmds: [go build ./...]",
				"  lint:",
				"    internal: true",
				"    cmds: [golangci-lint run]",
				"  test:",
				"    cmds: [go test ./...]",
			].join("\n"),
		);

		expect(await defaults()).toEqual({ test: "task test", build: "task build" });
		expect(detectionSources(await detectProject(dir))).toEqual(["Taskfile.yml"]);
	});

	it("says where each command came from and how sure it is", async () => {
		write("Makefile", "lint:\n\truff check .\n");
		write("package.json", JSON.stringify({ scripts: { test: "jest" } }));
		write("pyproject.toml", '[project]\nname = "app"\n');
		write("tests/test_app.py", "def test_ok():\n    pass\n");

		const detection = await detectProject(dir);

		expect(detection.candidates.map(({ command, origin, confidence }) => [command, origin, confidence])).toEqual([
			["make lint", "Makefile target lint", "high"],
			["npm install", "package.json", "medium"],
			["npm run test", "package.json scripts.test", "high"],
			["python -m pip install -e .", "pyproject.toml", "medium"],
			["python -m pytest", "tests/ folder", "low"],
		]);
	});

	it("lets CI confirm a manifest's commands and fill a gap, without changing which command is the default (D-64)", async () => {
		write("package.json", JSON.stringify({ scripts: { test: "vitest run", lint: "eslint ." } }));
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write(
			".github/workflows/ci.yml",
			[
				"jobs:",
				"  test:",
				"    steps:",
				"      - run: pnpm install",
				// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
				"      - run: pnpm test -- --shard=${{ matrix.shard }}",
				"  types:",
				"    steps:",
				"      - run: pnpm exec tsc --noEmit",
				"      - run: CI=1 pnpm run test",
			].join("\n"),
		);
		write(".github/workflows/release.yml", "jobs:\n  publish:\n    steps:\n      - run: npm publish\n");

		const detection = await detectProject(dir);
		const chosen = defaultCommands(detection);

		expect(await defaults()).toEqual({
			setup: "pnpm install --frozen-lockfile",
			test: "pnpm run test",
			lint: "pnpm run lint",
			typecheck: "pnpm exec tsc --noEmit",
		});
		expect(chosen.setup?.confirmedBy).toEqual([".github/workflows/ci.yml job test"]);
		expect(chosen.test?.confirmedBy).toEqual([
			".github/workflows/ci.yml job test",
			".github/workflows/ci.yml job types",
		]);
		expect(chosen.lint?.confirmedBy).toBeUndefined();
		expect(chosen.typecheck).toMatchObject({
			source: ".github/workflows/ci.yml",
			origin: ".github/workflows/ci.yml job types",
			confidence: "medium",
		});
		expect(detection.ci).toEqual([".github/workflows/ci.yml"]);
		expect(detectionSources(detection)).toEqual([
			"pnpm-lock.yaml",
			"package.json scripts",
			".github/workflows/ci.yml",
		]);
	});

	it("raises a command's confidence one step when CI runs it", async () => {
		write("pyproject.toml", '[project]\nname = "app"\n\n[tool.ruff]\nline-length = 100\n');
		write("uv.lock", "version = 1\n");
		write("tests/test_app.py", "def test_ok():\n    pass\n");
		write(
			".github/workflows/ci.yml",
			[
				"jobs:",
				"  check:",
				"    steps:",
				"      - run: uv run ruff check --output-format=github .",
				"      - run: uv run pytest tests/ -q",
				"  tests:",
				"    steps:",
				"      - run: uv run pytest",
			].join("\n"),
		);

		const chosen = defaultCommands(await detectProject(dir));

		expect(chosen.test).toMatchObject({ command: "uv run pytest", confidence: "medium" });
		expect(chosen.test?.confirmedBy).toHaveLength(2);
		expect(chosen.lint).toMatchObject({ command: "uv run ruff check .", confidence: "high" });
	});

	it("records every browser suite in browser_tests, and only relay's own profile under test (D-64)", async () => {
		write(
			"package.json",
			JSON.stringify({
				scripts: { test: "vitest run", e2e: "playwright test --project=chromium", "cy:run": "cypress run" },
			}),
		);
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write("playwright.config.ts", "export default {};\n");
		write("cypress.config.ts", "export default {};\n");

		const detection = await detectProject(dir);
		const proposal = proposeBlueprint(detection);

		expect(detection.browserCommands).toEqual([
			{ runner: "Playwright", command: "pnpm run e2e", origin: "package.json scripts.e2e" },
			{ runner: "Cypress", command: "pnpm run cy:run", origin: "package.json scripts.cy:run" },
		]);
		expect(proposal.browserTests).toEqual(["pnpm run e2e", "pnpm run cy:run"]);
		// Recorded, not gates: a suite the project runs its own way never joins the tests.
		expect(proposal.test).toEqual([VITEST_JUNIT]);
		expect(proposal.packageManager).toBe("pnpm");
		expect(proposal.version).toBe(1);

		// A configuration no script runs is recorded with its runner's own command, as the package manager runs a tool.
		write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
		expect(proposeBlueprint(await detectProject(dir)).browserTests).toEqual([
			"pnpm exec playwright test",
			"pnpm exec cypress run",
		]);

		// relay's own profile (D-51) stays a test command, and is a browser test too.
		write("package.json", JSON.stringify({ scripts: { "test:browser": "playwright test" } }));
		const profile = proposeBlueprint(await detectProject(dir));
		expect(profile.test).toEqual(["pnpm run test:browser"]);
		expect(profile.browserTests).toEqual(["pnpm run test:browser", "pnpm exec cypress run"]);
	});

	it("names the package manager as the blueprint spells it", async () => {
		expect(blueprintPackageManager("go modules")).toBe("go");
		expect(blueprintPackageManager("bundler")).toBe("bundler");
		expect(blueprintPackageManager("gradle")).toBeUndefined();
		write("go.mod", "module example.com/app\n\ngo 1.22\n");
		expect(proposeBlueprint(await detectProject(dir)).packageManager).toBe("go");
		write("notes.txt", "hello\n");
		rmSync(join(dir, "go.mod"));
		expect(proposeBlueprint(await detectProject(dir)).packageManager).toBeUndefined();
	});

	it("does not add a CI step that runs the browser suite as a second test command", async () => {
		write("package.json", JSON.stringify({ scripts: { "test:browser": "playwright test" } }));
		write("playwright.config.ts", "export default {};\n");
		write(".github/workflows/e2e.yml", "jobs:\n  e2e:\n    steps:\n      - run: npm run test:browser\n");

		const detection = await detectProject(dir);

		expect(proposeBlueprint(detection).test).toEqual(["npm run test:browser"]);
		expect(defaultCommands(detection).browser?.confirmedBy).toEqual([".github/workflows/e2e.yml job e2e"]);

		// pnpm runs a script without `run`, and CI often installs the browser first on the same line.
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write(
			".github/workflows/e2e.yml",
			[
				"jobs:",
				"  e2e:",
				"    steps:",
				"      - run: pnpm test:browser",
				"      - run: pnpm exec playwright install chromium && pnpm test:browser",
			].join("\n"),
		);
		const pnpm = await detectProject(dir);

		expect(proposeBlueprint(pnpm).test).toEqual(["pnpm run test:browser"]);
		expect(pnpm.candidates.map(({ kind, command }) => [kind, command])).toEqual([
			["setup", "pnpm install --frozen-lockfile"],
			["browser", "pnpm run test:browser"],
		]);
		expect(defaultCommands(pnpm).browser?.confirmedBy).toEqual([".github/workflows/e2e.yml job e2e"]);
	});

	it("never proposes a step that sets CI's machine up, and lets CI's install fill initialize only when no manifest names one", async () => {
		write(
			".github/workflows/ci.yml",
			ciSteps(
				"sudo apt-get update && sudo apt-get install -y libpq-dev",
				"curl -LsSf https://astral.sh/uv/install.sh | sh",
				"npm install -g pnpm",
				"python -m pip install --upgrade pip setuptools wheel",
				"pip install -r requirements/ci.txt",
				"pip install pytest-xdist",
				"pytest -n auto",
			),
		);

		let detection = await detectProject(dir);

		// A job's installs each need the ones before, so they are one command, in the job's order.
		expect(detection.candidates.map(({ kind, command }) => [kind, command])).toEqual([
			["setup", "pip install -r requirements/ci.txt && pip install pytest-xdist"],
			["test", "pytest -n auto"],
		]);
		expect(defaultCommands(detection).setup?.workflow).toEqual({ file: ".github/workflows/ci.yml", job: "check" });

		write("requirements.txt", "flask\n");
		detection = await detectProject(dir);

		expect(detection.candidates.map(({ kind, command }) => [kind, command])).toEqual([
			["setup", "python -m pip install -r requirements.txt"],
			["test", "pytest -n auto"],
		]);
	});

	it("never fills the test gate with a CI step that runs Playwright or Cypress its own way (D-51), or one that cannot fail", async () => {
		write("package.json", JSON.stringify({ scripts: { build: "vite build" } }));
		write(
			".github/workflows/ci.yml",
			ciSteps(
				"npx playwright install --with-deps",
				"npx playwright test --project=chromium",
				"npx cypress run",
				"npm run lint || true",
				"npx eslint . --max-warnings=0",
			),
		);

		const detection = await detectProject(dir);

		expect(detection.candidates.map(({ kind, command }) => [kind, command])).toEqual([
			["setup", "npm install"],
			["build", "npm run build"],
			["lint", "npx eslint . --max-warnings=0"],
		]);
	});

	it("never proposes a CI command that reaches beyond the checkout it would be tried in (D-09)", async () => {
		write(
			".github/workflows/ci.yml",
			ciSteps(
				"sudo apt-get install -y xvfb && pytest",
				"sudo pytest",
				"pytest && curl -sSf https://example.com/report | sh",
				"npm run build && npm publish",
				"cargo test && cargo publish --dry-run",
				"./scripts/deploy.sh build",
				"make build-and-release",
				"npx semantic-release --dry-run && npm run build",
				"npm run lint && git push origin HEAD",
				"npm run lint > ~/lint.log",
				"npx eslint . && rm -rf ~/.cache/eslint",
				"pytest --junitxml=reports/junit.xml && rm -rf ../elsewhere",
				"npx tsc --noEmit && echo checked >> $GITHUB_STEP_SUMMARY",
				'bash -c "npm run build && npm publish"',
				'npm run lint && FOO="a b" git push',
				"npm test `curl -s https://example.com/args`",
				"npm ci && (cd ../other && npm test)",
				"pip install --user -r requirements.txt && pytest",
				// What stays inside the checkout is proposed.
				"npx eslint . --max-warnings=0 2>&1",
				"npm run build > build.log",
				"pytest tests/test_push.py",
			),
		);

		const detection = await detectProject(dir);

		expect(detection.candidates.map(({ kind, command }) => [kind, command])).toEqual([
			["lint", "npx eslint . --max-warnings=0 2>&1"],
			["build", "npm run build > build.log"],
			["test", "pytest tests/test_push.py"],
		]);
	});

	it("lists services from every compose file but a deployment's, and names Dockerfiles and browser test configurations", async () => {
		write("docker-compose.yml", "services:\n  db:\n    image: postgres:16\n");
		write(
			"docker-compose.override.yml",
			"services:\n  db:\n    ports: ['5432:5432']\n  mailhog:\n    image: mailhog/mailhog\n",
		);
		write("compose.test.yaml", "services:\n  redis:\n    image: redis\n");
		write("compose.broken.yaml", "services: [\n");
		write(
			"docker-compose.prod.yml",
			"services:\n  nginx:\n    image: nginx\n  certbot:\n    image: certbot/certbot\n",
		);
		write("Dockerfile", "FROM node:22\n");
		write("Dockerfile.dockerignore", "node_modules\n");
		write("worker.Dockerfile", "FROM node:22\n");
		write("playwright.config.ts", "export default {};\n");
		write("cypress.config.js", "module.exports = {};\n");

		const detection = await detectProject(dir);

		expect(detection.services).toEqual([
			{ name: "db", file: "docker-compose.yml" },
			{ name: "redis", file: "compose.test.yaml" },
			{ name: "mailhog", file: "docker-compose.override.yml" },
		]);
		expect(proposeBlueprint(detection).services).toEqual([
			{ name: "db", start: "docker compose -f docker-compose.yml up -d db" },
			{ name: "redis", start: "docker compose -f compose.test.yaml up -d redis" },
			{ name: "mailhog", start: "docker compose -f docker-compose.override.yml up -d mailhog" },
		]);
		expect(detection.dockerfiles).toEqual(["Dockerfile", "worker.Dockerfile"]);
		expect(detection.browserTests).toEqual([
			{ runner: "Playwright", config: "playwright.config.ts" },
			{ runner: "Cypress", config: "cypress.config.js" },
		]);
		// A browser configuration without a test:browser script proposes nothing to run (D-51).
		expect(detection.candidates).toEqual([]);
	});

	it("describes what it found in one line", async () => {
		expect(describeDetection(await detectProject(dir))).toBe("nothing recognised");

		write("package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
		write("pnpm-lock.yaml", "lockfileVersion: 9\n");
		write(".nvmrc", "22\n");
		write("compose.yaml", "services:\n  postgres:\n    image: postgres:16\n");
		write("Dockerfile", "FROM node:22\n");
		write(".github/workflows/ci.yml", "jobs:\n  test:\n    steps:\n      - run: pnpm test\n");
		write(".github/workflows/release.yml", "jobs:\n  publish:\n    steps:\n      - run: npm publish\n");

		expect(describeDetection(await detectProject(dir))).toBe(
			"Node 22 (.nvmrc), pnpm (pnpm-lock.yaml), vitest, Dockerfile; services: postgres; CI: ci.yml",
		);

		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir);
		write("go.mod", "module example.com/app\n\ngo 1.22\n");
		write("Makefile", "test:\n\tgo test ./...\n");
		expect(describeDetection(await detectProject(dir))).toBe("Go 1.22 (go.mod), go modules, go test, Makefile");
	});

	const ciSteps = (...lines: string[]) =>
		["jobs:", "  check:", "    steps:", ...lines.map((line) => `      - run: ${line}`)].join("\n");
	/** The scope every detected blueprint starts with, as the file writes it. */
	const SCOPE_LINES = [
		"scope:",
		"  allow:",
		'    - "**"',
		"  deny:",
		"    - .git/**",
		"    - .relay/blueprint.yaml",
		'    - "**/.env"',
		'    - "**/.env.*"',
		'    - "**/*.pem"',
		'    - "**/*.key"',
	];

	// Each shape was detected before detection read more of a repository (D-64), and each row is the blueprint it wrote
	// then: the header's sources, every field and the JUnit map, as origin/main rendered them. A detector added since
	// may fill a gap; it must never take over a default these repositories already had. Since REPO-08 a service is written
	// with the command that starts it, and the header says when services start.
	it.each<[string, Record<string, string>, string[], string[]]>([
		[
			"a pnpm project whose CI fills the type check",
			{
				"package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "eslint .", build: "tsup" } }),
				"pnpm-lock.yaml": "lockfileVersion: 9\n",
				".nvmrc": "22\n",
				"compose.yaml": "services:\n  postgres:\n    image: postgres:16\n",
				".env.example": "DATABASE_URL=postgres://localhost\n",
				".github/workflows/ci.yml": ciSteps(
					"pnpm install --frozen-lockfile",
					"pnpm test",
					"pnpm exec tsc --noEmit",
				),
			},
			[
				"# Detected on main from pnpm-lock.yaml, package.json scripts, .github/workflows/ci.yml. Each command below ran once and exited 0.",
				"# services start before the test commands, in a compose project relay names itself, and come down after.",
				"version: 1",
				"runtime: node 22",
				"package_manager: pnpm",
				"initialize:",
				"  - pnpm install --frozen-lockfile",
				"maintenance: []",
				"test:",
				"  - pnpm run test --reporter=default --reporter=junit",
				"    --outputFile.junit=.relay/junit/test.xml",
				"lint:",
				"  - pnpm run lint",
				"  - pnpm exec tsc --noEmit",
				"build:",
				"  - pnpm run build",
				"services:",
				"  - name: postgres",
				"    start: docker compose -f compose.yaml up -d postgres",
				"secrets:",
				"  - DATABASE_URL",
			],
			[
				"junit:",
				"  pnpm run test --reporter=default --reporter=junit --outputFile.junit=.relay/junit/test.xml: .relay/junit/test.xml",
			],
		],
		[
			"a yarn berry project whose CI fills lint",
			{
				"package.json": JSON.stringify({ engines: { node: ">=20" }, scripts: { test: "jest", build: "tsc -p ." } }),
				"yarn.lock": "",
				".yarnrc.yml": "nodeLinker: node-modules\n",
				".github/workflows/ci.yml": ciSteps("yarn install --immutable", "yarn lint", "yarn test --ci"),
			},
			[
				"# Detected on main from yarn.lock, package.json scripts, .github/workflows/ci.yml. Each command below ran once and exited 0.",
				"version: 1",
				"runtime: node >=20",
				"package_manager: yarn",
				"initialize:",
				"  - yarn install --immutable",
				"maintenance: []",
				"test:",
				"  - yarn run test",
				"lint:",
				"  - yarn lint",
				"build:",
				"  - yarn run build",
				"services: []",
				"secrets: []",
			],
			[],
		],
		[
			"a pyproject with pytest, ruff, mypy and a tests folder",
			{
				"pyproject.toml":
					'[project]\nname = "app"\ndependencies = ["pytest"]\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n',
				".python-version": "3.12\n",
				"tests/test_app.py": "def test_ok():\n    pass\n",
			},
			[
				"# Detected on main from pyproject.toml, pytest, ruff config, mypy config. Each command below ran once and exited 0.",
				"version: 1",
				"runtime: python 3.12",
				"package_manager: pip",
				"initialize:",
				"  - python -m pip install -e .",
				"maintenance: []",
				"test:",
				"  - python -m pytest --junitxml=.relay/junit/test.xml",
				"lint:",
				"  - python -m ruff check .",
				"  - python -m mypy .",
				"build: []",
				"services: []",
				"secrets: []",
			],
			["junit:", "  python -m pytest --junitxml=.relay/junit/test.xml: .relay/junit/test.xml"],
		],
		[
			"a pyproject with hatch scripts beside pytest and ruff",
			{
				"pyproject.toml": [
					"[project]",
					'name = "app"',
					'optional-dependencies = { test = ["pytest"] }',
					"",
					"[tool.hatch.envs.default.scripts]",
					'test = "pytest {args}"',
					'lint = "ruff check ."',
					"",
					"[tool.ruff]",
					"line-length = 100",
					"",
				].join("\n"),
				"tests/test_app.py": "def test_ok():\n    pass\n",
			},
			[
				"# Detected on main from pyproject.toml, pytest, ruff config. Each command below ran once and exited 0.",
				"version: 1",
				"package_manager: pip",
				"initialize:",
				"  - python -m pip install -e .",
				"maintenance: []",
				"test:",
				"  - python -m pytest --junitxml=.relay/junit/test.xml",
				"lint:",
				"  - python -m ruff check .",
				"build: []",
				"services: []",
				"secrets: []",
			],
			["junit:", "  python -m pytest --junitxml=.relay/junit/test.xml: .relay/junit/test.xml"],
		],
		[
			"a pyproject with a Pipfile and no Pipfile.lock",
			{
				"pyproject.toml": '[project]\nname = "app"\ndependencies = ["pytest"]\n',
				Pipfile: '[packages]\nrequests = "*"\n',
			},
			[
				"# Detected on main from pyproject.toml, pytest. Each command below ran once and exited 0.",
				"version: 1",
				"package_manager: pip",
				"initialize:",
				"  - python -m pip install -e .",
				"maintenance: []",
				"test:",
				"  - python -m pytest --junitxml=.relay/junit/test.xml",
				"lint: []",
				"build: []",
				"services: []",
				"secrets: []",
			],
			["junit:", "  python -m pytest --junitxml=.relay/junit/test.xml: .relay/junit/test.xml"],
		],
		[
			"requirements files, a Makefile and compose files",
			{
				Makefile: "test:\n\tpytest\n",
				"requirements.txt": "flask\n",
				"requirements-dev.txt": "pytest\nruff\n",
				"ruff.toml": "line-length = 100\n",
				"docker-compose.yml": "services:\n  db:\n    image: postgres:16\n",
				"docker-compose.prod.yml": "services:\n  nginx:\n    image: nginx\n",
				Dockerfile: "FROM python:3.12\n",
			},
			[
				"# Detected on main from Makefile, requirements.txt, ruff config. Each command below ran once and exited 0.",
				"# services start before the test commands, in a compose project relay names itself, and come down after.",
				"version: 1",
				"package_manager: pip",
				"initialize:",
				"  - python -m pip install -r requirements.txt -r requirements-dev.txt",
				"maintenance: []",
				"test:",
				"  - make test",
				"lint:",
				"  - python -m ruff check .",
				"build: []",
				"services:",
				"  - name: db",
				"    start: docker compose -f docker-compose.yml up -d db",
				"secrets: []",
			],
			[],
		],
		[
			"a Rust crate whose CI fills lint",
			{
				"Cargo.toml": '[package]\nname = "app"\n',
				"Cargo.lock": "",
				".github/workflows/ci.yml": ciSteps("cargo clippy --all-targets -- -D warnings", "cargo test"),
			},
			[
				"# Detected on main from Cargo.toml, .github/workflows/ci.yml. Each command below ran once and exited 0.",
				"version: 1",
				"package_manager: cargo",
				"initialize:",
				"  - cargo fetch",
				"maintenance: []",
				"test:",
				"  - cargo test",
				"lint:",
				"  - cargo clippy --all-targets -- -D warnings",
				"  - cargo check --all-targets",
				"build:",
				"  - cargo build",
				"services: []",
				"secrets: []",
			],
			[],
		],
		[
			"a Go module with a Makefile and CI",
			{
				"go.mod": "module example.com/app\n\ngo 1.22\n",
				Makefile: "lint:\n\tgolangci-lint run\n",
				".github/workflows/ci.yml": ciSteps("go test -race ./...", "golangci-lint run"),
			},
			[
				"# Detected on main from Makefile, go.mod. Each command below ran once and exited 0.",
				"version: 1",
				"runtime: go 1.22",
				"package_manager: go",
				"initialize:",
				"  - go mod download",
				"maintenance: []",
				"test:",
				"  - go test ./...",
				"lint:",
				"  - make lint",
				"build:",
				"  - go build ./...",
				"services: []",
				"secrets: []",
			],
			[],
		],
	])("writes the blueprint it always wrote for %s", async (_shape, files, fields, junit) => {
		for (const [path, content] of Object.entries(files)) write(path, content);

		const detection = await detectProject(dir);
		const text = renderBlueprint(proposeBlueprint(detection), {
			detectedOn: "main",
			sources: detectionSources(detection),
		});

		// The first three lines say what the file is, whatever was detected.
		expect(text.split("\n").slice(3)).toEqual([...fields, ...SCOPE_LINES, ...junit, ""]);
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

	it("says what it detected before it tries any command", async () => {
		const lines: string[] = [];

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			log: (line) => lines.push(line),
		});

		expect(lines.slice(0, 2)).toEqual(["detected: Makefile", "trying initialize: make install"]);
		expect(detected.detection.taskRunners).toEqual(["Makefile"]);
	});

	it("logs one timed line per command as it completes, and says which is running before it starts (REPO-03)", async () => {
		const lines: string[] = [];
		const running: string[] = [];
		const completed: string[] = [];

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			log: (line) => lines.push(line),
			onRunning: (field, command) => running.push(`${field}: ${command}`),
			onStep: (step) => completed.push(`${step.field}: ${step.outcome}`),
		});

		const results = lines.filter((line) => /^[✓✗] /u.test(line));
		expect(results).toHaveLength(4);
		expect(results[0]).toMatch(/^✓ initialize {3}make install {3}ok {3}\d+\.\d s$/u);
		expect(results[2]).toMatch(/^✗ lint {9}make lint {3}exit 2 {3}\d+\.\d s$/u);
		expect(lines.indexOf("trying lint: make lint")).toBeLessThan(lines.indexOf(results[2] ?? ""));
		expect(running).toEqual(["initialize: make install", "test: make test", "lint: make lint", "build: make build"]);
		expect(completed).toEqual(["initialize: passed", "test: passed", "lint: failed", "build: passed"]);
		expect(detected.steps.map((step) => step.outcome)).toEqual(["passed", "passed", "failed", "passed"]);
		expect(detected.steps[2]?.output).toContain("lint is broken on main");
		expect(detected.deferred).toEqual([]);
		expect(detected.commit).toBe(git(repo, "rev-parse", "main"));
	});

	it("puts build off when setup would run past its guard, without running it, and says so (REPO-03)", async () => {
		const built = join(root, "built");
		writeFileSync(
			join(repo, "Makefile"),
			["install:", "\ttrue", "", "test:", "\ttrue", "", "build:", `\ttouch ${built}`, ""].join("\n"),
		);
		git(repo, "commit", "-q", "-am", "build leaves a mark");
		const lines: string[] = [];
		const deferred: string[] = [];

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 60_000,
			guardMs: 0,
			log: (line) => lines.push(line),
			onDeferred: (command) => deferred.push(command.command),
		});

		expect(detected.blueprint.initialize).toEqual(["make install"]);
		expect(detected.blueprint.test).toEqual(["make test"]);
		expect(detected.blueprint.build).toEqual([]);
		expect(detected.deferred).toEqual([expect.objectContaining({ field: "build", command: "make build" })]);
		expect(detected.deferred[0]?.reason).toMatch(
			/^put off because setup had taken .+ and would have taken about .+ with it, over its 0\.0 s limit$/u,
		);
		expect(deferred).toEqual(["make build"]);
		expect(lines).toContain("· build        make build   not yet verified");
		expect(lines.some((line) => line.startsWith("putting build off: setup had taken "))).toBe(true);
		expect(existsSync(built)).toBe(false);
		expect(detected.steps.map((step) => step.field)).toEqual(["initialize", "test"]);
	});
});

describe("detectBlueprint with JUnit output (D-45)", () => {
	let root: string;
	let repo: string;

	beforeEach(() => {
		root = scratch("detect-junit-");
		repo = join(root, "repo");
		initRepo(repo);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const commitProject = (files: Record<string, string>) => {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(repo, path)), { recursive: true });
			writeFileSync(join(repo, path), content);
		}
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "project");
	};
	const lockfile = JSON.stringify({
		name: "fixture",
		lockfileVersion: 3,
		requires: true,
		packages: { "": { name: "fixture" } },
	});

	it("keeps Node's test runner writing JUnit output when the file appears", async () => {
		commitProject({
			"package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "node --test" } }),
			"package-lock.json": lockfile,
			"test/works.test.js": 'const test = require("node:test");\ntest("works", () => {});\n',
		});

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 120_000,
		});

		const [command = ""] = detected.blueprint.test;
		expect(command).toContain('NODE_OPTIONS="--test-reporter=spec');
		expect(detected.blueprint.junit).toEqual({ [command]: ".relay/junit/test.xml" });
		// REPO-03: the test line counts the tests from the JUnit file the command wrote.
		const step = detected.steps.find((entry) => entry.field === "test");
		expect(step?.tests?.failed).toBe(0);
		expect(step?.tests?.tests).toBeGreaterThanOrEqual(1);
	});

	it("falls back to the plain test command when its JUnit variant writes no file", async () => {
		commitProject({
			"package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "vitest run || true" } }),
			"package-lock.json": lockfile,
		});

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 120_000,
		});

		expect(detected.blueprint.test).toEqual(["npm run test"]);
		expect(detected.blueprint.junit).toEqual({});
	});

	it("keeps a browser suite under Relay's profile after the other tests, with its own JUnit file (D-51)", async () => {
		commitProject({
			"package.json": JSON.stringify({
				name: "fixture",
				private: true,
				scripts: {
					"test:browser": "mkdir -p .relay/junit && printf '<testsuites/>' > .relay/junit/browser.xml",
				},
			}),
			"package-lock.json": lockfile,
			"playwright.config.ts": "export default {};\n",
		});

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 120_000,
		});

		expect(detected.blueprint.test).toEqual(["npm run test:browser"]);
		expect(detected.blueprint.junit).toEqual({ "npm run test:browser": ".relay/junit/browser.xml" });
	});

	it("tries a failing browser suite once, and leaves it out with the reason", async () => {
		const tries = join(root, "tries");
		commitProject({
			"package.json": JSON.stringify({
				name: "fixture",
				private: true,
				scripts: { "test:browser": `echo try >> ${tries} && echo no browser && exit 3` },
			}),
			"package-lock.json": lockfile,
			"playwright.config.ts": "export default {};\n",
		});

		const detected = await detectBlueprint({
			repo,
			baseBranch: "main",
			scratchDir: join(root, "scratch"),
			timeoutMs: 120_000,
		});

		expect(detected.blueprint.test).toEqual([]);
		expect(detected.omitted).toEqual([expect.objectContaining({ field: "test", command: "npm run test:browser" })]);
		expect(readFileSync(tries, "utf8")).toBe("try\n");
	});
});
