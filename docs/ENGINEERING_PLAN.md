# Engineering plan: queue to PRs, longer sessions, router, E2B tests, run report

Written 2026-09-14 against relay-harness `main` at `e5344cc3e` (v0.6.89). Decisions referenced as D-NN are in [DECISIONS.md](DECISIONS.md). Blockers are in [BLOCKED.md](BLOCKED.md).

## Baseline: what the code looks like today

- **Trust-layer commands are already gone.** `relay --help` lists none of the four retired commands the brief names. Commit `5c0ded559` removed the Relay account, CI auth and the relayevals skill. The trust-layer words that remain in `packages/coding-agent` mean something else:
  - the agent-message delivery result type;
  - the daemon summarizer's idle status and process-identity checks;
  - autonomous prompt wording;
  - refine rationale.
- **`/account` reporting is gone too.** It was removed with the account in `5c0ded559` and shipped in v0.6.89, but the brief treats it as existing. It is restored in Step 1b (D-02).
- **`@relay/supervisor` exists, in a different shape** from the one Step 2 asks for:
  - a separate `relay-supervisor` binary with an interactive onboarding UI;
  - queue state under `<git-dir>/relay-supervisor`, branches `supervisor/<id>`, up to 4 attempts, a `blocked` status;
  - blueprints under `~/.relay/harness/blueprints`, holding only `setup` and `gates`.
  - **Reusable engine:** worktrees, commit-then-verify in a clean checkout, spend limits, attempt timeout, the atomic lock, PR publishing, events, and GitHub credentials scoped to github.com.
- **Daemon recovery already has building blocks:** worker goal relaunch, a hung-worker probe, a recovery journal that never replays uncertain operations, and kernel auto-snapshots (`core/kernel/state-snapshot`).
- **Gates keep only an exit code and an output tail.** There is no Playwright or E2B code in the harness. An E2B backend worth porting exists in relay_reliable: `scripts/bench/reliability/verifier/sandbox/e2b.mjs`.
- **The usage report takes counts and money only.** `apps/web/app/api/usage/route.ts` accepts `session_id`, `duration_ms`, prompt/run/tool-call/model-call counts, four token counts and `cost_micros`.

## Step 1: finish the trust-layer removal (one PR)

**Branch** `chore/finish-trust-layer-removal`.

1. **Rename every remaining mention** in `packages/coding-agent/src` and `packages/coding-agent/docs` (D-01).
   - The agent-message result type becomes `AgentSessionMessageDelivery`, and its helpers with it.
   - The kernel broadcast result key becomes `deliveries`. The kernel ships in the same binary, so this is not a daemon wire change.
   - The idle ruling becomes "status" in the summarizer and session list.
   - Process-identity locals become `identityState` and `stoppedState`.
   - The autonomous stop reason becomes `missing_completion_signal`.
   - Prompt wording asks the model to show the task is complete.
   - The refine record's justification field becomes `rationale`, in both TypeScript and `relay-runtime`.
2. **Sweep root `README.md`, `docs/`, and the llms.txt files in relay_reliable** (`infra/cloudflare/seo`, `build/seo-surface`) for trust-layer product claims. The llms.txt files currently have none, and nothing there is edited unless a claim turns up.
3. **Keep**
   - the benchmark scripts and their judges (`relay_reliable/scripts/bench/**`);
   - the `/account` reporting path, restored in Step 1b.
4. **Done check**
   - `npm run check` passes;
   - the affected test files pass (`agent-messages`, `daemon-mode`, `rpc`, `ipython-cell`, `refinement`, `autonomous`, and the relay-runtime tests);
   - `relay --help` lists none of the four commands;
   - the brief's grep for the three trust-layer words over `src` and `docs` in `packages/coding-agent` returns nothing, and a whole-repo grep returns only CHANGELOG entries;
   - one PR.

## Step 1b: restore `/account` reporting (one PR)

1. **Restore from `5c0ded559^`** (D-24)
   - `core/relay-account/{constants,device-login,identity,store,sign-out,status,summary,usage}.ts`, without the team and plan lookup;
   - the `/account` slash command and its sign-in screen;
   - the `relayUsageReporting` setting and the reporting hook in `main.ts`;
   - their tests.
2. **Do not restore** entitlements, `refresh`, `/relay`, `/connect relay`, CI auth, the onboarding account step, or the relayevals skill (D-02, D-24).
3. **Done check:** tests pass, `/account` shows device sign-in, and reporting sends the existing numeric payload.

