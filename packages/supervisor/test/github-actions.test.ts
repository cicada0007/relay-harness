import { describe, expect, it } from "vitest";
import { isCheckJob, readWorkflowCommands } from "../src/github-actions.js";

/** A workflow written inline: the tabs that indent it with the test are removed, and YAML's spaces kept. */
function yaml(text: string): string {
	const lines = text.replace(/^\n/u, "").split("\n");
	const indent = Math.min(...lines.filter((line) => line.trim()).map((line) => line.match(/^\t*/u)?.[0].length ?? 0));
	return lines.map((line) => line.slice(indent)).join("\n");
}

/** Each command as `directory: run`, which is what most of these tests are about. */
function commands(text: string): string[] {
	return (readWorkflowCommands(yaml(text)) ?? []).map(({ directory, run }) => `${directory}: ${run}`);
}

describe("isCheckJob", () => {
	it.each<[string, string | undefined, boolean]>([
		["test", undefined, true],
		["unit-tests", undefined, true],
		["job1", "Unit tests", true],
		["e2e", undefined, true],
		["typeCheck", undefined, true],
		["types", undefined, true],
		["clippy", "Clippy", true],
		["lint", undefined, true],
		["build", "Build (ubuntu-latest, 20)", true],
		["ci", undefined, true],
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
		["checks", "${{ matrix.toxenv }}", true],
		["release", "Build and publish", false],
		["docs", "Build docs", false],
		["build-image", undefined, false],
		["deploy", undefined, false],
		["scan_ruby", undefined, false],
		["latest", "Publish latest", false],
		["t", undefined, false],
		["main", undefined, false],
	])("says whether job %s (%s) checks the code", (id, name, expected) => {
		expect(isCheckJob(id, name)).toBe(expected);
	});
});