## Step 2: supervisor, tasks to PRs (two PRs)

### PR 2a: engine reshape and `relay queue`

1. **Make `packages/supervisor` a pure engine** (D-03).
   - Delete `onboarding/*`, `cli.ts` and `bin/relay-supervisor`.
   - Move the session runner into coding-agent (`src/core/queue/task-runner.ts`) behind the engine's `TaskRunner` interface.
   - The engine no longer imports `@relay/coding-agent`; coding-agent depends on the engine.
   - Add supervisor to the root build order before coding-agent, and check the release packer bundles it.
2. **Queue store**
   - Location: `~/.relay/agent/supervisor/<owner>/<repo>/queue.json` (D-05).
   - Ordering: priority, then arrival (D-06).
   - Task fields: `id`, `slug`, `title`, `brief`, `source` (text or issue), `priority`, `seq`, `dependsOn`, `status` (queued, running, verified, parked, removed), `attempts` (2 max), `branch` (`relay/<slug>`), `sessionFile`, `budgets` (turns, USD), `history`, `parkedReason`, `pullRequest`, `reportPath`.
   - Writes are atomic under a lock; one run at a time per repository.
3. **CLI in the one binary** (command registry)
   - `relay queue add <text | #issue | --from-label <label>> [--priority high|normal|low] [--after <id>] [--turns <n>]`
   - `relay queue list [--json]`
   - `relay queue rm <id>`
   - `relay queue run [--unattended] [--until <time>] [--spend-cap <usd>]`
   - `--unattended` detaches a background runner that survives the terminal closing (D-22).
   - Issues come from the GitHub API with the D-07 token.
4. **Blueprint** `.relay/blueprint.yaml` (D-09)
   - Loader for runtime, initialize, maintenance, test, lint, build, services, secrets (names), working_directory and scope.
   - When the file is absent, a detector reads lockfiles, package scripts, Makefile and CI workflows. Each command runs once in a clean checkout of the base, and the file is written only after that.
5. **Events**
   - The supervisor keeps `runs/<run-id>/events.jsonl` next to the queue.
   - Every task state change is also a `relay.queue` custom entry in the task's session file.

### PR 2b: verification, scope, retry and park, dependencies, report, status

1. **Task lifecycle**
   - A fresh worktree on `relay/<slug>`, from the base branch or from the upstream task's branch (D-12).
   - `initialize` runs once per worktree and `maintenance` before each attempt.
   - One autonomous session per attempt, seeded with the task as a goal (D-23), with autonomy on and the blueprint's test, lint and build as gates.
   - The turn budget binds first: the runner aborts at the task's turn count, and token and time limits are set above it (D-08).
2. **Verification** after the session claims done
   - The supervisor commits.
   - In a clean checkout of the final commit it runs `maintenance`, test, lint and build. The session's own gate results are advisory.
   - Scope check: every path in the diff against the base (or the upstream branch) must match the allow list and no deny glob (D-10).
3. **Verified:** push `relay/<slug>` and open one PR. Its base is the base branch, or the upstream branch for dependent tasks. Its body is rendered from the run data, in the same format as the report (D-14).
4. **Not verified**
   - The first failure retries once with the supervisor's gate output and a narrower brief (D-11).
   - A second failure parks the task with its reason.
   - Tasks downstream of a parked task are parked too.
   - The queue always moves on.
5. **Stopping the run** happens when the queue is empty, the `--until` time is reached, or the spend cap is hit. Running attempts finish; new ones don't start.
6. **Morning report**
   - Per-task report on the task's branch at `.relay/reports/<YYYY-MM-DD>-<slug>.md`.
   - Run report at `~/.relay/agent/supervisor/<owner>/<repo>/reports/`.
   - Written even when the run fails.
   - The run then prints `relay status`, which gains a queue section (D-15).
7. **Tests** (engine and CLI)
   - v0.6.89 supervisor tests ported to the new layout;
   - priority order and issue import, against a local HTTP stub of the GitHub API;
   - dependency worktrees start from the upstream branch;
   - a parked upstream parks its dependents;
   - a scope violation is not verified;
   - retry once, then park;
   - `--until` stops claiming new tasks;
   - the report is written on failure;
   - `relay status` output.
8. **Acceptance**, on a new private fixture repository (D-13)
   - Four tasks: three pass and one deliberately fails its gate.
   - One unattended run yields three `relay/<slug>` branches, three supervisor-verified gate runs, three PRs, and the fourth task parked with its reason.
   - Links to the three branches, gate runs and PRs, and the parked reason, go in the PR description.