describe("readWorkflowCommands", () => {
	it("reads only the jobs that check the code, and never a step that uses an action", () => {
		const found = readWorkflowCommands(
			yaml(`
				jobs:
				  test:
				    steps:
				      - uses: actions/checkout@v4
				      - uses: actions/setup-node@v4
				        with:
				          cache: npm
				      - uses: actions/cache@v4
				        with:
				          path: ~/.npm
				      - run: npm test
				  release:
				    name: Build and publish
				    steps:
				      - run: npm run build
				      - run: npm publish
				  lint:
				    name: Lint
				    steps:
				      - name: ESLint
				        run: npm run lint
			`),
		);

		expect(found).toEqual([
			{ run: "npm test", directory: ".", unresolved: false, job: "test" },
			{ run: "npm run lint", directory: ".", unresolved: false, job: "lint", jobName: "Lint", step: "ESLint" },
		]);
	});

	it("splits a multi-line script into its commands, keeps && chains whole, and leaves out what runs nothing", () => {
		expect(
			commands(`
				jobs:
				  test:
				    steps:
				      - run: |
				          set -euo pipefail
				          echo "::group::install"
				          # Install from the lockfile
				          npm ci && npm run build
				          export NODE_OPTIONS=--max-old-space-size=4096
				          CI=true
				          npm test -- \\
				            --coverage \\
				            --runInBand
				          npm run lint # the linter
				          npm run typecheck &&
				            # the shell reads on past a comment
				            npm run test:types
				          if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
				          if [ "$RUNNER_OS" = "Linux" ]; then
				            xvfb-run -a npm run test:e2e
				          elif [ "$RUNNER_OS" = "macOS" ]; then
				            npm run test:e2e:safari
				          else
				            npm run test:e2e:headed
				          fi
				          for package in packages/*; do
				            (cd "$package" && npm test)
				          done
				          run_all() {
				            npm run everything
				          }
				          [ -d docs ] && npm run docs:check
				          cat > .env <<EOF
				          API_URL=http://localhost:3000
				          npm run not-a-command
				          EOF
				          python - <<'PY'
				          print("the command without its document is not what CI runs")
				          PY
				          mkdir -p reports
				          npm run report
			`),
		).toEqual([
			".: npm ci && npm run build",
			".: npm test -- --coverage --runInBand",
			".: npm run lint",
			".: npm run typecheck && npm run test:types",
			".: pip install -r requirements.txt",
			// The first branch, as the one-line form's; a loop's body and a function's are not run once as written.
			".: xvfb-run -a npm run test:e2e",
			".: npm run docs:check",
			".: npm run report",
		]);
	});

	it("runs each command where the workflow, the job, the step and the script's cd put it", () => {
		expect(
			commands(`
				defaults:
				  run:
				    working-directory: services
				jobs:
				  test:
				    steps:
				      - run: npm test
				      - working-directory: ./api/
				        run: |
				          npm test
				          cd ../web
				          npm test
				          (cd lib && npm test)
				          npm run build
				          cd $GITHUB_WORKSPACE && make test
				          make lint
				          cd /tmp
				          ./anything
				  lint:
				    defaults:
				      run:
				        working-directory: tools/lint
				    steps:
				      - run: npm run lint
				      - working-directory: \${{ github.workspace }}
				        run: npm run lint
				      - working-directory: ../outside
				        run: npm run lint
			`),
		).toEqual([
			"services: npm test",
			"api: npm test",
			"web: npm test",
			"web/lib: npm test",
			"web: npm run build",
			".: make test",
			".: make lint",
			"tools/lint: npm run lint",
			".: npm run lint",
		]);
	});

	it("runs a command that names the matrix once, with one value of each key, Linux first, and records the matrix", () => {
		const found = readWorkflowCommands(
			yaml(`
				jobs:
				  test:
				    strategy:
				      matrix:
				        os: [windows-latest, macos-latest, ubuntu-latest]
				        python-version: [3.9, 3.10]
				        exclude:
				          - os: ubuntu-latest
				            python-version: 3.9
				        include:
				          - os: ubuntu-latest
				            python-version: 3.10
				            coverage: xml
				    steps:
				      - run: python -m pip install -e .
				      - run: tox -e py\${{ matrix.python-version }} -- --os=\${{ matrix.os }}
				      - run: pytest --cov-report=\${{ matrix['coverage'] }}
			`),
		);

		const matrix = {
			os: ["windows-latest", "macos-latest", "ubuntu-latest"],
			// The core schema would have read 3.10 as 3.1.
			"python-version": ["3.9", "3.10"],
			coverage: ["xml"],
		};
		expect(found).toEqual([
			{ run: "python -m pip install -e .", directory: ".", unresolved: false, job: "test", matrix },
			{
				run: "tox -e py3.10 -- --os=ubuntu-latest",
				directory: ".",
				unresolved: false,
				job: "test",
				matrix,
				matrixChoice: { "python-version": "3.10", os: "ubuntu-latest" },
			},
			{
				run: "pytest --cov-report=xml",
				directory: ".",
				unresolved: false,
				job: "test",
				matrix,
				matrixChoice: { coverage: "xml" },
			},
		]);
	});

	it("takes the first Linux entry of a matrix made only of include entries, and a directory from the matrix", () => {
		const found = readWorkflowCommands(
			yaml(`
				jobs:
				  build:
				    strategy:
				      matrix:
				        include:
				          - { target: x86_64-pc-windows-msvc, os: windows-latest, crate: cli }
				          - { target: x86_64-unknown-linux-gnu, os: ubuntu-latest, crate: core }
				    defaults:
				      run:
				        working-directory: crates/\${{ matrix.crate }}
				    steps:
				      - run: cargo build --release --target \${{ matrix.target }}
			`),
		);

		expect(found).toEqual([
			{
				run: "cargo build --release --target x86_64-unknown-linux-gnu",
				directory: "crates/core",
				unresolved: false,
				job: "build",
				matrix: {
					target: ["x86_64-pc-windows-msvc", "x86_64-unknown-linux-gnu"],
					os: ["windows-latest", "ubuntu-latest"],
					crate: ["cli", "core"],
				},
				matrixChoice: { crate: "core", target: "x86_64-unknown-linux-gnu" },
			},
		]);
	});

	it("fills in literal env values and the OS, and marks what only CI can fill in as unresolved", () => {
		const found = readWorkflowCommands(
			yaml(`
				env:
				  REPORTER: junit
				  SCRIPT: |
				    npm test
				    npm publish
				jobs:
				  test:
				    strategy:
				      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}
				    env:
				      TOKEN: \${{ secrets.NPM_TOKEN }}
				    steps:
				      - run: npm test -- --reporter=\${{ env.REPORTER }} --os=\${{ runner.os }}
				      - run: npm test -- --token=\${{ env.TOKEN }}
				      - run: npm test -- --shard=\${{ matrix.shard }}
				      - run: npm test -- --since=\${{ steps.base.outputs.sha }}
				      - run: sh -c "\${{ env.SCRIPT }}"
				      - working-directory: \${{ inputs.package }}
				        run: npm test
			`),
		);

		expect(found?.map(({ run, unresolved }) => [run, unresolved])).toEqual([
			["npm test -- --reporter=junit --os=Linux", false],
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
			["npm test -- --token=${{ env.TOKEN }}", true],
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
			["npm test -- --shard=${{ matrix.shard }}", true],
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
			["npm test -- --since=${{ steps.base.outputs.sha }}", true],
			// A value of two lines would put a second command into this one.
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression syntax, not a JS template.
			['sh -c "${{ env.SCRIPT }}"', true],
		]);
	});

	it("skips a step written for another shell, and a step or job allowed to fail", () => {
		expect(
			commands(`
				jobs:
				  test:
				    defaults:
				      run:
				        shell: bash -el {0}
				    steps:
				      - run: npm test
				      - shell: pwsh
				        run: npm run test:windows
				      - shell: python
				        run: print("hello")
				      - continue-on-error: true
				        run: npm run test:flaky
				  test-nightly:
				    continue-on-error: true
				    steps:
				      - run: npm run test:nightly
			`),
		).toEqual([".: npm test"]);
	});

	it("reads a step's if: for the one job detection stands for, and never a step that names an action as well", () => {
		expect(
			commands(`
				jobs:
				  test:
				    runs-on: \${{ matrix.os }}
				    strategy:
				      matrix:
				        os: [windows-latest, ubuntu-latest]
				        node: [20, 22]
				    steps:
				      - uses: actions/checkout@v4
				        run: npm run not-a-step
				      - if: runner.os == 'Windows'
				        run: npm run test:windows
				      - if: \${{ matrix.os == 'Ubuntu-Latest' && matrix.node == 20 }}
				        run: npm run test:coverage
				      - if: matrix.node != 20
				        run: npm run test:node22
				      - if: failure()
				        run: npm run report:failure
				      - if: always() && github.event_name == 'pull_request'
				        run: npm run test:pr
				      - if: false
				        run: npm run never
				      - if: "!cancelled()"
				        run: npm test
				      - if: runner.os == 'Windows' || matrix.node == 20
				        run: npm run test:either
				      - if: contains(matrix.os, 'windows')
				        run: npm run test:grouped
			`),
		).toEqual([
			".: npm run test:coverage",
			// Detection cannot know the event, so a condition on it may hold.
			".: npm run test:pr",
			".: npm test",
			".: npm run test:either",
			// Nor does it follow function calls it does not know; the step may run.
			".: npm run test:grouped",
		]);
	});

	it("skips a Windows job's steps, whose default shell is PowerShell, and a job whose if: or continue-on-error rules it out", () => {
		expect(
			commands(`
				jobs:
				  windows:
				    name: test (windows)
				    runs-on: windows-latest
				    steps:
				      - run: npm test
				      - shell: bash
				        run: npm run test:bash
				  mac:
				    name: test (macOS only)
				    runs-on: \${{ matrix.os }}
				    strategy:
				      matrix:
				        os: [windows-latest, macos-latest]
				    steps:
				      - if: runner.os == 'macOS'
				        run: npm run test:mac
				  nightly:
				    name: test nightly
				    strategy:
				      matrix:
				        experimental: [true]
				    continue-on-error: \${{ matrix.experimental }}
				    steps:
				      - run: npm run test:nightly
				  build:
				    if: false
				    steps:
				      - run: npm run build
			`),
		).toEqual([".: npm run test:bash", ".: npm run test:mac"]);
	});

	it("reads jobs and steps written with YAML anchors, aliases and merge keys", () => {
		expect(
			commands(`
				x-node: &node
				  runs-on: ubuntu-latest
				  defaults:
				    run:
				      working-directory: web
				jobs:
				  lint:
				    <<: *node
				    steps:
				      - &install
				        run: npm ci
				      - run: npm run lint
				  test:
				    <<: *node
				    steps:
				      - *install
				      - run: npm test
			`),
		).toEqual(["web: npm ci", "web: npm run lint", "web: npm ci", "web: npm test"]);
	});

	it("gives a command that names the workspace the way back to the root, and marks a runner's own variables unresolved", () => {
		const found = readWorkflowCommands(
			yaml(`
				jobs:
				  test:
				    steps:
				      - working-directory: api
				        run: |
				          \${{ github.workspace }}/scripts/test.sh
				          cd \${{ github.workspace }}/web && npm test
				          npm test -- --output=$RUNNER_TEMP/report.xml
				          npm run lint && echo "lint=ok" >> "$GITHUB_OUTPUT"
			`),
		);

		expect(found?.map(({ directory, run, unresolved }) => [directory, run, unresolved])).toEqual([
			["api", "../scripts/test.sh", false],
			["web", "npm test", false],
			["web", "npm test -- --output=$RUNNER_TEMP/report.xml", true],
			["web", 'npm run lint && echo "lint=ok" >> "$GITHUB_OUTPUT"', true],
		]);
	});

	it("reads nothing from a file that is not a workflow", () => {
		expect(readWorkflowCommands("jobs: [")).toBeUndefined();
		expect(readWorkflowCommands("just some text")).toBeUndefined();
		expect(readWorkflowCommands("name: CI\n")).toEqual([]);
	});
});