## Step 3: longer autonomous sessions (two PRs)

Revised 2026-09-15 after the Step 2 fixture runs (D-39, D-40). Queue attempts run in-process in `relay queue run`, not in daemon workers, so resume starts there.

### PR 3a: checkpoints and resume

1. **Tool calls reach the session file before they run.** The session drains its event queue in its before-tool hook (D-40).
2. **Turn checkpoint.** `core/turn-checkpoint.ts` writes `<session>.checkpoint.json` after every turn, using temp file, fsync, rename (D-18). It records:
   - the attempt, turns, spend and elapsed time;
   - the session file's size;
   - git HEAD and a digest of uncommitted changes.
3. **Queue resume** (D-40)
   - An interrupted attempt reopens its session. A tool call with no result gets the "outcome unknown" result and is never run again (`core/in-flight-tools.ts`).
   - A checkpoint from the same attempt carries its turns, spend and time into the budgets.
   - The prompt says the run stopped, how many calls were closed, whether the worktree moved, and that the Python kernel may have lost variables.
4. **Crash cap.** An attempt survives two runs that died; a third parks the task (D-41).
5. **Heartbeat.** The run touches its lock every 30 seconds. `relay status` and `relay queue list` report a live run whose lock is untouched for 5 minutes as not responding (D-41).
6. **Progress.** Each turn appends `attempt.progress` to the run's events.jsonl.
7. **Usage.** Each history record holds its own run's usage (D-42).
8. **Left out:**
   - closing in-flight calls on `relay --continue` and the daemon's goal relaunch (D-40);
   - commits during an attempt, and kernel snapshots in the checkpoint (D-41).
9. **Done checks**
   - A real process running the supervisor and the task runner is killed with SIGKILL while a scripted tool call is in flight. After a second run, the file the tool wrote has exactly one line, the attempt count is unchanged, the turns add up to the budget, and the task is verified.
   - A third dead run parks the task.
   - Both run under Node 22 (D-21).

### PR 3b: stuck detection

1. **Signals** (D-39, D-43), computed per turn by pure code in `packages/supervisor/src/stuck.ts`:
   - three turns in a row with no tool call;
   - the same tool with the same arguments three times in a row;
   - A-B-A-B within the last six calls;
   - the same error text three times within eight turns, with numbers and paths stripped.
2. **No plateau park** (D-43). Autonomous gate retries already bound a session that cannot pass its gates, and the supervisor then retries once and parks.
3. **Viability question** to the task's own model (`core/queue/unstick.ts`). It gets the brief, the signal, the last three turns and the uncommitted changes.
   - Not viable: the attempt ends as `stuck`, and the task is parked with the model's reason.
   - Viable: one fresh session in the same worktree, from a handoff note, with budgets carried. If it gets stuck again, the task is parked.
4. **Done checks**
   - Of the fixture's nine real sessions, the stuck one is flagged by turn 25 and none of the eight healthy ones is.
   - Each signal fires on its own, including an A-B-A-B loop.
   - A scripted "not viable" answer parks the task, and a "viable" answer causes exactly one fresh session.

## Step 4: features from docs/plan.md

`docs/plan.md` holds the three-feature plan text supplied on 14 Sep. Where it differs from the brief, the brief wins (D-16).

### 4a. Run report (Feature 3)

Revised 2026-09-15 (D-44, D-45).

1. **Per-test results** (D-45)
   - The blueprint's `junit` maps a gate command to the JUnit file or folder it writes.
   - After the gates run in the clean checkout, the supervisor copies that XML into the run's `artifacts/` by SHA-256, and appends `check.tests` with the counts.
   - Detection adds JUnit output for Node's test runner (through `NODE_OPTIONS`), Vitest and pytest. It keeps that output only when the file appears on the trial run.
2. **Attempt events.** `attempt.finished` carries each attempt's outcome, turns, spend, commit and failing command, so the report reads usage from the event log.
3. **Generator** in `packages/supervisor/src/report/`:
   - `collect` reads:
     - the run's events and its test artifacts;
     - git, for the files and commits of each task branch;
     - learning entries from the task sessions, through a reader the CLI passes in.
   - `render` writes the Feature 3 sections in order: Summary, Needs you, Tasks, Tests, Changes, Decisions and steering, Cost and models, Learning, Timeline.
   - `write` saves the run report under the queue's `reports/`. A table over 50 rows becomes counts, and the full table is saved in a file beside the report.
4. **One source.** The run report covers every task in the run. Each task's report on its branch, and its PR body, are the same renderer over that task alone.
5. **Before the router (D-44).** The summary is written from the records, and changes are sorted into major and minor by file type, until the Decider's final review in 4b.
6. **Needs you** has at least one item for each of these, and a generator test checks every kind:
   - a task that was not verified;
   - an open PR;
   - a `BLOCKED.md` note;
   - a failing test;
   - an exhausted budget.
7. **Done checks**
   - The generator tests above pass.
   - A report is written for a run that failed and for one that was stopped.
   - On the fixture, the report lists every test that ran and every changed file. It has a needs-you item for each open PR and for each parked task.

### 4b. Router (Feature 1)

1. **Tiers.** `decider`, `strong` and `fast` in local settings, mapped to `provider/id` values from the models `/login` connected. Tier names only in code (D-20). The suitability table from plan.md is the editable default.
2. **Intake.** The Decider returns the task graph as schema-checked JSON: briefs, done-criteria, dependencies, size, risk and a suggested tier.
3. **Assignment.**
   - The router applies the table and settings policy.
   - The chosen tier and model, the table row and the policy version are copied into the task manifest.
   - Emits `route.assigned`.
   - A task's model is fixed and inherited by its subagents: `_resolveRlmSubagentModel` refuses any other model.
4. **Consults** are separate calls on the Decider, passed a small fixed packet (brief, last-three-turn summary, diff stat, failing check). They fire at exactly the plan.md points:
   - an unsettled design choice;
   - stuck or plateau detection (Step 3);
   - a check failing twice on the same criterion;
   - a diff over twice the expected size;
   - the task claiming done.

   Each consult emits `consult.request` and `consult.direction`. The Decider budget defaults to 15 percent of the run spend cap.
5. **Final review** emits `review.final` and supplies the report's summary, needs-you items and major/minor classification.

**Revision (16 Sep).** Two PRs:
- **First:** tiers, the table, routing and planning (items 1 to 3; D-46, D-47).
- **Second:** consults and the final review (items 4 and 5; D-48, D-49). The viability question moves to the Decider there.

### 4c. E2B tests (Feature 2)

1. **Spike first**
   - Can the broker (Cloudflare Workers) drive an E2B sandbox for a full check, or must the check runner live on the hosted builder?
   - How is the worktree diff delivered?
   - The result is recorded as a decision before building.
2. **Hosted template builder** (decision 2): one build at a time, one-hour timeout, cached by lockfile hash, template built from the blueprint with a base layer carrying pinned Playwright and Chromium.
3. **Broker in `relay_reliable/apps/web`**
   - Creates sandboxes with Relay's key.
   - Enforces quotas: 60 minutes per task, 600 per day per customer, and a hard timeout per sandbox.
   - Receives E2B lifecycle webhooks (signature checked, deduplicated by event id) and books minutes.
   - The harness reaches it only over HTTP.
4. **Harness `CheckRunner`**
   - A sandbox implementation, using a port of `e2b.mjs` behind the broker API.
   - A local implementation labelled "local, not sandboxed".
   - Artifacts come back by digest: JUnit, Playwright traces, screenshots, videos.
5. **Minutes reporting.** `sandbox_minutes` is added to the `/account` numeric report, client field and server column together.
6. **`relay test browser init`** adds the deterministic profile to a repository that has none:
   - pinned Playwright;
   - fixed viewport, locale, timezone and color scheme, with animations off;
   - frozen clock and seeded random;
   - recorded third-party fixtures;
   - zero retries, with flaky tests treated as failures.

   `relay test browser verify --runs 5` checks that five runs agree.

## PR order

1. Step 1: trust-layer wording and cleanup.
2. Step 1b: `/account` reporting restore.
3. Step 2a: engine reshape and `relay queue`.
4. Step 2b: verification, scope, retry and park, dependencies, report, status, then the acceptance run.
5. Step 3: checkpoints and resume, then stuck and plateau detection. Possibly two PRs.
6. Step 4a: run report.
7. Step 4b: router.
8. Step 4c: E2B, as a harness PR plus a relay_reliable PR for the broker.

Every PR follows the same rules:
- runs `npm run check`;
- runs the test files it touches;
- carries changelog fragments for changed packages;
- includes the Co-Authored-By line;
- is scanned for secrets and machine paths before pushing.

No PR is merged until its CI passes.
