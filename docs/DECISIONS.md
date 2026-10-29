# Decisions

Each entry records a decision, why it was made, and what it changes. The newest entries are at the bottom. The plan these decisions serve is [ENGINEERING_PLAN.md](ENGINEERING_PLAN.md).

## 2026-09-14

### D-01 Step 1 is a rename, not a removal

- **Context:** on `e5344cc3e`, `relay --help` already lists none of the four retired trust-layer commands the brief names. Every remaining use of the three trust-layer words in `packages/coding-agent` means something else:
  - agent-message delivery results;
  - the daemon summarizer's idle status;
  - process-identity checks;
  - autonomous prompt wording;
  - refine rationale.
- **Decision:** rename them so the brief's done check, a case-insensitive grep for those words over `src` and `docs` run in `packages/coding-agent`, returns nothing.
  - The agent-message result type becomes `AgentSessionMessageDelivery`.
  - The kernel broadcast key becomes `deliveries`, changed together with the agent-message skill's Python. They ship in the same binary, so this is not a daemon wire change.
  - The summarizer's idle ruling becomes "status".
  - The autonomous stop reason becomes `missing_completion_signal`.
  - The refine justification field becomes `rationale` in TypeScript and in `relay-runtime`. Old harness entries lose the value on read, which is harmless because it is display-only text.
  - Outside `packages/coding-agent`, comments and prompt labels in `install.sh`, `scripts/`, `packages/ai/test` and `relay-runtime` are reworded the same way.
- **Scope of the whole-repo grep:** CHANGELOG entries stay.

### D-02 `/account` reporting is restored, and nothing else from the account

- **Context:** `/account`, device sign-in and usage reporting were deleted in `5c0ded559` and shipped in v0.6.89. The brief treats that path as existing and not to be deleted.
- **Decision:** restore these from `5c0ded559^`, in a PR right after Step 1:
  - `core/relay-account/{constants,device-login,identity,store,refresh,sign-out,status,summary,usage}`;
  - `/account` and its existing sign-in component, unchanged;
  - `relayUsageReporting` and the reporting hook.
- **Stays deleted:** entitlements, `/relay`, `/connect relay`, CI auth, the onboarding account step and the relayevals skill.
- **`sandbox_minutes`** is added with the E2B work, client and server together.

### D-03 Engine in `packages/supervisor`, commands in the one binary

- **Context:** `relay queue` must live in the `relay` binary (coding-agent). The v0.6.89 supervisor imports `@relay/coding-agent`, so coding-agent importing it would create a cycle.
- **Decision:** the supervisor becomes a pure engine.
  - The session runner moves into coding-agent behind the engine's `TaskRunner` interface.
  - The interactive onboarding (`onboard`, `login`, `logout`, prompts, model picker) and the `relay-supervisor` binary are deleted (brief decision 6).
  - The root build order adds supervisor before coding-agent.

### D-04 No migration of v0.6.89 supervisor state

- **Context:** v0.6.89 kept queues under `<git-dir>/relay-supervisor` with branches `supervisor/<id>`, released a day before this brief.
- **Decision:** the new queue under `~/.relay/agent/supervisor/<owner>/<repo>/` ignores that state and leaves it in place. The changelog says so.

### D-05 Queue identity without a GitHub origin

- **Decision:** `<owner>/<repo>` comes from the `origin` remote. Without a GitHub origin, owner is `local` and repo is `<directory name>-<first 8 hex of sha256(absolute path)>`.
- **Consequence:** those repositories get verified branches but no PRs, and the report says so.

### D-06 Priority

- **Decision:** `relay queue add --priority high|normal|low`, defaulting to `normal`. The order is priority, then arrival.
- **Imported issues:** issues added with `#123` or `--from-label` take `high` or `low` from a `priority:high` or `priority:low` label, otherwise `normal`. Importing an issue already in the queue does nothing.

### D-07 GitHub credentials without onboarding

- **Decision:** the token comes from `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`. Pushes use the v0.6.89 credential helper, which answers only for `https://github.com`.
- **Without a token:** tasks still run and verify, publishing is skipped, and the report says why.

### D-08 Turns are the budget that binds first

- **Context:** autonomous turn limits only stop further continuations; they don't stop a run mid-turn.
- **Decision:** each task gets a turn budget (`--turns`, default 80). The runner counts `turn_end` events and aborts the session at that count.
  - Autonomous `maxTurns` is set to the same number.
  - `maxTokens` is set to 50 million and the attempt timeout to 12 hours, so neither can bind before turns in practice.
  - The run spend cap stays an outer limit. If it binds, the report says so.
- **Amended 18 Sep 2026 (D-64, PROV-07):** first run now asks one spend-cap question, "Spend cap: $25 per task, $100 per day on your provider account", which Enter accepts. The answer is the organization's `maxUsdPerTask` and `maxUsdPerDay` in `policies.json`, written through `core/queue/policy.ts` (`writeSpendCeilings`, the same fields `relay policy --usd --day-usd` sets); `none` writes nothing. This decision has no dollar figures, so the defaults are LOGIN_PLAN F1's, kept as outer limits: a task's 80 turns stay the budget that binds first, the question says so, and no turn ceiling is written. Ceilings already in the file are what the question proposes, so Enter never changes a cap somebody set.

### D-09 Blueprint file

- **Decision:** `.relay/blueprint.yaml` at the repository root holds `runtime`, `initialize`, `maintenance`, `test`, `lint`, `build`, `services`, `secrets` (names only), `working_directory` and `scope`.
  - `initialize` runs once per new worktree.
  - `maintenance` runs before every attempt, and in every clean checkout after `initialize`.
  - `test`, `lint` and `build` are the gates, run in that order.
- **Detection:** when the file is absent, the detector runs each detected command once in a clean checkout of the base branch. It writes the file to the main checkout without committing it. A command that fails is left out, and a comment in the file gives the reason.
- **Dropped:** the v0.6.89 blueprint location under `~/.relay/harness/blueprints` is no longer used.
- **Amended 18 Sep 2026 (D-64, REPO-02):** GitHub Actions workflows are read only in the jobs whose id or name says test, lint, check, typecheck or build. A CI command confirms a manifest's command or fills a kind of command the manifests left empty; it is never kept as a second choice beside theirs. Because the detector runs every command it proposes before anyone reads it, a CI command that also sets CI's machine up, uses `sudo`, downloads with `curl` or `wget`, publishes, deploys, pushes or uploads, or writes outside the checkout is never proposed, even when the rest of it checks the code.
- **Amended 18 Sep 2026 (D-64, REPO-03):** setup shows its work and verifies what changes.
  - It first says which repository, its base branch and whether the working tree is clean, then one timed line per command as it completes, with the test counts from JUnit when the command wrote some, then the file it saved and what the file holds. The queue log, the terminal and the panel print the same lines.
  - The ten-minute guard: install, the tests and lint always run. When the time so far, plus each build command at the average of the runs before it, would pass ten minutes, build is put off. A command put off is not written into the file and is not a gate; a comment names it, and the next `relay queue run` tries it once before any task and adds it only if it passes. Setup starts no services, so there is nothing of theirs to put off.
  - A command that is new or changed since setup, whether edited by hand, in the panel or by a teammate, is tried once on the base branch before any task and is a gate only once it passes. A failing one stays out of the gates, as a failing detected command does. A blueprint with no record of setup, one written before this or by hand, is taken as it is, as before.
  - In the panel, a command that did not pass can be edited and tried again on its own. The page may only replace a line setup showed that did not pass, with one line of shell, under one of the blueprint's command fields.
- **Amended 19 Sep 2026 (D-64, REPO-05):** a model may propose setup commands, and each proposal is guarded and verified as a CI command is (LOGIN_BUILD §5.2 and §5.3, LOGIN_PLAN F3).
  - **When:** only while a blueprint is detected. The fields the files left empty (`initialize`, `test`, `lint`, `build`) go to the model in one request, before any command runs. A field the files filled is never offered, and a proposal never replaces a detected command. A command that fails, detected or proposed, gets one request for one command in its place; a fix never gets a fix of its own, so there is no loop. A blueprint that is already there is never offered, and neither is a command a person wrote or edited.
  - **Guarded like a CI command (REPO-02):** one line; no `sudo`, `curl` or `wget`; nothing that sets the machine up, publishes, deploys, pushes or uploads; nothing written outside the checkout; nothing written so it cannot fail. Rules more, because what the repository's files say can steer a model's line where it cannot steer a team's: no code written into the command (`node -e`, `python -c`, `sh -c`, `eval`); nothing fetched to run and no package the project's files do not list (`npx --yes`, `pnpm dlx`, `uvx`, `npm install left-pad`, `pip install requests`, and `npx` or `npm exec` only for a tool the install put in `node_modules/.bin`); no package manager settings changed; commands joined only with `&&`, with no `;`, `||`, pipe, `&`, `exit` or `$( )`, and not made only of programs that check nothing (`true`, `echo`), so its exit code is its check's; and every file the command names, in an environment assignment too, must be in the checkout when its turn comes. A fix may not check less than the command it replaces (`-k`, `--ignore`, `--passWithNoTests`). No fix is asked when a test command's JUnit output shows failing tests: the tests ran, and the failure is the code's, which D-64 turns into a suggested first task. A proposal that breaks a rule is dropped, and the log says which.
  - **Verified like any command:** tried once in the same clean checkout and kept only if it passes, so a failing proposal is never a gate. Its line says `(proposed)` or `(proposed fix)`, the blueprint's header names it with the model's one-line reason, and `setup.json` records `origin: "model"` (D-25), so a failure of the model's is not read as the repository's.
  - **Cheap and optional:** the fast tier answers (D-46), and on Free the default model, as every tier is there (D-63). One request per pass, a small answer, never sent back after a failed check, and no refusal handling (D-61), which would be a second request. It is skipped, with one line saying why, when no model is signed in, in offline mode, or when the setting `setupProposals` (default on) is off, and the first request that fails stops it for the rest of that setup. It never runs inside a task attempt. Its cost is logged; it is not charged to a run's spend cap, because setup runs before the run's budget exists.
  - **What leaves the machine:** only the request to the person's own provider: file names, the manifests and CI workflows detection read, AGENTS.md or CLAUDE.md, and a failing command's last 20 lines. Never a `.env`, key or credentials file, and a line that names one of the blueprint's secrets is cut after the name. Nothing goes to relayevals.com.
  - **Not done:** a build the ten-minute guard put off, and a command new or changed since setup, are tried by a later run (`trySetupCommands`) without a fix round, and a proposed build that was put off loses its `(proposed)` mark when that run tries it.
- **Amended 15 Oct 2026 (REPO-05):** setup's requests to the model, for proposals and for a fix, also show README.md, or README, at the root, up to 12,000 characters, with a line that names a secret cut as AGENTS.md's is, and say a command the README, AGENTS.md or CLAUDE.md gives is the one to propose. On a standard-library Python repository whose README names its test command, the model, not shown the README, guessed twice and setup ended with no gate.
- **Amended 19 Sep 2026 (D-64, REPO-07):** the blueprint gains `version`, `package_manager` and `browser_tests`, after the parser that tolerates unknown fields.
  - `version` is the schema version, an integer; detection writes 1. A newer version never refuses the file: relay reads the fields it knows, and its one warning names the version and what it passed over. A version after 1 keeps each field's meaning and type and adds fields rather than changing one, since an older relay reads a newer file by the fields it knows.
  - `package_manager` is one of npm, pnpm, yarn, bun, uv, poetry, pdm, pipenv, pip, cargo, go or bundler, filled in by detection. It is for display, and for the install a file with no `initialize` field at all falls back to (pip has none). That install is not in the file, so it is tried once before it is used, even in a blueprint taken as found; `initialize: []` still means nothing to install. A manager this relay does not know is ignored with a warning, not refused: it drops no gate, and a newer relay may know more managers.
  - `browser_tests` records the repository's browser test commands: each package.json script that runs Playwright or Cypress, and the runner's own command for a configuration no script runs. They are shown and never run on their own, and setup does not try them. A browser suite is a gate only when it is also under `test`, as D-51's `test:browser` is. Its tests depend on a browser and often on a running app, which a clean checkout does not have, so running every one as a gate would park tasks for reasons that are not theirs.
  - A misspelling of any of the three is refused, as for every known field. The spec's `verified` stays out of the file and is ignored with a warning: what passed is per machine (D-25).
  - `relay blueprint` shows the file, whether it is committed, what it holds and what this machine verified. `verify` is the panel's Verify now, from the terminal. `edit` opens `$VISUAL` or `$EDITOR` and reports the file as it then loads. `commit` commits `.relay/blueprint.yaml` alone on the current branch after showing the change, with the repository's own hooks; it never pushes, and refuses on a detached HEAD, a file git ignores, a file with no changes or a file that does not load, which would stop every checkout that pulled it.
  - The file is still written uncommitted. At the end of a setup that wrote it and ended with a gate, relay offers once to commit it, through the same commit: a `[y/N]` in the terminal, which gives up after a minute so a run left overnight is not held, and a button on the panel's setup screen. Either answer is kept beside the queue, so it is not asked again.
- **Amended 19 Sep 2026 (D-64, REPO-06):** a test or lint command that fails at setup becomes a first task, and a gate once it is fixed and merged.
  - **The suggestion.** The first-task suggester offers one fix per failing test or lint command, ahead of issues, with the command, the failing tests and their files, or the lint errors, in its brief. It is one per command, not one per test file as REPO-11 had it: the command is what becomes a gate, and only once it passes as a whole, which no one file's fix can make it do. A task added from it records the command (`fixes`); queue files without the field load as before.
  - **Titles never name the command** ("Fix the 3 failing tests in 2 files", "Make the test command pass", where REPO-11 had "Make `npm test` pass"). A task's title is what sync sends to relayevals.com (D-57), and blueprint commands stay on the machine (D-64 "what leaves the machine"). The screen's line under the title names it, as the brief does; neither leaves. Since two commands' fixes can then share a title, a fix already in the queue is found by the command it fixes, not its title.
  - **The rule: a command is a gate for the tasks that start from a base where it passes.** When a fix task is verified, the run tries its command once in a clean checkout of the task's commit. A pass is kept in `setup.json` as a pass on that branch, never on the base, and the command stays out of the gates: every task still starts from the base, where it still fails. The run log and the task's report, which is its pull request's body, say "`npm test` passes on relay/<task>; it becomes a gate once that branch is merged", or that it still fails there; the task stays verified by its gates either way.
  - **Promotion.** Before any task, each later run's pre-task check tries the command on the base, as it tries a changed command, whenever the base has moved past the last commit it failed on. The first time it passes there, which it will once the branch is merged, it is written into the blueprint and verified like any command setup sees pass. A branch never merged costs one try per new base commit, not one per run.
  - **The report.** Needs you lists a command setup left out of the file while a task is queued to fix it, or once it passed on such a task's branch, and names the task or the branch; a command nobody is fixing is left to the file's note, as before.
- **Amended 19 Sep 2026 (D-64, REPO-12):** the command a fix task was chosen to fix is part of that task's done-when.
  - **The gap.** A repository whose only test command failed at setup has no gate, so `relay queue run` refused every task, the task REPO-06 creates to repair that command included.
  - **The rule.** A task with `fixes` is verified only when the gates and its command pass on its commit, in the clean checkout the gates run in (`taskCommands`). The command is a gate for that one task, whether or not it is a gate for others. Its agent is told so with the other gates, and the contract before a first task lists it as "`npm test` passes (this is what the task fixes)".
  - **No gate on this machine.** A run then takes only tasks with `fixes` whose field and command can be read; every other task stays queued, untouched, and the run says they wait for a gate. A run with no such task is refused as before.
  - **Promotion is unchanged.** The command becomes a gate for other tasks only once it passes on the base, as REPO-06 has it.
  - **One run of the command, not two.** REPO-06 tried the command again after the task was verified. The gate run is that try now, so the pass kept in `setup.json` (`passedOn`) and the `fix.tried` event come from it, and a verified fix task can no longer still fail its command on its branch.
- **Amended 19 Sep 2026 (D-64, REPO-08):** the services the tests need are started for them and brought down after (LOGIN_BUILD §5.3 and §5.4, LOGIN_PLAN §8 "tests need a service"). This replaces REPO-03's "setup starts no services".
  - **The field.** A service that relay starts is an explicit entry: a mapping with a name and a start command, `docker compose -f <file> up -d <name>` as detection now writes it for each service a compose file at the root declares, or a command a person writes, which needs a `stop` when it is not `docker compose ... up`. A misspelt field of an entry is refused, as at the top level.
  - **Upgrading starts nobody's containers.** Only an explicit entry starts anything. What the field held before, a bare name, `postgres (docker-compose.yml)` as detection wrote it, a `docker compose ... up` line as the spec's example has it, a note, or a mapping with no `start`, still loads and is informational: listed, never started, and its file's test commands are gates as they were, with nothing started for them. That keeps the rule every upgrade here keeps (REPO-03's "a blueprint with no record is taken as it is"): a new relay changes nobody's gates, and never starts a service on a machine whose own stack may hold its port. Setup and `relay blueprint verify` say once that the services are listed but not started, and that writing them as `{name, start}`, or running setup again, has relay start them.
  - **When.** When the blueprint has explicit services and Docker answers (`docker compose version`), setup, Verify now and each task's checks start them in the clean checkout just before the test commands, from its root, wait until compose reports them healthy (two minutes at most) or two seconds when there is no healthcheck, and bring them down after the test commands however they end. Only the test commands are taken to need them.
  - **Never left running.** Each start runs in a compose project of relay's own (`relay-<id>`, which the test commands also get as `COMPOSE_PROJECT_NAME`), so `docker compose down --volumes --remove-orphans` for it removes what relay started and nothing of the developer's; a start command that names the project is refused. Bringing them down never listens to the abort signal, so a stopped run still does it, and a process forced to exit does it on its way out. A process killed outright cannot, so each start also leaves a detached watcher, a shell waiting on the process's pid, that brings them down once it is gone and is ended when they come down normally. One set of services is up at a time in a process, since they would share host ports. Only a machine that goes down can leave them.
  - **Without Docker (D-09).** Relay says so once. Each test command is marked `needs services: not verified here` and put off as the ten-minute guard puts a build off: not failed, not in the file, listed as not yet verified in `setup.json`, and tried first by the next run, becoming a gate once it passes with its services up. The rest of setup runs. A test command verified earlier stays verified, and is out of the gates only for a run without Docker. A service that does not come up during setup keeps the test commands out the same way, with its reason. In a task's check it fails the check and no gate runs: a test gate never runs without what it needs, and is never dropped for one attempt.
  - **Sandbox checks (D-50).** A check whose test gates need the services runs on this machine, where Docker starts them, and the report says why.
  - **Commands from the file.** A start or stop command runs as the blueprint's other commands do, from the file on disk: a command someone wrote into a committed blueprint runs on this machine as its `test` command would. It gets no guard of its own, as the file's commands never have (D-09); only what a model proposes is guarded (REPO-05). The project rule above is a limit on what it may bring down, not a guard on what it runs.
  - **Recorded.** `setup.json` keeps `services`: whether Docker answered, which services were up for the test commands, or why none were.
  - **Not done.** Which test commands need the services is not configurable: every `test` command does. The agent's own session has no services. A port something else holds, such as the developer's own `docker compose up` or another relay process's services, stops a service from starting, and the line says so.

### D-10 Scope policy defaults

- **Decision:** when `scope` is absent, allow is `["**"]` and deny is `[".git/**", ".relay/blueprint.yaml", "**/.env", "**/.env.*", "**/*.pem", "**/*.key"]`.
- **Check:** the diff is taken against the base branch, or against the upstream branch for dependent tasks. A path outside allow, or matching deny, fails verification, and the reason lists the paths.

### D-11 Retry once, then park

- **Decision:** at most two attempts. The second attempt's prompt carries the supervisor's gate output and a narrower brief. The brief is built from a fixed template: the failing command, the files already changed, and an instruction to change only what the failing check needs. The router (Step 4b) will replace the template with a Decider-written brief.
- **Parking:**
  - a second failure parks the task with its reason;
  - a task downstream of a parked task is parked with the reason `upstream <id> parked`;
  - parked tasks never block the queue.

### D-12 Dependent tasks and their PRs

- **Decision:** `relay queue add --after <id>` records the upstream task. The dependent task's worktree starts from the upstream branch once the upstream is verified, as brief decision 4 requires.
- **PR base:** the PR targets the upstream task's branch, so it shows only its own diff. The body names the stack.

### D-13 Step 2 acceptance fixture

- **Context:** the brief asks for a backlog of three tasks giving three branches, three verified gate runs and three PRs, with one task parked. Three PRs and one parked task can't both come from three tasks.
- **Decision:** read it as four tasks: three pass and one deliberately fails its gate.
- **Fixture:** a new private repository, `paranormal07/relay-queue-fixture`, holding a small Node project with real test, lint and build commands.

### D-14 Morning report placement before Step 4

- **Decision:**
  - each task's report is committed on its branch at `.relay/reports/<YYYY-MM-DD>-<slug>.md`;
  - the PR body is rendered from the same data;
  - the run report, covering all tasks, parked reasons and totals, goes to `~/.relay/agent/supervisor/<owner>/<repo>/reports/<YYYY-MM-DD>-run-<id>.md`;
  - `relay status` prints the run report's path.

### D-15 `relay status`

- **Decision:** `relay status` keeps its background-service output and adds a queue section for the repository in the current directory: counts by status, the running task, and the last run report. `--json` gains a `queue` field.

**Amendment, 30 Oct 2026.** The redesign's V1 (D-104's amendment) gives `relay status` to the tasks: the board of the repository here, the ones that need you first, with `--json` for their views. This command, the background services and then the queue section, moved unchanged to `relay service status`, and `relay status` ends with one line pointing there.

### D-16 docs/plan.md

- **Context:** `docs/plan.md` did not exist in the repository.
- **Decision:** create it at the start of Step 4 from the three-feature plan text supplied on 14 Sep 2026.
- **Where the brief differs from plan.md, the brief wins:**
  - quotas of 60 minutes per task and 600 per day;
  - reports on the task's branch;
  - tier names in code.

### D-17 Stuck and plateau thresholds

- **"Pending code units":** the task's gates have failed, or have not passed since the last code change.
- **Stuck:** any of these counts:
  - the same tool with the same arguments three times in a row;
  - A-B-A-B within the last six actions;
  - the same error text three times;
  - zero diff over five turns while gates are failing.
- **Plateau:** three consecutive checks with no newly passing gate and no new diff.
- **Viability question:** asked of the task's own worker model. The Decider takes that role once Step 4b exists.

### D-18 Checkpoint format and in-flight tools

- **Checkpoint:** `<session>.checkpoint.json` sits next to the session file and is rewritten after every `turn_end` using temp file, fsync, rename.
- **In-flight tools:** tool starts are journaled before they run. On resume, a started tool with no end gets the tool result "outcome unknown: the process stopped while this ran; check the environment before repeating it". It is never re-executed.

### D-19 E2B access during development

- **Decision:** until the broker exists, sandbox-runner integration tests may use `E2B_API_KEY` from the shell, only behind an opt-in environment variable. Shipped code talks only to the broker.

### D-20 Model tiers before they are configured

- **Decision:** settings `models.tiers.decider`, `models.tiers.strong` and `models.tiers.fast` hold `provider/id` values from models connected with `/login`.
- **Unset tiers:** they fall back to the session's default model. `relay queue run` then warns once that routing is using one model.

### D-21 Real-process tests run under Node 22

- **Context:** on this machine the ENG-4603 supervisor fixture does not start under the default Node 25, and passes under Node 22 (observed 14 Sep).
- **Decision:** the Step 3 kill-and-resume test uses the same kind of fixture and is run and reported under Node 22. CI already uses Node 22.

### D-22 `--unattended`

- **Decision:** `relay queue run --unattended` starts a detached background runner that survives the terminal closing, logging next to the queue. Without the flag, the run stays in the foreground and stops on Ctrl+C, and running attempts go back to the queue.
- **Amended 19 Sep 2026 (D-64, REPO-12):** LOGIN_PLAN F5's "You can close this terminal" is never said. A foreground run stops with its terminal on every plan, and on Free nothing else keeps work going (D-63). The contract before a queue's first task says instead, on Free, that the run works while this terminal is open and that closing it stops the run and puts the task back in the queue; on a paid plan, that the run lives in this terminal and that `--unattended` keeps one going after it closes. The panel's contract says the same of the panel (D-54's DASH-02 amendment). The contract comes before a queue's first task only: the one task waiting in a queue that has never started one. Every later run works the queue without asking.

### D-23 A task is a goal inside autonomous mode

- **Decision:** each attempt's session is seeded with the task as a goal (objective: the brief and its done-criteria) and runs with autonomy on and the blueprint gates.
- **"Done" means** the goal is marked complete or the session's gates pass. The supervisor then verifies.
- **Reason:** a goal session is relaunched by the daemon after a worker crash, and goal accounting feeds the report.

## 2026-09-15

### D-24 `/account` returns as sign-in and session cost reporting only

- **Context:** most of the account code at `5c0ded559^` depended on the team and plan lookup, which D-02 keeps deleted. The account store cleared a cached team, sign-out deleted it, and `/account status` and `/account refresh` fetched it.
- **Decision:**
  - restored: `constants`, `device-login`, `identity`, `store`, `sign-out`, `summary`, `usage`, the sign-in driver and screen, `/account [status|login|logout|reporting on|reporting off]`, the `relayUsageReporting` setting and the reporting hook in `main.ts`;
  - `status` is kept, but it reads only the account file and never calls the server;
  - not restored: `refresh` and `/account refresh`, which only fetched team data;
  - kept: the producer key and the signed device claim, because the server's device sign-in requires them;
  - the copy names no team, plan or pricing page, and says what a report contains.
- **Stays removed:** `/relay`, `/connect relay`, the onboarding account step and the account line on `/session`.
- **Coverage:** the hook sits in the runtime factory in `main.ts`, the only place sessions are created, so daemon-worker sessions report too. Step 2 queue runs therefore need no extra wiring.
- **Amended 18 Sep 2026 (D-64, ACCT-01):** signing out now calls the server once. Before the account file goes, `logout.ts` posts the token to `/api/cli/logout` on the server that minted it, waits at most five seconds, and removes the files whatever the answer. A file that does not record its server sends nothing. `/account logout`, the panel's Sign out and the new `relay logout` all take this path; `sign-out.ts` is the local half and still never touches the network.
- **Amended 19 Sep 2026 (D-64, PROV-06):** the device sign-in copies its code to the clipboard as it appears, when a person is at a terminal and never in CI; over SSH it asks only the person's terminal (OSC 52), never the far machine's own clipboard (`utils/device-code-clipboard.ts`). A code the server says expired or was declined (`access_denied` is now its own `denied` outcome) ends on a screen that says what it asked for and gets a new code on `r` or Enter. A new attempt aborts the one before it and stops only its own countdown, so two codes are never polled at once. Over SSH, in CI or with no display the page is not opened. The panel's sign-in is unchanged: it copies nothing, since its page has a Copy button.
- **Amended 25 Sep 2026 (first-run login):** the onboarding account step returns, at the founder's request, as an optional step after the spend cap, shown only on a machine not signed in to Relay; Skip, Esc and a stopped sign-in go on to the last step; a failed one stays on its screen with Try again beside Skip for now. `relay login` is the shell's sign-in, the same device flow as `relay upgrade`. A sign-in opens the page the server offers with the code filled in (`verification_uri_complete`, taken only on the server's own origin) and still prints the short page; the page never approves by itself.

### D-25 A queue keeps its working files beside it

- **Decision:** under `~/.relay/agent/supervisor/<owner>/<repo>/`:
  - `queue.json` and its lock;
  - `worktrees/<task-id>` for task worktrees, and `worktrees/<task-id>.verify` for clean checkouts while they run;
  - `sessions/` for task sessions;
  - `runs/<run-id>/events.jsonl` per run, and `runs/unattended.log` for detached runs.
- **Reason:** nothing lands in the repository or next to it except the blueprint and the task branches.
- **Amended 18 Sep 2026 (D-64, REPO-03):** `setup.json` joins them. It records which blueprint commands passed on this machine, which the ten-minute guard put off, which failed with their failing tests, the commit setup ran on, and whether the working tree was clean. It lives beside the queue, not in the blueprint, because the blueprint is shared by committing it and a command that passed on one machine has not passed on the next. A record that is there but cannot be read counts for nothing, so a damaged record cannot turn a command that failed here into a gate; every command is tried once again.
- **Amended 19 Sep 2026 (D-64, REPO-11):** `setup.json` also keeps what a failing command found, on that command's `unverified` entry: for a test command, the names of up to 20 failing tests from its JUnit output, each with its file when a `file` attribute, a suite named by its path or the first stack frame inside the checkout names one; for a lint command, its error count, the files and up to 30 error lines, read from the shapes ESLint, tsc, Biome, ruff and the like print. Paths are relative to the repository, not the throwaway checkout. They are what the first-task suggester builds its briefs from, and they stay on the machine like the rest of the file (D-57).
- **Amended 19 Sep 2026 (D-64, REPO-07):** `setup.json` also keeps the last run of the whole blueprint, by the panel's Verify now or `relay blueprint verify`, so its result outlives the panel's hour, and the answer to the offer to commit the blueprint, so the offer is made once. Only a pass changes what counts as verified: a command that fails a verification stays a gate, as before, and the record's time moves only when what is verified does.
- **Amended 19 Sep 2026 (D-64, REPO-04):** a repository cloned by its address (`relay init --repo`, a queue run started outside any repository, the panel's Add a repository) goes to `~/.relay/agent/repos/<owner>/<name>`, in lower case since GitHub's names ignore case, and nowhere else; its queue keeps this layout under `supervisor/`, keyed by the clone's GitHub origin like any other (D-05). The clone is an ordinary one: its latest commit first, the rest of its history fetched in the background (`git fetch --unshallow`, logged in the clone's `.git/relay-history-fetch.log`), and its fetch refspec widened to every branch. It is made in `repos/.partial/` and renamed into place only once complete, so the path never holds half a clone; one killed outright is swept a day later. A folder already at the path is reused only when it is a finished clone of the same repository, and otherwise refused and left alone, as is a symbolic link there. Only public github.com repositories are cloned, with no credentials offered, until the Relay sign-in and GitHub App token of LOGIN_BUILD §4.2 exist; LOGIN_BUILD §4.4's bare clone under `~/.relay/repos` and `config.yaml` are not built.

### D-26 Pushing with a GitHub token

- **Decision:** when a token is found (D-07), the push passes a one-off github.com credential helper that reads the token from the git process's environment. The token never goes into git config, the remote URL or argv.
- **Why not the checkout's own credentials:** an unattended run cannot answer a prompt, and the token is the one D-07 already chose for the API calls.

### D-27 The base branch

- **Decision:** when a queue is created, its base is origin's default branch (`origin/<name>`) if origin has one, otherwise the branch the checkout is on. A remote base is fetched before each new worktree, so tasks start from what is published.

### D-28 Task text and issue text

- **Text:** the first line is the title; the whole text is the brief.
- **Issue:** the title is the issue title; the brief is the title, the body and the issue URL. The pull request body says `Closes #<n>`.
- **Amended 19 Sep 2026 (D-64, REPO-11):** the first-task suggester (`relay queue suggest`, a new queue's first run, the panel's Get started and repository page) reads open issues through this path, with the same token (D-07): one page of the most recently active open issues for each of `good first issue`, `help wanted` and `bug`, then the timelines of the best six, most promising first. All of it has 20 seconds, since a queue's first run asks while it holds the queue's lock: what has not answered by then does not count, and an issue whose timeline was not read is not suggested. An issue is never suggested while an open pull request is cross-referenced from it or one is linked in its Development box; GitHub's REST timeline does not say whether a Development link is open, so any link not undone counts. A chosen issue becomes exactly the task `relay queue add '#<n>'` makes, with this brief and a priority from its labels (D-06), so `issueBrief` and `priorityFromLabels` moved into the engine. No token, or no GitHub origin, and issues simply do not contribute; the screen says so in one line. Only the queue's task title ever leaves the machine, as for any task.

### D-29 A session stopped at its turn budget is still verified

- **Decision:** a session stopped at its turn budget is committed and verified like any other, and the gates decide. Only a failed run (a model error, or the attempt time limit) skips verification.

### D-30 `--until`

- **Decision:** `--until` takes a time of day (`07:00`, the next time it comes round, local time), a duration from now (`8h`, `90m`), or a date and time. A detached runner is handed the absolute time, so it cannot drift from what was asked.

### D-31 The supervisor's tests run in CI

- **Context:** the v0.6.89 `packages/supervisor` tests were not in the CI test matrix, and the package was not in the root build.
- **Decision:** add both. coding-agent now depends on the engine, so the root build builds it before coding-agent.

### D-32 Exit codes of `relay queue run`

- **Decision:** exit 2 when the run parked a task, 0 when every task it finished was verified, 1 on an error that stopped the run.

### D-33 How an attempt ends (corrects D-23)

- **Context:** D-23 said an attempt is done when the goal is marked complete or the session's gates pass. The session code works differently: while a goal is active, every turn ends with a goal continuation, and autonomous mode checks its gates only once the goal is no longer active.
- **Decision:** keep the goal. An attempt ends when:
  - the model marks the goal complete and the blueprint gates then pass in the session;
  - a model call fails;
  - or the turn budget is used up, which in practice is the bound.
- **After it ends:** the supervisor verifies every attempt except a failed model call.
- **Tests:** a scripted model cannot mark a goal complete, so the end-to-end runner tests give tasks small turn budgets.

### D-34 A task that changes nothing is not verified

- **Context:** in Step 2a, a task whose branch ended with no changes was verified, and it got no pull request. A task the model declined to do looked like a success.
- **Decision:** an attempt whose branch has no changed files compared with its base is not verified. The reason is "changed nothing"; the task is retried once and then parked, like any other failure.

### D-35 The task report is committed after verification, and the pull request body is the report

- **Decision:** once the code commit is verified, the supervisor writes `.relay/reports/<YYYY-MM-DD>-<slug>.md` and commits it on the task branch as a separate commit. The gates ran on exactly the code, and the report describes that run.
- **Parked tasks:** the report is committed on the task's branch too. That branch is kept and not pushed.
- **The pull request body** is the same report, followed by `Closes #<n>` for an issue.
- **Contents:** the date is the UTC date the report is written. The report holds no machine paths, because it lands in the repository.

### D-36 `relay status --json` keeps its shape

- **Context:** D-15 said `--json` gains a `queue` field. But `relay status --json` prints a JSON array of background services, and `relay doctor` prints the same thing. A `queue` field would turn the array into an object and break anything that reads it.
- **Decision:** the text output of `relay status` gains the queue section. The JSON stays as it is; `relay queue list --json` is the machine-readable queue.

### D-37 The Step 2 fixture (details for D-13)

- **Repository:** `paranormal07/relay-queue-fixture`, private, with a local clone beside the harness at `relay_harness/relay-queue-fixture`. It is a small JavaScript library with no dependencies; `npm test`, `npm run lint` and `npm run build` each take seconds.
- **Backlog:** issues #1 to #4, all labelled `relay`. Issue #4 asks for a network call in `src/`, which the project's lint rule forbids, and for a test against an address that cannot resolve (`.invalid`). It cannot be verified, so the queue should park it.
- **Model:** `openai-codex/gpt-5.6-sol` through the ChatGPT login saved on this machine. The run removes model API keys from its environment, so it never uses a key from the shell.

### D-38 A task the agent reports as blocked is parked at once

- **Context:** on the first fixture run, issue #4 could not be done: its address cannot resolve, and the project's lint rule forbids network use in `src/`. The agent said so in `BLOCKED.md`, as the attempt prompt asks. That file was the only change, the gates passed on the unchanged code, and the task was verified and got a pull request. The session had also used all 80 of its turns first.
- **Decision:**
  - an attempt whose changes include a root `BLOCKED.md` is not verified;
  - it is parked straight away, because a second attempt would meet the same blocker;
  - its reason is the opening sentences of the note's first paragraph, joined across hard-wrapped lines;
  - the runner stops the session at the end of the turn in which `BLOCKED.md` appears;
  - the attempt prompt tells the agent both.
- **The fixture:** its README no longer says that one issue should be parked. The agent read that sentence and cited it.
- **Result:** the second fixture run (`20260914T205427Z-f43d`, 3m 32s, $0.67) verified issues 1–3 as pull requests 9–11. It parked issue 4 after one attempt of 50 seconds, with nothing pushed and no pull request. That run took the reason from the note's first line, and the agent had hard-wrapped the note, so the reason stopped mid-sentence. That is why the reason now joins the paragraph.
- **Amended 18 Oct 2026 (D-74):** an agent's first `BLOCKED.md` now gets the task's second attempt, with the note taken out of the branch and put in that attempt's brief. A second report, or a note the Decider wrote, still parks the task at once.

### D-39 Idle continuations count as stuck (corrects D-17)

- **Context:** a replay of the first fixture run's t0004 session, the task that could not be done:
  - it wrote `BLOCKED.md` at turn 5 of 80;
  - it made 19 tool calls in 80 turns, and 61 of its 80 assistant messages made no tool call at all, answering goal continuations;
  - it never repeated a call or an error, and its gates passed on the unchanged code.
  - Every call was a different ipython snippet, so "same tool, same arguments" rarely matches in practice.
  - None of D-17's signals would have fired.
- **Decision:** Step 3b adds "three turns in a row with no tool call while the goal is active" as a stuck signal, and relies on the plateau check more than on exact repeats. The t0004 sequence becomes test data that must be flagged by turn 25. The healthy t0005–t0008 sessions must not be flagged.

### D-40 Resume starts with the queue

- **Context:** queue attempts run in-process in `relay queue run`, not in daemon workers. A session also wrote its messages on a queue after each event, so a tool could start before its call was on disk: a crash then lost the call, and the model could run it again.
- **Decision:**
  - every session drains that queue before a tool runs, so the call is on disk first;
  - `relay queue run` resumes an interrupted attempt in its session, and gives each call with no result D-18's "outcome unknown" result instead of running it;
  - a checkpoint from the same attempt carries its turns, spend and time into the budgets; one from an earlier attempt is ignored;
  - the prompt says the run stopped, how many calls were closed, whether the worktree moved after the last turn, and that the Python kernel may have lost variables.
- **Not yet:**
  - `relay --continue` does not close calls, because it cannot know that no other process holds the session;
  - the daemon's goal relaunch does not either, because it resumes the goal after the runtime has loaded its messages.
  - Both keep the provider's existing "No result provided" fallback, which already stops a call running twice.
- **Amended 19 Sep 2026 (D-64, DASH-10):** a pause now (a run page's Pause, `relay queue pause --now`) is a way an attempt stops part-way, and the one that is always clean: the session stops at the end of a turn, after that turn's checkpoint, so no call is left without a result. The task goes back to the queue without using its attempt, a pause does not count toward D-41's crash cap, and the next run resumes the session as it resumes any other (D-56's amendment).

### D-41 Crash cap, heartbeat, and what the checkpoint leaves out

- **Crash cap:** an attempt survives two runs that died. When a third dies, the task is parked with "runs stopped during attempt N 3 times", and its report is committed. A clean stop (Ctrl+C or `kill`) does not count.
- **Heartbeat:** a run touches its lock every 30 seconds. A live process whose lock is untouched for 5 minutes is reported as not responding. Nothing is killed.
- **No commits during an attempt:** the worktree survives a crash, and the checkpoint's HEAD and change digest show whether it moved.
- **No kernel snapshot in the checkpoint:** the ipython tool restores its own snapshot when one exists.

### D-42 Each history record holds one run's usage

- **Context:** an attempt can now span several runs, and a run that died writes no record.
- **Decision:**
  - each record holds what its own run used;
  - a resumed attempt's record also takes what its checkpoint shows that no earlier record of that attempt holds;
  - report totals for turns and spend include interrupted runs.

### D-43 What sets off stuck handling, and what it does (corrects D-17)

- **Signals**, read per turn by `packages/supervisor/src/stuck.ts`:
  - three turns in a row without a tool call (D-39);
  - the same call three times in a row;
  - an A-B-A-B loop within the latest six calls;
  - the same error three times within eight turns, with paths and numbers stripped.
- **Checked against the fixture's nine real sessions:** the stuck one is flagged at turn 25. None of the eight healthy ones is flagged; each has a single turn without a tool call, at its end.
- **Dropped from D-17:** the plateau check, and "no diff for five turns while gates are failing". Autonomous mode already stops after three failed gate checks, and a check on an unchanged worktree counts without rerunning. The supervisor then retries once with the gate output, and parks. A plateau park would only cut that retry.
- **When a signal fires,** the session is stopped at the end of that turn. The task's own model is asked, in JSON, whether the task can still be finished. It is given the brief, the signal, the last three turns and the worktree's uncommitted changes.
  - Not viable: the attempt ends as `stuck`, and the task is parked at once with the model's reason.
  - Viable: the attempt goes on once in a fresh session in the same worktree, with its budgets carried and a handoff note as its first prompt. If that session is stuck too, the task is parked without asking again.
  - An answer that cannot be had or read counts as viable, so no task is parked because a call failed.
- **Resume:** the checkpoint records the fresh start, so a resumed attempt does not get a second one. The signals start counting again from the resume.
- **Tests with scripted replies** turn detection off, because replies without tool calls are idle turns.

### D-44 The run report before the router exists

- **Context:** `docs/plan.md` Feature 3 fills three parts of the report from the Decider: the summary, the major/minor classification, and consults. The Decider arrives in Step 4b. A queue run also has no single prompt and no single branch.
- **Decision:** the report keeps the Feature 3 sections and order, and fills them from the run's records.
  - **Title and header:** the first task's title (followed by "and N more" when the run worked several tasks), and the base branch.
  - **Summary:** sentences built from the records, until the Decider's final review replaces them.
  - **Major or minor, by file type:**
    - major: source files (behaviour may change), dependency manifests and lockfiles, migrations and schema files, CI workflows, the blueprint;
    - minor: tests, docs, and other text.
    - Each file carries its one-line reason.
  - **Decisions and steering:** stuck signals, the model's answers and fresh starts (D-43), and `BLOCKED.md` notes.
  - **Cost and models:**
    - spend by task and by the one model the run used;
    - the all-frontier comparison waits for tiers;
    - checks show as "local, not sandboxed" until Step 4c.
  - **Learning:** refine entries from the task sessions, labelled "expected" with their expected outcome. Sessions record no observed outcome, and the harness has no Learning page to link to.
  - **Times** are in UTC.
  - **Long tables:** over 50 rows, a table collapses to counts, and the full table goes in a file beside the report.
- **One source:** the run report covers every task in the run. A task's report on its branch and its pull request body come from the same renderer, over that task alone.
- **Amended 19 Sep 2026 (D-64, DASH-08):** a report's Needs you is a checklist in `relay panel`, and a person's tick is a record of its own, never a change to the report or the branch.
  - **The record.** `runs/<id>/notes.jsonl`, beside the run's log, one JSON line per note: `at`, `item` (the item's key), `done`, and an optional `text` of at most 2,000 characters. It is only appended to: unticking is a new note, and the latest note on an item says whether it is done. Only the panel writes it, through the engine's `appendRunNote`. No run, report, sync or remote command reads it, so it never leaves the machine (D-57), and retention deletes it with its run.
  - **The key.** A hash of the item's words, less a closing full stop (`needsItemKeys`). An item has one key whether `needsYou` gathers it again (the Overview) or it is read back from the written report (`splitNeedsYou`, the Report page), so one tick shows on both. The audit log keeps the key and `done`, never the words.
  - **Task reports.** The panel reads a task's report with git from its branch: only the branch the queue made for that task (`taskBranchName`), and only at the path it recorded in `.relay/reports/`, whatever else `queue.json` says. Its notes go to the run its header names, only when that run worked the task, and otherwise the report is shown but cannot be ticked.
  - **Kept from the spec, changed:** DASHBOARD §10 names an item by its position (`needs-you/{n}/done`). The key takes the position's place, so a report written again with an item added, as after a run that died on an error, never moves a tick onto another item.

### D-45 Per-test results come from JUnit files the blueprint names

- **Context:** gates keep only an exit code and the tail of their output, but the report lists every test.
- **Decision:**
  - The blueprint's `junit` maps a gate command to the JUnit file, or folder of files, that it writes, relative to the working directory.
  - After that gate runs in the clean checkout, the supervisor copies the XML into the run's `artifacts/`, named by SHA-256, and appends `check.tests` with the counts.
  - A command with no `junit` shows only whether it passed, with a pointer to add one.
- **Detection defaults**, each kept only when the file appears on its trial run:
  - **Node's test runner:** reporters are set through `NODE_OPTIONS`. Flags after the file pattern (`npm run test -- ...`) are ignored by the runner, while `NODE_OPTIONS` reaches it through npm (tried 15 Sep on Node 22).
  - **Vitest:** `--reporter=junit --outputFile.junit`.
  - **pytest:** `--junitxml`.
  - **Jest** (which needs `jest-junit`), **Go** and **Cargo** get none.
  - A JUnit variant that fails, or writes no file, is replaced by the plain command, which is tried in turn. A quirk in how a runner takes reporter flags never costs a project its test gate.
- **Amended 19 Sep 2026 (D-64, REPO-11):** a variant that fails with failing tests in the JUnit file it wrote has shown the tests failing, not a quirk. The plain command is still what is tried and kept, but when it fails too, its setup line keeps the variant's test counts and failing test names, so a repository whose tests fail at setup gets them as a first task rather than only an exit code.
- **Never committed:** the supervisor adds `/.relay/junit/` to the repository's `info/exclude`, which every worktree shares. The same gates also run inside a task's session, and their JUnit output there never lands in the task's commit.

## 2026-09-16

### D-46 Routing a task: tiers, the suitability table, and when it happens

- **Settings (`models`, D-20):**
  - `tiers.decider`, `tiers.strong` and `tiers.fast`: the `provider/id` of a model connected with `/login`.
  - `suitability`: a list of rows that replaces the default table.
  - `deciderShare`: the Decider's share of the run's spend cap, 0.15 by default.
  - They are read when a run or a plan starts: first the global settings, then the repository's `.relay/agent/settings.json`, key by key. Task sessions never read them.
- **The default table**, from `docs/plan.md`. The first matching row wins.
  1. `high-risk`: high risk goes to the strong tier, and the Decider reviews the task when it claims done (Step 4b, second PR).
  2. `tests`: test authoring goes to strong.
  3. `research`: work that changes no code goes to fast.
  4. `small-low-risk`: size S or M, low risk, one language and existing tests go to fast.
  5. `large-or-cross-file`: size L, a change across files, or medium risk goes to strong.
  - **Why small-low-risk comes first,** as in `docs/plan.md`: nearly every change touches several files (the code, `src/index.js`, a test). With the rows the other way round, the fixture run on 16 Sep sent both small tasks to strong, against the Decider's suggestion of fast.
  - When no row matches, the task takes the Decider's suggested tier (row `decider`), or strong when there is none (row `default`).
- **When:** once per task, just before its first attempt, inside the run.
  - The route is written into the task: tier, model, Decider model, row, the Decider's suggestion, and the policy version. The version is the first 12 hex digits of the SHA-256 of the policy.
  - The run logs `route.assigned`, and `attempt.started` carries the model. Retries, resumes and later runs keep the route.
  - **Why not when the task is added:** adding stays offline and free, and the Decider's call is logged and budgeted in the run that makes it.
- **The task's profile** is its size, risk and kind, and whether it spans files, uses one language and has tests.
  - A planned task has one from its plan (D-47).
  - A task added as text or from an issue gets one from the Decider, with done-criteria and a suggested tier. Its title and brief stay as written (D-28).
  - There is no call when every tier resolves to one model, or when the Decider budget is used up. The task then takes row `unprofiled`: strong.
- **Unset tiers** resolve to the default model (D-20). When all three resolve to one model, the run says once that routing is using one model.
- **Runnable models only:** a tier whose model the account's own catalog leaves out stops the run or plan at the start, and the message names the models the account can run. A ChatGPT account, for one, runs only some Codex models (on 16 Sep it no longer ran `gpt-5.6-sol`). A provider whose catalog lists nothing is not judged, because its catalog may have failed to load.
- **The worker model is fixed:**
  - the task's session is created with the route's model;
  - a session created with a fixed model refuses any other model for its subagents, at every depth;
  - no call ever changes the model mid-task.
- **Decider budget:** `deciderShare` times `--spend-cap`. Without a spend cap, the Decider has no limit. Decider spend counts toward the spend cap.
- **Done-criteria** are added to the task's goal objective (D-23).
- **Amended 20 Sep 2026 (D-64, PRO-04):** spend by role, and what the tiers are, on the panel's Models page, `GET /api/router` and relayevals.com/control/models (DASHBOARD §5 and §7 Router).
  - **The roles are the report's events.** Worker spend is `attempt.finished`; the Decider's is `route.assigned`, `consult.direction`, `review.final` and `plan.created`. Those are every event the report and the panel price (`eventCost`), each in exactly one role, so the roles add up to a run's spend to the cent and 30 days to the Overview's. A run logged only as a total (`run.cost`) is "not attributed", not guessed into a role. A real supervisor run's log, run summary and written report are checked against the split in `router-page.test.ts`.
  - **The Decider's spend was already in events; its tokens were not** (DASH-07 left them out). `DeciderAnswer` now sums the same responses' tokens by bucket, and `route.assigned`, `consult.direction`, `review.final` and the plan record carry `tokens` beside `costUsd`. Spend is still never worked out from them.
  - **The frontier comparison.** Each call's tokens, bucket by bucket, priced at the list prices of the first model on the Decider's best-first list (D-60) that the catalogue this build ships prices: Fable 5.1 today. It is Relay's own ranking of the most capable model and the one it puts on the hardest role, and it is fixed and dated (`MODEL_PRICES_AS_OF`), so the number means the same on every machine and does not move with a person's tiers. It is labelled a comparison at list prices, never a saving: a frontier model would have taken other turns, and another provider counts tokens its own way. Calls that recorded no tokens are counted in their role and left out of the comparison, with how much it covers said beside it. Rejected: the run's own Decider model as the reference (it moves per machine and per refusal), and estimating old calls' tokens from their spend.
  - **The tiers.** Each tier as a run would resolve it now (`loadRouting` with the cached plan's router flag): its model, whether the settings set it, the team chose it from its list, or it is the default model (always so on Free, D-63), and its list best first (a set tier's list is its one model).
  - **Not done.** The run report keeps its line that there is no all-frontier comparison yet; the comparison is on the pages only. Changing tiers from relayevals.com (`PUT /api/router`) still needs a command and a migration.

### D-47 Planning a prompt

- **Command:** `relay queue plan "<prompt>"`, or `--file <path>`, asks the Decider for a task graph and adds the tasks. With `--dry-run` it prints the plan and adds nothing.
- **What the Decider is given:**
  - the prompt;
  - the blueprint, when there is one;
  - the repository's AGENTS.md or CLAUDE.md;
  - its first 400 tracked files.
- **It answers with JSON**, which is checked before anything is added.
  - **Size:** 1 to 12 tasks.
  - **Fields per task:** a key, a title, a brief, 1 to 8 done-criteria, a size, a risk, a kind, the three flags and a suggested tier. More than 8 criteria are folded into the eighth, not refused (D-73).
  - **Dependencies:** at most one per task, on an earlier task, because a task starts from one upstream branch (D-12).
  - **Research tasks** name the Markdown file their note goes in, because a task that changes nothing is not verified (D-34).
  - **Failed checks:** an answer that fails is sent back once with its problems. If it fails again, nothing is added and the command says why.
- **The printed plan** shows each task's tier and model as the table would choose them. Routing itself still happens in the run (D-46), under the policy in force then.
- **The plan is kept** at `plans/<plan-id>.json` beside the queue: the prompt, the Decider, what the call cost and the task ids. Each task records its plan id.
  - The run report reads it. When every task in a run comes from one plan, the report's title is the prompt's first line.
  - Decisions and steering, and Cost and models, both show the planning call.
- **Options:** `--after`, `--priority` and `--turns` work as they do for `add`. `--after` applies to the plan's tasks that depend on nothing.
- **Amended 15 Oct 2026 (long requests):** a benchmark pilot's 14,000-character request in six numbered parts, each with exact behaviours, formats and messages, was planned as one task, or as one task for part 5 alone, and the workers saw only the Decider's briefs, 600 to 700 tokens in all.
  - **Each attempt sees the request.** The first prompt of a planned task's attempt, and a handoff's, show the plan's prompt whole in a `<request>` block before the task, saying to do only this task's part and to follow the request exactly where it states behaviour, wording, formats or examples. It is read from the plan record when the attempt starts, so the record stays the one copy; a missing or unreadable record leaves it out. Resumed prompts do not repeat it, and the goal stays the brief and done-criteria.
  - **Every numbered part is planned.** When the request has top-level numbered parts (`1.`, `2)` or a numbered heading at the start of a line, numbered on from 1, outside code blocks, a list nested under a part not counting), the request says how many, each task names the parts it covers (`parts`), and a plan that leaves a part in no task fails its check, naming the parts, so the second round can add them. The prompt no longer says one task is often right: it splits along the request's parts where each can be verified alone, and combines or chains parts that change the same files.
  - **Reviews see the whole request,** up to 200,000 characters, where they cut it at 12,000.

### D-48 Consults: when a task's session asks the Decider, and what it does with the answer

- **When:** at exactly the five points `docs/plan.md` names.
  1. **Design choice:** the worker calls the `ask_decider` tool with its question, at most three times per attempt.
  2. **Stuck:** a stuck signal fires (D-43). The Decider answers the question the task's own model used to answer.
  3. **Check failing twice:** the session's own gate check fails for the second time on the same command.
  4. **Diff size:** the task's changes pass twice the lines its size allows (S 150, M 500, L 1500). Once per attempt.
  5. **Claimed done:** the session ends and its last gate check did not fail.
- **The packet is fixed and small:**
  - the brief and its done-criteria;
  - the last three turns;
  - `git diff --stat` against the task's base, with untracked files;
  - the failing check, when there is one;
  - the question, the signal or the size.
- **The answer** is JSON, `{"direction", "instructions"}`, checked, with one retry.
  - **continue:** the session carries on. Any instructions are sent to it as a steering message.
  - **change_approach:** mid-run, the instructions are steered in. At done, the session is prompted again with them, at most twice per attempt. At stuck, the fresh session starts from them.
  - **split or escalate:** the runner writes `BLOCKED.md` with the Decider's words and stops the session, so the task is parked with them (D-38). At stuck, the attempt ends stuck with them.
- **Events:**
  - `consult.request`: the reason, the turn and what set it off, or `skipped: "budget"`;
  - `consult.direction`: the direction, the instructions, the Decider and the cost, or a note when the answer could not be used.
- **Budget:** the run's Decider budget (D-46). Consult spend counts toward the spend cap, not toward the attempt's spend. Once the budget is used up, consults are logged as skipped and not asked:
  - the stuck question goes to the task's own model, as in D-43;
  - a design question gets the answer "decide yourself";
  - a claim of done goes straight to verification;
  - the report lists the skipped consults under Needs you.
- **Off** when every tier is one model (D-20), as routing is.
- **Delivery:**
  - Mid-run directions are steering messages. A consult never changes the model (D-46).
  - A direction that arrives after the session has ended is dropped; the claim-of-done consult sees the final state.
  - When the runner stops a session, it clears queued messages first, so a queued direction cannot hold the session open.

### D-49 The Decider's reviews

- **Task review:** once a task is verified, and before its report is committed, the Decider reads:
  - the request: the plan's prompt, or the task's brief;
  - the changed files;
  - the diff, up to 60,000 characters.

  It answers with a summary, a major or minor call on every changed file with a one-line reason, and what needs a person. This is logged as `review.final` with `scope: "task"`. The task's report, and so its pull request body, takes its summary, Needs you and Changes from it.
- **Run review:** once a run ends, unless it was stopped, the Decider reads:
  - the requests;
  - each worked task's state and changes;
  - the diffs, up to 120,000 characters in all.

  It answers with a summary, and with what needs a person beyond the task reviews. This is logged as `review.final` with `scope: "run"`, and the run report uses it.
- **Fallback:** when the Decider is not asked (one model, or the budget is used up), or its answer fails its check twice, the report is built from the records as in D-44. A budget skip shows under Needs you.
- **High-risk tasks** (`reviewAtDone`, D-46): when no claim-of-done consult happened, Needs you says to review the task closely.
- **Why two reviews:** the pull request body is the task's report, written at verification, so the task's review has to exist by then. The run's summary covers every task, so it waits for the run to end.

### D-50 Sandbox checks: the broker creates, the harness drives (Step 4c spike)

- **Spike (16 Sep, E2B API, envd 0.6.10, the shell's key under D-19):**
  - `POST /sandboxes` with `secure: true` returned a sandbox and its own access token in about 1 s.
  - With that token alone, the harness uploaded a file, streamed a command (stdout, stderr and exit code 3) and downloaded the file. A wrong token got 401.
  - A snapshot took 0.6 s, and a new sandbox started from it in 0.7 s with the file in place.
  - E2B's `base` image has Node 20, git 2.39 and x86_64.
  - Snapshot ids end in a tag (`…:default`). Deleting one takes the bare id.
  - **Chromium needs overcommit there.** The base sandbox has about 480 MB and no swap, and uses the kernel's heuristic overcommit (`vm.overcommit_memory=0`). Under it, V8 cannot reserve its code range, so every Playwright page crashed with "Target crashed". With `sudo sysctl -w vm.overcommit_memory=1` the same suite passed. The runner therefore sets this first in every sandbox, and a sandbox that refuses is still used.
- **Decision: the control plane is in the broker.** It lives in `relay_reliable/apps/web`, holds Relay's key and calls E2B's REST API with plain `fetch`, with no SDK in the Worker. It does four things:
  - creates secured sandboxes;
  - snapshots them;
  - sets their timeout;
  - kills them.
- **The data plane is in the harness.** With the sandbox's own token, it uploads over envd's `/files`, runs commands over envd's streaming `process.Process/Start`, and downloads results. The harness implements this small client itself, with no SDK dependency. Relay's key never leaves the broker, and a token opens one sandbox for that sandbox's lifetime.
- **A template is a snapshot**, cached per account, repository and lockfile hash.
  - **The key** is the SHA-256 of the lockfiles at the commit, the runtime, `initialize` and the working directory.
  - **The first use builds it** in a sandbox from E2B's `base` image. The harness uploads the commit's tracked files and runs `initialize`. When the repository uses Playwright, it also installs Chromium. The broker then snapshots the sandbox.
  - **No host of our own is needed**, so B-01 is closed without Cloudflare Containers, which need the paid Workers plan.
- **Each check:**
  1. The broker creates a fresh sandbox from the snapshot.
  2. The harness uploads `git diff --binary <snapshot commit> <head>` and applies it. When the snapshot commit is not in the local repository, it uploads the whole tree instead.
  3. The harness runs `maintenance` and the gates, and downloads the JUnit files and browser results.
  4. The broker kills the sandbox and books its minutes.
- **Quotas** (the brief's numbers, which replace plan.md's 20 and 300):
  - 60 minutes per task, and 600 per day per account;
  - a hard timeout of 30 minutes per check sandbox and 45 per build;
  - a sandbox's E2B timeout is the smallest of what remains;
  - builds count toward the day.
- **Booking minutes:**
  - At finish, the broker books from its own clock.
  - The signed `sandbox.lifecycle.killed` webhook then corrects that to E2B's `execution_time`. The signature is `base64(sha256(secret + raw body))` without padding, in `e2b-signature`, deduplicated by event id.
  - A sandbox that is never finished counts until its timeout.
  - Minutes are whole, rounded up per sandbox.
  - **On `/account`:** the harness adds a check's minutes to the usage row of the task session that made the commit, and sends that row again. The server keeps the larger `sandbox_minutes`, so the two reports can arrive in either order, and a check never counts as a session of its own.
- **Fallback:** a check runs locally, as "local, not sandboxed" with the reason, when:
  - the broker is not configured or cannot be reached;
  - the quota is used up (which also shows under Needs you);
  - the template cannot be built;
  - the sandbox fails;
  - the blueprint names secrets. Secret values are never sent to a sandbox;
  - the run gives its commands extra environment. No environment variable is sent to a sandbox.

  Without a Relay sign-in, or with the setting `sandboxChecks: false`, checks run locally from the start and nothing is logged as a fallback.
- **Data:** a sandbox check sends the commit's tracked files and its diff to E2B, in Relay's account. This reverses relay_reliable's `docs/E2B_EXECUTION.md`, which kept customer code out of E2B. The Step 4c brief asks for it, and that document is updated with the broker. Coding stays on the customer's machine.
- **Amended 19 Sep 2026 (D-64, REPO-10):** an unattended run builds the template early, and a local dependency cache shares the template's lockfiles (LOGIN_BUILD §5.5, LOGIN_PLAN §3 P3 and §8).
  - **The build starts with the run.** An unattended run (`--unattended`, or the panel and `/control` on a paid plan) starts the template build as it begins, from the base branch's commit, and does not wait for it. It is the build the first check did, begun earlier, and started once per run. Until it is ready each check runs on this machine, with "the repository's sandbox image is still being built in the background" as its reason, and the check does not ask the broker. A build that fails leaves checks on the path they always had. A run that ends first waits for the build, so the snapshot is not lost. A foreground run still builds at its first check. The terminal that starts the first unattended run says "Building this repository's sandbox image in the background; checks run on this machine until it is ready."
  - **The dependency cache.** Task worktrees take a kept install from `~/.relay/agent/cache/<key>` instead of running `initialize`. The key hashes the same lockfiles as the template (the list moved to the engine and keys both), with the manifests and package-manager settings beside them, `initialize`, the runtime and the version found here, the platform and the repository. It is not the template's key, since a template is per account and repository on E2B's image while an entry is this machine's.
  - **Only where skipping `initialize` loses nothing.** Every `initialize` command must be a plain install. An entry is kept only from a worktree still at the base commit, never a task's branch, and only when the install changed no tracked file and wrote nothing outside the dependency folders. Verification's clean checkout never uses it (D-33).
  - **Not shared between repositories.** An install runs the repository's own scripts, so an entry serves only the repository it came from, however alike two lockfiles are.
  - **Copied where a link would break the tool.** `node_modules` and `.venv` are copied, as copy-on-write clones where the disk can make them, so a task writing into its copy cannot corrupt the next task's. `vendor/bundle` is linked to an entry made read only, and copied when git would not ignore the link. The cache is capped at 10 GB (a setting), least recently used first, and an entry a worktree still links to is kept.
  - **A missing runtime is found before setup.** The blueprint's runtime is compared with what this machine runs in the repository before a run prepares anything. At a terminal the run offers the install through the version manager it finds, showing the exact command, and runs it only on a yes. With nobody to ask, it pauses the queue (D-54) with the command in the reason, rather than one task: every task in the repository needs the same runtime. An install command is built only from a plain version, and it runs as an argument list, never a shell line built from the repository's files.

### D-51 Browser results

- Browser tests under Relay's profile write traces, screenshots and videos to `.relay/browser/results/`, and JUnit to `.relay/junit/browser.xml`. `.relay/browser/` is kept out of every commit, as `.relay/junit/` is (D-45).
- Checks run the gates one at a time. After each gate, the results that are new since the gates before it are handed back as that gate's. JUnit files come first, then the rest, up to 200 MB per check and 50 MB per file.
- The supervisor keeps the results by SHA-256 in the run's `artifacts/` and logs `check.artifact`. The report lists them under Tests, and a failed test's row names the trace, screenshot, video and console log its gate left.
- **The profile** (`relay test browser init`) is a Playwright config plus a fixtures module that tests import `test` and `expect` from, so it needs no plugin:
  - Playwright 1.63.0 is pinned exactly in package.json. Templates install the Chromium of whatever version the lockfile holds.
  - The context is 1280 by 720, `en-US`, UTC, light, with reduced motion, and a style that finishes animations and transitions at once.
  - The clock is installed an hour before 2026-01-15 12:00 UTC and paused there, so `Date` is fixed and timers fire only when a test moves the clock.
  - `Math.random` and `crypto.getRandomValues` come from a seeded mulberry32.
  - Requests to hosts other than localhost and the base URL are served from a HAR per test, recorded with `RELAY_BROWSER_RECORD=1`, and aborted without one.
  - Retries 0, one worker, `forbidOnly`. A failed test writes `console.log` beside its trace; an attachment would copy it.
  - It is added only to a project with no Playwright config of its own, and it refuses a `test:browser` script it did not write. The blueprint edit keeps the file's comments, and is skipped when the blueprint runs its commands in another folder.
- **`relay test browser verify --runs 5`** runs the project's own `playwright test` with `CI=1` and compares each test's JUnit result across runs. A test with more than one result, or missing from a run, is flaky, and the command exits 1. A test that fails every time is reported, but it is not a disagreement.
- **Detection** proposes `<manager> run test:browser` after the other tests when package.json has that script and a Playwright config exists. As a command that writes its own JUnit, it is tried once. A failure leaves it out with the reason.
- **Checked** on 16 Sep with Playwright 1.63.0 and its cached Chromium: the example spec passed five runs in a row through `verify`, a hand-written HAR answered a third-party fetch, and a failing test left a trace, screenshot, video and console log.

### D-52 The Step 4 release comparison, run on a stand-in

- **Why a stand-in:** the customer's overnight prompt, Friday run and hand-tested browser flows (B-02) are not on this machine. The founder's Friday sessions are infrastructure work, not a customer run. So the comparison ran on a request written to the same shape, and the gate stays open until it runs on the real one.
- **The stand-in:**
  - **Repository:** a small notes app with a seeded bug, tests, lint, build, and Relay's browser profile.
  - **Request:** six parts in one prompt: delete, search, relative times, title validation, the header count bug, and API docs. It also asks that every change has unit tests and that browser tests import Relay's profile.
  - **Hidden judge:** it merges each arm's verified branches onto main, runs the gates, and checks each part through the API and plain Playwright. It scores 0 of 6 on the base and 6 of 6 on a reference solution. A separate check tests the request's "how" rules (a pure formatter in `src/` with its own tests, and specs that import the profile). That check is not scored; each miss should appear under Needs you.
- **Arms:**
  - **Baseline:** the Friday shape. One model does everything, the whole request is one task, checks run on this machine, and there is no Decider.
  - **Routed:** everything on. The Decider plans, routes, consults and reviews; workers run on the strong and fast tiers; checks run in Relay's E2B sandboxes.
- **Pair 1 (16 Sep; tiers in the wrong price order):** the Decider was gpt-5.6-terra ($2.50 in, $15 out per million tokens) and the strong tier was gpt-5.5 ($5 and $30).

  | | Baseline (terra) | Routed |
  | --- | --- | --- |
  | Resolved, hidden judge | 6 of 6 | 6 of 6 |
  | "How" rules | all kept | formatter only re-exported from `src/` |
  | Tasks | 1, verified at the first attempt | 3 in a chain, each verified at the first attempt |
  | Tests in the final suite | 22 | 24 (58 counting each check) |
  | Where checks ran | this machine | 3 sandboxes, 4 minutes, no fallback |
  | Spend at standard rates | $0.66 | $1.69: $1.57 workers, $0.11 Decider |
  | Decider share | none | 6.7% |
  | Needs you | merge the branch | 3 merges and 4 review items, one of them the `src/` miss |

  - **Browser tests:** in both merged results they agree across five runs of `relay test browser verify` (8 tests and 9 tests).
  - **Recorded spend** was $1.31 and $4.05. The workers ran at priority processing (see the service-tier bullet below), which costs 2× for terra and 2.5× for gpt-5.5. The standard figures above re-price the same recorded tokens.
- **Pair 1, re-priced in the right order:** these are estimates on the same tokens, not measurements. All on gpt-5.5, the baseline would cost $1.31. The routed arm, with terra workers and a gpt-5.5 Decider, would cost $1.01: 23% less, with the Decider at 22% of spend.
- **Pair 2** was meant to rerun this with the Codex tiers in price order. It could not run: from 15:53 UTC the Codex login's free ChatGPT plan refused every call with `usage_limit_reached`, until 16 Oct 10:12 UTC.
- **Pair 3 (16 Sep; tiers in price order):** this pair used the machine's Anthropic sign-in (OAuth) instead.
  - **Baseline:** Opus 5 ($5 in, $25 out) for everything.
  - **Routed:** Opus 5 as the Decider, Sonnet 5 ($2 and $10, now its standard price) as the strong tier, and Haiku 4.5 as the fast tier.
  - **Fable 5.1:** it was the first choice for the frontier model, but the sign-in path refuses it. The provider identifies itself to the API as Claude Code 2.1.75, and Fable 5.1 needs 2.1.251 or newer. That identity string was left as it is.

  | | Baseline (Opus 5) | Routed, first run | Routed, with the review fix |
  | --- | --- | --- | --- |
  | Resolved, hidden judge | 6 of 6 | 6 of 6 | 6 of 6 |
  | "How" rules | all kept | all kept | all kept |
  | Tasks | 1, first attempt | 2 in a chain, each at the first attempt | 2 in a chain, each at the first attempt |
  | Worker turns | 21 | 75 | 64 |
  | Tests in the final suite | 39 | 33 | 36 |
  | Where checks ran | this machine | 2 sandboxes, 1 minute each | 2 sandboxes, 1 minute each |
  | Spend | $1.20 | $2.05 | $1.25 |
  | Frontier (Opus 5) spend | $1.20, 100% | $0.34, 16.7% | $0.31, 24.6% |
  | Browser tests, 5 runs of `verify` | 11 agree | 11 agree | 13 agree |

  - **Spend:** routing cut frontier spend by about 72%. Total spend was 4% to 71% higher, because Sonnet takes about three times Opus's turns on this request.
  - **Frontier share:** on a request this small, the Decider's fixed costs (plan, consults, two task reviews and a run review) come to about $0.31. That is why the share lands near 25%. On a larger overnight request, worker spend grows and that share falls.
- **Needs you:**
  - **Both arms were complete:** nothing the hidden judge or the rules check found was missing.
  - **Noise in the first routed run:**
    - one task's review asked about work its sibling task covered;
    - the run review restated four task items.
  - **Checked by hand:** a route the review flagged, `/src/*` serving the whole `src/` folder, is not open to path traversal. URL parsing collapses `..` segments and leaves encoded slashes encoded, and every probe answered 404.
- **Gate status on the stand-in:** every criterion is measured and met.
  - resolved rate unchanged, 6 of 6;
  - frontier share under 25% in both routed runs;
  - browser tests deterministic across five runs in all three results;
  - Needs you complete.
- **Still open (B-02):** the same comparison on the customer's own prompt, against their Friday run.
  - That run happened on the customer's machine.
  - This version did not report sessions, and nothing from 11 Sep is in `agent_sessions`.
  - The prompt, files and pull requests can only come from the customer.
- **What the comparison found, all fixed with tests in the release-gate PR:**
  - **Retries on a usage limit.** An unattended session kept retrying a usage limit for its whole two-hour budget, twice per task. An overnight queue would have spent the night on retries.
    - Codex errors now carry the provider's code, so a usage limit is a `quota` failure with the time it lifts.
    - An unattended session waits only when that time is inside its retry budget, and then until that time. Otherwise it stops at once. An attended session never retries one.
    - The queue puts the task back without spending its attempt, stops with `provider_limit`, and exits 3. The report's Needs you says when to run again.
  - **Priority tier.** Queue workers inherited the interactive `defaultServiceTier: priority` (`/fast`). Nobody waits on a queue session, so workers now run at the standard tier, and the run says so when the default is priority.
  - **Price order.** `queue plan` and `queue run` warn when a tier costs more per token than the tier above it.
  - **JUnit note.** The report no longer tells lint and build commands to add JUnit output. The blueprint's `test` gates are marked, and only they get the note.
  - **Line width.** The browser profile's generated files keep lines within 100 columns, since the stand-in's own lint rejected them.
  - **Review context.**
    - A task's review now sees the other tasks planned from the same request, and treats what they cover as theirs.
    - The run review now sees every task review's Needs you, at the end of its request, and must not repeat or reword those items.
    - Replayed twice on the routed run's real inputs, the run review listed only new items: merge order, an untested build path, and search logic without unit tests.

## 2026-09-17

### D-53 The admin panel is local first, and every control ships in the engine before its button

The brief "Relay admin panel" (14 Sep) becomes a build plan in `docs/admin-panel.md`.

- **Where.**
  - `relay panel` is its own process: an HTTP server on 127.0.0.1, with a token in the URL, reading this machine's queue folders and session files and talking to the daemon over its socket.
  - It is not `relayevals.com/admin`, which stays Relay's staff admin.
  - A hosted view comes later, in the team console, and shows only what the server already holds: machines, spend, sandbox minutes and CI checks.
  - Run detail stays on the machine that ran it.
- **Why local.**
  - The engine writes everything a panel needs on this machine (about twenty event types in `events.jsonl`, plus sessions and reports). The server holds no task titles, prompts, paths or logs, and should not start holding them for a dashboard.
  - The daemon cannot see queue runs, so it cannot serve the panel.
  - The last local dashboard (removed in 0.6.60) held the drive process open, so this one is a separate process that no run depends on.
- **Controls follow the engine** (the plan6 rule).
  - P0 adds, with tests, before any button:
    - queue pause, resume, stop, cancel, retry, split, move and priority;
    - a `control.jsonl` channel that a live run reads at turn ends and heartbeats, and acknowledges with `control.applied`;
    - `relay stop --all`, which also reaches queue runs;
    - a local audit log.
- **Where the brief is changed.**
  - Routing stays (D-46), and the Models page shows it.
  - "Judged-complete" means `verified`.
  - The key brake signs a provider out on this machine; it cannot revoke a key at the provider.
  - Pause, rewind, ceilings, autonomy levels, a shell deny-list and learning provenance are engine work, each in a named phase.
  - Merge on green is its own step after P8.
- **Indicators.**
  - Cost per resolved task can ship first.
  - Unattended share and revert rate need a GitHub read of merged PRs.
  - Task horizon and continual learning show "not yet measurable" until their calibration and their arms exist.
- **No database and no frontend framework at first.** Views are rebuilt from the logs at start and follow new lines. The UI is plain TypeScript bundled with the existing esbuild step, in Relay's tokens, with light and dark themes.
- **Amended 19 Sep 2026 (D-64, DASH-03):** performance is met by tailing the logs incrementally, as D-64 decided, and there is still no database.
  - **Reading.** `relay panel` reads every run log once at start. After that each `events.jsonl` is read from the byte where the last read stopped, and only the appended lines are parsed (`panel/run-log.ts`). A last line without its newline waits for it. A log that shrank, has another inode or birth time, or was rewritten in place (the same size with a new modification time, or different first bytes) is read again from the start.
  - **Summaries.** A run's summary is folded from the same new records and kept until its log gains one, so listing every run costs a stat per log. The fold adds in file order, so it equals a summary of the whole log to the last bit, and the panel still matches the report to the cent (D-54).
  - **Measured against DASHBOARD §11** on 19 Sep 2026, on this machine, with 5,001 runs and one run of 15,000 events:
    - listing every run: about 100 ms once read, against a 300 ms target (460 ms before this change); 580 ms for the first read, which now happens at start;
    - a 15,000-event run detail: 17 ms cold and 6 ms warm on the server, and 20 ms to the browser;
    - a record reaching an open page: under 2 s, which a test holds to;
    - that run's page, first paint: about 40 ms to the timeline, against a 1 s target. Drawing all 15,000 lines took about 3.6 s, and redrawing them on every pushed record froze a long live run's page, so the timeline draws its latest 200 lines and **Show 200 earlier lines** adds more (DASHBOARD §11's paging, without an index: the cost was drawing, not reading).
- **Amended 19 Sep 2026 (D-64, DASH-04):** DASHBOARD §11's targets are now held by tests, on logs the tests generate in the engine's record shapes, and every target is met with no index. D-64's condition for an index, a failed measurement, has not come up.
  - **Tests** (`test/panel-perf.test.ts`). Each timing is the median of several tries against a real panel server on loopback, with the §11 number as the limit and no allowance for a slower runner. Each is at least four times inside its limit on a laptop.
    - The Runs table route with 5,001 runs: about 70 ms warm, against 300 ms. The first read, which the panel does at start, is measured and not held to the limit.
    - A 15,000-record run page's first data: about 30 ms for a log not read yet, 10 ms for one already read, against 1 s.
    - That page's first paint: about 150 ms, against 1 s. The repository has no headless browser, so the test runs the panel's own served script in Node over a minimal stand-in document. Requests, parsing and element building are real; the browser's layout and paint are not, and those are bounded by the 200-line page. Chrome over the same data drew it in about 175 ms.
  - **Listing, made faster to leave that margin.** A listing now stats 16 logs at a time instead of one after another. It looks for pruned runs only when a log the panel has read, from a listing or a run page, is gone: that search passed over every log the panel held, once per queue. Measured by this test over loopback, listing 5,001 runs went from about 165 ms to 70 ms, and the first read from about 640 ms to 300 ms. DASH-03's 100 ms above was measured in process.
  - **Summaries against §14's fixtures.** A run's summary now carries its turns and how many attempts each budget stopped (`turns`, `bound`). Both come from `attempt.progress` and `attempt.finished`, as the report reads them, and are folded a record at a time. They match hand-counted values for every fixture, followed a record at a time or read whole. The fixtures are a 30-turn run, a 2,000-turn run with a fresh session, a five-task queue run with one task parked, three subagents in one turn, a run stopped mid-attempt, and a run stopped by each budget.
  - **What the run log cannot show.** Compactions and subagents happen inside an attempt's session. The run log has no record of either, only the turns and spend around them, so the fixtures place them there. A timeline of those needs the attempt-to-session link. Token buckets are not in the log either (D-64's "Spend"), so §14's "spend by bucket" is not tested yet.
- **Amended 19 Sep 2026 (D-64, DASH-05):** the run timeline is paged by the server and windowed in the page (DASHBOARD §9, §10, §11), and §14's rendering and accessibility checks are tests. Still no database: the pages are cut from the records the panel already holds.
  - **Paged.** `GET /api/queues/<owner>/<name>/runs/<id>/events` answers at most 200 records, each with its index in the log: the newest below `before` (the end, by default) or the oldest above `after`, with `type`, `task` and `q` keeping what the timeline's filters keep, and `turn` saying where a turn is. Each answer counts the matching records on either side and every type in the log, and carries the log's generation, which the run's stream now carries too, so a page notices a log read again from the start. It never reads the file again (a test rewrites a log's bytes under the same size and times, and the answer does not change). `…/tasks` sums each task's use of the run, which the Tasks tab summed in the page from the whole log. Both need the panel's sign-in, like every route.
  - **Windowed.** The page opens on the newest 200 records and loads 200 more when the reader nears the top, or presses **Show 200 earlier events**, keeping their place. It draws the lines in view and 25 either side, with spacers at measured or estimated heights for the rest; a line that stays in view stays the same element, so focus in it survives. Consecutive turns of one attempt fold into one line across page edges, and no longer across attempts.
  - **Filters ask the server.** The type chips, the task, the search and Go to turn page on the server by the rule the page applies to what the stream pushes (`panel/timeline.ts`, which both import). So a search still looks through the whole run, as it did when the page held every record; the server searches the words the page draws. Go to turn goes to the latest attempt that reached the turn, since on a long run that is the one being watched, and loads the pages between.
  - **Renderers tested.** Every type the engine writes is found in the code that writes run logs and in the report's `describeEvent`, and each has a line and details in words, whole, bare or malformed, without "undefined". A new type fails the test until it has words. `decider.replaced` had none; it has now.
  - **Accessibility tested.** The run page is driven by keyboard in DASH-04's headless harness: every action is a native control or takes focus, the tabs move with the arrow keys, and chips, Show earlier, Go to turn, the tabs and Copy id work with Enter or Space. Contrast is computed from the stylesheet's tokens in both themes. It found `--ink-faint` at 3.1 to 3.5:1 in the light theme and 4.1 to 4.6:1 in the dark one, under AA's 4.5:1 for text, so it is now `#6b6b65` and `#8a8a84`; the focus ring was invisible on a terminal block (ink on ink) and now uses the block's own ink; sparkline bars and an experiment's interval now reach 3:1. Control borders (`--rule-strong`, 1.5:1) are left as they are: a control is known by its label, and a 3:1 border would restyle every control, which is a design decision still open.
  - **Measured** by the same tests on 19 Sep 2026: a 15,000-record run page's first data, the newest page and then the summary, about 20 ms for a log not read yet and 3 ms for one already read (the whole log took about 30 ms and 10 ms); its first paint about 120 ms (150 ms before). The page no longer receives 2.4 MB of records to show 200 lines.
- **Amended 19 Sep 2026 (D-64, DASH-09):** the Runs page lists task sessions and the person's own sessions, and a run shows the diff per commit (DASHBOARD §4 Runs, §10).
  - **Task sessions come from the attempt records.** The engine still records no link from an attempt to its session file (section 3.2's "attempt to session"), and a task's `sessionFile` holds only its latest. So a row per attempt is folded from `attempt.started`, `attempt.progress` and `attempt.finished`, and kept until its log gains a record, as the run's summary is. Its turns, spend and budget that bound are the ones the report counts (D-54). A row opens its run's timeline on its task, not the session.
  - **Interactive sessions are read from their files, not through the daemon.** admin-panel.md's API had `/api/sessions` "through the daemon client", but a daemon holds only the sessions it has open, and the panel must not need one running. The panel lists the plain `*.jsonl` files in the agent folder's `sessions/`, never a link, and reads only the page shown through the session picker's own reader. It asks the daemons only which sessions they hold. A session is read a page at a time from a byte cursor, with no index. The panel opens the files for reading only and has no route that writes one. A model's thinking is left out, as everywhere in the panel.
  - **A diff belongs to its run.** `diff?commit=` takes only hex of a commit's length. It answers only for a commit that one of the run's task branches reaches, as the run's own `attempt.started` records name them. The patch is cut at 256 KB, and git is stopped there rather than read to the end.
  - Sessions and diffs stay on the machine (D-57).
- **Amended 19 Sep 2026 (D-64, DASH-11):** an attempt links to its session, and the panel shows an attempt's session as a timeline (DASHBOARD §4 Runs, §7, §8 Timeline, §12.2). This closes DASH-09's gap: a task session row now opens its session.
  - **The link.** A first attempt's session does not exist when `attempt.started` is written: the runner makes it once the worktree is ready. So `attempt.started` carries `sessionFile` only when the attempt goes on with the task's session (a retry, or an attempt a stopped run cut short), and a new record, `attempt.session {sessionFile}`, names each session file the runner starts for the attempt, including the fresh one after a stuck session. Both are optional: a log without them reads everywhere as before, and for one the panel opens the task's latest session (`task.sessionFile`) and says it may hold the task's other attempts. `attempt.session` is written to the run's log only, and the report's timeline leaves it out.
  - **Local paths stay local (D-57).** The fleet snapshot never reads either field (a test puts both in a log and checks the snapshot), the report never names them, and the panel's page gets only each file's name: it asks for an attempt's file by its place in the list, never by a path.
  - **Containment.** A path is opened only when the run's own log names it for that attempt (or, for an older log, the task names it), it is absolute with no `..`, it is a plain `.jsonl` file and not a link, and its real path is inside that queue's `sessions` folder or relay's sessions folder. The file is then opened without following a link, and the handle must be the file checked. Another queue's session, a folder linked out of the sessions folder, and a relative path are refused.
  - **Reading.** Through DASH-09's reader, one record at a time by byte cursor, from where the last read stopped: a session that grew is read only for what it gained, and one truncated, replaced or rewritten is read again under a new generation, so a page starts over. The panel holds the lines of the eight sessions opened last. Each entry becomes lines in the spec's words: context built, model call (model, tokens by bucket and cost when the entry has them), action (tool and a short summary of its arguments), observation (cut to 2,000 characters with its size), commit, check (the queue's gates and tests, which the supervisor writes into the session as `relay.queue` entries), compaction, checkpoint (a mark, a return to an earlier point, a pause) and subagent (`rlm(...)` spawns, children's model calls, messages between agents). Anything else gets a line of its own, and thinking is never read. Show more reads one record again, up to 256 KB of its text, and refuses a record over 16 MB.
  - **The same timeline.** The lines are paged by the run timeline's own `eventsPage` and drawn by its store and windowed view, so a session has the same chips, search, Go to turn and 200-line pages. A turn is the attempt's Nth model call, counted from where the queue's `attempt.started` entry sits in the session; a resumed attempt counts on. A working attempt's page asks every two seconds, and when the disk changes, for the lines after the ones it holds.
  - **Not built.** The turn checkpoint beside the session (`<session>.checkpoint.json`, only the latest) is not drawn as a line, subagents' own session files are not opened from their parent's, and interactive sessions (`#/sessions/<id>`) keep DASH-09's page.
- **Amended 19 Sep 2026 (D-64, DASH-12):** a check's files open by their digest where their line is, and an attempt's Session view shows its subagent tree, each subagent opening its own session in the same view (DASHBOARD §4 Runs, §8, §10 `GET /api/runs/{id}/artifacts/{digest}`, §12.2 ArtifactViewer and SubagentTree). This closes DASH-11's "subagents' own session files are not opened". Still no database and no framework, and nothing leaves the machine (D-57).
  - **Artifacts, which file.** `GET /api/queues/<owner>/<name>/runs/<id>/artifacts/<digest>` answers only a digest of 64 lower-case hex characters that the run's own log names (`check.tests`, `check.artifact`), at the path its record gives. That path must be the supervisor's own form, `artifacts/<the digest><extension>`, so `..`, an absolute path and another file's name are refused before anything is looked at. The file must be a plain file, not a link, whose real path is inside the run's folder, opened without following a link and checked to be the file that was checked (DASH-11's containment, now shared). It must be no bigger than the 50 MB a check keeps of one file, and its bytes must still hash to the digest: a file changed since the check kept it is refused, not shown.
  - **Artifacts, what is sent.** Never HTML or SVG to be drawn in the panel's origin. A text goes as `text/plain`, cut at 256 KB with `x-relay-truncated`; anything else, and `?download=1`, only as a download. Every answer keeps `nosniff` and adds `default-src 'none'; sandbox` of its own. The page's viewer reads `…/view`, JSON with the text cut at 256 KB, the file's size and lines, and a JUnit file's tests as the supervisor's own `parseJUnit` reads them (failing tests first on the page). A line for a check's file gets **Show …**, a native button that opens it under the line and closes it again, with the keyboard moved to what it opened.
  - **Tool outputs by digest.** DASHBOARD §8 has tool outputs "from session-artifacts" by digest, but the session format stores none that way: a long shell output goes to a temporary file, and a tool result stays in the session. So there is nothing of a session's to serve here; Show more (DASH-11) reads a session's own records.
  - **Subagents, where.** The harness keeps a session's subagents in folders of their own: `session-artifacts/<session id>/sub-<8 hex>/` beside the session's folder, each with the subagent's session file, and a subagent's own below its folder. That is where the terminal's context tree reads them. A parent's session names a child's folder only in a notice that it failed, was cancelled or ended without replying, not when it starts one, so the folders are the list, and a notice is shown beside the child it names.
  - **Subagents, containment.** The page names a subagent by its folders below the attempt's session (`?agent=sub-…/sub-…`, at most eight deep), never by a path. The attempt's subagents folder must be exactly where the harness puts it, reached through no link. Each subagent's folder must be a plain folder inside its parent's, and its session file goes through DASH-11's `containedSessionFile` with the parent's folder as the only root. A child that fails is listed with why and never opened.
  - **Subagents, numbers.** Each node shows its model, its turns (model calls), its tokens by bucket and its cost, all its own: the harness adds what a child used to the parent's reply that started it (`child_usage_attributed`), so a parent's own use is its replies' less its children's, as the context tree counts it. How it ended is its last model call's end. The panel lists 200 agents, eight levels deep, and says when it left some out; each file's summary is kept until the file changes.

### D-54 `relay panel`: login, onboarding and the first admin pages

This builds the first slice of D-53's plan: P0 (in part), P1, and the brakes from P2. It also adds a first-run setup the plan did not name.

- **Login.**
  - `relay panel` prints a link with a random token. Opening it swaps the token for an `HttpOnly`, `SameSite=Strict` cookie derived from the token.
  - The server answers only its own loopback host and port, to guard against DNS rebinding.
  - It takes writes only from its own origin, and serves a strict content policy with nothing from another host.
  - There is no password and no account: the machine's user is the operator (D-53).
- **Onboarding.**
  - Six steps, each measured from disk:
    1. a model that can run;
    2. the default model;
    3. the Relay account (optional);
    4. a repository;
    5. a task;
    6. a run.
  - Model sign-ins are subscription only, as in the terminal onboarding.
  - Before and after a Claude sign-in, the page says that a third-party harness draws from extra usage, billed per token.
  - The Relay sign-in reuses the terminal's device-code driver.
  - Adding a repository runs the same blueprint preparation as `relay queue run`, which moved into `core/queue/control.ts` so both share it.
  - Planning a request from the page runs `relay queue plan` itself, so there is one code path.
  - A new machine with no repository opens on this page.
- **Engine controls, in the engine first.**
  - `queue.json` gains `paused`. A paused queue claims nothing, and a run stops with `stopReason: "paused"`, which Needs you explains.
  - `QueueStore` gains `pause`, `resume`, `retryTask` and `setPriority`.
    - Retry gives one more attempt (`maxAttempts = attempts + 1`), carries the person's note, and may raise budgets.
    - A task parked by `BLOCKED.md` is told to delete the note once resolved.
    - Retry refuses a task whose upstream is parked or removed.
  - The CLI gains `relay queue stop | pause | resume | retry | priority`.
  - `stop` signals the pid in `supervisor.pid`, as `kill` did.
  - Not built yet:
    - the live-run control channel (`control.jsonl`);
    - split and move;
    - `relay stop --all`, which would also stop daemons. Stop all in the panel covers queue runs only.
- **What the panel reads.**
  - Queue folders, run logs and reports are re-read when a log's size or modification time changes, and followed over server-sent events. The server polls once a second.
  - A task marked running whose queue has no live run is shown as "stopped mid-attempt": it resumes on the next run. Earlier it looked like it was still running.
  - Spend is summed from the same events as the report. The model comes from `route.assigned` or `attempt.started`, and the Decider's model from its own events.
  - The page lists model providers only. An MCP sign-in such as Linear is not a way to run a model.
- **Frontend.**
  - Plain TypeScript in `packages/coding-agent/panel-client`, type-checked against the DOM on its own.
  - It is bundled by `scripts/bundle-panel.mjs` into `src/panel/client-bundle.generated.ts`, so it works from source, from `dist`, and from the release bundle.
  - `npm run check` fails when that file is stale.
  - Text is never parsed as HTML. The one exception is the run report, which the server renders with raw HTML escaped, only safe links kept, and images reduced to their alt text.
  - Light and dark come from Relay's tokens, and verdict colours appear only inside terminal blocks.
  - Views keep what is being typed across live refreshes.
- **Audit.** `~/.relay/agent/audit.jsonl` holds one line per change made from the panel, each hash-chained to the one before, so an edited or removed line shows. It is tamper-evident, not tamper-proof.
- **Checked.**
  - Tests cover:
    - access (token, host, origin);
    - report rendering;
    - spend sums;
    - providers and notices;
    - a real server over a scratch queue (reads, writes through the engine, refusals as 400s, audit and a broken chain, brakes);
    - a full Relay sign-in against a fake server;
    - the bundle's freshness.
  - Engine and CLI tests cover pause, resume, retry and priority.
  - In the browser, the panel ran against this machine's queues and against an empty agent folder. Onboarding went from nothing to a queued task: model, repository, task, pause and resume, then the audit page.
- **Amended 18 Sep 2026 (D-64, PROV-03):** a sign-in or a key is now tested before its dialog closes, in the panel and in the terminal's `/login` and first-run onboarding (`core/provider-check.ts`). It sends one small completion through the provider stack as it stands: no header, system prompt or client identity of its own, the provider's light team model or else its default, 16 tokens, no SDK retries, 20 s at most, and a timeout is its own outcome. Esc in the terminal, or the panel's Skip the test, stops waiting; the panel keeps its connect step open until the test is settled. A failure keeps the person on the dialog with the provider's error scrubbed by `scrubSecrets`, offers try again, a key, another provider or keep it, and never removes the credential. The result goes to `provider-checks.json` beside `model-health.json` rather than the spec's `~/.relay/config.yaml`, which does not exist; it holds the model, outcome, latency, time and scrubbed error, never a secret. Only the screens a person is watching run it: print mode, the daemon and queue runs never connect a provider.
- **Amended 18 Sep 2026 (D-64, DASH-02):** "closing it stops nothing" now holds on paid plans only. On Free, a run started from the panel is attached to the panel and stops with it.
  - `runQueue` (`core/fleet/actions.ts`) takes the plan from the gate's own answer, so it is asked once. On Free it starts `relay queue run --attached-to <panel pid>`. The run is still detached, so the Ctrl+C that stops the panel does not also reach the run and count as its forcing second signal.
  - The panel stops its attached runs through `stopQueueRun` when it shuts down: Ctrl+C, SIGTERM, and now SIGHUP, the terminal closing. The run also checks every two seconds that the panel is still its parent, and stops itself once it is not. That covers a SIGKILL or a crash. The pid must be the run's parent at start. A dead parent's children pass to init at once, so a reused or lent pid is never taken for the panel. Either way the running attempt goes back to the queue, as after `relay queue stop`.
  - Every control that starts a run (the queue page, Get started, Resume on the Overview, the board) says so first and needs a second click. The request carries that confirmation. If the gate says Free and the page did not ask, for example when a trial ended after the page loaded, the run is refused and the page asks again. The queue and run pages mark a live run as attached.
  - A `queue.run` from relayevals.com asks the gate the unattended question. On Free it is refused with the gate's sentence, offline wording included, ending on what works on that machine rather than on `--unattended`. Nothing starts.
  - Paid plans are unchanged: detached, and closing the panel stops nothing.
- **Amended 18 Sep 2026 (D-64, PROV-07 and PROV-08):** first run is no longer subscription only. D-64 decided that it gets a visible "API key — bills your platform account" row now, while the Claude sign-in waits for the terms read.
  - **The row.** In the terminal and on Get started it comes after every subscription sign-in and is never the row selected when the list opens. In the terminal it opens the key providers, then the masked key prompt with its billing note. In the panel it opens a masked field for an Anthropic, OpenAI or Google Gemini key, saved where `/login` saves keys and tested like a sign-in. The audit log records the provider, never the key.
  - **Skip** follows it in both lists. In the terminal it puts first run off as Esc does; in the panel it moves on to the steps that need no model.
  - **Words.** "Sign in" for providers and "connect" for repositories (LOGIN_PLAN §9). The first screen welcomes with the version and says "Relay never bills for models; this uses your own account."
  - **The notice.** Before a Claude subscription sign-in, the terminal's dialog now shows the panel's own sentence about extra usage (`ANTHROPIC_SUBSCRIPTION_SIGN_IN_NOTICE`). Enter goes on to the sign-in, which is unchanged, and Esc cancels it.
  - **A failed sign-in** stays on its dialog with the provider's words, scrubbed, and offers an API key in the same place: in the terminal as a choice beside try again and another provider, in the panel as **Use an API key instead**.
  - **Resume.** The terminal's first run remembers its step in `settings.json` (`onboardingStep`) as each step opens. Finishing it, Skip or Esc ("not now") settles it for good. Closing the terminal or the interrupt key leaves it part-way, and the next start opens on the same step, even once a model is ready.
  - **Spend cap.** A third step asks the spend cap (see D-08's amendment).
- **Amended 19 Sep 2026 (D-64, DASH-03):** "re-read when a log's size or modification time changes" is now a read from where the last read stopped (see D-53's amendment). The run page and the queue page each follow their own server-sent event stream instead of reading again on every change:
  - `GET /api/queues/<owner>/<name>/runs/<id>/stream?from=<n>` sends `records`: the records after `n`, with the run's summary, whether it is live, and its report once it exists. Each message is what `GET …/runs/<id>?from=<n>` would answer at that moment. Its id is `<generation>.<record count>`, so a browser that reconnects resumes where it stopped, and one whose log was read again from the start meanwhile gets it whole. A log read again from the start comes whole, from 0.
  - `GET /api/queues/<owner>/<name>/stream` sends `queue` and `control`, the answers of the queue's two GETs, each when it changed.
  - Both also carry the `change` ping of `/api/stream`, so a page holds one connection: a browser opens only six to one host. Every stream needs the session cookie, as every route does.
  - The server still polls once a second, but builds a page's message only when something changed, or every 15 s for what time alone changes. A comment every 15 s keeps a stream open, and closing the page ends it. A page that has not read what it was sent gets nothing more until it has; the next message catches it up.
- **Amended 19 Sep 2026 (D-64, DASH-14):** `relay dashboard` is `relay panel` under another name, with the same flags, and there is one panel per machine. The panel stays its own process (D-53).
  - **The note.** A running panel writes `panel-running.json` (pid, port, start time) and `panel-running.key` (a random key, new at each start) to the agent folder, both 0600, and removes them when it shuts down, unless a later panel's note has replaced them. The token is written nowhere.
  - **A second start** trusts the note only when its pid is alive and its port answers `GET /local/health` as a panel with that pid. It then asks `POST /local/login-link` for a link, prints it and opens it, and exits: no second server. A stale note, from a panel killed without its shutdown, is removed and a panel starts as before. If the running panel gives no link, the command says why and starts another on a free port.
  - **The handshake.** The caller sends a fresh nonce and its HMAC under the key; the panel answers with a one-time token and an HMAC of the nonce and the token. The key never crosses the socket, and a program that took a dead panel's port can neither learn it nor send the browser to itself. Anyone who can read the key file is the machine's user, who could start a panel anyway. Both routes are outside `/api` (so "every `/api` route needs the token" still holds), answer only on the panel's own loopback host, and refuse requests carrying `Origin` or `Sec-Fetch-*`, so no page can use them.
  - **Sign-in.** D-54's printed link lasts as long as the panel. A link given to a second start signs one browser in, once, within five minutes, and sets the same cookie. At most 16 are live at once, and the panel's terminal prints a line for each one given.
  - Rejected: a Unix socket for the handshake. Socket paths have a length limit that deep agent folders exceed (the daemon's tests already hit it), and loopback HTTP is what the panel already serves.
- **Amended 19 Sep 2026 (D-64, DASH-07):** spend is still summed from the events the report uses, and the attempt events now carry tokens by bucket beside it, as D-64 decided.
  - **The events.** `attempt.progress` carries `tokens {input, output, cacheRead, cacheWrite}`: the attempt's running totals, counting those before a resume, as its `costUsd` does. `attempt.finished` and the attempt's record carry that run of the attempt's tokens, the same span as their `costUsd` (D-42), so a sum of records never counts a token twice. The queue runner sums them from the same assistant messages as spend, a subagent's included, and the turn checkpoint keeps them, so a resumed attempt counts on.
  - **Unknown is not zero.** A checkpoint written before tokens were recorded leaves the resumed attempt's tokens unknown: its record has none, and neither have its later progress lines and checkpoints. The panel counts a record without tokens as unknown when the attempt used a model (it spent something or took a turn), and as zero when it never reached one. A sum whose counted attempts all used none, beside an unknown one, is unknown too, so an older log never reads as "0 tokens" because one of its attempts failed before its first turn. Older logs keep working everywhere: the report, the panel and the fleet read them as before.
  - **Where they show.** A run's summary sums its records' buckets in `foldRun`, as it sums spend. The run page shows them in its header and, as a bar per bucket, on its Tasks tab. `GET /api/usage` gives `tokens {buckets, counted, unknown}` for the range and for each day, repository or model, and Usage draws a small bar chart per bucket. Cache writes are the last bucket, set apart and hatched: providers bill them apart from input, and above it.
  - **Not changed.** Spend is never worked out from tokens. The report does not show tokens, as before, and its spend is the same. The Decider's calls record their spend but not their tokens, so they are in no bucket. The fleet snapshot gains no token fields: numbers may leave the machine (D-57), but this slice keeps them local.
  - **Plan6's "no token graphs"** (docs/admin-panel.md) gives way here and only here. The charts show what each attempt's record says it used, by billing bucket, with unknowns named. There is still no live token counter.
- **Amended 19 Sep 2026 (D-64, PROV-06):** the terminal's `/login` and first run know when no browser can be used (LOGIN_BUILD §2.2): an SSH session (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`), a CI run (`CI` and the services that set their own variable), or a Unix with no `DISPLAY` or `WAYLAND_DISPLAY` (`utils/headless.ts`). `/login --device` asks for the same on any machine.
  - **The list** puts device-code sign-ins first (GitHub Copilot, marked `usesDeviceCode` in `packages/ai`), then API keys, then browser sign-ins, each row saying which it is. No row is removed, and first run's API-key row still follows the sign-ins and is never pre-selected.
  - **Claude and ChatGPT** have no device code: Anthropic offers none, and the ChatGPT sign-in in `packages/ai` has no device endpoint for this client, so none was invented. Choosing either first says so and offers an API key, then a link opened on another device, then another provider. The link runs the sign-in exactly as before, D-54's notice included. Nothing about the Claude sign-in, its user agent, client version, system prompt or PKCE state changed.
  - **Nothing opens a browser here**, which over SSH would be another person's screen; the link is shown to open on any device.
  - **Copilot's code** is copied to the clipboard as it appears, only for a person at a terminal and never in CI, and over SSH only to the person's terminal. When the code expires or is declined, the dialog says what it asked for and `r` or Enter gets a new code on the same domain with nothing asked again (`onDeviceCodeEnded`). Copilot's headers and model policies are unchanged.

### D-55 `relayevals.com/install.sh` installs relay

Decided 17 Sep 2026, at the founder's request. `curl -fsSL https://relayevals.com/install.sh | bash` installed relayevals 0.6.74 and left the person's `relay` where it was, so the panel shipped in 0.6.92 never reached them.

- **Router.** `/install.sh` now serves `harness/install.sh`, the object the stable release rewrites each time, so nothing changes per release. `/harness/install.sh` keeps working, and CI's pinned `/releases/<version>/install.sh` is untouched (relay_reliable `infra/cloudflare/relay-downloads-router`).
- **What it reverses.** The Step 1 handoff said `/install.sh` must never be repointed, because older relayevals installs have no self-update and that address was their upgrade path. relayevals is retired and 0.6.74 is its last release, so that path leads nowhere newer. Its installer stays at `/releases/0.6.74/install.sh`.
- **Docs.** The harness docs, the site, `llms.txt` and `llms-full.txt` show the short command. `scripts/check-docs-install-url.mjs` now asks for that one spelling.
- **Order.** The router is deployed before these docs merge; until then the short command still installs relayevals.

**Amendment, 24 Oct 2026 (the customer-journey plan, stage 3).** The installer asks nothing. The audit counted two to four yes/no questions in jargon, npm's own notices and shell-file edits nobody mentioned.
- It prints one line per step with its time and ends with "✓ Relay <version> installed · 41 s · run: relay" (or "open a new terminal, then run: relay" when it added a PATH line, or the full path when another `relay` comes first). What a step's commands print is kept back and shown only when that step fails, after "✗ <step> did not finish:". npm's notices are off (`npm_config_update_notifier`, fund and audit).
- Node.js is installed only when it is missing or older than the package's floor, said in one line. The one question left is the sudo password, asked once and only in a terminal, when the method needs it (apt, apk); without a terminal the installer says why it stops.
- No "Install Relay globally with npm?" and no Python question: the Python runtime is prepared the first time a task needs it (inside Relay, uv is installed without asking; `RELAY_INSTALL_UV=0` still refuses). `RELAY_BOOTSTRAP_KERNEL_ON_INSTALL=1` still prepares it during install, and then the installer names the shell profiles uv's own installer changed.
- PATH: one line goes into the shell profile, and the installer names the file; a second install sees the line and adds nothing. With no profile to write it prints the line, as before.
- `RELAY_INSTALL_INTERACTIVE=1` brings back the full-screen installer and its questions, unchanged.
- Unchanged: the SHA-256 checksum, the release signature (D-78) and the root-owned npm prefix handling (the step says "Installed the app in ~/.relay/npm-global (npm's own folder needs sudo)"). `npm run check:installer` covers the quiet installer, the interactive one with no terminal, a second install and the uv note.
- `relay uninstall` (new, stage 7) removes the app, the background service (stopped cleanly, only this setup's own), the Python environment, uv and the Python it installed only when `~/.relay/installed-by-relay.json` says Relay installed them, and the PATH lines found by the installer's own comments. It asks once whether to export the history first and once whether to keep ~/.relay, and never touches a repository or its `relay/*` branches. uv installed by an earlier Relay has no record, so it stays.

### D-56 The panel follows the brief: the control room

Decided 17 Sep 2026, when the founder asked for the admin panel to be "like" the brief (`ADMIN_PANEL.md`, 14 Sep). D-54 had shipped five pages; the navigation is now the brief's twelve, in its order, and the engine gained every control those pages need first (the plan6 rule, D-53).

- **Engine controls, with tests, before their buttons.**
  - `QueueStore` gains `moveTask`, `setBudgets`, `splitTask`, `cancelTask`, `quarantine`, `liftQuarantine` and `setPolicy`. `queue.json` gains `quarantined` and `policy`; a task gains `removedReason` and `splitFrom`.
  - **Control channel.** `<queue>/control.jsonl` carries `message`, `budget` and `cancel` for a live attempt. The task runner reads it at session start and after each turn, and logs `control.applied`. A run ignores commands sent before it started, so the panel refuses a message or cancel for a task that stopped mid-attempt.
  - **Ceilings.** `~/.relay/agent/policies.json` is the organization layer (turns and spend per task, spend per day and month, highest autonomy, retention); a repository's `policy` sits under it and may not exceed it.
    - Budgets above a ceiling are refused by `add`, `plan`, `retry`, `budget` and the panel.
    - A run clamps each attempt to the ceilings, and stops starting tasks when a daily or monthly ceiling is reached (`stopReason: "ceiling"`, exit code 4).
  - **Autonomy.** `propose` opens draft pull requests and `deliver` stays the default. `observe` and `merge` are refused everywhere until the engine enforces them.
  - **Retention and learning.** `pruneQueueHistory` deletes finished runs, their reports and finished tasks' sessions past `retentionDays`, never the newest run or a live queue. `relay learning` snapshots, restores and forgets refine's entries, and pauses refine.
  - New CLI: `relay queue move | budget | split | cancel | message | quarantine | unquarantine | policy | prune`, `relay policy` and `relay learning`.
- **Pages.**
  - Overview (indicators, live cards, spend against ceilings), Queue (a board across repositories with drag to reorder, and a task drawer with its changes and live controls), Runs, Repos (blueprint editor and verify now), Fleet, Models (tiers for future tasks), Budgets & Policies, Learning, Experiments (Wilson intervals from bench results), Brakes (with quarantine, provider sign-out and the standing safety view), Audit (filters, CSV and JSONL export) and Settings.
  - Get started stays, above the list until setup is done.
- **Indicators, as the brief defines them and no further.**
  - Cost per resolved task divides all model spend in the window by verified tasks.
  - Unattended share reads merged pull requests and reverts through GitHub, and counts a pull request as Relay's when its head is still the commit the queue pushed.
  - Task horizon and continual learning say "not yet measurable" and why. Every tile carries its counter-indicator.
- **Where the brief is still ahead of the engine.** Rewind (the engine keeps only the latest checkpoint), triggers other than label import, notifications, a shell deny-list, observe and merge on green, GitHub-derived roles and the hosted control plane. Each page says so where it applies.
- **Checked.**
  - Tests cover every new store method, the control channel, retention, the ceilings, learning snapshots, the runner applying commands, and the panel's routes: reads, writes, refusals, the live-run rule and the audit export.
  - A scratch panel ran every write in the browser (add, drag, split, budget, ceilings, quarantine, verify, blueprint edit, learning, settings, audit export). That run caught Enter adding a task once per redraw, which is fixed.
  - A panel on this machine's real queues showed every page.
- **Amended 19 Sep 2026 (D-64, DASH-06):** the navigation gains **Usage**, after Repos (`g` then `c`), so it holds thirteen pages. DASHBOARD §4's Free set has a Usage page, and D-64 shows every page on every plan. The Overview and the Runs page are completed against DASHBOARD §2 and §4:
  - **Usage and `GET /api/usage?from=&to=&group=day|repo|model`.** Spend between two UTC days, summed from the events the run reports sum (D-54), so a range holding whole runs matches their reports to the cent. Planning with `queue plan` comes before any run and no report counts it, so it is shown beside the runs' spend, never inside it. Group `member` is Team's and is refused. The page also shows cost per resolved task and the budgets that bound. Tokens by bucket stay unshown until the attempt events carry them.
  - **Every aggregate links to its runs** (principle 4). The Runs page and `GET /api/runs` narrow runs by one rule (`panel/run-filters.ts`): repository, state, model, a window, `from` and `to` days, and the budget that bound. A run belongs to a day it was active on. A model filter matches any model the run's spend went to, the Decider's included, so a spend-by-model row opens the runs that paid it.
  - **The Overview** gains a status card and "Needs you". The card counts backlog, running, parked and done today (UTC, as spend's today is), each linked. "Needs you" is from the newest run report, gathered by the report's own `collectReport` and `needsYou`, not worked out again. The one input the log lacks is the error that stopped a run, which only the written report carries, so the panel reads it back from the report's own item (`RUN_ERROR_NEED`).
  - **The budget that bound** (`AttemptRecord.budget`, on `attempt.finished`) is shown on the run page and in every table of runs.
  - **The counter-indicator beside each autonomy control** (principle 5) is the parked rate: of the tasks that finished in the last 30 days, those parked rather than verified, from the queues' own task records. Reverts are not in a queue's history. They stay the Overview's GitHub read.
  - **The price sheet's date.** The model catalogue carries `MODEL_PRICES_AS_OF`, the day its prices were read. The generator moves it only when the catalogue itself changes, so the weekly refresh still opens no pull request when nothing moved. Every page that shows spend says it, with this machine's `models.json` when there is one.
  - **The Repo page** shows the latest gate timings a queue run recorded: the gates of the last `attempt.finished` that ran them.
- **Amended 19 Sep 2026 (D-64, DASH-08):** the navigation gains **Reports**, after Runs (`g` then `t`), so it holds fourteen pages; DASHBOARD §4's Free set has a Report page. It lists every run report and every finished task's report, newest first, with how their tasks ended, and shows one with its Needs you as a checklist (see D-44's amendment). The Overview's Needs you gets the same checkboxes, and its count leaves out what is done. Its list is held to the Runs table's 300 ms by `test/panel-perf.test.ts`: about 60 ms for 5,001 reports, since a run writes its report once and each heading is read only the first time.
- **Amended 19 Sep 2026 (D-64, DASH-10):** the control channel carries `pause` and `resume` too, so a person can pause a live attempt, as D-64 decided: pausing a live run is a `pause` on the control channel. D-64 did not remove the queue's own pause, which lets the running attempt finish, so a queue now pauses two ways, named apart.
  - **Drain** is the queue's pause, as before: `QueueStore.pause` stops the run claiming another task, and the attempts it is working go on to their end and are verified. `relay queue pause`, the queue page's Drain (it was labelled Pause), the board's Pause queue, Fleet's Drain, Pause all, the provider sign-out brake and a remote `queue.pause` or `fleet.pause-all` drain. relayevals.com's copy for its Drain (`/control/fleet`) and Pause all (`/control/brakes`), that the running attempt finishes, is true.
  - **Pause now** is `pauseQueueNow`: it pauses the queue and sends `pause` to each task a live run is working. It must pause the queue too, or the run would claim the requeued task again straight away. A run page's Pause and `relay queue pause --now` pause now; on a draining run, Pause stops the attempt sooner than the drain would.
  - **What a pause now does.** The attempt stops at the end of its turn, where a turn budget, a stuck signal and `BLOCKED.md` already stop it (D-08, D-38, D-43). It never stops inside a turn: that turn's tools have finished, and its checkpoint is written before the session closes. It waits for a turn that used a tool: a turn with none may be the model's last, and stopping there would send a finished attempt back to be resumed with nothing left to do. The task goes back to the queue unspent, with an `interrupted` record ("paused by a person") and a `task.paused` event. The run then finds the queue paused and stops with `stopReason: "paused"`, and the next run resumes the session (D-40). A turn the stop cut off before it did anything is not counted.
  - **Read in step with turns.** The runner now reads the channel synchronously as each turn ends, not after it, so a pause or cancel sent during a turn takes effect at that turn's end rather than the next one's. A raised turn budget read as the old one runs out is settled before the budget is checked, so the session just goes on. Messages read with a pause wait for the next session rather than being steered into one about to stop. A message to an attempt that is pausing is refused on every path (run page, drawer, `relay queue message`, remote `task.message`): the next run reads only what is sent after it starts, so a held one would be lost. A draining attempt takes messages to its end. A pause read before the session's first call stops the attempt there, so it starts no new work after being asked to pause.
  - **Resume** lifts either pause. `resumeQueueWork` sends `resume` only to an attempt that was paused now since it started and is still finishing its turn (`pausingAttempts`); the runner then goes on. After a drain it sends nothing. A task that already stopped is in the queue, and the next run takes it. A resume with no run working the queue says so, and the panel offers to start one, attached to the panel on Free (D-64).
  - **The run page's header** has Pause, Resume, Message and Stop (DASHBOARD §7, §10: `POST /api/queues/<owner>/<name>/runs/<id>/pause | resume | message | stop`, each behind the session like every route). The run's answer carries `controls`: the queue's pause, the attempts the run is working and which are pausing, the tasks waiting and whether any run works the queue. A draining run shows "draining: the running attempt finishes", with Pause and Message on. While an attempt finishes the turn it was paused at the run shows "pausing at the end of the turn", Pause and Message are off, and Resume calls the pause off. A control that cannot act says why.
  - **Not done:** a run does not wait in a paused state for a resume. It stops, which frees the machine and needs no process left open, and a new run resumes each attempt. relayevals.com has no pause now: a remote command for it is a later option, and needs a new action on relayevals.com, with a migration of its command table's CHECK constraint. An interactive session cannot be paused from the panel.
- **Amended 19 Sep 2026 (D-64, TEAM-14):** the task horizon is measured at 50% and 80% (DASHBOARD §6), and replaces "not yet measurable" whenever there are enough tasks. §12.6 asks for a size function "calibrated once against timed tasks and versioned": it is calibrated once and versioned, but its tasks' times are estimated, not timed, and everything that shows it says so.
  - **The engine records the size.** Each attempt's record and its `attempt.finished` carry `diff: { files, added, deleted }`: what the branch changes against its base at the commit the gates ran on, before the report's commit. Records written before it have none, so those tasks are counted apart and never sized. Neither is a task whose branch changed nothing.
  - **The size function is versioned.** Version 1 is a least-squares line from ln(1 + turns), ln(1 + files) and ln(1 + lines) to ln(minutes), with its coefficients stored in `panel/task-size.ts`. A test refits it from `task-size-calibration-v1.json` and must get them back.
  - **Who timed the tasks: nobody.** The set is 31 tasks Relay's queue verified on two JavaScript fixtures. Their turns, files and lines are measured. Their human times were estimated by an AI agent, and no person was timed, so the file, the tile and the docs say "estimated, not measured". Leaving each task out in turn, 28 of 31 came within a factor of two.
  - **The fit.** Logistic regression of success on ln(estimated minutes), as a posterior mode under a weak normal prior (Gelman et al., 2008), so that all-verified, all-parked and perfectly separated tasks stay finite. The band is 95% from 1,000 seeded bootstrap resamples. No dependency is added.
  - **When it shows nothing.** It needs 30 sized tasks in the 30-day window, 5 verified and 5 parked (Vittinghoff and McCulloch's 5 events per slope, and a simulation in which 30 tasks brought the band's coverage to 95%). Below that, it says how many more finished tasks it needs.
  - **A decline test.** A horizon is shown only when success falls with size in 97.5% of the resamples. The negative control, where success ignores size, let one through in at most 5% of draws. Without the test, up to one draw in eight showed a bounded horizon.
  - **Not beyond the tasks.** A 50% point more than ten times past every task behind it is not shown, and a band end that far out is shown open.
  - **Sync sends no number.** The horizon goes to relayevals.com as status, words and counter only: the site's closed snapshot schema has no unit for minutes, and a snapshot carrying one would be refused whole. Showing it there needs the web schema first.
  - **Not done.** Sizes from timed tasks (version 2), a horizon per model, and the band carrying the size function's own error. `packages/coding-agent/docs/task-horizon.md` says what the number cannot tell you.
- **Amended 20 Sep 2026 (D-64, TEAM-15):** continual learning is measured, not asserted. DASHBOARD §6 Learning (org) and §12.6 ask for "the three-arm ablation (off, on, frozen) on the team's task stream with Wilson intervals", with the assignment done by the supervisor per policy. D-56 shipped "not yet measurable" because no such split existed; the engine now splits the stream when a policy says to.
  - **Three arms, one meaning each.** `on` is what every task did before: /refine reads the global learning store and writes back to it. `frozen` reads it as it stands and writes nothing — /refine still runs and still tells the session what it concluded, so the arms cost about the same and the difference is about the learning rather than about one arm skipping a model call. `off` neither reads nor writes, so the task works from an empty store and from no refinement history.
  - **Only the global store is ablated.** A session's local harness state lives and ends with that session, so it is one task's working memory rather than learning carried between tasks. Freezing it would change how a session works while measuring nothing, so every arm leaves it alone.
  - **One door, not a branch at each call site.** `core/refinement/learning-mode.ts` holds the mode and is the only thing the session's refine path reads and writes the store through (`LearningStoreGate.load|save|appendGlobal|loadGlobalHistory`). An unknown word is taken as `on`, so a typo can never silently stop learning.
  - **The arm is a pure function of the task id.** FNV-1a over the id, modulo three (`packages/supervisor/src/ablation.ts`). The same task therefore always lands in the same arm, a retry or a resumed attempt is never re-rolled, and no task is counted twice. It is fixed before the first attempt whether or not a router is configured, because the ablation covers the whole stream and routing is optional. A test checks the split stays within a tenth of even over 3,000 queue ids.
  - **Recorded twice.** On the task and on its `route.assigned` event, beside PRO-04's `tokens`, so the arms can be counted from a run log after retention has pruned the task file.
  - **Off by default, and the cost of turning it on is said plainly.** `relay policy --learning-ablation on|off`, stored as `learningAblation` in the organization's policy beside the ceilings. Turning it on means a third of the machine's tasks run with no learning at all and a third with the store held still; the run says so once when it starts, and the docs say it again.
  - **One statistics path.** The interval is `wilson` from `panel/experiments.ts`, the function the Experiments page already uses on the bench's arms, and two arms count as separated by the same non-overlap rule. Spend per arm comes from the events the reports sum (D-54), never from the task records.
  - **Not enough data is an answer.** An arm's rate is shown only at 20 finished tasks: below that a 95% Wilson interval covers most of the range, so two short arms "differ" by tens of points by chance. Short of it the Learning page and the Overview tile say how many more finished tasks each arm needs and show no rate. Above it, a difference whose intervals overlap is reported as one.
  - **Nothing new leaves the machine.** An arm is one of three words and everything beside it is a count, a share or dollars. The snapshot's closed schema is untouched: the learning tile reaches relayevals.com through the `value`, `status` and `note` fields `fleetIndicator` already sends, so no web deploy is needed before this ships.
  - **Not done.** Pausing or snapshotting an arm separately, an arm per repository, and the org-scoped view on relayevals.com, which needs the site to carry per-arm counts. `packages/coding-agent/docs/learning-ablation.md` says what the number cannot tell you.
- **Amended 20 Sep 2026 (D-64, TEAM-04):** a team's ceilings are now a THIRD layer, above the organization's, held on the server and delivered to members (C13; LOGIN_BUILD §7.1 and §7.5, LOGIN_PLAN §4 T2 and §5 E3, DASHBOARD §6 Policies). D-56 wrote `policies.json` as the organization layer "until a hosted control plane holds it"; this is that, and it does not replace the file.
  - **The document.** A new table, `team_harness_policies`, versioned and append-only exactly as `team_policies` is, and separate from it: that one is the relayevals CI baseline and this is what a member's `relay` may spend and how far it may go alone. Migration 0023. Publishing is owner or admin, plan-gated like the baseline's, and audited as `team.harness_policy.put` with the ceilings before beside the ceilings after — scalars, because `audit_log.detail` holds no free text.
  - **It only restricts, and that is arithmetic rather than a rule.** `effectivePolicy` takes the LOWEST of team, organization and repository for each ceiling and the lowest autonomy rank, so a team ceiling above a machine's own is simply not the lowest and changes nothing. The local file stays the floor. A refusal naming the team layer says to ask a team admin, not to run `relay policy`, which would change nothing.
  - **Which ceilings, and why not time.** Turns per task, spend per task, per day and per month, and autonomy — the ones `core/queue/policy.ts` enforces. LOGIN_BUILD §7.1 also lists a time ceiling per task and per day; nothing in the engine stops a run on wall-clock time, so publishing one would be a number no run honours, which is the same reason `observe` and `merge` are still refused. It joins the document when a run can be stopped by the clock.
  - **Consent at join.** Joining is not consenting. `POST /api/invites/accept` now answers with what the team's policy restricts, in Relay's own words, and the member agrees in a second, explicit act; the team's Policy page asks the same of anyone who has not, and lists them by name. A member who has not agreed is answered with no document at all, so nothing restricts their machines. Consent is recorded on the roster row (`team_members.policy_consented_version` and `_at`), and one consent covers later versions because a later version can only ask for less. Publishing records the publisher's own consent: they typed the limits.
  - **Delivery is a PULL, and the version rides the sync reply.** Sync is opt-in per machine (C10), so a policy delivered only with sync would be one any member could decline by leaving sync off — D-64 said the same and put it on the hourly question every signed-in machine asks. `GET /api/policy` answers the document to a CLI bearer token; the machine asks whenever it adds or starts work (through `checkQueuePlan`, the funnel D-64 already moved the repository limit into) and at most once an hour, keeping it in `team-policy.json`. The sync reply gains `teamPolicyVersion`, a number and never the document, so a syncing machine notices a change within one sync; a failing pull is held off for five minutes so a version it cannot fetch is not a tight retry loop.
  - **Offline keeps the copy, with no expiry.** `plan.ts` forgets a paid plan after three days because keeping it would give away a feature; the opposite holds here, since forgetting a ceiling RAISES it. The copy is dropped only when the server says in so many words that there is nothing to apply.
  - **The manifest.** `run.started` records `teamPolicyVersion` beside the ceilings it produced, and absent rather than 0 when no team policy applied. It is deliberately not folded into `policyVersion`, which is the model-routing policy's hash.
  - **The snapshot grows by one enum value**, not a field: `queues[].effective.autonomyFrom` can now be `"team"`. The web's schema is closed, so a value it does not know refuses the WHOLE snapshot — and an invalid enum is not an `unrecognized_keys` issue, so PRO-05's answer names no path and its retry would have carried the value again, every sync, for as long as the two versions disagreed. Deploy order alone was too sharp an edge, so it is an extension like the others (`core/fleet/team-autonomy.ts`) with the one difference that its `strip` REWRITES the value instead of removing the key: `autonomyFrom` is required, and a snapshot without it is refused by every site. It writes `"org"`, which is the honest substitute rather than a rounding — from the machine's point of view a team ceiling IS an organization-level restriction, applying to every repository, in the layer `policies.json` held alone before this (D-56), and `autonomy` itself is unchanged, so an older site is told the truth about what the machine will do and loses only which of the two layers above the repository asked for it. The real value is offered again an hour later, as every extension is.
  - **The CI-baseline Policy tab is retired.** `/teams/<slug>/policy` now shows this policy, the consent roster and the history, and is member-visible because consenting is a member's act. Nothing that READS the baseline changes: `team_policies`, `/api/ci/exchange` and the ungated `GET /api/teams/:id/policy` for a lapsed team are untouched.

### D-57 relayevals.com/admin is the control room, fed by opt-in machines

Decided 17 Sep 2026. The founder asked for the admin panel at relayevals.com/admin, not only in `relay panel`, and chose:
- **what leaves a machine:** titles and numbers only;
- **commands from the web:** allowed, polled by the machine;
- **who sees what:** each user their own machines, a team owner also their members';
- **the staff pages:** kept, under a Business section.

This reverses two earlier rules: D-53's "run detail stays on the machine that ran it", and the server's "no text a person wrote". It does so only for machines that opt in, and only for titles.

- **What is sent** (`relay remote on`; schema `relay.fleet.snapshot/1`, about every 30 seconds). Each item has a length cap, enforced on both ends:
  - repository names, and each task's title (its first line, with anything that looks like a path replaced by "…");
  - statuses, priorities, attempts, budgets, turns and spend;
  - a one-line parked reason, with anything that looks like a path replaced by "…";
  - *Amended 3 Oct 2026 (Connections end-to-end):* "looks like a path" means it holds a `/` or a `\`, or starts with `~`. A bare file name is not a path and is kept ("Update SECURITY.md" was sent as "Update …"): it names a file, not where anything is on the machine. Keys, emails and long runs are still blanked whatever their shape.
  - run outcomes, models and pull request links;
  - ceilings, autonomy, the four indicators, benchmark rates, learning counts, and the machine's version and platform.
- **What is never sent:** briefs, prompts, run logs, check output, diffs, file paths, blueprint commands, secrets, reports, and what refine learned. Pages say where that text is: `relay panel` on the machine.
- **Commands** (`relay remote on --control`, off unless turned on).
  - The site stores a command for a machine it may see, checked against that machine's latest snapshot. The machine collects it on its next sync and applies it through the same functions as `relay panel` (now shared in `core/fleet/actions.ts`), refusing what the engine refuses.
  - The machine refuses commands older than 10 minutes, writes each one to its own audit log, and reports `applied` or `refused` on the next sync. The site shows every command and its outcome under Audit.
  - Provider sign-out, daemon restarts and learning snapshots stay local.
- **Access.**
  - Control-room pages need a signed-in user, and a signed-out visitor is sent to sign in. This relaxes RELAY-ADMIN-TIERS §1 for these pages only.
  - A user sees the machines behind their live Relay tokens; a team owner also sees their accepted members' machines. Scoping goes through `cli_tokens`, never `producers` alone.
  - Only a machine's own account sends it commands. A team owner sees a member's machine and gets no controls on it, and the site refuses such a command with 403. The founder's answer was about seeing members' machines, and `queue.add` on a member's machine would run the owner's brief on somebody else's computer. Owner control is a separate decision, and would need the member's consent on that machine.
  - The founders' pages moved to `/admin/business` and the pages beside it. They still 404 for everyone else, and the navigation shows them to a founder only.
- **Storage** (migration 0018):
  - `fleet_machines`: one row per machine with its latest snapshot;
  - `fleet_commands`: pending, delivered, applied, refused or expired.
  - A person can forget a machine from the page, or with `relay remote off --forget`.
- **Not built:** notifications, triggers beyond label import, and GitHub-derived roles. The Settings and Repos pages say so.
- **Amended 19 Sep 2026 (D-64, PRO-05):** the snapshot carries the numbers relayevals.com's Runs page and its new Usage page (`/control/usage`) need, so the hosted view shows what `relay panel` shows. D-64 kept spend summed from events (D-54, C04), so these are the machine's own figures, read through the panel's functions (`core/fleet/usage.ts`), and the site shows them as sent. It adds machines together and nothing else: it never multiplies tokens by a rate, and one machine's page matches its reports to the cent. This reverses DASH-07's "the fleet snapshot gains no token fields" (D-54's amendment). The fields that now leave the machine, each a number, a UTC day, an enum or a catalogue id:
  - **each run's `usage`**, from its attempt records, the records the first result (REPO-12) and the report read: `turns`; `bound {turns, spend, time}`, how many of its attempts each budget stopped; `tokens {input, output, cacheRead, cacheWrite}`, absent when no ended attempt names them; `tokensUnknown`, attempts logged before tokens were recorded.
  - **`usage`**, the last 30 days as the panel's Usage page counts them (`computeUsage`): `from` and `to`; `totalUsd`, `runsUsd` and `plansUsd`; `runs`; `resolved` and `costPerResolvedUsd`; `bound {attempts, turns, spend, time}`; `tokens {buckets, counted, unknown}`; and `byModel`, at most 50 rows of model, spend, planning, runs and tokens.
  - **`pricing`**, the price sheet: `asOf`, the day the shipped catalogue read its prices (`MODEL_PRICES_AS_OF`); `customChangedAt`, when `models.json` last changed; `rates`, at most 50, the dollars per million tokens of each catalogue model the window's spend went to, by its `provider/id`, marked `catalogue` or `models.json`; and `uncatalogued`, how many models the catalogue does not list. A model a person defined is counted there, never named. The file's path, contents, base URLs and keys never leave.
  - **Absence is not zero.** A relay older than this sends none of these, and the site says "—" and why on its runs, and names its machine on Usage rather than adding a zero. Tokens a machine could not count stay unknown when machines are added.
  - **Needs you, from what was already sent.** The Overview and Runs count parked tasks, those parked because the agent asked for input (outcome `blocked`, the report's "needs input"), attempts stopped mid-way, and open pull requests. No field was added for them.
  - **A site behind the machine no longer silences it.** The schema stays `relay.fleet.snapshot/1` and closed, and every new field is optional on the site. A field added to the snapshot since is an extension (`core/fleet/extensions.ts`). When the site refuses a snapshot, the agent sends it again at once without the extensions the refusal names, or without all of them when it names none, as a site from before PRO-05 answers. It leaves them out for an hour, then offers them again: one extra request an hour while the site is behind, well inside the site's 20 per 5 minutes. The site's 400 now names the fields it did not know (`unrecognized`, dotted paths such as `queues[].runs[].usage`), only keys of Relay's shape and at most 20, so a field it already takes is not held back with one it does not. A field added later joins as an extension the same way. The web ships first; a harness that ships first keeps syncing without the new fields.
- **Amended 20 Sep 2026 (D-64, PRO-03):** the snapshot gains an optional `sandbox` block, for relayevals.com's new Sandboxes page (DASHBOARD §5 and §7 Sandboxes). Keys and counts only; these are the fields that newly leave the machine:
  - `sandbox.days`: the window the counts cover, 30;
  - per queue already in the snapshot, `sandbox.queues[].key` (that queue's own `owner/name` key, nothing new) and:
    - `templateKey`: the SHA-256 a sandboxed check of the base branch would ask the broker for now, from the check runner's own `templateKey` over the blueprint's `initialize`, working directory and runtime and the lockfiles at the base branch's commit as this machine last fetched it. The broker already holds keys of this kind (D-50), so the site learns nothing it could not have been sent by a check;
    - `keyMissing`: why there is no key, one of `no_blueprint`, `no_base` and `unreadable`;
    - `sandboxed`, `fellBack` and `quotaExhausted`: counts of the run logs' `check.sandbox` and `check.fallback` events in the window.
  - Never sent: a fallback's reason (it can name secrets, variables or services), lockfile contents, `initialize` itself, paths. Working the key out reads git on this machine only: no fetch, no broker, no sandbox.
  - The site joins its digest-only template rows to repository names by hashing the snapshot's queue name the way `sandboxChecks` names a repository to the broker (`github:<owner/name lowercased>`, else `local:<key>`); nothing new is stored. A template whose key no machine asks for any more is marked stale, and rebuilds on the next sandboxed run.
  - **The closed schema.** The block is optional on the site, and on the machine it is an extension (`SANDBOX_EXTENSION` in `core/fleet/sandbox.ts`, listed in `core/fleet/extensions.ts` as PRO-05's amendment above describes): a site that has not deployed it refuses the snapshot, names `sandbox` or nothing, and gets the same snapshot again at once without it, the other extensions kept when the site named only this one. The site deploys first.
- **Amended 20 Sep 2026 (D-64, PRO-01):** the snapshot gains an optional `schedules` block, and with it the third text a person wrote that leaves the machine: a schedule's label, typed for this with `relay schedule add --label` or `relay schedule edit --label`, one line of at most 200 characters (the CLI refuses a longer one), with anything that looks like a path replaced by "…", exactly as a task's title. The new fields that leave the machine, all bounded:
  - the block: `listed` (`all`, `no_daemon` or `partial`: whether every daemon answered, none ran, or one did not answer), `total` (how many schedules before the cap) and `entries` (at most 50);
  - each entry: `id` (a job's UUID, or an unattended run's queue key `owner/name`), `kind` (`once`, `cron`, `interval`, `heartbeat` or `unattended`), `status` (`active`, `paused`, `completed` or `cancelled`), `label` (only on a scheduled prompt, and only when its person set one: a heartbeat's label can be the agent's own words, and the site refuses one there), `nextRunAt`, `lastRunAt`, `endsAt` (a live unattended run's `--until`, on `unattended` only) and `runCount`;
  - each entry's `fires`, its newest 20 of the 50 a job keeps: `at`, `outcome` (`ran`, `skipped`, `failed`, `interrupted` or `running`), `durationMs` and `runId` (the session a prompt went into, or the queue run, matched as a run id).
  Never sent: a scheduled prompt, its schedule as written, its session file or active session, its folder or its last error, and the agent's own heartbeats for its subagents. The site's schema stays closed and its id stays `relay.fleet.snapshot/1`: the block is optional there, so an older relay keeps syncing, and the site ships first. The block is an extension (`SCHEDULES_EXTENSION` in `core/fleet/schedules.ts`, listed in PRO-05's `SNAPSHOT_EXTENSIONS`), so a site that has not deployed it, which refuses it (naming `schedules`, or naming nothing, as a site from before PRO-05 does), gets the rest of the snapshot at once and the block again an hour later: it can never stop a machine's sync. An unattended run is one whose `run.started` says `unattended`, which the runner now writes; runs from before that mark are not listed as schedules. No migration: the block lives in `fleet_machines.snapshot`, and `/control/schedules` reads only that block, behind the same live-token join as every other reader.
- **Amended 20 Sep 2026 (D-64, PRO-04):** the snapshot gains an optional `router` block.
  - **What leaves the machine.** Whether the plan includes the router; per tier its source (`set`, `chosen`, `default`), its model and its list best first; the frontier model; and dollars by role (Decider, workers, not attributed, planning, the part compared and its price at the frontier's list prices) for 30 days and the newest 50 runs by run id. Model names in the block are only ids the bundled catalogue lists (checked on the machine, matched by the site's `FLEET_CATALOGUE_MODEL`): a model a person defines in `models.json` goes as `set` without its name. No token counts, no settings text, no prompt. The comparison's price date is the price sheet's `pricing.asOf` (PRO-05), the same `MODEL_PRICES_AS_OF`, so it is sent once. The older `models.tiers` field is unchanged.
  - **Optional, and never a reason to stop syncing.** The schema stays `relay.fleet.snapshot/1` and closed; `router` is optional there. On the machine it is an extension in PRO-05's `SNAPSHOT_EXTENSIONS` (`core/fleet/router.ts`), so a site that has not deployed it refuses the snapshot, gets it again at once without the block, and is offered it again an hour later. The web deploys first all the same.
- **Amended 20 Sep 2026 (D-64, PRO-02):** relayevals.com can change a machine's schedules and its tiers. Four command kinds join the twenty (migration 0021 widens the `fleet_commands` CHECK; nothing else about the table changes): `schedule.add`, `schedule.edit`, `schedule.cancel` and `models.tiers`.
  - **The text they carry is the SENDER's, going the other way.** A schedule's prompt (up to 2,000 characters) and its name (one line, up to 200) are typed on relayevals.com by the person sending the command, and stored in `fleet_commands.args` because the machine has to receive them, exactly as `queue.add`'s brief and `task.message`'s text are (the distinction 0018's header draws, and the reason D-57's "no text a person wrote" is not touched). Nothing new comes back: the snapshot still carries a schedule's label and never its prompt (PRO-01's amendment above).
  - **Every other field is closed.** The agent to prompt is a selector of Relay's shape (`[A-Za-z0-9._-]{1,64}`), when it fires is matched against the character set of the expressions `relay schedule` parses and capped at 80, a schedule's id is the UUID the snapshot sent back, and a tier's model is a catalogue id (`FLEET_CATALOGUE_MODEL`, the router block's own rule) or empty for the default model. Both ends check all of it: the site in `lib/fleet/payload.ts`, the machine again in `core/fleet/actions.ts`.
  - **The same paths a person's own commands take.** `schedule.*` is `cron_add`, `cron_edit` and `cron_cancel` on the agent daemons, which is what `relay schedule add|edit|cancel` sends (`core/fleet/schedule-commands.ts`); `models.tiers` is the panel's own `setTiers`, so a model this machine cannot use is refused in the panel's words. A schedule is STORED on arrival and never run: its prompt goes to its agent when it fires, by the daemon's scheduler.
  - **A schedule that is gone is refused, not dropped.** The site refuses an id its latest snapshot does not carry while the person is still on the page, and says what a heartbeat or an unattended run is instead; the machine asks every daemon and refuses by name when none holds it, since only the machine knows now.
  - **Who may send one is unchanged.** The machine's own account, through a live `cli_tokens` row, and only while control is on. A team owner sees a member's schedules and tiers and changes neither.
- **Amended 20 Sep 2026 (D-64, PRO-06):** sync is event-driven as well as timed. DASHBOARD §12.4 and LOGIN_BUILD §10 ask the machine to push "on session end, on `/refine` write, and on schedule change"; D-57 shipped the timer only, so the site could be half a minute behind what a person had just done.
  - **How, across processes.** Those events happen in the agent daemons and in sessions; the sync agent is a separate detached process. Each event touches one empty file in the agent folder, `remote-nudge`, whose time is the whole message (`core/fleet/nudge.ts`); the agent watches for it and wakes. A machine with no sync agent running writes nothing, which is one `stat` of `remote.pid`. No event can fail or wait because of this.
  - **A burst is one sync, and the floor is 20 seconds.** The file says that something changed, never how often, so events while the agent is waiting coalesce. `MIN_SYNC_GAP_MS` then holds two syncs 20 seconds apart whatever arrives, which is at most 15 requests in any 5 minutes against the site's 20 (`LIMITS.fleet`), leaving the rest for PRO-05's extension retry. An event under the floor is not lost: a snapshot is the whole machine, so the sync after the floor carries it.
  - **A failed push leaves the timer alone.** While a sync is failing the loop ignores events and keeps D-57's backoff (30 s, 1, 2, 5 minutes), so an outage and a busy machine cannot together become a tight retry loop.
  - **Nothing new is sent, and nothing changed on the site.** The snapshot, its schema and the ingest are as they were: a snapshot is keyed by its producer, so sending the same one again is the same statement again and converges on one row. A machine that stops syncing keeps its last state on every page, with when it was last heard from, which is what the site already did and is now tested.
- **Amended 2 Oct 2026 (founder decision, the /control redesign):** a machine can list its chats on relayevals.com, with no content. The founder chose a list only, opt-in per machine, personal scope.
  - **Off unless turned on, per machine.** `relay remote on --share-chats` (`remote.shareChats` in `remote.json`, default false); `relay remote off --share-chats` stops it and keeps sync on; `relay remote status` says `chats    shared (titles only)` or `not shared`. Running `relay remote on` again keeps the choice.
  - **What leaves the machine** (the snapshot's optional `sessions` block, `core/fleet/sessions.ts`): for each top-level chat active in the last 14 days, newest first, at most 100, its id, a title (its name, or else the first line of its first prompt, through the task title's redaction and at most 120 characters), its folder (the GitHub `owner/name` its session recorded, or the folder's own name, never a path), its model, a status (`working`, `needs_you`, `idle`, `closed`), its spend and prompt count, when it started and was last active, and whether it is archived; and `childCount`, how many subagent sessions they ran. The title is one more text a person wrote that leaves the machine, bounded and redacted as a task's title and a schedule's label are.
  - **What never does:** a chat's messages beyond that first line, tool calls and their output, code, diffs, paths, thinking, a compaction's summary or a status recap. The reader keeps nothing else from a session file. The redaction every title goes through (`sanitizeLine`) now also blanks keys, tokens and email addresses, task titles included.
  - **Personal scope.** A team owner does not see members' chat lists, unlike their machines (D-57's access rule above); only the machine's own account does.
  - **The chat itself stays local.** The site's **Open in Relay panel** opens `http://127.0.0.1:4417/sessions/<id>`, the read-only view of `relay panel` on the machine that ran it. A browser the panel never signed in gets a page saying so, and the panel's own link then lands it on the chat; that link is still the only sign-in.
  - **An extension, like the others.** The schema stays `relay.fleet.snapshot/1` and closed; `sessions` is optional on the site and `SESSIONS_EXTENSION` on the machine, so a site that has not deployed it gets the rest at once and the block an hour later. A snapshot without the block means the machine does not share its chats.
  - **Woken by chats.** While chats are shared, a chat starting, stopping or changing status wakes a sync (PRO-06's nudge), held to the same 20-second floor.

### D-58 relayevals.com/admin is the founders' company view; a person's control room moves to /control

Decided 17 Sep 2026. After D-57 shipped, the founder said the admin panel should show the whole company, not their own machines: whether Relay works for everyone, as numbers, for the two founders.

- **`/admin` is staff-only again.**
  - Every page calls `requireAdminPage`, so anyone else gets a 404, as RELAY-ADMIN-TIERS §1 always required.
  - Its pages:
    - Overview: what needs a look, then people, machines, agents at work, queues and revenue;
    - Users, Organizations, Machines, Releases and Errors;
    - the Business group: Revenue, Funnel, Checks, Anonymous installs and the operator log.
- **`/control` holds D-57's twelve pages** for every signed-in user, unchanged apart from the address. A founder's sidebar links between the two.
- **This reverses §17's "no browse-all screen"** on the founder's instruction. Users, Organizations and Machines list everyone, but with numbers only:
  - machines, versions, and when each was last active;
  - sessions and reported spend;
  - queue counts and spend.

  The audited one-account lookup stays.
- **What staff never see is task text.**
  - The company statements (`lib/admin/company.ts`) count inside the stored snapshots in SQL, so a task title never leaves the database for these pages.
  - A parked task shows as its outcome and the first clause of its reason ("The agent reported it is blocked").
  - Only an `error` outcome keeps its full reason, with paths already removed. That text is Relay's or the provider's, and fixing it is Relay's job.
  - `docs/remote.md` and the panel's Settings page say this to the person turning sync on.
- **Versions stay current.**
  - A sync writes the reported version and platform to the machine's `producers` row.
  - Usage reports now send `x-relay-version`, which the site records, so a machine without sync is no longer shown with the version it signed in with.
  - Releases lists relay's versions first, with the stable channel's version from `/harness/stable`. The retired relayevals CLI's table moves below it.
- **Errors come from records that already exist:**
  - parked tasks, grouped;
  - runs that ended without finishing, or stopped at a limit;
  - machines that went quiet;
  - commands refused or expired;
  - sandbox checks that never reported back;
  - webhooks not applied.
- **Tests:**
  - `company-queries.test.ts` runs against Postgres, including a check that no title comes back;
  - `company-render.test.ts` renders every page;
  - `company-gate.test.ts` checks each page is a 404 for a visitor and for a signed-in non-founder.

### D-59 A busy parent hears that its child finished at its next step

Decided 17 Sep 2026, after the founder's "avaken the subagents" run.
- **What happened in that run:**
  - The parent (Haiku 4.5) spawned five children with `rlm`.
  - Its status loop misread `agent_message.list_agents()`, which returns `{'current', 'entries'}`, as a list.
  - It then wrote the children's files itself while they ran.
  - Four children finished and the parent never knew. Their "completed without a reply" notices were follow-ups, which are delivered only once the parent stops, and the parent never stopped.
- **Decision:** a child's terminal notice (completed, failed or cancelled) takes the steering lane while the parent is running, as an agent message does, so it arrives at the parent's next turn boundary. An idle parent keeps the durable follow-up.
- **Delegation guidance now says:**
  - a delegated task belongs to the child until it reports;
  - each child gets its own files;
  - parents wait for notices instead of polling;
  - the roster's shape is `{'current', 'entries'}`.
- **Checked by:**
  - a new recursion test, in which a parent calls a tool that spawns a child and must see the child's notice before its next model call (it failed before the change);
  - a live Haiku run on a separate daemon, in which both notices arrived between the parent's tool calls and it wrote its summary only after the second.

### D-60 Top models plan, lighter models execute

Decided 17 Sep 2026. The founder asked that planning and decisions run on the top models (Fable 5.1, Fable 5, GPT-5.6 Astra, Opus 5) and execution on lighter ones (Sonnet 5, Opus 4.7, GPT-5.6 Sol, Terra), chosen smartly. They chose:
- a new session plans on a top model unless they pick one;
- a refused Fable 5.1 is skipped and the next model used. Relay's reported Claude Code version stays as it is.

**Decision.** The queue's three tiers (D-46) become the model team for every agent:
- decider plans;
- strong works;
- fast does small, mechanical work.

Each tier has a best-first list (`core/model-team.ts`):
- **decider:** Fable 5.1, Fable 5, GPT-5.6 Astra, Opus 5, GPT-5.5;
- **strong:** Sonnet 5, Opus 4.7, GPT-5.6 Sol, GPT-5.6 Terra;
- **fast:** Haiku 4.5, GPT-5.6 Luna, GPT-5.6 Terra.

A tier set in `models.tiers` still wins. An unset tier takes the first model the machine's sign-ins can run, and the default model when none can.

- **New sessions.**
  - A new top-level session with no model chosen for it starts on the decider tier and is marked with that team role.
  - `--model` and `/model` are a person's choice, and clear the role.
  - The saved default model is only the fallback. `/model` saves it, so it would otherwise keep a session on whatever was last picked.
  - `models.autoPlanner: false` restores the old start.
- **Children.**
  - `rlm(task)` without `model` runs on the strong tier; `tier='fast'` and `tier='decider'` are the planner's choice per child.
  - The guidance says when to use each, and lists the models.
  - A child of a fixed-model session (a queue task) keeps that model.
- **Queue.** An unset tier uses its team model; `relay queue run --model` keeps its old meaning.
- **Refusals.**
  - A session whose model the team chose, top-level or child, handles a refusal itself: an unsupported or unknown model, a plan that excludes it, or a usage limit beyond the retry wait.
  - It records the model in `model-health.json` for six hours, or until the provider's stated time. Then it moves to the tier's next model and runs the turn again.
  - The terminal shows "*model* was refused … Continuing on *model*".
  - A person's own model is never replaced.
  - Rate limits, overload and malformed requests keep the ordinary retry.
- **Panel.** The Models page is now "Model team": each tier's model, whether it was set or chosen, and its list.
- **Not done.**
  - GPT-5.6 Astra is not in this build's model catalog, so the list skips it until it is.
  - A per-task automatic tier for children is left to the planner, which chooses it in the prompt.

### D-61 The queue's Decider moves on when its model is refused

Decided 17 Sep 2026, from a live `relay queue` run on 0.6.95 with Relay's E2B sandbox checks.

**Context.**
- D-60 made an unset decider tier take the first top model this machine can run, skipping models `model-health.json` holds as refused. Only a session handled a refusal itself.
- The queue's Decider calls (plan, routing, consults, reviews) returned the provider's error and stopped. A refusal was not recorded, and no other model was tried.
- A hold lasts six hours. Fable 5.1's hold from D-60's live test ended at 17:48 UTC on 17 Sep. From then, `relay queue plan` would ask Fable 5.1 again, get "Claude Code 2.1.75 does not support this model", and add nothing. Consults and reviews in a run would be skipped for the same reason.
- In the same run, when each of the six workers said it was done, the Decider told it to commit its new files. For t0006 that came as "change approach", and the attempt went from turn 25 to turn 51. The change summary called a new file "new, not yet committed", and the consult prompt never said the queue commits the worktree itself.

**Decision.**
- **A refused Decider the team chose is replaced.**
  - Every Decider call reads the provider's error with `modelRefusal`, as sessions do.
  - The refusal is recorded in `model-health.json`, and the next decider candidate this machine can run takes over.
  - The same round is asked of the new model, and the new model is the Decider for the rest of the run or plan.
  - A second call that was already under way on the refused model goes to the new Decider, without moving it again.
- **A Decider set in `models.tiers.decider` is kept**, and its error is reported as before, as a person's own model is in a session.
- **The move is visible.**
  - `relay queue plan` prints it.
  - A run logs it and writes a `decider.replaced` event.
  - The run report shows it under Decisions and steering and in the Timeline.
  - Consults, reviews and plans record the model that answered.
- **Consults stop asking for commits.**
  - The change summary calls a new file "new file".
  - The consult prompt says the queue commits the worktree once the session ends, so uncommitted changes are expected and the agent is never asked to stage or commit.

**Not done.** A worker's route stays fixed (D-46). A task routed to a model the provider then refuses is retried and parked as before, and the next run's routing skips the model once something has recorded the refusal.

### D-62 A plan puts tasks that change the same file on one line

Decided 17 Sep 2026, from the same live run as D-61.

**Context.**
- The run planned six tasks from the overnight tiny-notes request:
  - three build on each other (delete, then validate, then docs);
  - three build on nothing (search, relative times, header count).
- All six were verified in E2B sandboxes, 108 tests passing. But four of them change `public/app.js` from the same base.
- The hidden judge merges verified branches in plan order. The last three conflicted in `public/app.js`, so the merged result met 4 of its 6 requirements; search and relative times were missing. Its regression check (R0) passed.
- The earlier routed runs (routed4, routed5) planned two chained tasks and met all 6.
- The Decider's run review saw the conflict and listed it under Needs you, so the person still had an integration pass to do in the morning.

**Decision.**
- **Each planned task lists `files`:** every file it will change or add, from the repository root. The plan prompt asks for it and says why: tasks that do not build on one another start from the same branch, so they must not change the same file.
- **`checkPlan` refuses a plan without files:**
  - it wants 1 to 50 paths, none absolute or with `..`;
  - it normalizes `./` and backslashes.
- **The check then puts tasks that share files on one line:**
  - A task that builds on nothing, and shares a file with earlier tasks it does not build on, builds on the latest of them. The printed plan says "after tN (it also changes …)".
  - If a shared file is still off the line, the whole plan becomes one line, each task building on the one before. Every dependency the Decider named still holds.
  - No extra model call is made.

**Trade-off.** A task on a line starts only once the task before it is verified, and is parked when that task is parked (D-47). A plan with no shared files keeps its independent tasks.

**Result.** The same request, planned and run on this branch (team096):
- **Plan:** the Decider chained the five tasks that change `public/app.js`, and branched the README task after validation. The check had nothing left to move.
- **Run:** all six tasks were verified in E2B sandboxes, with 135 tests passing, for $2.45 including planning. The branches merged with no conflict, and the judge met 6 of 6 requirements.
- **Retry:** t0004's first attempt failed a browser test in its sandbox, although the worker had reported its checks green. The retry fixed the test.

**Also fixed, from the same run.** An attempt's history keeps the last 2,000 characters of a failure. For long gate output that cut off the line saying which gate failed, so the run log's `detail` for that attempt read "d". The history now keeps the first line, then "...", then the end of the output.

**Not done.** The check trusts the Decider's `files`. A task that changes a file it did not list can still conflict. The run review still reads the diffs and lists conflicts under Needs you.

### D-63 Four plans, and the agent asks which one it is on

Decided 17 Sep 2026. The founder handed over `PACKAGING_PLAN.md` (Free, Pro, Team, Enterprise) and chose:
- follow the plan, including its limits on Free inside the agent;
- put Pro and Team on sale now, with Enterprise as "Contact sales";
- build the packaging core first;
- create the Polar products.

**What this reverses.** The pricing page promised "The agent contains no licence or entitlement check." That is no longer true, and the page, the install page and the tests that pinned the promise change in the same release. Only 4 accounts and 1 paying team existed when this was decided.

**The plans.**

| | Free | Pro | Team | Enterprise |
|---|---|---|---|---|
| Price | $0 | $15/mo or $144/yr | $25/seat/mo or $240/seat/yr, 5 seats minimum | contract ("Contact sales") |
| Queue | one repository with open tasks at a time | any | any | any |
| `relay queue run --unattended` | no | yes | yes | yes |
| Model router: the team picks models, and the Decider consults and reviews | no, one model | yes | yes | yes |
| Tests in Relay's E2B sandboxes | no, on this machine | 300 min/month | 600 min/seat/month, pooled | 1,500 min/seat/month, pooled |
| Minute packs ($10 = 500 min) | – | yes, cap one pack a month | yes, pooled | not sold this round |

- **Pro** belongs to one person (`users.plan`).
- **Team and Enterprise** belong to a team. `teams.plan` stays the paid/unpaid column every reader already asks through `lib/billing/lapse.ts`, and a new `teams.tier` (`team` or `enterprise`) says which paid plan it is. That keeps every existing plan check unchanged.
- **Price lock.** A team on the $15 Team product keeps that price and gets Team.
- **Trial.** Every account gets Pro for 14 days, once, with no card. It starts the first time the account's plan is asked for.
- **What stays free:** everything else in the agent. Sessions, the daemon, goals and autonomous mode with gates, the Python kernel, subagents, compaction, refine, schedules, MCP, skills, recovery, blueprint detection, reports, spending ceilings, and the local browser profile.

**How the agent knows its plan.**
- **The request:** `GET /api/plan` with the machine's Relay sign-in. The answer:

  ```json
  {"plan": "free|pro|team|enterprise", "source": "none|trial|personal|team",
   "team": {"slug": "…", "name": "…"} | null, "trial_ends_at": "…" | null, "renews_at": "…" | null,
   "limits": {"queue_repositories": 1 | null, "unattended": bool, "router": bool, "sandbox_checks": bool},
   "sandbox": {"period_start": "…", "used_minutes": n, "allowance_minutes": n, "pack_minutes": n,
               "overage_cap_minutes": n} | null}
  ```

- **Cache:** the agent keeps the answer in `~/.relay/agent/plan.json` for an hour.
- **Offline:** when the server cannot be reached, the last answer holds for 72 hours. After that the agent runs as Free until it can ask again.
- **Signed out:** a signed-out machine is Free.
- **Sessions:** a session reads the cache and never waits on the network. The CLI refreshes it in the background.
  - **0.6.102: sessions ask too (audit w4-5).** Nothing refreshed the cache around a session — only queue commands, `relay plan` and `relay upgrade` asked — so a machine that never ran one of those ran every session as Free. A session now asks in the background when it starts and before each turn whenever the copy is missing, past its hour, or past a trial or period end it names; it re-reads the copy before each turn, so an answer applies from the next turn and never mid-run. A new session that started on the default model only because the copy said Free moves to the decider's model before its first turn, unless somebody chose a model. Wired at the composition root (`refreshPlan`, like `onSessionUsage`), so a session built without it asks nothing. At most one question a minute per process; none signed out or with `--offline`.
  - **`relay upgrade` opens a two-hour window.** The page opens before anybody pays, so the answer it got stood for an hour. For two hours, until the plan changes, an answer older than a minute is stale (`plan-recheck.json`).

**Where each limit is enforced.**
- **Queue repositories.** `queue add` and `queue plan` refuse on Free while another repository's queue has queued or running tasks. Parked and verified tasks do not count.
  - **`queue run` asks a narrower question** — is another repository being worked right now (a running task, or a live run lock) — decided while implementing this. The wider question deadlocks: a machine that arrives with two full queues, because a plan ended or the tasks predate this, would have each repository refused on the grounds of the other and could empty neither. Refusing new work in a second repository is the limit; refusing to finish work already there is a trap. One at a time still holds, which is what the limit says.
- **Unattended runs.** `queue run --unattended` refuses on Free. A foreground `queue run`, with the terminal left open, still works.
- **Router.**
  - On Free, every queue tier is the default model and `models.tiers` is ignored, with a note. So the queue asks the Decider nothing.
  - A new session starts on the default model, and `rlm(tier=…)` runs on the parent's model.
  - An explicit `--model`, `/model` or `rlm(model=…)` is a person's choice and still works.
  - `queue plan` works on Free, planned by the default model.
- **Sandbox checks.**
  - On Free the queue checks on this machine, and the report says why.
  - The broker also refuses a Free account (402 `plan_required`), which the agent treats the same way.
- **Minutes.**
  - The broker counts minutes per UTC calendar month against the pool: a paid team's (Enterprise first, then most seats), else the person's own.
  - Past the allowance it draws on packs, up to the owner's monthly overage cap (500 minutes by default). Past that, `quota_exhausted` sends checks back to this machine.
  - The 60 minutes per task and 30 minutes per sandbox limits stay.
- **Messages.** Each refusal is one line naming the plan that includes the feature and `relay upgrade`.

**Commands.**
- `relay plan [--json] [--refresh]` shows the plan, where it comes from, the trial or renewal date, the limits and the sandbox minutes.
- `relay upgrade [pro|team] [--yearly]` opens `https://relayevals.com/upgrade`, which signs the person in and starts the checkout.
- `relay downgrade` opens the plan page, where the billing portal cancels.

**Billing.**
- **Polar products:**
  - Pro monthly and yearly (`POLAR_PRODUCT_PRO`, `POLAR_PRODUCT_PRO_YEARLY`);
  - Team at $25/$240 (`POLAR_PRODUCT_TEAM_SEAT`, `POLAR_PRODUCT_TEAM_SEAT_YEARLY`);
  - the sandbox pack (`POLAR_PRODUCT_SANDBOX_PACK`, one-time).
  - The existing `POLAR_PRODUCT_TEAM` and `_YEARLY` stay, as the price-locked Team.
- **Checkouts:**
  - A Pro checkout's customer is `user:<id>`, and a team's stays its id.
  - New team checkouts use the $25 products with at least five seats.
- **Webhook:**
  - It maps the product to the plan: Pro products set `users.plan`; either Team product sets `teams.plan`; contract products set `teams.tier = 'enterprise'`.
  - It records the product id, so prices and revenue use the right price.
  - A pack order adds 500 minutes to its buyer.

**Not in this round** (PACKAGING_PLAN.md §14 order):
- notifications at 80 and 100 percent of the allowance;
- Enterprise overage billing;
- cross-device sync;
- report delivery by email or issue;
- GitHub App triggers;
- SSO and SCIM;
- audit retention;
- dedicated capacity;
- the private broker.

**Shipped 18 Sep 2026.**
- paranormal07/relayevals#50 and paranormal07/relay-harness#69 merged. 0.6.97 released (#70) and verified from the published tarball: `relay plan` on a signed-out machine answers Free, makes no request and writes nothing.
- The web surface was published and checked on the live site: `/pricing` carries the new copy without the retired promise, and `/api/plan` answers 401.
- The founder created the five Polar products, and they were set as `relay-web` secrets. The founder confirmed, signed in, that the Pro monthly, Pro yearly and pack checkouts show $15, $144 and $10. The old Team products stay set, so the paying team keeps its price.
- **The order was inverted, knowingly.** The release was merged before the web was deployed, so for that window a signed-in machine that updated would have read Free. The web went out within the hour. Next time, deploy the web first: the release PR body now says so.
- **Amended 19 Sep 2026 (D-64, ACCT-03):** `relay upgrade` signs a signed-out machine in before it opens the page (LOGIN_PLAN §3 P1), because a plan reaches a machine only through its sign-in.
  - **In the terminal**, the device sign-in runs with a plain renderer over the same driver as `/account login` (`cli/relay-sign-in-terminal.ts`): the page, the code (copied to the clipboard), a countdown, `q` to stop, and a new code on `r` or Enter when one expires or is declined. Once signed in, the page opens as before. Still no card, no price and no confirmation in the terminal.
  - **Nobody at the terminal** (stdin or stdout not a terminal, or CI) cannot approve a code, so the command refuses with exit code 1, opens nothing, and names the command to run in a terminal and `/account login`. A stopped or failed sign-in also opens nothing.
  - **Over SSH, in CI or with no display** no browser is opened, for the sign-in or the upgrade page; the links are printed.
  - **The panel's Settings** shows the plan from this machine's copy (`cachedPlan`, never the network) and links to the same pages: Upgrade on Free, Your plan on a paid plan (`upgradePageUrl`, `planPageUrl` in `plan.ts`, shared with the CLI). On a signed-out machine its Upgrade runs the panel's Relay sign-in first.

### D-64 The dashboard and login specs, read against what shipped

Decided 18 Sep 2026. The founder handed over four documents written that day: `DASHBOARD.md` (Free, Pro and Team dashboards) and `LOGIN_ONBOARDING_RESEARCH.md`, `_PLAN.md` and `_BUILD.md` (sign-in, onboarding, teams). Together they come to about 124 engineer-days as written.

**What they found already built.** Seven readers mapped every requirement onto the code, and a second agent re-checked each map against its cited lines. Of 417 requirements:
- 98 are shipped, often under another name;
- 161 are partly built;
- 95 are missing;
- 48 conflict with a standing decision;
- 15 are Enterprise or later phases.

Most of the Free dashboard is `relay panel` (D-53, D-54, D-56). The hosted personal view is `/control` (D-57, D-58). Sign-in is `/login` and `/account` (D-24). The plan, trial and checkout are D-63, and blueprint detection and verification are D-09.

The remaining work is about 200 days in 66 slices, each under five days, each shippable alone.

**Bugs the map found**, fixed without waiting for a decision:
- **Free limits could be bypassed.** D-63's repository limit lived only in the CLI, so the panel's add and a remote `queue.add` skipped it. It moves into `core/fleet/actions.ts`, which every path shares.
- **Signing out did not revoke the token on the server.** The server kept accepting a signed-out machine's token. Sign-out now calls `POST /api/cli/logout`, best effort.
- **Provider sign-in hygiene.** The OAuth callback host could be pointed off loopback, and some errors could carry token JSON. The host is now loopback only and the errors are scrubbed.
- **Claude sign-in sends the PKCE verifier as `state`.** This one is held. Anthropic's endpoint may require exactly that, and it belongs to the terms question below.

**The founder decided:**
- **Claude subscription sign-in: terms read first.** The Claude sign-in presents Relay as Claude Code (its user agent, system prompt and "stealth mode"), and the spec's own rule is to hide subscription sign-in where the vendor's terms do not permit a third-party harness.
  - It keeps working as shipped until the founder has a read of Anthropic's terms.
  - Nothing new that presents Relay as Claude Code is added.
  - First run gets a visible "API key — bills your platform account" row now. This amends D-54's "subscription only".
- **Team: visibility plus policy.**
  - `/control` gains a team scope, so owners and admins see every member's machines, runs and spend.
  - Team ceilings and a model allow-list reach members with the hourly plan answer (`GET /api/plan`), not with snapshot sync. Every signed-in machine asks for its plan, so a member cannot opt out of the policy by leaving sync off. Delivering it with sync would have been unenforceable.
  - The policy only ever restricts, and each member accepts it when they join.
  - No remote brakes: a machine still takes commands only from its own account (D-57).
- **Build order: onboarding first.** The path from install to a first pull request comes before the dashboard's depth, the Pro web pages or Team.
- **A Free run started from the panel lives as long as the panel.** The founder left this one to the engineer. On Free, work runs only while something the person has open is running it: a terminal, or now the panel.
  - The panel says so before it starts.
  - Closing the panel stops the run, and its attempt goes back to the queue.
  - A run started remotely from `/control` is unattended by nature, so it is refused on Free.
  - This keeps D-63's line, and it lets Free onboarding still end in a result, which the spec requires.
  - It amends D-54's "closing it stops nothing" for Free only.

**Kept, where the specs contradicted a standing decision.**

*The dashboard:*
- **Where it runs.** `relay dashboard` becomes an alias that reuses a running panel. The panel stays its own process (D-53): the daemon cannot see queue runs.
- **No database, no framework.** No SQLite or Postgres index, and no React rewrite (D-53). Performance is met by tailing logs incrementally and is measured against the spec's §11 targets. An index comes only if that measurement fails.
- **Spend.** It is still summed from the events the report uses (D-54), so the panel matches the report to the cent. Token buckets, cache writes included, and the budget that bound are added to the attempt events.
- **Pages by tier.** Every page is shown on every plan. A Pro feature shows its upgrade state rather than disappearing, which is also the spec's own principle 2.
  - **Amended 20 Sep 2026 (D-64, PRO-08):** this is now one card, in one wording, at the top of every /control page whose feature is Pro — Sandboxes (PRO-03's card, lifted into `app/control/fleet-ui.jsx`), the Router on Models, unattended runs on Schedules, and a second repository on Queue. It is decided by the plan's own LIMIT (`plan.limits.router` and its like) rather than by a plan name, so a trial, a team's seat and the price-locked Team are all read the same way, and it renders nothing on a plan that includes the feature. A plan that could not be read shows NO card: telling somebody they are on Free because a lookup failed would be worse than saying nothing, and the page still renders everything else. The card names no price, asks for no card and blocks nothing; it links to /control/plan and names `relay upgrade`. Nothing below it is ever hidden — a template a past trial built, tiers a machine still reports, the unattended runs it made before a plan lapsed — because the person produced it (C05). Opening a page never starts the trial: only the plan question and the Plan page do (D-63).
- **Pause and rewind.** Pausing a live run is engine work: a `pause` on the control channel. Rewind waits for checkpoint refs (P6), and the latest checkpoint stays read-only.

*What leaves the machine:*
- **Run text.** Titles and numbers only. Briefs, prompts, logs, diffs, reports, blueprint commands and what refine learned stay on the machine (D-57, D-63). The spec's hosted run detail, synced reports and "open full log" proxy are not built.
  - **Amended 20 Sep 2026 (D-64, PRO-07):** DASHBOARD §12.4's "the same API" is built as a READ-ONLY one, over the stored snapshots, in the local panel's own shapes: `GET /api/machines`, `/api/queue`, `/api/runs`, `/api/usage`, `/api/schedules`, `/api/router` and `/api/sandboxes` on relayevals.com. Two differences are answered rather than hidden. The panel serves one machine and the hosted index serves every machine a viewer may see, so each answer says which machine a row came from. And the fields a snapshot has no room for are listed in each answer under `absent`, by the panel's own name for the field, with the reason — never a `null`, a `0`, an empty string or an empty list standing in for something that was never sent; fields that are answered but read differently are listed under `differences`. The panel's contract is written down in the web repo (`apps/web/tests/support/panel-types.ts`, copied from `packages/coding-agent/src/panel/api-types.ts`) and every answer is partitioned against it, since the two repositories cannot import each other. Two ways in, both through the live `cli_tokens` join every /control reader already uses: the browser session, and the machine bearer token the sync route takes, which sees what its own ACCOUNT sees. No new auth path, the same read budget under its own buckets, and the cross-site refusal applied to the session — ambient authority — and not to a token. `group=day` and `group=repo` on /api/usage are refused rather than taken from the snapshot's spend block, which is a different sum over a different window: D-54 wants a page's rows and its total to agree. Interactive sessions and the panel's own `taskSessions` are not there and say so; the spec's "open full log" proxy is still not built.
  - A proxy that stores nothing would be its own decision later, and it would have to say who may see whose logs.
  - The pricing page promises that code never reaches Relay.
- **Sync** stays opt-in per machine, with one prompt at `relay upgrade` and at the start of the trial.
  - **Amended 20 Sep 2026 (D-64, PRO-08):** the prompt is `core/fleet/sync-offer.ts`, asked at exactly those two moments: `relay upgrade` after the page is open and its exit code already decided, and the `relay plan` whose answer says `source: "trial"`, which is where a machine learns the trial has begun (D-63). The question names what is sent and what is not, in the same words at both. The answer is kept in `remote.json` as `syncOffer`, so a second upgrade, a second trial and every later plan question find it answered and say nothing — a no is as final as a yes. Nobody at a terminal (CI, a pipe, stdin or stdout not a terminal) is never asked AND never counted as asked, so the one question waits for the first person who is; `relay plan --json` stays JSON alone. A machine that already syncs is not asked and nothing is written about it. A refusal is one line saying sync stays off and how to turn it on later, and changes nothing about the plan just bought. Turning sync on can still be refused (a signed-out machine): the answer recorded is then the one that is true, which is no.

*Sign-in and sessions:*
- **Relay sign-in** stays D-24's device flow with the producer key. It already proves the GitHub identity and which machine signed in, and fleet scoping depends on the second.
- **Tokens** stay opaque per-machine tokens, not JWTs. Revocation is immediate, and a rotating refresh token would race between queue runs, daemon workers and the remote agent that share one account file. A sessions page with revoke and an idle expiry are the remaining work, and that page is scoped to the viewer (staff queries must not be reused).
  - **Amended 20 Sep 2026 (D-64, ACCT-06):** relayevals.com/control/machines lists every live token of the signed-in person, syncing or not, and signs one out by id through the browser session only (never a bearer token; another person's id answers 404 like an unknown one). It is scoped to the viewer, team owners included: only a machine's own account may sign it out. The revocation is audited as `cli.token.revoke` in `audit_log` with no team, beside the row `relay logout` writes, with `detail.via: "control"`. Idle expiry is still to come.
- **The plan answer** stays unsigned (D-63). It gains `seats`. Sandbox minutes, the one costly feature, are enforced on the server.
- **The trial** still starts at the first plan question (D-63).
- **Other CLIs' logins** are detected by presence only, never imported. Both vendors rotate refresh tokens on use, so sharing one signs the other app out.
- **Headless sign-in.** A PAT exchange, plus an exported bundle of the Relay token and the producer key. The bundle carries no provider key: CI sets its provider's own variable. `RELAY_GITHUB_TOKEN` already means the push token (D-26), so the new variable gets another name. D-02's "CI auth" meant the retired trust layer, not this.

*Teams:*
- **Roles** stay owner, admin and member. Pinned per-repository roles can come later. Roles derived from GitHub wait for the GitHub App.
- **GitHub App.** It is decided when Team's org linking is built. If it comes, it is the minimal App (metadata, org membership, installation webhooks), and code access stays the person's own token (D-07).
- **Seats.** The honour system stays: a seat flag and a "queued" list for the owner, and no member is ever downgraded. Enforcing seats would need a pricing-page change first.
- **No Team trial yet.** Each member gets the Pro trial.
- **No terminal "join a team" step at first run** (D-24). Teams are offered through `relay team` and the panel.

*The repository and blueprint:*
- **Clones and worktrees.** D-25's layout stays, and a clone from a URL goes to `~/.relay/agent/repos/<owner>/<name>`.
- **Failing setup commands.** They are kept out of the gates as before (D-09), and recorded as `unverified` with the failing tests, which then become a suggested first task.
- **Secrets** never go to a sandbox (D-50). Keychain storage, local injection and redaction by name are the work.
- **Budgets** stay D-08's: 80 turns, with turns binding first.
- **New blueprint fields.** A parser that tolerates unknown fields ships first, so a teammate on an older relay can still load the file. Then `version`, `package_manager` and `browser_tests`.
- **Detection order.** Manifests are read first and CI files last, as the shipped detector does. CI confirms which script a team really runs and fills gaps.

*Dropped:* Team's local mode (`relay dashboard --team`). Run logs are never sent, so there would be nothing to pull.

**Left open, for its own decision:**
- `/api/entitlements/refresh` still issues signed team-member certificates, although D-02 says entitlements stay deleted. It needs either a recorded reason or removal.
- Keychain storage must be tested with detached and headless processes before it replaces `auth.json`: the unattended runner, the daemon, the remote agent, launchd and SSH sessions. A background process can be refused keychain access, and that would break unattended runs, the core Pro feature.

## 2026-09-25

### D-65 The model catalogue updates itself, and cannot move a key

Decided 25 Sep 2026, after the founder's "new model is not updated like opus 5.5, astra 5.6 etc.".

**Context.**
- Relay's models came only from `packages/ai/src/models.generated.ts`, compiled into each release and last refreshed on 10 Sep. It had no `claude-opus-5-5`, no `gpt-6-sol` or `gpt-6-luna`, and no GPT-6 model on ChatGPT (Codex).
- The weekly `refresh-models.yml` could not fix that. Its 14 Sep PR was never merged, its 21 Sep run produced a file that failed to compile (TS2536: a `KnownProvider` had vanished), and a model still reached people only after a PR, a merge and a release. The repository is private and its Actions budget is $0.
- Upstream (prime-agent #2507, 22 Sep) moved to a curated catalogue repository, `PrimeIntellect-ai/prime-agent-catalog`, that its CLI fetches at runtime.

**Decision.**
- **Relay downloads the catalogue.** It reads `${DOWNLOAD_BASE_URL}/models/catalog.v1.json` on relayevals.com, which the relay-downloads-router worker mirrors hourly from upstream. The mirror is the kill switch: a bad upstream push can be frozen there without a release.
  - It asks in the background at interactive start, when a daemon worker starts and when `/model` opens. It asks at most once an hour across every relay process, because the time of the attempt is written to disk before asking.
  - The request is a plain GET with `If-None-Match`: no token, no machine id, no user agent of ours. It has a 5 s timeout, an 8 MB cap and `redirect: "error"`.
  - The last good copy is kept at `<agentDir>/catalog/models.json` (written atomically, mode 0600). The registry reads it synchronously whenever it loads, so a model fetched yesterday resolves at startup today.
- **A catalogue can add models and correct prices. It can never change where credentials go.** A downloaded model is kept only when its (provider, api, baseUrl) is exactly a transport a bundled model uses, and its api, baseUrl and headers are then the bundled model's. This holds even if the mirror is wrong or compromised, so it lives in the CLI (`core/provider-model-catalog.ts`).
- **What merges, and what wins.** The build's list, then the download, then `models.json`, which wins over both.
  - A download corrects a bundled model's name, reasoning, thinking levels, input, prices and windows. The bundled model keeps its own api, baseUrl, headers and compat.
  - It adds ids the build does not have. A new model's `compat` must use flags this build types; routing preferences (`openRouterRouting`, `vercelGatewayRouting`) are refused, because which upstream providers see a person's prompts is their choice.
  - It never removes a bundled model, so a pinned `--model` never breaks overnight.
- **The newer price sheet wins.** A copy dated before the build's `MODEL_PRICES_AS_OF` is not applied, so an upgrade is never overruled by a download from before it. The price sheet's date is the download's `asOf` while its prices are in use, and the frontier comparison's date is the download's only for a model it listed. An `asOf` later than the day of the fetch is not believed.
- **The last good copy stands.** A failed request, an answer that is not a catalogue, or one that lost more than a quarter of the models the last copy had changes nothing but the time of the attempt. The mirror applies its own count guard as well.
- **Offline means offline.** `RELAY_OFFLINE`, `PI_OFFLINE` and `--offline` fetch nothing. A source checkout has no release channel and fetches nothing. `RELAY_MODEL_CATALOG_URL` overrides the address (https, or http to 127.0.0.1 or localhost for tests); an override that is not accepted fetches nothing rather than falling back to the default.
- **Tests never reach the network.** The fetch is injected, and only the CLI's entry points create a fetcher. A registry built on its own `models.json` reads no downloaded catalogue unless it names one.
- **The bundled list tracks upstream too.** `npm run sync-models -w @relay/ai` rebuilds `models.generated.ts` from upstream's `catalog.v1.json` (or a local copy). It keeps only providers and APIs this build supports, never removes a model the file has, carries this fork's headers and compat forward, lists every new transport for review, and writes nothing if a `KnownProvider` would be left with no model.
  - `scripts/generate-models.ts` is deleted. It had not produced a compiling file since 21 Sep, and a second generator with its own rules would undo each sync. What it knew that upstream does not (Copilot and Kimi headers, Copilot's openai-completions compat, models upstream does not list) is in the committed file, which the sync keeps.
  - `refresh-models.yml` runs the sync on `workflow_dispatch` only. The Cloudflare mirror does the scheduled part.

**Not done.**
- Whether the Codex backend lists the GPT-6 models at `OPENAI_CODEX_CLIENT_VERSION` 0.147.0 is not checked. If it does not, `/model` offers them while `rlm` delegation and `find_models()` drop them, as that constant's comment describes.
- Prime Inference is not a provider in this build, so its catalogue entries are dropped.

### D-66 Claude plans go through Anthropic's Agent SDK, and Relay stops presenting itself as Claude Code

Decided 1 Oct 2026, after the founder's "every model is working other than opus 5.5. and add sonnet 5.5" and the choice of the official Agent SDK route over raising the claimed Claude Code version.

**Context.**
- Relay's Claude Pro/Max sign-in ran Claude Code's own OAuth and called api.anthropic.com as `claude-cli/2.1.75`, with Claude Code's betas, tool names and "You are Claude Code" prompt. Anthropic gates newer models by the claimed version: Fable 5.1 needs 2.1.251, Opus 5.5 2.1.280 and Sonnet 5.5 2.1.284, so those three failed on the sign-in.
- Upstream prime-agent (#2645, 23 Sep) raised its claimed version to 2.1.281 and added a warning that identifying as Claude Code may violate Anthropic's terms and get the account banned. Its first attempt, an honest identity, was throttled to near zero by Anthropic. Relay does not follow it.
- Anthropic's Agent SDK overview says that, unless previously approved, third-party developers may not offer claude.ai login or rate limits for their products, including agents built on the Agent SDK.

**Decision.**
- **0.6.102 stopped new sign-ins; 0.6.103 removes the sign-in and every trace of the impersonation** (`claude-cli/` user agent, `claude-code-20250219` and `oauth-2025-04-20` betas, the Claude Code tool-name map, the identity prompt and Claude Code's OAuth client id). A guard test fails if any of those strings returns. A stored sign-in is deleted once on the next start, with a notice; Anthropic API keys are untouched.
- **The Claude plan route runs the official binary.** Provider `claude-plan`, api `claude-agent-sdk`, in `packages/coding-agent/src/core/claude-plan/`: `@anthropic-ai/claude-agent-sdk` pinned at 0.3.286 (Claude Code 2.1.286), installed lazily after consent with integrity checks, given an environment with every credential stripped so it uses the person's own Claude Code login. Relay keeps its own agent loop; each Relay turn advances one SDK model turn, and Relay's tools reach the model as an in-process MCP server whose handlers wait for Relay to run them. Facts verified against the binary are in `docs/claude-plan-spike.md`.
- **It ships on, for everyone (founder override, 1 Oct 2026).** The first draft shipped it off (`RELAY_CLAUDE_PLAN=1` for the founder's own dogfooding) until Anthropic confirmed in writing that Relay may use a Claude subscription this way. On 1 Oct 2026 the founder overrode that: in 0.6.103 the route is on by default for everyone, `/login`, first run, `relay login claude` and the panel offer it, and the notice on machines whose old sign-in was removed leads with it. `RELAY_CLAUDE_PLAN=0` (or `false`, `off`) turns it off on one machine; the remote catalogue's `claudePlan.enabled: false` stays as the kill switch and can turn it off but never on. The written question to Anthropic still goes out, and the founder's smoke test on their own plan (sign in; one ipython turn; reach Opus 5.5 and Sonnet 5.5; abort; crash resume; one queue task) still stands. If Anthropic objects, the kill switch turns the route off for everyone and the route is reconsidered; Claude then stays on API keys, Bedrock and OpenRouter.
- **People who used the old sign-in keep their plan (founder, 1 Oct 2026: "many users are using it, it should not happen").** The switch is as close to automatic as it can be without impersonation: the first interactive start asks once to continue on the Claude plan, naming Claude Code's claude.ai plan when it can read it; a yes runs the official sign-in (runtime download consent stays) and moves saved `anthropic/<id>` choices and the session's model to `claude-plan/<id>` without a second question. Runs without a terminal move them once the machine has Relay's Claude plan marker, and otherwise fail fast with `relay login claude`. `relay update` and the installer print that command while the old sign-in is still stored.
- **Founder defaults (1 Oct 2026):** unattended and queue use on the plan needs `claude.allowUnattended` and runs one task at a time; Sonnet 5.5 leads the model team's workers and Opus 5.5 follows Fable as planner; cost on the plan is shown as an estimate at API list price.

## 2026-10-02

### D-67 Stopping the daemon with a signal stops its workers, and only a crash starts a new supervisor

Decided 2 Oct 2026, after the founder sent SIGTERM to the background daemon in a scratch agent folder and its workers kept running and started a new daemon on the same socket. Amended the same day: crash recovery stays.

**Context.**
- The supervisor's SIGTERM, SIGINT and SIGHUP handler stopped only the supervisor and left resident workers running on purpose. Workers that lose the supervisor socket take a launch lease and start a replacement, which is how a crashed supervisor heals itself. To a worker, a signal looked like a crash, so a signal never stopped anything.
- `relay daemon restart` already relaunches the supervisor itself and keeps the workers. `relay update` stops the workers through its manifest and starts the successor from the client.

**Decision.** Workers tell a deliberate stop, a planned restart and a crash apart:
- **A deliberate stop stops everything.** A signal or `relay shutdown` first writes a stop marker next to the socket (60 s). The supervisor then stops accepting connections, closes attached clients with the `shutdown` reason (so a terminal does not start a new daemon), asks each worker to shut down, kills the process group of any worker still running after the bounded stop, removes its socket and ownership records, removes the stop marker once every worker is confirmed stopped (it stays when one could not be), and exits. A worker that finds the supervisor gone and a fresh stop marker stops too and never starts a supervisor, so a supervisor killed mid-stop is still a stop.
- **A signal does not archive.** Unlike `relay shutdown`, a signal keeps each session and its heartbeats, because the operating system sends one at logout and reboot. Worker descriptors stay, so a session opens again later; a client-owned worker's descriptor is removed, since only its client could resume it.
- **A planned restart keeps the workers.** `relay daemon restart` writes a restart marker (60 s) before letting go of its workers; they wait and the successor adopts them.
- **A crash still heals itself.** A supervisor that vanishes with neither marker fresh has crashed (a crash, an out-of-memory kill, SIGKILL). As before, one worker takes the launch lease and starts a replacement, which adopts the running workers. A ready supervisor clears both markers.

**Consequence.** SIGKILL by a person cannot be told from a crash, so it does not stop the daemon. The documented ways to stop it are `relay shutdown`, `relay daemon shutdown` and SIGTERM, SIGINT or SIGHUP.

Amended the same day, after verifying 0.6.104: two clients that start the daemon in the same second launch two supervisors; one serves and the other waits up to about 15 s for the socket lock. If the serving one was stopped on purpose in that time, the waiting one took the lock and kept serving with no workers. A deliberate stop now also writes a "stopped" record (when the stop began, 60 s) that a clean stop keeps, unlike the stop marker. A supervisor that gets the lock checks it: a stop (record or stop marker) that began after this supervisor's process started means it was launched for the daemon that was just stopped, so it stands down and exits 0. One launched after the stop began (Relay run again) serves and removes the record once ready. A crash writes neither, so a waiting supervisor still takes over and adopts the workers. Comparing launch time with the stop's start keeps one rule for both "was waiting" and "started later" without the stopping supervisor having to know who is waiting.

## 2026-10-03

### D-68 Connections: secrets typed on relayevals.com are sealed to the machine, and the machine says what is connected

Decided 3 Oct 2026, from the founder's choices for the cut-down /control (Connections contract, harness half).

**Context.** The founder wants AI provider keys, MCP servers and his product's environment variables managed from the dashboard as well as the terminal, a change on either side shown on the other, and to be told it is connected. Relay had no environment store, no MCP status anyone read, and no way for the sync agent to tell a running terminal anything.

**Decision.**
- **Secrets are sealed in the browser to the machine.** An X25519 "connections key" per machine (`relay-account/connections-key.pem`, 0600), its public half in the snapshot signed by the producer key; X25519 + HKDF-SHA256 + AES-256-GCM, bound to action and target. relayevals.com relays ciphertext only. A shared test vector is pinned in both repositories. The docs say plainly that this does not defend against a fully compromised relayevals.com serving altered JavaScript.
- **A `connections` snapshot extension** carries names and statuses only: providers (how connected, the env var NAME, can a key be set, can a sign-in be opened, the latest real check), MCP servers (origin only, never path or query; stdio never checked and never its command), environment variable names and scopes, and the signed key only while control is on.
- **Eight new fleet actions** (`connection.key.set|remove`, `connection.signin`, `mcp.add|signin|remove`, `env.set|remove`), refused while control is off, args checked again on the machine, audited by name only.
- **A new environment store**, `<agentDir>/environment.json` (0600, atomic, locked), repo scope over global over inherited. The kernel is told where it is and reads it again before each cell and each shell command (`rlm/environment.py`), so a running chat needs no restart; `!command` reads it per command; a queue run passes it to its checks, which then run on the machine and never in a sandbox. Never used for Relay's own provider sign-in. `relay env set|list|rm`; a value is never an argument.
- **Status comes from real checks.** A key from the site is checked with the provider's own model list (no tokens); an http MCP server with `initialize` + `tools/list`, on change, after sign-in, then at most every 15 minutes, in the background.
- **The terminal is told** through `<agentDir>/notices.jsonl`; every running TUI shows each notice once and picks the change up (auth re-read; MCP reload, after the turn if one is running). Terminal-side changes nudge a sync.

**Where code reality changed the contract.**
- The provider check is a new model-list request (`connections/provider-key-check.ts`), not `provider-check.ts`, which sends a small completion and so spends tokens. Its result goes in the same `provider-checks.json`.
- `environment.json` also holds `updatedAt` (same shape, ISO times) beside `global` and `repos`, for "when each was set".
- A stdio MCP server gets a store variable only when its `--env CHILD=SOURCE` names it, as it gets the shell's today; it never receives every secret by default.
- `connection.signin` is offered only where the provider's own sign-in needs nothing but this machine's browser (ChatGPT's localhost callback). Claude Pro/Max signs in through Claude's own program in a terminal, and device-code sign-ins need a code read off the screen, so `canSignIn` is false for them.
- MCP OAuth needs an https address, so `mcp.add` with `auth: "oauth"` refuses plain http, loopback included.
- Ack messages keep a repository's `owner/name` (it would otherwise read as a path and be blanked): the machine marks it, and only that exact shape is kept.
- An MCP server whose name is not `[a-z0-9][a-z0-9_-]*` (≤ 32) is left out of the block and stays terminal-only.

**Amended the same day (lead review of #161).**
- A provider's 401 or 403 body is never used: OpenAI's quotes part of the key back ("sk-…abc*****wxyz"), which scrubbing the whole key misses. Those say only "the key was not accepted (401)"; any other failure keeps the provider's words through the snapshot's redaction.
- Names that change how programs start are refused for `relay env set` and `env.set` alike: `NODE_OPTIONS`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `PROMPT_COMMAND`, `PYTHONSTARTUP`, `PYTHONHOME`, `PERL5OPT`, `RUBYOPT`, and `DYLD_*`, `LD_*`, `RELAY_*`. The kernel never applies them either. `RELAY_MCP_<NAME>_TOKEN` is written by Relay only, and may be removed.
- A queue run says plainly when its checks run on the machine because of the person's variables; a global variable does this for every repository, and the docs say so.

**Amended again, 3 Oct 2026 (the two-repo end-to-end run).**
- **`mcp.add` sends the address encrypted (contract change).** A custom server's args are `{ name, auth, origin, sealedUrl, sealed? }`: `origin` is `URL.origin`, for display; `sealedUrl` seals the whole address with action `mcp.add` and target `<name>:url`; `sealed` (a bearer token) keeps target `<name>`. A plain `url` is refused; Linear and Notion send no address. The machine refuses an opened address whose origin is not `origin`. Composio- or Zapier-style addresses carry a secret in the path, and relayevals.com's command rows held them in full.
- **The seal refusal says "encrypted"**, since the page shows acks as they are: "That secret was encrypted for a different key on this Mac. Reload the page and send it again."
- **A key that failed its check changes no model.** Its provider's models are set aside in `model-health.json` (which the model team and a new chat's model both read) until a check of that provider passes or the key is removed; a saved key had made the Decider `openai/gpt-6-astra` though OpenAI had refused it.
- **A `models.json` provider with a key is connected** ("other") in both the `models` and the `connections` provider lists; the lists read the registry's status, not only the sign-in store's.
- **Acks name the machine as the page does**: the snapshot's label, else the sign-in's hostname as registered (`machineLabel`, ".local" kept).
- **A chat "needs you" only on evidence** (the chat list, D-57's `--share-chats` amendment): its last message is a reply ending in a question, or an error stopped its turn. The summarizer's "needs input" is its fallback when it cannot tell, and listed an empty chat as needing its person.

**Amended 4 Oct 2026 (founder: adding a connector is a name and an address).** `mcp.add` takes `auth: "auto"` for a custom server (relay 0.6.108 and later; the site sends it to no older relay, which refuses it as "auth is oauth, bearer or none."). The machine asks the server `initialize` with no credential: an answer saves it as "none" and checks it; a 401 or 403 with OAuth metadata and a registration endpoint (the discovery the sign-in itself runs) saves it as "oauth" and opens the sign-in; a 401 or 403 without them, an address that cannot be reached and a server that is not MCP save nothing and say why, never with the address's path or query. A token sent with "auto" makes it "bearer". `relay mcp add --url` with no auth flag does the same, and `--no-auth` says "none" outright.

## 2026-10-11

### D-69 Checks on your own runners

Decided 11 Oct 2026, from the founder's choices for the Team plan's pilot (runners contract, release 0.6.111: the ssh runner, the command runner and the plan flag; GitHub Actions is the next release).

**Context.** The Team plan's third pilot criterion is that checks ran on the team's own devboxes or runners, and no Relay pull request that passed them failed CI or was reverted after merge. A check ran either on the agent's machine (`LocalCheckRunner`) or in an E2B sandbox (`SandboxCheckRunner`), both behind `CheckRunner`.

**Decision.**
- **Two more `CheckRunner`s, and the verdict path does not change.** `verifyCommit` still takes pass or fail only from the runner's `report.passed` and `failedStage`, never from anything the agent says. A runner that was reached and whose stage failed fails the check; only a runner that could not be used falls back to this machine.
- **The blueprint names it**: `runner: {ssh: <host>, workdir?, timeout?}`, `runner: {command: <command>, timeout?}`, or the reserved `runner: {github_actions: ...}`, exactly one. It is read from the main checkout's file when the run starts, as the rest of the blueprint is, never from a task's commit. A block that cannot be used, and its unknown keys, are a warning and never a crash.
- **The ssh runner** checks the host with `ssh -o BatchMode=yes -o ConnectTimeout=10 <host> true`, sends `git archive <head>` into `<workdir>/<owner>-<name>/<task>-<attempt>-<short sha>` (default workdir `~/.relay-checks`), runs `initialize`, `maintenance` and each gate with one `ssh` call each (`ServerAliveInterval=15`), fetches the `junit` paths and `.relay/browser/results` with one `tar`, and removes exactly the folder it made, also after a failure, a timeout or a stop. It uses the person's ssh config, agent and keys, passes nothing that weakens host-key checking, and sends no environment, secret or credential.
- **The command runner** makes a detached worktree at the commit and runs the command there with `sh -c`, with Relay's own environment plus `RELAY_HEAD`, `RELAY_BASE`, `RELAY_TASK`, `RELAY_ATTEMPT`, `RELAY_ARTIFACTS` (an empty folder) and `RELAY_CHECKS` (the blueprint's commands as JSON), never the person's environment store (D-68). The exit code is the verdict, shown as one gate, `runner command`. `$RELAY_ARTIFACTS/junit/*.xml` are JUnit results and `$RELAY_ARTIFACTS/browser/` browser results.
- **Never silent.** A runner not used checks on this machine with `check.fallback` and one of: "Checks on your own runners need the Team plan.", "<host> could not be reached: <ssh's first line>", "github_actions arrives in a later Relay version.", "services aren't supported on runners yet."
- **The plan flag.** `PlanLimits.runners`, from `limits.runners` in `GET /api/plan`: true for Team and Enterprise. Absent is false whatever the plan, so an older site or a `plan.json` an older version wrote never turns it on. It is asked only where the check runner is chosen (`runnerChecks` in queue-command.ts), never on the verdict path: a verdict that read a licence would be a verdict somebody could buy.
- **Runners win over the sandbox.** A runner on Team is used instead of a sandbox, books no sandbox minutes and sends no `quota.tick`; `sandboxChecks` keeps its meaning when the blueprint names no runner.
- **Reports and events.** `CheckResult.where` is `on <host> (ssh)` or `by your command (<first 60 characters>)`. A task's report says it was verified in "a clean copy on devbox (ssh)" or "a clean checkout run by your command (...)", and a run report keeps a runner's name rather than counting it as "Relay sandboxes". A new event, `check.runner {kind, target, durationMs}`. Nothing about runners goes into the fleet snapshot.

**Where code reality changed the contract.**
- **`verifyCommit`'s verdict is unchanged, its body is not quite.** It carries the result's `runner` and `fallbackFrom` through to `recordCheck`, and the failure text it already wrote ("That checkout/sandbox holds only committed files", the line the contract asked to fix) now says "copy" for an ssh check. Which result passes, and why, is exactly as before.
- **A runner's fallback is marked, so the sandbox counts skip it.** The fleet's sandbox usage counts every `check.fallback` as a check that wanted a sandbox. A runner's fallback event carries `runner: "ssh" | "command" | "github_actions"`, and `core/fleet/sandbox.ts` leaves those out, which keeps runners out of the snapshot as the contract asks.
- **Off Team, the fallback is this machine even when sandbox checks would apply.** A blueprint that names a runner never uses a sandbox: the check runs on this machine, as the contract's fallback says, and the terminal never announces a sandbox image for that repository.
- **A fifth fallback reason.** A host that answered the preflight but could not take the files (no `tar`, a full disk) falls back with "<host> could not take the commit's files: <ssh's first line>", since no stage has run there.
- **One `tar` cannot say which gate wrote a browser result**, so the ssh runner counts browser results to the last test gate that ran (the last gate when none is a test). JUnit files are still the gate's own, by the blueprint's `junit` map.
- **`services` falls back for the command runner too.** The contract names it under ssh; a command runner cannot start them either.
- **`RELAY_CHECKS` also has `working_directory`** when the blueprint sets one; otherwise it is exactly `{initialize, maintenance, gates}`.
- **The ssh host is checked when the blueprint is read**: one word, not starting with `-`, so it can never be read by `ssh` as an option. Anything else passes over the block with the warning.
- **`timeout`** (`90s`, `30m`, `2h`) caps the whole ssh check: each stage gets the smaller of the check's per-command timeout and what is left. For the command runner it replaces the per-command timeout.
- **"Not signed in"** is read from the plan answer itself (`freshness: "signed-out"`, which is Free), not from the account file again. A machine on Free only because it could not reach Relay says so in the run's opening line; each check's reason stays the contract's.
- **`PLAN_LIMITS`** gives Team and Enterprise `runners: true` and Pro `runners: false`, but unlike the other limits a missing field never falls back to that table.
- **`ParsedBlueprint.warnings`** can hold two lines now: the existing passed-over warning and one about the runner block.
- **Scope.** The default scope already denies `.relay/blueprint.yaml`, so a task cannot change it unless the blueprint's own `scope` allows it; either way the runner was read from the main checkout before the task started.
- **The panel's run timeline** describes `check.runner` ("Checks ran on devbox over ssh in 1m 14s"), since its test requires words for every event the engine writes; the panel's generated client bundle is rebuilt with it.
- `relay plan --json` shows `limits.runners`; `relay plan`'s text is unchanged.

**Consequence.** On a team's devbox the checks see the host's environment, not this machine's: a secret the blueprint names must be set there. A remote process may outlive a dropped connection; Relay kills its local `ssh` on a stop or timeout and removes the folder, but cannot reach a process the host kept running.

**Amended 11 Oct 2026 (D-70).** `github_actions` is no longer reserved: it names a workflow that runs the checks, and "github_actions arrives in a later Relay version." is gone. The plan is now checked before every other reason, so a machine off Team never pushes a branch or asks GitHub anything.

### D-70 Checks on GitHub Actions

Decided 11 Oct 2026, from the runners contract's second part (release 0.6.112).

**Context.** D-69 reserved `github_actions`. A team whose checks already run on GitHub Actions, and that has no devbox, meets the pilot's "checks ran on the team's own runners" with the workflow it trusts.

**Decision.**
- **`runner: {github_actions: <file>, timeout?}`** names a workflow file in `.github/workflows/` on the default branch (`relay-checks.yml`, or written with its folder). The timeout defaults to 60 minutes for this runner. Everything in D-69 holds: the runner is read from the main checkout, it is Team only, it is never left out silently, it books no sandbox minutes, and pass or fail comes only from the run.
- **Each check** pushes the commit to the task's branch (`relay/<task>`) through the pull request's push path (`pushBranch` with `ENV_CREDENTIAL_HELPER`); dispatches the workflow there with `{ref, inputs: {relay_head}}`; lists that workflow's `workflow_dispatch` runs on the branch created since the dispatch and takes the one whose `head_sha` is the commit, never another; asks every 5 s at first and every 30 s at most; passes on `success` and fails on any other conclusion, naming the failed jobs and steps from the run's jobs and linking `html_url`; brings back the `relay-results` artifact's `junit/*.xml` and `browser/`; and cancels the run, best effort, on a stop or the timeout.
- **The branch is pushed before its checks pass**, and only for a repository whose blueprint names this runner, on Team. The docs say so where the runner is described.
- **The token** is the pull requests' (`GH_TOKEN`, `GITHUB_TOKEN`, `gh auth token`). It goes to GitHub's API and to git's github.com credential helper, and nowhere else; it is never printed.
- **Fallbacks to this machine**, each naming what to fix: no token; origin not on github.com; the push refused; the workflow not found (404); a workflow without `workflow_dispatch` (422: "relay-checks.yml must list `workflow_dispatch` under `on:`"); no run for the commit within 3 minutes of the dispatch. A run that started and failed is a failure.
- **Reports and events.** `where` is `on GitHub Actions (relay-checks.yml, run #123)`; `check.runner` carries `{kind: "github_actions", target: <file>, runUrl, durationMs}`. A report on several tasks names the workflow once, without each task's run.

**Where code reality changed the contract.**
- **No force-with-lease.** The publisher pushes without force, so this runner does too, and pushes the exact commit (`<sha>:refs/heads/<branch>`) through a new optional `source` argument of `pushBranch`. A branch rewritten on GitHub refuses the push, and the check falls back saying so.
- **Whether the workflow declares `relay_head` is learned from GitHub's answer.** Relay dispatches with the input and, on a 422 "Unexpected inputs provided", once more without it. Reading the workflow file first would be another request and another reading of YAML for the same answer.
- **The artifact's token stays on the API.** The download is asked of `…/artifacts/<id>/zip` with the token and `redirect: "manual"`, and the storage address GitHub redirects to is fetched without it. An `archive_download_url` outside the API's address is not fetched at all.
- **A ZIP reader of its own.** The supervisor has no ZIP dependency, and adding one needs a lockfile change, so `supervisor/src/zip.ts` reads stored and deflated entries with `node:zlib` (no ZIP64, no encryption). An entry that would land outside the folder, is over 50 MB, or passes 400 MB in all, is left out.
- **One run per check.** Runs this runner has already counted are skipped, so a second attempt on an unchanged commit waits for its own dispatch's run. The created-since window allows 60 s of difference between this machine's clock and GitHub's.
- **More fallbacks than the contract lists.** GitHub not answering the dispatch, and any other refusal of it (401, 403, 5xx), fall back with GitHub's own message. While waiting, a failed request is asked again until the timeout.
- **The gate is named after the workflow file**, with exit code 0 for `success` and 1 for any other conclusion; a timeout or a stop has none.
- **Origin is checked when the runner is chosen**, the token when each check starts. A stop before the run appears ends the check at once; that run cannot be cancelled, since its id is not known yet.
- **The API's address can be replaced by tests only** (`ActionsCheckRunnerOptions.api` and `runnerChecks`'s `testing`), never by the blueprint or a setting.
- **The panel's timeline** says "Checks ran on GitHub Actions (relay-checks.yml) in 1m 35s"; its bundle is rebuilt with it.

**Consequence.** The team's workflow sees the commit before Relay has verified it: a workflow that deploys on `workflow_dispatch` would deploy unverified work, so the docs' example only checks. The workflow's minutes and secrets are the team's, on GitHub.

## 2026-10-13

### D-71 Sign in after $20 of work

Decided 13 Oct 2026, from the sign-in contract's harness half (section A), approved by the founder with its copy.

**Context.** Relay is free and stays free. A machine that is never signed in is a person we can never reach, and the founder chose to ask for a free account once a machine has done $20 of model work through Relay, counted on the machine and sent nowhere.

**Decision.**
- **The count.** `<agentDir>/spend.json` (0600, written atomically under a `proper-lockfile` lock, so every Relay process adds to one total): `{v, totalUsd, countedSince, backfilledAt, graceUntil?, headsUpShownAt?, lastReminderAt?, checkInsPausedAt?, checkInsNoticeAt?}`. Each priced assistant message adds its list-price `usage.cost.total`, and on the Claude plan route the SDK's own overhead beside it, as the message ends in `AgentSession`: the footer's number. Chats, subagents, check-ins and queue attempts count alike, with telemetry on or off.
- **One rule.** `spendGateState()` in `core/relay-account/spend.ts`: free under $10 or signed in; `footer` from $10 (`SPEND_FOOTER_USD`); `headsUp` from $15; `grace` past $20 (`SPEND_GATE_USD`, the one threshold) while `now < graceUntil`; `gated` after. Signing in removes the gate, and signing out brings it back, since the state reads the account each time.
- **The backfill**, once, on the first start that counts (not in the daemon): past session files only, in the background, three seconds at most, skipping caches, runtimes and worktrees. A machine it finds already past $20 gets `graceUntil = now + 7 days`, with the reminder at most once a day.
- **The gate is asked where a person starts something**, never inside a turn: a prompt submitted in the chat; `relay -p` and `--mode json` at start; an ACP `session/prompt`; an SDK program's `prompt()`; `checkQueuePlan` for a new run. A reply, an agent's follow-up turns, automatic compaction, retries and a run already working always finish.
- **Who is there.** A person is present when stdin or stdout is a terminal and `CI` is not set; an editor's ACP client always is. Present: two lines and exit code 5 (`SPEND_GATE_EXIT_CODE`). Not present, and RPC mode: one warning on stderr, once per process, and the run goes on.
- **Offline** is the model catalogue's own record: its last hourly attempt at relayevals.com failed and nothing has answered since. Relay makes no request of its own to find out. Offline, nothing is held up, and the chat says so once.
- **The chat.** The footer line rides on the location line, in amber: `$<n> of $20 before sign-in` from $10; in grace `$<n> of work · sign in by <weekday>, <d Mon>`; offline `$<n> of work · we'll ask when you're back online`; and "$20 of work done · sign in to keep going" only while a new prompt would be kept back. The heads-up and the grace reminder show after a reply ends; the gate when a new prompt is sent, which is saved and goes out by itself after the sign-in, through the same device flow as `/account login`. Signing in from another terminal or `/account login` sends it too.
- **The device flow** sends `reason` (`spend-gate`, `heads-up`, `grace`, `first-run`, `login`) in `/api/device/start`, only when the person chose to sign in.

**Where code reality changed the contract.**
- **No double counting, by construction.** Each session counts its own messages once, as each ends; queue attempts are sessions like any other, and the queue's event logs, which repeat the same costs, are never read. The backfill reads only session files and only messages timestamped before `countedSince`; a ledger created by a message starts counting 1 ms before that message, so the backfill never reads it again.
- **Who counts.** A session with an agent directory counts, and so does an SDK program's session (`spendGate: "auto"`); a subagent counts when its parent does. A test's in-memory session counts nothing (`countSpend`).
- **Calls outside the session's messages are not counted**, since the footer does not show them either; a side question (`/btw`) is one. A side question is still a new request, so it waits for the sign-in like a prompt and is asked again in its pane afterwards.
- **`--offline` (`RELAY_OFFLINE`) keeps the gate.** It is a choice not to ask, listed with telemetry off, never a sign the site is gone; only the catalogue's last real attempt decides.
- **The SDK and services.** `createAgentSession` defaults to `spendGate: "auto"` and throws the exported `SpendGateRefusal`; Relay's own modes build sessions from services, which default to `"off"` and ask the gate where they start work.
- **ACP** refuses with its own authentication-required code (`-32000`) and the two lines as the message; a plain error became "Internal error" in the editor.
- **The queue.** Only a new run is refused; `relay queue add` is not, and the queue waits where it was left. The Needs you line goes first in a run report written while the gate holds, through a new `needsFirst` on the supervisor's report.
- **Check-ins** are held back in `promptHeartbeat`, which records it, and the next chat says once that they are waiting.
- **Copy the contract did not write.** The heads-up says the whole dollars actually reached, which is more than $15 when one reply crosses it. The panel also has a no-browser variant ("Open the page on any device, enter the code and approve it there. Then come back here.") and a failure state ("Sign in to keep going", the reason, "[Enter] Try again   [Esc] Not now"). The sign-in screen's "Skip for now" is "Not now", and its subtitle "Free. Required after $20 of model spend on this machine." Start failures no longer say Relay works without an account. The panel's Get started sign-in sends `first-run`.
- **The Pro trial starts at the first sign-in, as it already did** (founder, 13 Oct, replacing the contract's "never start it automatically"): the site's `/api/plan` starts it the first time an account's plan is asked for. After a sign-in from the gate or a note, the chat reads the plan as `relay plan` does (this machine's copy alone with `--offline`), for 3 seconds at most before the saved message goes out, and on the trial says "Your 14-day Pro trial is on: Relay keeps working overnight on every repo." On any other plan, or with no answer in time, it says nothing.
- **The site's schema is strict.** Today's `/api/device/start` refuses an unknown field with a 400 before the nonce is spent, so a `reason` it does not know would fail the sign-in. The client asks again without `reason`, then without the label, as it already did for the label. The website's half must land for reasons to be recorded; nothing breaks before it does.
- **Where the panels live.** The notes and the gate sit in the prompt-context area right above the editor, with the recap and side questions, and take focus; any other key hands focus back to the editor with that key typed.

**Consequence.** A machine past $20 that is not signed in cannot start new model work from a terminal until it signs in, and anything already running finishes. The total stays on the machine: a machine that is not signed in still sends nothing about its person or their work. The count is list price, so a Claude or ChatGPT plan reaches $20 by the same measure as an API key.

**Amended 13 Oct 2026 (D-72).** "Counted on the machine and sent nowhere" and "a machine that is not signed in still sends nothing" no longer hold: every machine sends anonymous usage counts, and its day-of-use count carries this total rounded down to whole dollars. The ledger itself stays on the machine.

**Amendment, 24 Oct 2026 (D-81).** The founder decided a Relay account is required right after install, before the first task, and that this replaces the $20 rule. Sign in first (D-81) is now on by default, and while it is on the $20 is retired: once a machine's place under sign in first is recorded, that rule alone decides (`spendGateState`), so no footer counts towards $20, no heads-up shows at $15, and crossing $20 does not cut D-81's seven days short. Nothing is loosened: the record keeps a hold this decision already had (a machine held here stays held, with no seven days; of two graces the earlier end is kept, `noteSignInFirst`), and until the record is written this decision's grace or hold, if any, still decides. The ledger still counts, for the anonymous counts (D-72). With `RELAY_SIGN_IN_FIRST=0` this decision is the only rule, exactly as written above.

### D-72 Anonymous usage counts

Decided 13 Oct 2026, from the usage-counts contract's harness half (sections 1, 2, 3 and 5), approved by the founder with its copy (release 0.6.114).

**Context.** Nothing told us where people get stuck: how many installs reach a first reply, which errors stop them, how they pay for models, what the $20 sign-in does. The founder approved counting it anonymously from every machine, signed in or not, with six recommendations: count how people pay; signed-in machines send the same anonymous counts, never joined to an account; the installer sends one count; and, on the website, 13 months of retention, "lost" as no use on a later day within 7 days, and the legacy anonymous-installs page removed.

**Decision.**
- **The wire** is relayevals.com's existing `POST /api/t` with its closed schema: `{events: [...]}`, 1 to 20 a batch, each `{producer, name, version, platform, value?, code?}` and nothing else. `producer` is the lowercase sha256 hex of the `installationId` in `<agentDir>/telemetry.json`, hashed as the exact string; the id never leaves the machine. `version` is Relay's VERSION, `platform` darwin, linux, win32 or other, `value` a whole number clamped to 0-100000, `code` capitals and underscores only.
- **The names**: `relay.hello` (once ever; NEW with no spend and first run never settled, UPGRADED otherwise), `relay.first_run.step` (CONNECT, CHOOSE, CAP, RELAY, READY), `relay.first_run.end` (COMPLETED, NOT_NOW, LEFT, ERROR), `relay.first_reply` (once ever), `relay.day` (once per local day a person uses Relay: floor of the spend total, and how the model in use is paid for: CLAUDE_PLAN, CHATGPT_PLAN, API_KEY, OTHER or NONE), `relay.spend` (milestones 1, 5, 10, 15, 20, 50, 100), `relay.blocked` (43 codes in 10 groups, at most once per local day per code), `relay.gate` (HEADS_UP, REMINDER, ASKED, NOT_NOW), `relay.signin.started`/`finished`/`stopped` (the sign-in's reason). The installer sends `relay.installed` (NEW or REINSTALL) or its INSTALL_ blocker.
- **The sender** (`core/counts/sender.ts`): an outbox, `<agentDir>/counts.json`, 0600, written atomically under a `proper-lockfile` lock so the TUI, the daemon and its workers share it; at most 200 counts, none older than 7 days. Batches of at most 20, each request given 2 seconds, at most every 10 seconds, and once more as a chat quits. A 2xx removes what was sent, a 4xx drops it, a 5xx or no answer keeps it. A batch is claimed for 15 seconds before it is sent, so two processes never send the same count. It never throws and never prints. `relay -p` queues; the next run sends.
- **Off** is `isTelemetryEnabled`: offline mode, DO_NOT_TRACK, RELAY_TELEMETRY, `telemetry.enabled`. Off, nothing is queued or sent. A daemon session whose client had telemetry off counts nothing either, whatever the daemon's own environment says.
- **Where they go**: the origin Relay signs in with (`RELAY_SERVER`, else relayevals.com) plus `/api/t`; `RELAY_COUNTS_URL` replaces it, and empty sends nowhere.
- **No test reaches relayevals.com**, by construction: under a test runner (`VITEST`) there is no address unless `RELAY_COUNTS_URL` names one; vitest's config sets `RELAY_COUNTS_URL` empty and `DO_NOT_TRACK=1` for every test and every CLI it spawns; the installer checks run with `DO_NOT_TRACK=1` except their own case against a local recorder; the release dry run's build environment sets `DO_NOT_TRACK=1`.
- **Spend milestones at upgrade** are never faked: the first run, after the one-time backfill settles, records the highest milestone already behind the machine as sent, and nothing is counted for spend before that baseline exists.
- **Count once, where the person is told**: one count per visible failure, the provider error that ends a turn after its retries and compaction, never one a retry fixed.
- **The crash catcher** is an `uncaughtExceptionMonitor`: it appends CLI_CRASH synchronously and changes nothing else, so Node prints the error and exits non-zero exactly as it did. The daemon's own handler appends DAEMON_CRASH.
- **The installer** sends one count when it ends, through its EXIT trap: `relay.installed` when the welcome or a PATH line in a profile ended it, or `relay.blocked` with the step it was on. It creates `telemetry.json` in Relay's own shape (0600) when there is none, hashes with the `sha256sum` or `shasum` it already requires, posts with `curl -m 3` silently, and never changes its exit code or output except one line after a count was sent: "Sent one anonymous count: installed, or the step that failed. DO_NOT_TRACK=1 skips it."
- **The notice**, once per install the first time a counting Relay runs interactively, word for word: "Relay sends anonymous counts, like your version and which errors stopped you, so we can fix them. Never your code or prompts. DO_NOT_TRACK=1 turns it off." Under the first-run welcome for a new install; a note in the chat otherwise. Not shown with counts off.
- **Session costs** (`/api/usage`) no longer depend on the telemetry switch: `installAgentTelemetry` keeps a session's totals for `onSessionUsage` with telemetry off and only silences the analytics sink, as docs/settings.md always said.

**Where code reality changed the contract.**
- **Dedupe the contract left open.** A `relay.gate` code is counted at most once per local day, like a blocker; a first-run step once per run of first run, so going back and forth is one count.
- **Which code wins.** A Claude or ChatGPT plan sign-in that fails during first run counts its own code (CLAUDE_SIGNIN_*, CHATGPT_SIGNIN_FAILED), not ONBOARDING_CONNECT_FAILED as well. PROVIDER_CHECK_FAILED is counted wherever a connection test the person sees fails (first run, `/login`, the Claude plan's check), and CLAUDE_SIGNIN_NOT_SIGNED_IN when that check finds Claude signed out. A Claude plan failure that is not a `ClaudePlanAuthError` (the runtime download) is CLAUDE_SIGNIN_LOGIN_FAILED, as is `status_failed`.
- **Provider errors** are classified in this order: too long (`isContextOverflow`), then the kind the provider recorded (`provider_stream_failure`), then the message's own status code and words, else PROVIDER_SERVER_ERROR; a safety filter is PROVIDER_REFUSAL, a malformed response PROVIDER_SERVER_ERROR, a connection or timeout PROVIDER_NETWORK. Only top-level sessions count, so a subagent's error reaches the count through its parent.
- **Relay sign-in**: a rate-limited start is SIGNIN_UNREACHABLE; "this machine is already linked to another account" is SIGNIN_DENIED, read from a new typed `cause` on the poll's error outcome.
- **Models**: `--model` refused at session creation is MODEL_NOT_FOUND, or NO_CREDENTIAL when the model exists without a key (`RequestedModelError.blocker`); a prompt refused in a session and `relay -p` exiting with no model are NO_MODEL or NO_CREDENTIAL.
- **NODE_TOO_OLD** cannot be counted by the Relay that refuses the old Node: the dependency-free guard leaves `node-too-old.json`, and the next run on a supported Node counts it with that time.
- **DAEMON_START_FAILED** is counted where the client is told, and that error is marked so the crash catcher does not count it again as CLI_CRASH. WORKER_DIED is the supervisor's third failed recovery. DAEMON_RECONNECT_FAILED is the client giving up reconnecting.
- **MCP_UNREACHABLE** is also counted when `relay mcp add` cannot reach the address.
- **A day of use is a person's.** `relay.day` counts a prompt a person sends (the chat, `relay -p`, `--mode json`, RPC, ACP, through the connection each mode drives; an SDK program's own `prompt()`) and a queue run a person starts (`relay queue run`, or one started from the panel or relayevals.com, counted once in the run's own process at its start). Never a session made or restored, a worker relaunched, a check-in, a goal continuation, a queue's own task turns, a subagent or any internal prompt: the session never counts a day by itself. A client of the daemon counts the day itself, since the daemon cannot tell a person's prompt from its own; it asks the daemon for the session's model only while today is not counted, and reads how the person pays with its own model registry. Opening Relay without sending anything is not a day; `relay.hello` still says the install exists.
- **The installer**: a failure before the version is known (no Node) sends version `unknown`. INSTALL_NOT_ON_PATH is the end that tells the person to fix PATH by hand; a profile line the installer added counts as installed. REINSTALL is `relay` on PATH, or a `telemetry.json` already there. Ctrl+C sends INSTALL_CANCELLED in the background, detached and ignoring the signals, so the installer exits at once with 130 and prints nothing more; a TERM sends nothing. It also honours `telemetry.enabled: false` in settings.json, and `RELAY_TELEMETRY=1` over it, as Relay does.
- **The background service keeps what it started with.** A running daemon counts with the environment and settings it was started with (a session made for a client with telemetry off counts nothing whatever they say). The settings docs say to run `relay shutdown` once after turning counts off.
- **Known gap: the panel's Get started.** The local web panel's own first-run setup sends no `relay.first_run.*` counts; only the terminal's first run does. Its Relay sign-in is counted, through the same sign-in driver.
- **The notice's state** lives in `counts.json`, not in the `telemetry.noticeShown` setting, which belongs to the collector notice of `RELAY_TELEMETRY_ENDPOINT`. Under the welcome only when first run opens on its first step, the only one that shows the welcome.

**Consequence.** Every machine now sends anonymous counts unless told not to, and the docs, `relay login --help` and the README say so. The site must deploy first: it refuses names it does not know, and a refused batch is dropped.

**Amendment, 24 Oct 2026.** The installer's one count is now sent just before its last line, not from the EXIT trap after it, so a finished install ends on the line that says what to type ("✓ Relay <version> installed · 41 s · run: relay") with "Sent one anonymous count…" just above it. A failure still sends its INSTALL_ code from the EXIT trap, and that line still comes last there. A PATH line the installer added itself (it no longer asks) counts as installed. A chat that runs in the terminal because the background service did not answer in 5 seconds counts DAEMON_START_FAILED once, where the person is told.

## 2026-10-17

### D-73 Long unattended runs: the output limit, quiet cells and long criteria lists

Decided 17 Oct 2026, from round 1 of the relay-bench benchmark (Relay 0.6.118), with the founder's go-ahead to fix the three defects behind most of Relay's broken runs (release 0.6.119).

**Context.** Three defects ended or froze runs that had nothing else wrong with them:
- **A reply cut off at the output limit ended the run.** Adaptive thinking spends from the reply's own budget, and the shared default capped every request at 32,000 output tokens (Claude Code, Hermes and Prime Agent ask Haiku 5.5 for 128,000). Eight lost Terminal-Bench trials were a reply that was only thinking, stopped at the limit; the agent loop took a reply with no tool call for a finished run and exited about three minutes in.
- **A cell that never returned held the run for hours.** An `ipython` cell had no time limit, so a test waiting forever on a socket (node-kv-store, three runs) or a long build held an unattended run until the benchmark's three-hour limit.
- **A plan with nine criteria for one task was refused.** The check allowed at most 8, the second answer broke it too, and the request added nothing: three runs did no work.

**Decision.**
- **The output limit.** Adaptive-thinking Claude models get the model's full output limit when the caller sets none (`anthropic.ts`). Other providers and budget-thinking models keep the shared default.
- **A cut-off reply is not an answer.** When a reply reached the output limit with no tool call, the agent loop sends one user message saying so and asking the model to take the next step, at most `MAX_LENGTH_STOP_CONTINUATIONS` (2) times in a row (`agent-loop.ts`). It covers every route, the Claude plan's 32,000 ceiling included.
- **Quiet cells stop.** A cell is stopped after 600 seconds with no output while no host call (a sub-agent, a goal call) is in flight, or after the seconds its own `timeout` names, at most 3,600. Stopping is the cell's abort: the kernel interrupts it, which stops a blocking `subprocess.run` and the process group of an awaited `bash()`. The model reads a `<cell_timeout>` notice that says how to run long work in the background with `h = bash('cmd')`. A stopped cell that ignores the interrupt, with nobody to ask, restarts the kernel instead of failing every later call; with a person present they still choose.
- **Long criteria lists are folded.** More than 8 criteria keep the first 7 and join the rest into the eighth (`foldDoneCriteria`), so none of the request's details is dropped and a task's contract stays short.

**Consequence.** These are fixes, not new behavior a person turns on. A run that used to end on a long think now goes on; one that used to hang now gets ten quiet minutes per cell and is told why it stopped.

## 2026-10-18

### D-74 A first blocked report gets a second look, and a plan's chain goes on past a parked task

Decided 18 Oct 2026, from round 1 of the relay-bench benchmark (Relay 0.6.118), with the founder's go-ahead to fix the blocked chain for release 0.6.120. Amends D-38 and the chain rule of D-62.

**Context.** In two Test B runs on Claude Haiku 5.5, a task's first attempt wrote `BLOCKED.md` saying the request "conflicts with an existing test":
- py-issue-tracker r1: t0005 (part 3) was parked after 1 of its 2 attempts, and t0006 was parked behind it without running ("upstream t0005 parked").
- py-text-adventure-e1 r2: t0003 was parked the same way, and t0004 and t0005 behind it.

Claude Code built both requests without editing a test, so the conflict was a reading the agent could have resolved. The plan had chained every task to the one before it because they share files (D-62), so one report cost every task after it.

**Decision.**
- **A first report gets the second attempt.** When the agent writes `BLOCKED.md` and the task has an attempt left, the supervisor commits the note as before, then takes it out of the branch in a commit of its own ("Set BLOCKED.md aside for attempt 2"). The next attempt starts without it, so only a new report blocks the task again. Its brief is the note, and it says what `BLOCKED.md` is for: something outside the repository the task cannot be done without, such as a missing credential, a service it cannot reach or a tool that is not installed. A conflict with the repository's own code or tests is part of the task, and most such conflicts have a reading under which both hold.
- **What still parks at once:** a second report, a note the Decider wrote (it begins "The Decider, consulted because", `DECIDER_BLOCKED_NOTE_OPENING`), and a report on a task a person sent back, whose note stays in the branch for them as D-54 says.
- **The attempt prompt** now says `BLOCKED.md` is for what is outside the repository, and that a conflict with the repository's code or tests is not a blocker.
- **A plan's chain goes on.** When a queued task's upstream is a parked task of the same plan, the task builds on that task's own upstream instead, or on the queue's base when it had none, and the parked task joins its `passedOver` (`settleOrphanedDependents` in `store.ts`, at claim time). The run logs "tN builds on tM instead: tK was parked" and a `task.rebased` event, which the report and the panel show. Its attempt is told which task was parked, that those changes are not in its branch, to do only its own part, and to write `BLOCKED.md` saying which changes it needs if it cannot do without them.
- **What still parks behind a parked task:** a task whose upstream is outside its plan (a person's task, or the one `relay queue plan --after` names), and every task whose upstream was removed or is missing. A person chained those, so the queue does not guess.

**Consequence.** A run with a mistaken report spends one more attempt on that task, at most, and the tasks after it still run. A dependent may now meet code its plan expected an earlier task to have changed; it is told so, and a report from it gets the same second look. A parked task retried later by a person does not move its dependents back onto it.

### D-75 A claim of done is checked against the request

Decided 18 Oct 2026, from round 1 of the relay-bench benchmark, for release 0.6.120.

**Context.** On Free, "verified" meant the repository's gates passed. The Decider's review (D-49) needs a reviewer, which is a paid feature, and it runs after verification, so it cannot send work back. In round 1, 13 Relay runs had every task verified and still missed a requirement on a detail the request stated exactly. Examples:
- node-build-runner left out ", N not run" from the summary without `--keep-going`;
- node-kv-store's custom storage used a `Buffer`-only method on a `read()` the request said may return a `Uint8Array`;
- py-vcs-lite wrote the uncompressed length where the pack format asks for the length of the compressed data.

**Decision.**
- **When it runs.** The session says the task is done, its last gates passed, and the task changed something. It runs on every plan and route, with or without a Decider, before the Decider's claimed-done consult (D-48).
- **What the model reads.** The task's own model reads:
  - the request (the plan's prompt, or the task's brief);
  - the task;
  - the other tasks of its plan, which cover the rest;
  - the task's changes as a diff against its base, new files included. The code comes first, then docs, then tests, lock files are left out, and the diff is cut at 60,000 characters.
- **What it answers.** One verdict per detail the task's part states exactly: met, not met, or unsure. Only "not met", with what the code does instead, goes back to the session (`request-check.ts`, `REQUEST_CHECK_SYSTEM_PROMPT`). The session fixes each detail, or leaves it when it is already met, and runs its checks again.
- **Limits.** At most two checks per attempt (`MAX_REQUEST_CHECKS`), and at most 8 details per send-back. The check runs at medium thinking.
- **Cost.** The call counts toward the attempt's spend. When the check takes the attempt to its spend limit, nothing is sent back.
- **Failures never block.** A check that cannot run, or whose answer fails its check twice, is skipped, and the work goes to verification as it is.
- **Recording.** Each check is a `request.check` event with the details it found. The report and the panel show a send-back as steering.

**Measured before shipping.** The check ran offline on round-1 tasks: the request, the task, and the final diff limited to the files the task's report lists.
- **Claude Haiku 5.5:** 30 tasks, 18 from the near-miss runs and 12 the judge passed.
  - At medium thinking it flagged 3 of the 18, with no false alarm in the 12.
  - At high thinking it flagged 4 of the 18, and raised one point the judge never tested in the 12 (a `Decimal` overflow on 1e30).
  - A check cost under $0.01.
- **Claude Sonnet 5.5:** 9 tasks.
  - It flagged 3 of 6 near misses, with no false alarm on 3 passed tasks.
  - Two of its findings are exactly the judge's failure: build-runner's `-k` naming the wrong failed task, and text-adventure's question logic. The third is next to it: the template-engine language doc.
  - A check cost $0.06 to $0.09.
- **What it cannot see.** A defect in code the task did not change, such as kv-store's, is outside the diff.

**Consequence.** Every claim of done costs one more call on the task's model: on Sonnet, $0.06 to $0.09 against $0.29 for an average task in round 1's Test A. A task whose changes miss a stated detail gets a turn or more to fix it before verification. How much this moves the benchmark is for round 2 to measure.

### D-76 Relay is presented as built and maintained by Relay

Decided 18 Oct 2026 by the founders: everywhere Relay is described (the site, the benchmark, the public repositories, the READMEs, the docs and the shipped changelog), Relay is built and maintained by Relay, an independent company, and its source code is managed by the Relay founders (arnav@relayevals.com). No page or file says Relay is built on, forked from or cloned from another project.

**What stays, and why.** The LICENSE keeps the copyright notices of the MIT-licensed code Relay includes (Mario Zechner, Prime Intellect), with Relay's own line added above them. MIT requires those notices in every copy of the software, so they are not removed. Until now no released package carried a LICENSE at all; each of the five now does (`packages/*/LICENSE`, packed by `scripts/pack-relay-release.mjs`, kept identical to the root by `npm run check:licenses`).

**Also unchanged.** Internal engineering records (this file, docs/adr, CHANGELOG-upstream.md, which is not shipped), the model catalogue Relay syncs from `PrimeIntellect-ai/prime-agent-catalog`, the `@mariozechner/clipboard` dependency and the `piConfig` manifest key are facts about how the code works, not descriptions of the product. Earlier wording stays in the git history of the public repositories: rewriting published history would break the pre-registration's commit references.

**Enforced by** `packages/coding-agent/test/upstream-traces.test.ts`: the READMEs, CONTRIBUTING, SECURITY and the shipped changelog name no other project.

**Amendment, 24 Oct 2026: Relay is closed source.** The founders decided Relay is completely closed source (the customer-journey plan). Each package's LICENSE is now Relay's own short proprietary licence: "Copyright 2026 Relay. All rights reserved. Use is subject to the Relay Terms at https://relayevals.com/terms." The copyright and permission notices that the MIT licence of the included code requires (Mario Zechner, Prime Intellect, opentui, marked) move, word for word, to THIRD_PARTY_NOTICES, which every package ships (its `files`, the packer and the package guard's rule 3 all require it). That file states the licence terms only; nothing says Relay is built on or forked from those projects. Each `package.json` says `"license": "SEE LICENSE IN LICENSE"`. `npm run check:licenses` checks the proprietary lines, that no notice was dropped, that every package copy matches, and that each package ships both files. Not done here: the public repository Relay-harness/relay still carries MIT and needs the same change.

## 2026-10-23

### D-77 Relay's self record

Decided 23 Oct 2026, step 2.5 of the build runbook, the data layer only, at the founder's direction: Home will show nothing Relay cannot point to.

**Context.** What Relay knows about a project is spread over a dozen files and two services: the blueprint, setup's record, the queue file, the run logs, the reports and the notes against them, the first-task suggestions, refine's saved entries, and GitHub. Each panel page reads its own slice. Home needs all of it at once, in one shape, and the founder's rule for it is that every line says where it came from.

**Decision.**
- **One record per project.** `buildSelfRecord(path)` (`packages/coding-agent/src/core/self/self-record.ts`) builds it for a repository path. The project is the repository's identity as Relay's queue knows it (D-05), so a worktree or a folder inside the checkout gets its repository's record. It holds:
  - `project` and `branch`, from git and the queue file;
  - `lookingAt`: what the blueprint says the project runs on, its test command and its build step or that it has none, what setup found that did not pass or was put off, and the newest check: the gates a run last recorded, the last Verify now, or setup's own run, whichever is latest;
  - `doing`: each task a run is working, with the last thing its run recorded it doing and its turn, and whether the run is still alive;
  - `needsYou`: the open items of the newest run report's "Needs you", each with its task, its kind and what to do, and the key that ticks it done on the Report page;
  - `lately`: the last 30 UTC days, the Overview's month: spend from the run logs and plans, and Relay's own pull requests merged, closed without a merge, and reverted within 14 days, by the revert rate's rule (D-56);
  - `worthDoing`: the first-task suggestions the F4 screen offers (REPO-11), each with the line that says where it came from;
  - `knows`: the lessons refine saved on this machine, each with its kind, scope, what wrote it and when. They hold for every project here, not this one alone.
- **It reads through the existing readers**, so it says what the pages say: `PanelState` for the queue and run logs, `needs-you.ts` for the report's items, `repos-view.ts` for the last gates, `computeSpend` for spend, `github-reader.ts` and the indicators' revert rule for pull requests, `suggestions.ts` for the suggestions, `learning-store.ts` for lessons. A few were opened for it: `latestNeedsYou`, `latestGates` and `revertOf` are exported; the report's "Needs you" items name their task (`taskId`); the GitHub listing also returns the pull requests closed without a merge; the suggestions take a repository that has no queue yet, and say when they were read; the needs-you reader keeps one gathered list per queue, so the Overview and a self record never let go of each other's.
- **No value without a source.** Every value names where it was read (`source`) and the moment it holds for (`at`): when a file was read, for what it says now; when setup or a check ran, for a result; when a run recorded an event; when GitHub answered. A source that could not be read leaves its part empty, and `unread` names it with why and the parts it leaves short. Nothing is guessed in its place: a repository with no queue has no spend and no pull request counts at all, not zeros.
- **The network never holds the record up.** GitHub and the suggestions (which ask GitHub for issues) get 3 seconds (`SELF_NETWORK_TIMEOUT_MS`); past that the record is built without them and says so, and the read goes on, so the next record has it. When GitHub cannot be read, the pull request counts are those it last gave in this panel, marked `stale: true` with when they were read and why; when it never has, there are no counts, only `stale` and why. A part that fails for any other reason fails alone, named in `unread`.
- **No command of its own.** The founder wants `relay` to be the only command a person types. The record is served read-only by the local panel at `GET /api/self?path=<absolute repository path>`, behind the panel's sign-in like every other route, so the panel, the tests and the later Home screen read the same thing. A path git does not place in a repository is refused with 400. There is no TUI change.

**Consequence.** Home can be built on one call, and every line it shows can say where it came from. Only reads happen: building a record writes no file and creates no queue. Lessons are machine-wide until refine keeps them per project. Ticking a "Needs you" item from Home will go through the Report page's existing route, with the key the record gives.

### D-78 Releases are signed by both founders' hardware keys

Decided 23 Oct 2026, step 1.4 of the build plan. Built switched off: nothing changes for anyone until the founders pin their keys and, later, flip the switch.

**Context.** A release was trusted because it came from relayevals.com over HTTPS and matched its own `SHA256SUMS`. Whoever can change the files in the bucket (a leaked Cloudflare token, a mistaken upload) can change both together, and the installer and `relay update` would install the result.

**Decision.**
- **What is signed.** Each release's `SHA256SUMS`, which now also lists the channel manifest (`latest.json` or `beta.json`) after the tarballs. One signature covers every file of the release, so each key is touched once per release. The signatures go beside it in `releases/v<version>/SHA256SUMS.sig`, uploaded with the immutable files before any pointer moves.
- **Format: OpenSSH signatures** (`ssh-keygen -Y sign`, PROTOCOL.sshsig), namespace `release@relayevals.com`, made with FIDO2 hardware keys (`sk-ssh-ed25519@openssh.com`, or `sk-ecdsa-sha2-nistp256@openssh.com` for older keys). The founders already know `ssh-keygen`, a YubiKey works with it, and no other tool is needed to sign. `scripts/release-trust.json` refuses any other key type. Minimum OpenSSH: 8.1 for `-Y sign` and `-Y verify`, 8.2 for security keys and `find-principals`; on macOS the system `ssh-keygen` has no security-key support, so signing uses Homebrew's openssh (`findSshKeygen`).
- **Verification runs in Node, not `ssh-keygen`.** That was the plan's candidate, but it needs OpenSSH 8.2 or newer with security-key support, which Amazon Linux 2 (7.4), RHEL 8 (8.0), macOS 11 (8.1) and slim or Alpine Node images (no OpenSSH at all) lack: strict mode would refuse to install there. The installer already requires Node 22.8, and Node's crypto checks Ed25519 and P-256, so the installer runs `scripts/lib/release-signature.mjs` (copied into `install.sh` byte for byte) and `relay update` runs the same rules in TypeScript (`utils/release-signature.ts`). Both are tested against signatures from `ssh-keygen -Y sign` and against hardware-key signatures built in the FIDO format, which the machine's own `ssh-keygen -Y verify` accepts too. It is stricter than `ssh-keygen` in one way: a hardware-key signature without the "user present" flag is refused.
- **N of M, counted by person.** The pinned list holds keys with their owner's email (`principal`), any number per person; `required` people must sign (2 by default: both founders). A person's spare key counts as that person. A signature that does not verify is set aside and counts against the release only when the rest are too few.
- **Pinned in three places, from one file.** `scripts/release-trust.json` is the source; `node scripts/sync-release-trust.mjs` writes it into `install.sh` (a block of shell variables) and `packages/coding-agent/src/utils/release-trust.generated.ts`, and `npm run check` fails when either has drifted, or when the installer's copy of the checker differs from the file.
- **THE SWITCH: `RELAY_REQUIRE_SIGNATURE`.** `1` refuses a release whose signatures do not verify, before its tarball is downloaded; `0` never does; unset takes `requireSignatureByDefault` from the trust file, which is `false`. Warn-only, a release that is unsigned or does not verify is installed with one warning, because it passed its SHA-256 checksum.
- **Dormant until keys are pinned.** The list ships empty: the founders' keys do not exist yet. With no key pinned, nothing more is fetched, checked or printed, and `RELAY_REQUIRE_SIGNATURE=1` refuses everything. Pinning keys is the first step of turning this on; from that release the publish script refuses to publish an unsigned release, and installers warn about one.
- **What a person sees.** "✓ Verified: signed by Relay" when a release verifies, and nothing else is reworded. A refusal uses the existing `INSTALL_CHECKSUM` and `UPDATE_FAILED` counts (D-72), so the site's closed list of codes needs no change.
- **Signing.** `publish-release-local.mjs --sign-key <key>` (repeatable) signs both releases of the run with each key, checks the result against the pinned list with the installer's own checker, and with `--publish` waits at the terminal for anyone else who must sign: they run `node scripts/sign-release.mjs sign` (or plain `ssh-keygen -Y sign`) and the signature is added with `sign-release.mjs add`, which refuses one that does not count. The workflow cannot sign (a CI runner cannot touch a hardware key); the publish script's equivalence check accepts `SHA256SUMS.sig` as an addition, but never its removal.
- **Key loss** is in [signing-releases.md](signing-releases.md): sign with the spare, rotate the lost key out in the next release, which old installs check against the list they already have.

**Not done.**
- No real hardware key has signed anything: tests sign with throwaway software keys and with hardware-key signatures built in memory. The founders' first signing is the first real one.
- The installer itself is not signed; the keys it carries are as trustworthy as its HTTPS download. Installed copies check updates against the keys they already have.
- A signature does not stop someone who controls the bucket from serving an older signed release (the `stable` pointer is not signed). The switch-off list (step 1.6) is the answer to a bad version.
- `relay-harness/relay-public`'s copy of `install.sh` has to be refreshed when an installer with these changes is published.

### D-79 A release reaches stable after seven days on beta

Decided 23 Oct 2026, step 1.5 of the build plan. Built switched off: the release flow is unchanged until the founders set the number of days.

**Context.** `publish-release-local.mjs` puts every release on both channels at once: `v<version>` on stable and `v<version>-beta.<run>.<attempt>.<sha>` on beta, from the same commit, in the same run. The beta channel never ran ahead of stable, so nobody used a version before everybody got it.

**Decision.**
- **THE SWITCH: `RELAY_RELEASE_SOAK_DAYS`** (or `RELEASE_SOAK_DAYS_DEFAULT` in `scripts/lib/local-release.mjs`, which is 0). Unset or 0, there is no rule and the script does exactly what it did. Set to 7, a version goes to stable only after its commit has been on the beta channel for 7 days.
- **Step one, `--beta --publish`.** Publishes `HEAD`'s beta and nothing of stable's: its tarballs and `SHA256SUMS`, `beta.json`, `beta`, `install-beta.sh` and the GitHub beta release. A beta is published once; a second `--beta` for the same run number is refused, because it would overwrite immutable files.
- **The clock is GitHub's.** When the beta pointers have moved, the script creates a GitHub deployment of the commit to the `beta` environment (`required_contexts: []`, since no status check runs any more), and marks it successful. Its `created_at` is set by GitHub, not by the laptop. The record is visible in the repository's Environments, and nothing new is uploaded to relayevals.com.
- **Step two, the stable publish.** It reads the commit's beta deployments and is refused until the first one is the set number of days old, saying on which day it may go. It is the commit that has to have soaked, not just the version number, so a merge to main after the beta starts a new beta.
  - Because main may have moved on, the publish may build an older commit than `origin/main`: only that soaked beta's own commit, and only if it is in `origin/main`'s history.
  - It then publishes stable's half only. The beta is already out, and its `install-beta.sh` belongs to the newest beta, so neither is published again.
- **`--skip-soak "<reason>"`** releases now anyway. A reason in words is required, and the release notes start with "Released to stable without its 7-day beta: <reason>". A soaked release's notes end with the day it went to beta. `--skip-soak` without the rule on is refused, as there is nothing to skip.
- **The installer check** accepts a live `install-beta.sh` rendered from the beta tag's commit as well as the stable tag's, since betas now go out on their own.
- **The gate goes between the steps.** Before promoting, run relay-bench's `runner/gate.mjs` with the stable version as champion and the beta as candidate; AGENTS.md has the commands. The script does not run it: the gate spends money.

**Not done.** No release has gone through the two steps: the GitHub deployment calls were not made, and the script was not run end to end.

### D-80 Relay's highest limits ship in the release, and a signed list can withdraw a version

Decided 23 Oct 2026, step 1.6 of the build plan. Built so that nothing changes: the shipped limits are today's, and the switch-off list is not checked until the founders switch it on.

**Context.** A queue attempt's 12 hours were a constant in `task-runner.ts`. The spend ceilings had three layers, the team's, the organization's and each repository's, but nothing above them that a release could set. And a bad version, once out, could only be replaced by a new release: nothing told the people already running it.

**Decision: the ceilings.**
- **They ship in the release.** `scripts/release-ceilings.json` holds the maximum spend per attempt, minutes per attempt, sub-agent (RLM) depth, and `egress`, reserved for phase 3 and required to be null until something enforces it. `sync-release-trust.mjs` compiles them into `core/queue/release-ceilings.generated.ts`, so they are inside the signed tarball (D-78). The packer copies them into `latest.json` and `beta.json` as `ceilings`, for anyone reading the manifest; Relay only trusts what is compiled in. The publish script's equivalence check accepts `ceilings` as a new manifest field, but never its removal.
- **They are the top layer.** `effectivePolicy` takes the release's ceilings above the team's, the organization's and the repository's. The lowest wins and ties go to the release, so no setting below can raise them. A refusal by a release ceiling says that it is the highest this version of Relay allows.
- **The time ceiling replaces the 12 hours.** `DEFAULT_QUEUE_LIMITS.timeoutMs` is the release's minutes per attempt, and each attempt is held to the time ceiling in force when it starts. The task contract shows that number.
- **The depth ceiling holds every session.** `AgentSession` clamps its RLM max depth to it, whichever source set the depth, and `/rlm-max-depth` refuses a value above it.
- **As shipped they change nothing:** no spend ceiling, no depth ceiling, and 720 minutes. A team's, an organization's or a repository's ceilings work as before. `relay queue policy` and the panel show no new row.

**Decision: the switch-off list.**
- **A signed JSON beside the release files.** `relayevals.com/harness/withdrawn.json` lists withdrawn versions, each with the reason in plain words and the version to update to, plus when it was issued. `withdrawn.json.sig` holds the release keys' signatures, made for `withdrawn@relayevals.com`, so a release signature can never pass for a list, nor the reverse (`withdrawnNamespace` in the trust file; the allowed signers carry both namespaces).
- **Published by the release script.** `publish-release-local.mjs --withdraw <version> --reason "..." [--update-to <version>]`, or `--restore <version>`, builds nothing. It reads the live list, which must verify, applies the one change, moves `issuedAt` forward, signs the list with every `--sign-key` and waits for a co-founder as a release does. With `--publish` it uploads both files and reads them back.
- **Read hourly, alongside the model catalogue (D-65).** Interactive start, the agents view and the daemon ask, and an interactive session left open asks again every hour, at most once an hour across every relay process: a plain GET with a 5 s timeout, a 256 KB cap and `redirect: "error"`. Nothing is asked offline or from a source checkout. The last good list is kept at `<agentDir>/catalog/withdrawn.json`.
- **Only a signed list counts.** A list that is unsigned, short of signers, signed by another key or for another purpose, or changed after signing is ignored with one warning, and the last good list stands. A network failure or a missing list does nothing and says nothing. A list older than the one already kept is not believed, so an old list cannot be replayed to bring a withdrawn version back.
- **What a person sees.** A withdrawn version shows one line, once a session: "Relay v0.6.130 has been withdrawn: <reason> Run /update to get v0.6.131." It keeps working; the line offers the update.
- **THE SWITCH: `RELAY_WITHDRAWN_CHECK`.** `1` turns the check on and `0` off; unset takes `checkWithdrawnByDefault` from the trust file, which is `false`. With no release key pinned the check stays off whatever the switch says, because nothing could trust a list.

**Not done.**
- The founders have to choose real ceilings; the shipped ones are today's limits.
- Nothing but the time ceiling is enforced in phase 1: `egress` is a reserved field.
- The installer does not check the list, so it can still install a withdrawn version that `stable` names. Withdrawing a version does not move `stable`; the fix has to be released, or `stable` moved back, as well.
- No list has been published, and no real key has signed one.

### D-81 Sign in first

Decided 23 Oct 2026 by the founder, step 2.3 of the build plan: a new person signs in to Relay before anything else. Built switched off: nothing changes for anyone until the founders turn it on.

**Context.** Since D-71, Relay asks for a free account only once a machine has done $20 of model work, and first run's Relay account step says "You don't need one to start". Most people never reach $20, so most machines are never signed in, and nobody can be reached. The founder chose to ask first. The website's half (relayevals.com/device offering GitHub, Google and Agent ID) is being built separately; the terminal uses the same device flow it already has.

**Decision.**
- **THE SWITCH: `RELAY_SIGN_IN_FIRST`.** `1` turns it on and `0` off; unset takes `SIGN_IN_FIRST_DEFAULT` in `core/relay-account/sign-in-first.ts`, which is `false`. Off, D-71 is the only rule and every screen, line and count is what it was. A local switch, the way D-78, D-79 and D-80 are built, and not the hourly catalogue's: the catalogue's switches can only turn something off (D-65's `claudePlan.enabled`), and turning this on is the founders' release decision, made once the website's half is live.
- **It supersedes D-71's "only after $20" while it is on.** A machine that is not signed in is asked before any work instead. D-71 stays in force beside it, and the stricter of the two decides (`spendGateState`): a machine D-71 already holds at $20 stays held, and of two graces the earlier end wins. Its heads-up at $15 does not show during the seven days.
- **A new person** is asked at once. First run opens on the Relay account (`onboardingSteps(signedIn, signInFirst)`), with the welcome and the counts notice on it: "First, sign in to Relay. It's free, and you can use GitHub, Google or Agent ID. Then you'll connect a model." Then connect a model, choose one, the spend cap and the last screen, as before; a provider already there goes straight to choosing a model. Not now, Esc and a sign-in that failed or was stopped go on to connecting a model, so the step is never a dead end; the first new prompt then waits for the sign-in, saved and sent afterwards, exactly as D-71's gate does at $20, in its own words ("Sign in to Relay", "[Enter] Sign in").
- **Somebody who already uses Relay** keeps working for D-71's seven days, with its reminder at most once a day after a reply ("Relay now asks everyone to sign in. You can keep working on this Mac until <day>. ..."), and the footer says "sign in to Relay by <day>". After that, a new prompt waits for the sign-in. Work in progress always finishes: as in D-71, only a new prompt, a new `relay -p`, an ACP prompt, an SDK program's `prompt()` and a new queue run are asked.
- **Who is new is settled once.** The first start with the switch on, not signed in, records the machine's place in the ledger after the one-time backfill settles (`noteSignInFirst`): `signInFirstSince`, and for a machine that already used Relay `signInFirstGraceUntil`, seven days on. Already used means first run was settled, the ledger had spend, or the backfill found past sessions, all read as the process starts, so this start's own first run cannot change it. `relay -p` waits for that record (the backfill runs once ever, three seconds at most) before it is asked. Until a machine's place is recorded, D-71 alone decides, so nothing is held up by a record not yet written.
- **Offline, nobody at the terminal, or CI**: as D-71. Offline (the catalogue's last attempt failed), nothing is held up and the chat says so once. With nobody there, and in RPC mode, one line on stderr ("Relay: this machine is not signed in. Run relay login at a terminal. Not blocking, since no one is at this terminal.") and the run goes on. At a terminal, `relay -p` stops with "Sign in to Relay first. It's free and takes a minute." and exit code 5.
- **Nothing new is sent.** The device flow sends the reasons it already has (`first-run` from first run, `spend-gate` from the gate, `grace` from the reminder), and the counts are D-72's names and codes: `relay.gate` ASKED, REMINDER and NOT_NOW also count the sign-in-first gate while it is on. A machine that is not signed in still sends only the anonymous counts.

**Where code reality changed the plan.**
- **A machine whose model is already set up** (a key in the environment) skips first run today, and still does; its first prompt asks for the sign-in instead.
- **`relay login --help` and `/account login`** say "asked for before you start" and "GitHub, Google or Agent ID" only while the switch is on.
- **A queue run or SDK program on a machine that never started `relay`** has no record yet and follows D-71 until a start makes one.
- **A running daemon keeps the switch it started with** for its own check-ins, as it keeps its other environment (D-72).

**Not done.** The sign-in screens were not seen in a real terminal, and the website's GitHub, Google and Agent ID choices are not live: the device flow is the one `relay login` uses today. The founder tests it end to end before the switch's default changes.

**Amendment, 24 Oct 2026.** The founder decided a Relay account is required right after install, before the first task, through GitHub, Google, Agent ID or an email link, and that it replaces D-71's $20 rule. What changed:
- **The default.** `SIGN_IN_FIRST_DEFAULT` is true: unset means on, and `RELAY_SIGN_IN_FIRST=0` turns it off, which leaves D-71 exactly as it was. While it is on, D-71's $20 is retired (D-71's amendment).
- **The first screen** is "Welcome to Relay. Sign in to start, free:" with four rows and keys, GitHub `g`, Google `G`, Agent ID `a`, email `e` (`SIGN_IN_WAYS`), and the privacy line under the title. Each starts the same device sign-in; the choice goes to the site as `?via=github|google|agentid` on the page the browser opens (`signInPageFor`), beside the prefilled code, so the site shows that button first (relayevals PR #130); the site ignores a way it does not offer, and its own choice stands. The short page on screen never carries it. Waiting is one line: "Opened your browser · or use code RLAY-7Q2K at relayevals.com/device", or, with no browser here, where to open it on another device. Try again keeps the way chosen. `/account login` shows the same four ways while the switch is on.
- **The email way** opens no browser. It asks for the address and posts it with the device code (`POST /api/device/email`, `sendSignInEmail`), which every address gets the same answer to, then says "Sent a 6-digit code to <email>. Type it here, or use the link in the email." The typed code goes to `POST /api/device/email/verify` (`verifySignInEmailCode`); a wrong one says "That code isn't right. 4 tries left.", and after five (or the site's `too_many_attempts`) "That was the fifth wrong code. Use the link in the email, or press r for a new code." The device code is polled all along, so the link in the email works too, and the next poll after an approved code links the machine. Until the site has the way (it answers 404, or 503 `not_configured`), the screen says "Email sign-in isn't available yet; press g for GitHub.", the attempt stops, and `g` (any way's key) starts another. Esc goes back to the four ways.
- **Connect AI, found not chosen** (`core/found-ai.ts`). While the person is in the browser, first run looks for an AI the computer already has, in this order: Claude Code signed in with a Claude account while the Claude plan route is on (`claude auth status`, five seconds at most, from the `claude` on the PATH or Relay's runtime; an API key, gateway or cloud login behind it is not offered, D-66); Relay's own ChatGPT sign-in, else a Codex login (`$CODEX_HOME/auth.json` or `~/.codex/auth.json`, only whether it exists); a provider's key in the environment. One question: "Found Claude Max signed in on this computer." with "Enter use it   o other AI". Enter runs the sign-in first run already had (the Claude plan's, Relay's ChatGPT sign-in, or nothing for a key). Otherwise three choices and Other…: Claude Pro/Max and ChatGPT and API key while the route is on, ChatGPT, GitHub Copilot and API key while it is off; Other… is every provider. There is no Skip row; Esc is not now.
- **The model is chosen for the person:** the model in use when it runs on the AI connected, else that AI's recommended model (`getRecommendedModels`). The model list opens only when there is none.
- **No spend-cap question and no last screen.** First run writes $25 a task and $100 a day to policies.json unless a limit is set (`setDefaultSpendCap`, keeping any ceiling already there), on finishing and on not now. The status line says "cap $25 a task" (`spendCapStatusLabel`), and /settings has a Spending limit ($10, $25, $50, $100 a task, or no cap). Words a person on their own reads say "your limit on this computer", not an organization's ceiling.
- **First run ends in the chat, on a first task** (`modes/interactive/first-task.ts`): "✓ Connected: Claude Max · Claude Sonnet 5.5", then up to three suggestions from `relay queue suggest`'s suggester ("Here are three things I can do in acme-api:" … "1–3 pick one   or just type what you want"), D-84's set-up task for an empty folder or a repository with nothing to build or test, or one line saying why there is nothing. A number picks one; it is new work, so it waits for the sign-in like a prompt (the spend gate's saved request). It is added to the repository's queue and its plan shown in the chat ("Here's the plan.", the task, the proof, the cap, "[Enter] start   [Esc] not now"); Enter starts the queue's own run attached to this terminal (D-64, `startUnattendedRun` with `attachedTo`), a working line follows it, and the receipt says what changed, the checks that passed, the cost and time, the branch or pull request, and what was not done. Anything typed instead is a prompt, and the offer steps aside. Everything is lines in the chat: no full-screen mode (the founder, 23 Oct 2026; D-86's full-screen terminal screens are not on main and are not used).
- **Who sees first run.** A machine with a model ready but not signed in now gets first run too (sign in, then its key or login is found), where before its first prompt asked. A machine signed in with a model ready does not.
- **One word for one thing.** "Connect AI" is `/connect` (`displayName` of `/login`, which still works as an older name); "Relay account" is `relay login`. The "three sign-ins" table is gone from `relay login --help`, `relay help login claude` and a mistyped `relay login <word>`, which now say it in one sentence (`CONNECT_AI_ELSEWHERE`). Shell messages say `relay login`, not `/account login`. `relay plan --help` no longer says "Nothing but the sign-in leaves the machine" (D-72 sends anonymous counts), and the quickstart no longer says Claude Pro/Max sign-in was removed.
- **Offline or nobody there** is as before: an unreachable site is one failed sign-in screen with Try again and Not now, and nothing is held up offline; `relay -p` at a terminal stops with the two lines and exit code 5, and with nobody there says once how to sign in and runs. Nothing waits on a sign-in.

**Not done.** The website's half is relayevals PR #130 (Google, Agent ID, the email way and `?via=`), not deployed when this was built: until it is, the email way says it is not available yet, and `?via=` is ignored. No real sign-in, model, GitHub or relayevals.com was used: the screens were drawn in a scratch tmux with a scratch HOME and a fake device-flow server, and the first task was worked by the real supervisor with a scripted agent. The trial still starts at the first sign-in (D-71), not on first use of a Pro feature (the plan's P2). A set-up task picked in an empty folder has no idea to build from; the person can type one instead.

**Amendment, 30 Oct 2026 (D-107, the founder's decision 4).** On a Claude or ChatGPT plan (a chat model of `claude-plan` or `openai-codex`), first run writes no dollar cap and the status line says none: a task's budget is a share of the plan, 25% of each 5-hour window with 20% of the week kept, and the status line's right side shows the plan meter instead. "$25 a task and $100 a day" is written, and "cap $25 a task" shown, only with an API key. The first task's plan says "At most 25% of your 5-hour window" on a plan.

### D-82 Typing `relay` opens a Relay window at a desktop

Decided 23 Oct 2026 by the founders, steps 2.4 and 2.6 of the build plan (decision D2: the first run and Home in a window). Built switched off: nothing changes for anyone until the founders turn it on.

**Context.** People are to type one thing, `relay`, and do everything after it by clicking or by typing in their own words, simple enough for someone who has never coded. A terminal is where Relay lives today, and the right place over SSH or on a machine without a screen. At a desktop, the founders want the first run and Home in a window that looks like relayevals.com.

**Decision.**
- **The launcher rule.** `relay` typed alone, at an interactive terminal (stdin and stdout both a TTY), in a graphical session (a macOS desktop, or `DISPLAY` or `WAYLAND_DISPLAY` set on Linux and the other Unixes) and not over SSH (`SSH_CONNECTION`, `SSH_CLIENT`, `SSH_TTY`, `MOSH_CONNECTION`), opens the window. It never opens a browser in CI, without a terminal at both ends, or when anything at all was typed after `relay`: a prompt, a flag or a command is the person asking the terminal for something. Windows stays in the terminal until the native window exists. The rule is `windowLaunchDecision` (`packages/coding-agent/src/cli/window-launch.ts`).
- **One line in the terminal.** "Relay opened in your browser. Press Enter to stay here instead." Enter closes the window's server and goes on into the terminal exactly as before. Ctrl+C or closing the terminal closes it and ends. Nothing the server would print reaches the terminal.
- **The window is the local panel.** The same server as `relay panel` (127.0.0.1, its one-time link swapped for a `SameSite=Strict` cookie, the host check, changes only from its own page), started by this `relay` on a free port, with new pages: `/window`, its script (a second bundle built from `panel-client/src/window/` into `client-bundle.generated.ts`) and its stylesheet. The link lands there with `to=window`, the only landing it takes besides a chat. It is not announced as the machine's panel (DASH-14): it lives as long as the `relay` that opened it, and `relay panel` still starts or opens the machine's own.
- **It opens in the default browser.** A real native window app is a later phase.
- **relayevals.com's look.** The landing page's tokens, as hex: ground `#08080a`, surface `#0f1012`, hairlines `#212227`, outlines `#383a42`, text `#f2f3f7`, greys `#acafb9` and `#878a97`, Relay blue `#6ea9ed`; the site's light tokens when the browser prefers light, as the site does. Square corners, a white primary button and an outlined one, the site's carabiner and RELAY wordmark. Geist for reading (headings 600 with tight tracking, text 400), Geist Mono for the small uppercase labels, Geist Pixel for Relay's own big words. The fonts are the site's own @fontsource 5.3.0 files (Latin), committed in `panel-client/fonts/` with their SIL Open Font License and served by the panel at `/assets/fonts/`; the page's policy adds `font-src 'self'` and still loads nothing from another host. A test holds the tokens, the square corners, and WCAG AA contrast in both themes.
- **Keyboard and mouse on every screen.** Every choice is a button: Tab, Enter and Space as everywhere, up and down between the choices of a list as in the terminal, Esc back, ? for the keys of the screen. Focus is drawn in Relay blue; the header's mark is labelled for screen readers; the layout holds at phone width (16 px gutters under 768 px), as the site's does.
- **THE SWITCH: `RELAY_WINDOW`.** `1` turns it on and `0` off; unset takes `WINDOW_DEFAULT` (`core/window/switch.ts`), which is false. Off, `relay` opens the terminal exactly as today and the panel serves none of the window's pages, script, stylesheet, fonts or routes (404), and its link lands on the panel as before.

**The first run, screens 1 to 5** (the founder-approved "Relay First Run" canvas, its words as drawn):
- **Welcome.** "Hi, I'm Relay." in Geist Pixel, "Let's build your idea.", Start.
- **Sign in** (D1). GitHub, Google and Agent ID each start Relay's own device sign-in (`RelaySignIn`, the panel's `relay/sign-in` route): the browser opens relayevals.com/device with the code filled in, the window shows the same code and the machine's name to compare, and goes on by itself once the machine is linked. Signed in already, the step is passed over.
- **Connect your AI.** Claude, ChatGPT, GitHub Copilot, a key, "I don't have one", in the terminal's first-run order. ChatGPT and Copilot are the panel's provider sign-ins, a key the panel's masked key field (Anthropic, OpenAI, Google Gemini), each tested with one short request as everywhere in Relay. Claude Pro/Max runs `relay login claude`'s own steps without its browser sign-in (`runClaudePlanLoginCommand` with `interactive: false`): a Claude login already on this computer connects; a signed-out Claude says that signing in to Claude opens from a terminal for now. (Amended by D-85: a signed-out Claude now signs in from the window.) With a model already able to run, the step says so and is passed over. When no default model is set, the one Relay recommends for the connected provider is chosen (`setup/model`), as the panel's Get started would.
- **About you.** Build my idea, improve what I have, help with my daily code, learn to build.
- **Your idea**, in the person's words. "What I heard" is their own sentences said back in the second person ("my yoga classes" becomes "your yoga classes"), worked out the same way on the page and in the record, never by a model. "Do you have any of it already?": start fresh, it's on GitHub (a repository), a folder on this computer.
- **The About you record.** One file per person, `<agentDir>/about-you.json` (0600): the goal, the idea and what was heard, what they have, what they call it (the idea's first sentence until they name it), and, once the first run sets it up, the project. Every answer keeps its source and time. `GET /api/window` and `PUT /api/window/about-you` read and change it; the audit log records which answers changed, never the words. Relay's self record (D-77) shows it as its `aboutYou` part while the window is on, and the window's About you page shows each answer with where it came from and lets the person change any of them.

**Not done.** A native window app. Windows. The terminal versions of the same screens, built separately with the same words. Claude's browser sign-in from the window (done in D-85). Google and Agent ID on relayevals.com/device (steps 2.1 and 2.2): until they are built, all three rows open the same page, which offers GitHub.

### D-83 Home is the checklist, and the first run sets the project up and plans it

Decided 23 Oct 2026 by the founders: Home is direction A on the Relay Self canvas, "the checklist", and the first run ends with Relay setting itself up and a first plan (steps 2.4 and 2.6, behind the Relay window's switch, D-82). Built switched off with it.

**Relay sets itself up** (screen 6). One line for each thing it does, in plain words, then each one as it is done, through the code that already does it (`packages/coding-agent/src/panel/window-project.ts`):
- **A home for it.** Start fresh: a new folder, `~/Relay/<the project's name>`, saved with git, its first version holding the memory (committed with the person's git name, or "Relay" when git has none). On GitHub: the public repository, cloned by the panel's clone job (`relay init --repo <owner/name> --yes`). A folder here: used as it is when git already saves it; a plain folder is refused with "Start fresh instead", since Relay only works in a git repository.
- **Every version saved.** Git, and a branch per task, as the queue always works.
- **A memory.** What the person is building and their About you answers, in a block of Relay's own in the project's instructions file (AGENTS.md, or CLAUDE.md when that is the one it has), the file Relay reads at the start of every session and when it plans (`core/self/memory-file.ts`). Writing it again replaces only the block. In a repository that was already there it is written and not committed (D-09: the repository is the person's).
- **Checks.** The panel's own setup job (`RepoJobs`, as Add a repository runs it), which works out how to install, test, lint and build the project and writes its blueprint. With nothing to test, the line says so.
- **A spending limit.** The first run's cap, as the terminal's first run writes it (`proposedSpendCap`, `writeSpendCeilings`): $25 a task and $100 a day unless the person already set one.
- **Not listed: "the right skills" and "apps it will need".** Relay cannot choose skills or connect apps for a project yet, so the screen does not say it does.

**The first plan** (screen 7). The queue's own planner on the person's words (the panel's plan job, `relay queue plan --file`), its tasks in plain words. A task shows a time ("about 15 min") only when this computer has finished at least three tasks of the same size (the middle of their attempts' times), and the planner's size in words ("a small step") otherwise. Start runs the queue as the panel does, held to D-64 (on Free, a second click after saying the run lives while the `relay` in the terminal is open). Change the plan takes the plan's tasks back out and goes back to the idea; the plan is made again from the changed words. Anything typed under it is added as a task. For someone who codes every day the step is the repository's first-task suggestions (`relay queue suggest`) instead, one or all of them.

**Home, the checklist** (screen 8). One line per thing in four groups, NOW, NEEDS YOU, DONE and NEXT, each with its time or one action (Done for a Needs you item, Start for the first waiting task, Add for a suggestion), under the project's name in the person's words and the AI and the spending limit on the right. It is built only from Relay's self record (D-77), read again every five seconds and redrawn only when what it says changed. Every line is a button that opens to where it came from and when (a click, Enter or s), and what the record could not read is listed at the bottom with why. Commands are shown as people typed them: Relay's own JUnit wrapper around a test command (D-45) is taken off, and nothing else (`core/self/typed-command.ts`).

**The self record grows three parts, while the window is on only:** `waiting` (the queue's waiting tasks, in its order), `done` (the tasks verified in the last 30 days, with their pull requests) and `settings` (the default model, and the spending limit with its file). With the window off, the record is as D-77 left it.

**A later `relay`** opens the window on Home for the project the first run set up.

**Not done.**
- A brand-new project cannot start its plan: the queue verifies every task with the project's own checks, and an empty project has none, so the plan says so and Start is off. Closing that needs a first check for a new project, which Relay does not make yet.
  - **Amended 23 Oct 2026 (D-84):** behind its own switch, a new project's plan now starts with Relay's set-up task, which makes that first check, and Start works.
- Skills and apps for a project, and their setup lines.
- "Just chat" on the daily-coding plan: the chat is the terminal's.
- Home has no NEEDS YOU line that does not come from a run report, and none of the HomeRows mockup's "Knows" line.
- Notifications ("I'll tell you when it's ready"): Home shows it instead.

### D-84 A new project's first step sets it up so it can check itself

Decided 23 Oct 2026, the founder's brief after D-83's "Not done": the most important gap in the new first run. Build my idea → No, start fresh → the first plan had Start greyed out, because the queue verifies every task with the project's own test, lint or build commands (D-09) and an empty project has none. Built switched off: nothing changes for anyone until the founders turn it on.

**THE SWITCH: `RELAY_FRESH_SETUP`.** `1` turns it on and `0` off. Unset, it follows the Relay window's switch (D-82, `RELAY_WINDOW`), whose first run is where a person with an idea and no code arrives, and which is off by default (`freshSetupEnabled`, `core/queue/fresh-setup.ts`). It lives in the queue, not only in the window, because the queue is where the gap is: the terminal's `relay queue plan` in an empty repository gets the same first step when it is on. Off, a plan, a run and the window are exactly what they were, and a set-up task already in a queue is a task like any other, which waits for a check.

**What a new project is** (`isFreshProject`, `isEmptyProject` in the supervisor's `set-up-task.ts`). Its base branch tracks nothing to build or test: only AGENTS.md, CLAUDE.md, a README, a LICENSE, .gitignore, .gitattributes and Relay's own `.relay/`, which is what Relay's start-fresh folder (D-83) and a new GitHub repository hold. And its blueprint, if it has one, names no test, lint or build command. A base git cannot read is not new: nothing is called empty that was not seen to be.

**The set-up task.** On a new project, `relay queue plan` (and so the window's plan job) adds Relay's own task first in the plan, before the planner's tasks, and every planned task that builds on nothing builds on it (`addPlannedTasks`). The planner is told so, and not to plan a set-up task of its own (`SET_UP_PLAN_NOTE`). A queue that already has a set-up task not taken off it gets no second one: the new plan builds on that one. Its words (`SET_UP_TITLE`, `SET_UP_BRIEF`):
- **Title:** "Set up the project so I can test every change".
- **The stack**, the simplest that fits what the person described, unless the request names a language or framework: a small website is HTML, CSS and plain JavaScript that open in a browser with no build step, its logic in JavaScript modules so it can be tested without a browser; an app that runs in a browser is the same, with its logic and saved data in modules; a script or a command-line tool is a Node.js script. Node.js 22 or newer is always there, because Relay runs on it (`install.sh` requires 22.8), and its built-in test runner, `node --test`, needs no packages. Another language only when the request names one or the idea needs it, with its standard test runner.
- **The files:** a README that says in two or three plain sentences what it is and how to open or run it, a .gitignore, and a first small working piece of the idea.
- **A test command** that runs and passes, with at least one real test, where Relay's setup finds it: package.json's `test` script ("type": "module", "test": "node --test" for Node.js).
- **Packages:** none from the internet unless the idea cannot be done well without them; then they are in package.json with a committed lockfile, and the README says plainly which and why.
- It is sized small, low risk, several new files with no tests yet (`SET_UP_PROFILE`), so routing asks the Decider nothing for it.

**Its own check: Relay's setup runs again** (`checkSetUp`, `verifySetUp` in `supervisor.ts`). When the session ends, the supervisor commits the worktree and checks scope as for every task, then runs Relay's setup on the commit: the same detection that sets every repository up (`detectBlueprint`), reading the project's files for its commands and trying each in a clean checkout of the commit, with no model pass, so what it finds is what the project's own files say. The task is verified when a test command passes there, and, when the command counted its tests (JUnit), at least one passed. The commands setup kept are the project's checks from then on, kept on the task (`setUpChecks`), and the run logs "t0001 set the project up: the tasks built on it are checked with `npm run test`" and a `setup.found` event. The agent is told this check instead of a list of gates, and D-75's request check is skipped for it: its part is Relay's own words, and its check is setup's.

**Only that task runs without checks** (`bringsChecks`). In a run with no gate (REPO-12), the queue takes a task chosen to fix a failing command, as before; the set-up task, only while the switch is on and the project is new (`SupervisorOptions.setUp.fresh`); and a task built on a verified set-up task. Every later task is checked as every task is: the queue's own gates, then what setup found on the set-up task's commit (`withSetUpChecks`), in a clean checkout of its own commit, which has the project because it starts from the set-up task's branch. A task that does not build on the set-up task starts from the empty base, has no check, and waits, as before. Nothing is merged into the base branch, and the blueprint in the main checkout is not changed: the checks travel with the task.

**When it fails twice** it is parked with one plain sentence, whatever stopped it: "Relay couldn't set the project up so it can test every change (second try)" (`SET_UP_PARKED_REASON`). What happened stays in its history and its report. The tasks built on it are neither parked nor moved onto the empty base, as D-74 would: they wait for it (`settleOrphanedDependents`). A run that finds nothing else to do says the same sentence and `relay queue retry <id>`. In the window, Home's NEEDS YOU shows "I couldn't set the project up so I can test every change." with one action, Try again, which sends the task back and starts the run (two clicks on Free, D-64), in place of the report's items about it, and NEXT offers no Start meanwhile.

**The window.** Setup's Checks line on a new project says "the first step of the plan: Relay sets the project up so it can test every change, then checks each one" instead of failing. The plan shows the set-up step first, says "Step 1 sets the project up so I can test every change: a simple way to build your idea, its first files, and a test that passes. If it needs anything from the internet, I'll say so." and "After that, I check every step with the project's own tests before it counts.", and Start works (`readWindowPlan`'s `setUp`, no `cannotRun`). Anything typed under the plan builds on the set-up task (the panel's add takes `after`, as `relay queue add --after` does). With the set-up task set aside, the plan says "I couldn't set the project up so I can test every change. Try it again from Home." and Start is off.

**Not done.**
- No real model run: the set-up task was tested with scripted sessions, never with a model choosing a stack.
- A task added later from the terminal (`relay queue add` without `--after`) in a new project still starts from the empty base, and waits for a check.
- After a person merges the set-up task's branch, the main checkout's empty blueprint is not detected again, so tasks that do not build on the set-up task still have no check; those that do keep its checks.
- The terminal's own first run and Home (another builder's) show the report's words for a parked set-up task, not the window's line.

**Amendment, 24 Oct 2026 (D-81).** The terminal's first run offers this set-up task in an empty folder, or a repository with nothing to build or test, as its first task in the chat. Picking it makes the folder a git repository with one empty commit when it is not one, adds `SET_UP_TASK` to its queue, and starts that queue's run with `RELAY_FRESH_SETUP=1` in the run's environment, unless the person set it to `0`, so the task is checked by Relay's setup as above. The switch's default is unchanged everywhere else.

### D-85 Claude signs in from the Relay window

Decided 23 Oct 2026 by the founders: "Connect your AI → Claude" works from the Relay window, so a person never types `relay login claude` in a terminal. Built behind the window's switch (D-82): nothing changes for anyone until it is on.

**Context.** D-82's window connected Claude Pro/Max only when Claude was already signed in on the computer, and otherwise asked for `relay login claude` in a terminal, because that command runs Claude's own browser sign-in, `claude auth login --claudeai`, on the terminal. Read from the Claude Code binaries 2.1.251, 2.1.283 and 2.1.303 (the route pins 2.1.286, between them), `auth login` needs no terminal: it prints its sign-in page's address, opens the browser itself on a page that comes back to Claude's own listener on this computer, reads a pasted `<code>#<state>` from its input at the same time (the code Claude's page shows when it was opened from the printed address), and exits 0 on "Login successful." or 1 on "Login failed: …". Nothing in it asks whether its input or output is a terminal.

**Decision.**
- **The window runs the terminal's steps.** Choosing Claude runs `relay login claude`'s own steps (`runClaudePlanLoginCommand`) with a `runLogin` of the window's (`core/claude-plan/login-without-terminal.ts`): the same binary, arguments, scrubbed environment and folder, with Claude's output read instead of shown and a pasted code written to it instead of typed. Claude opens its sign-in page in the browser; the window waits and goes on by itself once Claude is signed in; the check and the model switch are the terminal's. Claude keeps the login, Relay stores only its marker and never sees the password or a token, and nothing about how Relay presents itself to Anthropic changes (D-66). Signed in already, nothing opens: Claude connects at once, as before.
- **The words.** "Sign in with your Claude account", "Claude's sign-in page opened in your browser. Sign in there, and this window goes on by itself.", "Didn't open? Open Claude's sign-in page" (the address Claude printed; following it also shows a field for the code Claude's page then shows), Cancel, and "✓ Claude connected". A failure says what happened and the one thing to do next, never a command to type: the terminal's own sentences with their commands taken out ("Try again, and finish signing in on the page that opens.", "To use an Anthropic key instead, choose A key."), with Claude's own reason under it as "Claude said: …" when it gave one.
- **Stopping.** Cancel, the window closing, or 15 minutes on the page stop Claude's sign-in (SIGTERM, then SIGKILL after two seconds); its listener closes with it, nothing is saved, and choosing Claude starts a new one.
- **The code.** A pasted code goes to Claude only after it is seen to be a whole one, and nowhere else: not into the view, the audit log or an error.
- **Routes.** `DELETE /api/window/claude` stops the sign-in and `POST /api/window/claude/code` sends a code, beside D-82's `GET` and `POST`.

**Not done.**
- The local panel's Get started (`relay panel`, outside the window) still says Claude Pro/Max signs in from a terminal.
- Over SSH or without a display Claude cannot open a browser on the person's screen; the window does not open there either (D-82).
- The flow was read from the binaries and run against a fake Claude in the tests, never against Claude's servers: the founder's own sign-in is the first real one.

### D-88 Every queue task runs on the release it started with

Decided 23 Oct 2026, step 0 part A of the v6/v7 build: the v6 box "Running release = base + overlay, pinned at task start". Built switched off: with the switch off, records are written and nothing a person sees changes.

**Context.** A task's attempts can run on different Relays. A retry (D-11) usually runs later in the same run, but an attempt a stopped run cut short resumes in the next run (D-40), as does one after a pause (DASH-10) or a provider's usage limit, and a person may update Relay in between. The model catalogue is downloaded hourly, outside the signed release (D-65), so a model's prices and windows can change between two sessions of one task. The lessons refine saves change as other tasks learn. Nothing recorded which Relay, catalogue or lessons an attempt ran with: not the run's start, the attempt, the report or the session.

**Decision.**
- **The release identity** (`core/queue/task-release.ts`):
  - `version`, and `build`: the build id the daemon already names itself with (`getDaemonRuntimeIdentity().buildId`: `RELAY_BUILD_ID` from `relay.sh`, else the `git describe --tags --always --dirty` the bundler compiles in, else `release-<version>`). The release scripts stamp nothing new; D-78's signatures cover the tarball that carries the bundle.
  - `catalog`: whether the process read the bundled catalogue alone or with its last good download, its prices' day, and the download's SHA-256 (now kept on the catalogue view).
  - `lessons`: the global lessons the task's sessions are given, read through the same gate a session reads them through and in the task's learning arm (TEAM-15). They are named by their ids (the store's own, `memory:build_command`), their count, and their `hash` as the learning gate's `listActiveLessons` names a set (D-90, PR #216): each lesson's hash over what it tells a session, then one over the sorted `[id, hash]` list. It is computed here the same way, checked against a vector from #216's own code, and it is the hash the Release line shows. The lessons themselves go in `<queue>/lessons/<sha256>.json`, named by the SHA-256 of everything given (refinements included), 0600, one file per distinct set, checked against its name when read; `queue.json` carries only the count and the hashes.
  - `model`: the catalogue's entry for the task's routed model as the task started, only the fields a catalogue may set (reasoning, thinking levels, input, prices, windows), never its transport. A Claude plan model's entry is the anthropic one under the same id.
  - `id`: a short hash of version, build, catalogue and lessons.
- **Pinned by the supervisor when the first attempt starts** (`SupervisorOptions.release`, `Task.release`): after routing, so the model and the learning arm are fixed, and before the worktree. Every later attempt is checked against the pin at the same point, so a retry, a resume after a stopped run, a pause or a usage limit all are. The engine stores and compares; the queue command supplies the pinning (`QueueReleasePinning`). A run is one `relay queue run` process, whoever started it (the terminal, the panel, the remote agent, a schedule), and all its attempts run on its own code, so only a later run can meet a different release. The daemon's session workers never run queue attempts.
- **A different release** (version or build) is recorded on the task (`release.mismatches`: the attempt, when, the version and build), whatever the switch says. With the switch on, the task is held instead of going on with two versions mixed: it is parked with one plain sentence, "it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits rather than finish on a different version; `relay queue retry t0003` carries it on with 0.6.122", without spending its attempt, and the tasks built on it wait for it rather than move on as D-74 has them do after a parked task. A pinned lessons file that cannot be read holds the task the same way.
- **`relay queue retry` pins again.** A retry is a person's decision to go on, so it clears the pin, and the next attempt is pinned to the Relay and lessons that run it. A held task keeps its attempts, since none was spent, and is told what it would have been told.
- **With the switch on, the pin is what runs.** Every session of the task is given the pinned lessons in place of the store's global ones (`pinnedLessons` on `AgentSession`); the session's own local state is still overlaid. The task's model keeps the pinned catalogue fields, except a field a person set in models.json, which stands as it does today.
- **Where it shows:**
  - the task's report and its pull request body: one line at the end of "Cost and models", "Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, 4 lessons (sha256 1a2b3c4d5e6f).", one per release when a run's tasks had several. Switch on only.
  - the run's log: `release.pinned` and `release.held` events, which the panel's run timeline and the report's timeline put in words ("Pinned to Relay 0.6.121 (build) with 4 lessons, for every attempt", "Held: …"). Switch on only.
  - `run.started` records the run's release (version, build, catalogue). Always: a record nothing displays.
  - every new session's header records `relayVersion`. Always: a record nothing displays.
  - Relay's self record (D-77): each task in `doing` names its pinned release, its lessons' count and hash, and how many attempts met another release, with the queue file as its source. Switch on only.
  - `relay queue list --json` leaves the pin out while the switch is off.
- **THE SWITCH: `RELAY_PIN_TASK_RELEASE`.** `1` turns it on and `0` off; unset takes `PIN_TASK_RELEASE_DEFAULT`, which is false. Off, the pins, the lessons files, the mismatches, `run.started`'s release and the session header's version are written, and no log line, run-log event, report line, panel or self record field, prompt or model value changes.
- **Amended 23 Oct 2026 (D-90, D-91):** now that both are merged:
  - The pinned lessons are the ones the learning gate's `listActiveLessons` lists, with its ids and hash, so with the gate on a held or expired lesson is not pinned. The hash this file computed the same way is gone. The snapshot keeps each listed lesson as the store holds it; a lesson that changes between the two reads is read again, up to three times, and a pin that still cannot be made leaves the task unpinned, as before. An `off` task is pinned to no lessons, named as `listActiveLessons` names an empty set.
  - The release names the relay.arch Relay was built with (`arch`: its version and hash, from `relayArch()`). It joins the `id`, the `release.pinned` event and the Release line: "Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, architecture version 2 (sha256 7da56b476aef), 4 lessons (sha256 1a2b3c4d5e6f)." A pin made before has no `arch`, and its line says nothing of it. This answers the first of D-91's "Not done": capabilities are still not counted per architecture.
  - A pinned session's subagents are given its pinned lessons too: they travel with a subagent's options, as its fixed model does (D-46). A queue task's subagents already got them, since the queue builds each session of a task, subagents included, with the task's own options.
  - With the switch off nothing a person sees changes, as before.

**Where code reality changed the plan.** The session header's version also reaches the daemon's `get_session_header` reply, as one more optional field of the header it passes through. The declared wire types and `DAEMON_SCHEMA_REVISION` are unchanged: an older client ignores the field, and an older daemon's header lacks it (backward-compatible).

**Not done.**
- Only the global lessons a session's system prompt is given, and its subagents', are pinned. A Python kernel reads the global store itself, so it reads today's: giving it the pin needs a read-only view in `rlm/harness.py`, whose saves write back the whole file they read. Refine still plans and writes against today's store, so a global lesson a pinned session writes does not show in its own prompt.
- Only the task's own model's catalogue entry is pinned, not the Decider's, and a model the catalogue drops is not brought back from a pin.
- Lessons files are not pruned with the queue's history.
- `listActiveLessons` does not sweep expiry itself (a session's start does), so a lesson past its date that no session has swept yet is still pinned.
- With this switch and the learning gate both on, a session given the pinned lessons does not read the store as it starts, so the gate's start-of-session housekeeping (expiry, the kernel's inbox, recording which lessons the session used) waits until it refines.
- No real update mid-task was tried: the tests change the release a process reports.

### D-89 Queue tasks work in E2B

Decided 23 Oct 2026 by the founder, v6/v7 step 0, part B. The brief first asked for a local OS sandbox on this machine (Seatbelt on macOS, bubblewrap on Linux, a local allowlist proxy). The founder changed it the same day: "developers only care about the result", so a queue task works in an E2B sandbox and the QA is better; the simplest and best developer experience beats the safest one. Built switched off: nothing changes for anyone until it is turned on.

**Context: where the agent's work ran (harness origin/main 4eb70c675).**
- A queue task's session has one built-in tool, the Python kernel (`python -m rlm.repl`), started as a child of Relay with Relay's whole environment (`kernel/repl-manager.ts`). Everything the agent does runs in it or under it: Python, `bash()` (`rlm/bash.py`), file writes and edits (the `edit` skill is Python), package installs, the stdio MCP servers it starts (`rlm/mcp.py`, which also reads `auth.json` for a server's sign-in), and the person's environment store (`rlm/environment.py`).
- Subagents (`rlm.run`) are sessions in Relay's own process, each with a kernel of its own, in the same folder.
- The in-session gates (`autonomous.ts`) run the blueprint's commands as child processes, with Relay's environment.
- The supervisor runs `initialize` and `maintenance` in the task's worktree before each attempt, and the checks in a clean checkout, here or in an E2B sandbox through Relay's broker (D-50), on a team's runner (D-69, D-70).
- Model calls are made by Relay's process; the kernel asks for them over its protocol (`host_request`). The interactive chat, `!command`, `relay -p`, the daemon, ACP and extensions run the same way.
- Child processes are killed when Relay exits (`shell.ts`, D-67), not when a task ends; `rlm.harness` can write the global learning store.

**Decision.**
- **THE SWITCH: `RELAY_E2B_TASKS`.** `1` turns it on and `0` off; unset takes `e2bTasks` from the global settings only (a repository's `.relay/settings.json` is not read for it), then `E2B_TASKS_DEFAULT` (`core/sandbox/e2b-tasks.ts`), which is false. Off, a queue run is exactly what it was.
- **The person's own E2B key.** `E2B_API_KEY` in the environment of `relay queue run` (and `E2B_API_URL` to point elsewhere). The harness calls E2B's control plane itself (`core/sandbox/e2b-api.ts`): create (secure, no auto-pause), extend, describe, snapshot, kill, delete a snapshot. The key goes only to E2B's API, in its header. On without a key, the run says one sentence, "E2B is on for queue tasks, but no E2B key is set (E2B_API_KEY), so tasks run on this machine as before", and runs as before. Relay's broker and its sign-in are not involved: a person's sandboxes are billed to their account, and books nothing to Relay's.
- **What runs in the task's sandbox:** the session's kernels, the parent's and every subagent's, and so everything that runs in them; and the in-session gates. **What stays here:** model calls, the session, its checkpoints, the stuck and request checks, the Decider, the supervisor's git work, commits, pull requests, and the chat in a terminal, which is not touched.
- **How a task's tools reach E2B.** The kernel manager takes a launcher (`KernelLauncher`, `kernel/shared.ts`): instead of a child process, the kernel is a process in the sandbox started over envd's streaming `process.Process/Start` with its stdin open, its protocol frames read from that stream, its requests written with `SendInput`, and its kill sent with `SendSignal` (`RemoteKernelProcess`, `core/sandbox/task-sandbox.ts`). It has no local pid, so nothing here signals or reaps a local process for it. Host requests, model calls among them, come back to Relay's process exactly as they do from a local kernel. Gates go to the sandbox through `AutonomousGateRunner`.
- **The sandbox's environment.** Only the RLM depth and maximum depth, the shell (`/bin/bash`) and its prefix, and the session folders, moved to folders of the sandbox's own. No provider key, no token, no websearch key, none of the person's environment variables, and no path to Relay's folder or its sign-in store. The session's Python skills go as source on the kernel's `PYTHONPATH`; they need no install.
- **The template.** D-50's template, built in the person's account by the same check runner (`SandboxCheckRunner`, now driven by a broker or by `DirectSandboxControl`): the commit's tracked files, `initialize`, Playwright's Chromium when named, and now Relay's Python runtime (uv, Python 3.11, the runtime's hash-pinned lock, the runtime with no dependencies). The runtime's identity is part of the key, so a Relay release builds it again. Templates are kept in `~/.relay/agent/e2b/templates.json`, three per repository; an older one's snapshot is deleted.
- **An attempt's sandbox.** One per attempt, from the template of the worktree's commit, brought to the worktree as it is, uncommitted work included (a temporary index's tree, never the worktree's own index), with a baseline commit there and `maintenance` run there. The supervisor runs neither `initialize` nor `maintenance` in the worktree here (`SupervisorOptions.runnerPrepares`). The attempt's prompt and the system prompt name the sandbox's folder (`/home/user/repo`), where its commands run.
- **How the work comes back.** After every cell, after every gate, and once more when the attempt ends, a script in the sandbox lists each path that differs from the baseline, or did since, with its blob hash; Relay fetches the changed ones and mirrors them into the task's worktree (`core/sandbox/task-sync.ts`). So the worktree here always holds the work, and everything that reads it (checkpoints, BLOCKED.md, the request check, the commit, the pull request) is unchanged. Nothing ignored comes back, nothing in `.git`, no path outside the worktree, no write through a link here, and a link only when it points inside. The session's own harness store comes back to its folder; the global learning store's writes stay in the sandbox and are dropped. A last bring-back that fails ends the attempt with an error, so a worktree that may be missing work is never verified.
- **No fallback for the agent.** An attempt whose sandbox cannot be started or set up ends with "E2B could not start this task's sandbox: <why>" and is retried, then parked, as a failed attempt is (D-11). It never runs on this machine instead: the switch says where the agent works.
- **Checks.** With the switch on, checks run in a fresh sandbox from the same template, as D-50's do, and still here when the blueprint names secrets, the person's variables apply, or a test gate needs services. A runner the blueprint names (D-69) still wins.
- **Task end and no leftover billing.** The task runner closes the sandbox when the attempt ends, however it ends, including a stop, a pause, a cancel, a time limit and a thrown error; closing kills it, and every process and subagent kernel in it with it. Each sandbox is created with a short E2B timeout: a check's is 30 minutes and a build's 45, as D-50's; a task's is ten minutes, pushed back every three while the attempt works. Every sandbox made is listed in `~/.relay/agent/e2b/live.json` until it is killed, and a run kills those a gone process left.
- **Cost.** E2B bills by the second for CPUs and memory. Relay reads each sandbox's size from E2B and prices it at E2B's published rates ($0.000014 per vCPU-second, $0.0000045 per GiB-second, read from e2b.dev/pricing on 23 Oct 2026; `e2b-pricing.ts`). A run says the rate when it starts and, once the queue has verified three tasks, an estimate for the waiting ones from the middle of their times. Each attempt logs its sandbox's minutes and cost and writes an `attempt.sandbox` event; a check's `check.sandbox` carries its `usd`. The run report shows an E2B column beside each task's model spend and a total under Cost, only in runs where a task had one, and the panel's timeline names each attempt's sandbox. Every amount says it is an estimate.

**Dropped: the local OS sandbox.** The Seatbelt profile, bubblewrap and the allowlist proxy were researched (rule order, network and keychain behaviour were tried with `sandbox-exec` on macOS 26.5), and no code was written before the change of direction, so there is nothing to keep switched off.

**Where code reality changed the plan.**
- **The kernel, not separate tools.** The queue's agent has no separate bash, read, write or edit tools to move: its one tool is the kernel, which does all of them. Moving the kernel moves them all.
- **The person's key, not Relay's broker.** The broker's `/checks` is a 30-minute sandbox with Relay's quotas; an attempt runs for hours. The founder's "without an E2B key" is the person's key.
- **No kernel snapshot in E2B.** The namespace snapshot is a file on this machine; a resumed attempt keeps its conversation and files and starts a fresh kernel.

**Not done.**
- Never run against E2B itself: every test drives a fake E2B whose sandboxes are local folders (`test/fixtures/fake-e2b.ts`). The envd stdin calls and the timeout endpoint are written from envd's `process.proto` and E2B's OpenAPI spec. The founder's first run with a real key is the first real one.
- The sandbox's git has no history: `git log` shows Relay's two commits. A task that needs the history must read it on GitHub.
- MCP servers that need a sign-in stored on this machine cannot sign in from the sandbox.
- E2B's Hobby plan ends a sandbox after an hour.
- The interactive chat, `relay -p`, the daemon's chats and ACP stay on this machine, with Relay's environment, as before; so does D-84's setup check.

### D-90 Safe local learning: lessons are proposals, and a local gate lets them in

Decided 23 Oct 2026, v6/v7 step 0 part C, the v6 boxes Local learning (local loop, taint check, local gate, tenant review) and Lesson proposals. Built behind a new switch that is off by default; the founder asked that it stay light: lessons that help go live with no extra step, a held one is one line with Keep and Forget, replay is optional, and nothing new is asked in the chat.

**Context.** Refine saves lessons (a summary, a rationale and edits, `refinement.ts`) straight into this machine's store, `~/.relay/agent/harness/harness_state.json`, which every later session reads. A lesson recorded no model and no taint, had no expiry, and was applied, not proposed. Refine's model calls spent outside every budget. The Python kernel could write the store directly (`relay-runtime/src/rlm/harness.py`). The ablation (D-56 as amended for TEAM-15) measures learning and never blocks it.

**Decision.**
- **The switch.** `learning.proposals` in the global settings file, or `RELAY_LEARNING_PROPOSALS=1` for one process. Read from the global file only, so a repository's settings can neither turn the gate off nor give learning more to spend. Off, nothing of this runs: no file is written, no call is counted, the kernel is not told, and refine reads and writes the store as before. Automatic refine's default (on, for every plan, Free included) is unchanged and waits for the founder.
- **What is a lesson.** An entry in the machine's store: what `/refine --global`, the kernel's `refine.run(global_=True)` and the kernel's `rlm.harness` global calls write. A session's local entries are that session's working memory and end with it, the line TEAM-15 drew for the ablation, so they are unchanged.
- **Lessons are proposals.** With the switch on, each edit to the store is one proposal, `harness/proposals/<id>.json`, recording: the model that wrote it (`provider/id`); where it came from (what proposed it, its session id and file, its queue task with the task's source, the refinement id, and what it saw: the conversation up to when it was planned and every untrusted read before it); its taint; the gate's checks and replay; created-at; and an expiry 28 days later. The entry it puts in the store carries the model, the proposal and the taint in its metadata. Lesson ids stay the store's own (`memory:build_command`) across edits.
- **Taint.** A lesson is tainted when its session read untrusted input before the lesson was planned: issue text (a queue task made from an issue, `gh issue`, Linear), web pages (`curl`, `wget`, Python HTTP clients, web search, the browser, Notion, `ssh`), email, MCP tool output (the kernel asking the host for a server's connection), files outside the repository and this machine's own folders, pull request comments (`gh pr`), and other agents' words. Where the code can tell, the mark names the read and its tool call, and the session's order decides: reads after a plan began cannot have reached it. Where it cannot — a tool Relay does not know, code that builds what it runs at run time, a subagent working from its parent's words — the mark covers the whole session from there. Marks are kept beside the session's local harness state (`learning-session.json`), so a proposal the kernel leaves is gated with its own session's reads; a proposal whose session nobody can name counts as tainted.
- **The local gate.** A proposal passes when its session's reads were clean, its checks pass, and replay does not object. The checks: no secret (known key shapes, and exact matches with keys in this process's environment); no instruction to skip checks, lift limits or send data away; no more than 2,000 characters (120 in the title); and no change to a lesson the person kept, which is a pinned rule. A lesson that passes is applied at once and is live. A tainted one, or one that fails a check, is held: it changes nothing until the person presses Keep. A lesson holding a secret is refused, its text is not kept, and only Forget is offered.
- **Live is decided by content.** A session reads only the entries whose content hash a live proposal accepted. The first time the gate runs, every lesson already in the store is taken as live, so turning the switch on changes nothing a session sees. An entry written any other way afterwards (the kernel writing the file directly, a Relay with the switch off) is not used, and shows up held as found outside the gate.
- **Replay is optional.** With `learning.replay.capUsd` above zero, a lesson that would otherwise pass is put beside the last `learning.replay.tasks` (5) tasks this machine verified, one model call each, asking whether following it would have made that task's result worse; an objection holds it. Each call's worst case must fit the cap before it starts. Without a cap the gate records "not replayed". It replays the lesson against what each task asked, not the whole task: re-running tasks in fresh copies is not built.
- **Learning's budget.** With the switch on, refine's automatic review, its planning and replay spend from learning's own ceilings, $0.25 a session and $1 a UTC day on the machine by default (`learning.sessionUsd`, `learning.dayUsd`). A call is given only the output its budget can still pay for at the model's prices, and is skipped when that is too little. In a queue task each call's cost is added to the task's spend and no call plans past what the task has left, so learning never spends outside the task's limits.
- **The kernel only proposes.** Told by `RELAY_LEARNING_PROPOSALS=1`, the kernel turns a global create, update or delete into a file in `harness/proposals/inbox/`, which the host gates through the same function as `/refine`, right after the cell that wrote it; it records no refinement events there and reads only live lessons, by the same hash (one test pins the value in both languages).
- **Expiry.** A live lesson that is not used in a queue task that then passes its checks within 28 days, and that the person has not kept again, is taken out of the store and archived; one that helped lives 28 days from when it last did. A held lesson nobody answers in 28 days is archived unapplied.
- **One screen, personal.** The panel's Learning page shows "What Relay learned · personal": one line per lesson with its state, the gate's answer, where it came from, its model and its taint, held lessons first, with Keep and Forget (`POST /api/learning/keep` and `/forget-lesson`, audited). The self record's `knows` (D-77) lists only live lessons and adds `waiting`. The page's existing Forget and Restore are recorded as the person's decisions. No terminal command was added.
- **For a task's record of its lessons.** `listActiveLessons(agentDir)` in `learning-store.ts` returns the lessons a session started now would use, each with its key, kind, id, title and content hash, and one hash over the set; with the switch off, every entry.

**Consequence.** With the switch on, nothing a session reads in an issue, a web page or a tool's output can become an instruction to every later session without the person seeing it on one line, and a lesson that helped needs nobody. Learning's spend is bounded and, in tasks, counted.

**Not done.**
- Until the OS sandbox keeps the kernel out of `~/.relay/agent`, code in the kernel running as the person can still rewrite any file there, the gate's records included; the gate makes the cooperative path propose and keeps entries written around it out of use.
- Taint reads a tool call's arguments before it runs. Code can reach the network in a way no pattern names, and a repository's own files are trusted.
- Whether a lesson helped is approximated by "used in a task that then passed its checks". Nothing measures lift; the ablation is still the only answer to whether learning helps.
- Archived lessons are kept on disk and not shown. Replay never re-runs a task. No real model was called: every test uses a faux model.

### D-91 Relay's architecture is one versioned file, and Relay knows what it is and how well it does

Decided 23 Oct 2026, v7 step 1 of the founder's "Relay gets 1% better every week, and proves it": a Meta level that holds architecture as code and a self model. Built so that nothing a person sees changes until the founders turn it on.

**Context.** How Relay is put together was spread over two dozen prompts in a dozen files, a skills folder, constant tables in two packages (model tiers, the suitability table, attempts, the request check's limits, what counts as stuck) and the release's ceilings. An improvement loop that proposes changes to Relay needs one place where a change to the architecture is a diff, and a check that the place tells the truth. And the self record (D-77) said what Relay knows about a project, but not what Relay is or how well it does.

**Decision: relay.arch.**
- **One file, `relay.arch.json`, at the harness's root,** with its JSON Schema beside it (`relay.arch.schema.json`, made from `packages/coding-agent/src/core/arch/schema.ts`). It holds: every prompt Relay sends (26: the session's system prompt and a child's, delegation, the tools as the model sees them, the Decider's plan, assess, consult and reviews, the attempt, retry, blocked-retry and handoff prompts, the request check, viability, setup's proposals and fix, refine's two, compaction's four, the status line), each with what it is for, its file and symbol, its length and its SHA-256; the 12 shipped skills, each hashed over its files; the tools (ipython built in, `ask_decider` for a queue task); routing (the three tiers' models, D-60; the suitability table and the Decider's share, D-46; how long a refused model is set aside, D-61; whether a new session plans on the Decider's tier); sub-agents (depth, and the tier a child runs on); memory (the learning mode, what refine writes, automatic refinement); the queue (attempts, D-11; recoveries, D-41; the request check's limits, D-75; what counts as stuck, D-17, D-39, D-43; a plan's limits, D-47; and five rules in words, D-11, D-62, D-74 twice and D-75); checks (the gates and their order, D-09; scope, D-10; in-session retries, gate time, setup's ten-minute guard); budgets (turns and tokens an attempt, D-08; the first run's spend cap; the release's ceilings, D-80); twelve agents, each with what it does, the tier or model it runs on and the prompts it is given; and the self model's own rules.
- **Two kinds of value.** "Set here" values are read by the code from relay.arch: the tiers' models (`model-team.ts`), the suitability table and the Decider's share (`route.ts`), what counts as stuck (`stuck.ts`), the refusal hold, the request check's limits (`request-check.ts`), the default sub-agent depth and a child's tier (`agent-session.ts`), and the self model's minimum and blind spots. Changing one is editing the file. Every other value is read from the code by the generator, and the checker fails when the file says otherwise, naming the file and symbol that hold it. The schema says which each field is.
- **Compiled in.** An installed Relay has no repository, so the generator compiles the file into `core/arch/relay-arch.generated.ts`, as the release's ceilings are (D-80), and the engine's part of it (the table, the share and the stuck thresholds) into `packages/supervisor/src/relay-arch.generated.ts`, because the engine depends on nothing of the agent's (D-03).
- **Version and hash.** `hash` is the SHA-256 of the architecture as canonical JSON (keys sorted; the file's own `$schema`, `$comment`, `version` and `hash` left out). `version` goes up by one each time the generator writes a different architecture. A file changed by hand without the generator fails the check, so a version names one architecture.
- **Generator, checker, test.** `npm run arch` (`scripts/sync-relay-arch.ts`, under tsx) writes the file as the code says it, records the version and writes the schema and both modules. `npm run arch -- --check` fails on any difference and is part of `npm run check`, so the pre-commit hook runs it. `test/relay-arch.test.ts` runs the same checker, and also holds that the code's constants are relay.arch's, that every exported `*_SYSTEM_PROMPT` is listed, and that every prompt, rule and agent names something that exists.
- **How drift is seen.** A value is compared with the code's. An exported prompt is hashed as Relay sends it, a builder rendered with fixed stand-ins (`<working directory>`, `<the task's brief>`); the five prompts their modules keep unexported (refine's two and compaction's three) are read from their source, so `refinement.ts` and `compaction.ts` did not change for this. A rule in words is tied to the code that carries it by the hash of that code's source text, so a change to `settleOrphanedDependents` says "read the rule's words against it, then record it". A skill's hash covers its SKILL.md, manifest and code.
- **`relay arch`** prints the architecture this Relay was built with in plain words, `--json` the file, and `relay arch diff <a> <b>` what changed between two: each a relay.arch.json file, a git revision of the harness with one at its root, or `installed`. D-77's "no command of its own" stays true of the self record; this command is for the founders and the improvement loop, and exists only while the switch is on.

**Decision: the self model.** The self record (D-77) gains three parts, only while the switch is on:
- **`architecture`:** relay.arch's version and hash, from the copy compiled into this Relay.
- **`capabilities`:** per kind of task (the planner's `code`, `tests` and `research`, then `unprofiled` for tasks no planner sized), from every queue file on this computer: the finished tasks (verified plus parked), how many passed, the middle of what their attempts cost (over the tasks whose every attempt recorded a cost, with that count) and how long they took. Every capability names the queue files it read and when, and its sample size. Below `selfModel.minSamples` (5) it gives no rate, cost or time, only `known: false` and why: Relay says it does not know.
- **`blindSpots`:** what Relay cannot measure yet, from relay.arch: which architecture did each task, whether a verified task was what the person wanted, whether refine's lessons helped, other computers' work, and the time a person spends on Relay's work. Each has its source and time, as every value in the record does.

**Decision: calibration.** `relay queue plan` says under each planned task how often tasks of its kind passed here ("tasks like this passed 7 of 10 times on this computer"), or "how often tasks like this pass here: not known yet, 2 of the 5 it takes have finished on this computer". Nothing else uses the numbers yet.

**THE SWITCH: `RELAY_SELF_MODEL`.** `1` turns it on and `0` off; unset takes `SELF_MODEL_DEFAULT` (`core/self/self-model-switch.ts`), which is false. Off, the self record is as D-77 and D-83 left it, a plan prints what it printed, `relay help` lists no `arch` and `relay arch` is a prompt as before. relay.arch, the generator and the checker do not depend on it: the code reads relay.arch either way, with values identical to the constants they replaced, so routes keep their policy versions.

**Consequence.** Editing a prompt, a skill or a rule's code now needs `npm run arch` before the commit, which moves relay.arch's version; two branches that both change the architecture conflict on `version` and `hash` and settle it by running the generator again after the merge. Every change to Relay's architecture shows as a diff to one file.

**Not done.**
- Tasks do not record relay.arch's hash, so capabilities mix every architecture that ran here (a blind spot). The release identity each task records (D-88) should take relay.arch's hash once both are merged, and capabilities could then be counted per architecture.
- Capabilities are per kind only, not per size or risk, and are this computer's; the minimum of 5 is a starting choice, not a measured one.
- Home and the window's plan do not show the new parts; the window's time estimate (D-83) does not use them.
- Agents' words and the tier each runs on are descriptions checked only for the prompts they name.

### D-92 The adapter fits each queue task to this repository and its budget

Decided 23 Oct 2026, v7 step 4 of the founder's "Relay gets 1% better every week, and proves it": the Local box Adapter. Built switched off: nothing a person sees changes until it is turned on.

**Context.** Routing (D-46) picks a task's tier from its profile with one fixed table, the same on every repository and every budget. Everything else about a task was the same for all of them too: one run straight through, sub-agents as deep as relay.arch's default, and the same checks. The self model (D-91) now measures how tasks of each kind did on this computer, but nothing used it to decide anything; calibration only printed it.

**Decision.**
- **When.** Once per task, in the supervisor, after routing and before the release pin (D-88), so the pin names the model the task works on. A task that has an attempt, a session or a pin is never fitted again: its retries, resumes and later runs keep what it started with, as its route is kept. The engine stores and applies the choice (`TaskAdapter`, `Task.adaptation`); the queue command decides it (`core/queue/adapter.ts`). An adapter that fails leaves the task as routed, with one line saying so.
- **The evidence.** The self model's measure (`measureCapabilities`), read from this repository's queue file alone and split by the tier each finished task ran on: per tier, the tasks of the task's kind that finished (verified plus parked), how many passed, and the middle of what they cost. The task itself is left out. Below relay.arch's `selfModel.minSamples` (5) on a tier there is no rate, and relay.arch's defaults stand.
- **What it decides, and from what.** The thresholds are relay.arch's new `adapter` section ("set here"): `lowPassRate` 0.5, `highPassRate` 0.8, `tightBudgetShare` 0.75, and the defaults `plan: single` and `checks: { requestCheck: true, deciderAtDone: true }`. The task's limit is the lower of its own spend per attempt and the ceiling in force (D-56, D-80).
  - **Tier and model.** A task the table sends to fast goes to strong when tasks like it passed less than half the time on fast here, unless strong did no better or its usual cost here is more than the task's limit. A task the table sends to strong goes to fast only when strong's usual cost here is over the task's limit and fast passed at least half the time for less than the limit. A high-risk task (the table's review-at-done row), a `models.suitability` a person wrote, and a run on one model keep the table's tier. The model is always the run's own model for that tier, resolved by `loadRouting`, so the adapter never picks a model the release and the person's settings would not; the route keeps its row and policy version, and `table` records what the table chose.
  - **A single run or a checked plan.** When tasks like it passed less than half the time on its tier here, the first prompt tells the worker to write its plan first and check it, with the Decider through `ask_decider` when the run has one (one of the attempt's two design consults, D-48), else against its done-criteria, before changing a file (`checkedPlanText`, prompt `queue.checkedPlan` in relay.arch).
  - **Sub-agent depth.** The depth the session would have without the adapter: the person's setting, else `RLM_MAX_DEPTH`, else relay.arch's default, held to the release's ceiling. One level when tasks like it usually cost three quarters of the task's limit or more. It is given to the session as its configured depth and never raises it.
  - **Optional checks.** The request check (D-75) always runs when the run has it. The Decider's look when the worker says it is done (D-48) is skipped only for a small (S or M), low-risk task of a kind that passed at least 8 times in 10 on its tier here; a run with no Decider has none to skip.
- **Recorded, in plain words.** Each choice is recorded on the task with its reason ("strong tier: tasks like this passed 3 of 10 times on fast here"), with the evidence it read, the limit, relay.arch's version and hash, and when. The run logs one line per task ("t0003 fitted: …") and a `task.adapted` event, which the report's timeline names. The task's report and its pull request say it in one Adapter line under "Cost and models", and the spend table names the model the task worked on.
- **Never past a limit.** The adapter changes no budget: a task's turns and spend, the run's spend cap and every ceiling hold as they did, and the runner enforces them as before. It only chooses between the tiers the run resolved and lowers, never raises, the sub-agent depth.
- **THE SWITCH: `RELAY_ADAPTER`.** `1` turns it on and `0` off; unset takes `ADAPTER_DEFAULT` (`core/queue/adapter.ts`), which is false. Off, no task is fitted, no adaptation is written, and no log line, event, report line, prompt or model changes. relay.arch's `adapter` section is compiled in either way.

**Where code reality changed the plan.**
- **"Which optional checks" is one choice.** Of the checks beyond the project's own gates, the request check is the one that asks whether the work is what was asked; dropping it would make later pass rates read higher than they are, so it stays on. The Decider's look at done is the one the adapter can leave out. The Decider's review of a verified task (D-49) writes the report's review and is not touched.
- **"How big a plan" is a checked plan or not.** A queue task is already one task of a plan (D-47); the adapter decides whether the worker plans before it works, not how many tasks a request becomes.
- **The table's review-at-done flag decided nothing.** `reviewAtDone` only shaped a line of the report; the adapter treats it as the high-risk mark it is and never moves or lightens such a task.

**Not done.**
- No real run: every test uses fake histories and the faux provider. The thresholds are starting choices, not measured ones, and the evidence is this computer's queue for this repository only.
- Kinds only, as the self model counts them: not size or risk. Tasks do not record relay.arch's hash (D-91's blind spot), so the evidence mixes architectures.
- No exploration: once a kind moves to strong, fast gathers no more evidence for it here.
- Whether a checked plan or a skipped look changes results is not measured; the adaptation is recorded on every task so it can be.

### D-93 Model watch: a new model sits the exam before routing uses it

Decided 23 Oct 2026, v7 step 4, the Meta box Model watch. Built switched off.

**Context.** The catalogue is downloaded hourly (D-65), and the model team takes the first model on a tier's list this machine can run (D-60). The lists name models before they reach the catalogue (GPT-6 Astra, for one), so the hour such a model appeared, every new session and queue run would use it, with nothing to say it was any good. relay-bench's gate (GATE.md) judges releases, not models.

**Decision.**
- **Recorded.** `core/model-watch.ts` keeps `<agentDir>/model-watch.json`: every model the catalogue this machine reads lists (bundled and downloaded, D-65), and the ones added since model watch started, with when each was first seen. The first time it runs, every model there is known, so turning it on changes no route. A Claude plan model is the Anthropic model of the same id (as D-88 pins it), so the route being turned on adds nothing. It records at every team choice (`chooseTeamModel`, which every session start, child and queue run goes through) and at the start of `relay queue run`.
- **Held until a pass.** The team never chooses a new model by itself, nor one not recorded yet once the catalogue has been, until a passing exam is recorded for it. A model a person set in `models.tiers` is theirs and is never held. The adapter (D-92) only uses the run's resolved tiers, so it cannot reach a held model either. Every task already records the exact model it used: its route, and with D-88 the catalogue's entry for it.
- **Shown, once each.** For each new model of a provider this machine has connected: "New model: X. Relay will use it after it passes the exam." `relay queue run` logs it, `run.started` records it (`modelWatch.waiting`), the run's and each task's report say it under "Cost and models", and the self record has a `models` part (waiting, with the latest exam, and passed).
- **The exam.** relay-bench's `scripts/model-watch.mjs` plans the exam gate with the new model as the candidate arm: the champion's release with the model on every tier, or on one, as `relay@0.6.121+all+claude-sonnet-6`, against the champion as it is (the ledger's last release on its own model). GATE.md amendment 3 lets the arms differ in model; every rule of the gate stands, "costs more" included. A dry run is the default and spends nothing; `--spend-cap` runs the gate's next look. A run on a model the meter cannot price is refused before it starts, since the meter is every run's spend cap. A model's exam never enters the ledger.
- **The result.** Once the gate decides, a small file, format `relay-model-exam/1`: the model as the harness names it, the verdict and its words, both arms, the gate's numbers, the hash of the gate's own result file, when it decided, and `sha256`, the SHA-256 of the rest as canonical JSON (one test vector in both repositories). It is written beside the exam's runs and, for a gate on the exam, in `<agentDir>/model-watch/exams/`. The harness uses a file only when its format, its tier (`exam`) and its hash hold; the latest by decision time counts, and only PASS lets routing use the model.
- **THE SWITCH: `RELAY_MODEL_WATCH`.** `1` turns it on and `0` off; unset takes `MODEL_WATCH_DEFAULT` (`core/model-watch.ts`), which is false. Off, nothing is read or written, and routing, logs, reports and the self record are what they were.

**Where code reality changed the plan.**
- **Hashed, not signed.** There is no signing key for exam results. The hash shows a file was not changed after it was written; it does not show who wrote it, and anyone who can write `~/.relay/agent` can write a pass, as they can write the person's settings.
- **The bench runs a model through the API.** A model the harness reaches through a sign-in (`openai-codex/…`, `claude-plan/…`) is examined through its provider's API with relay-bench's key; the result is filed under the name given with `--model`.

**Not done.**
- Never run for real: the bench's tests stand in for the gate's runs, and one reads the real gate over made-up records. The first paid exam of a model is the founders'.
- The result reaches another machine only by copying the file (`--relay-dir`); there is no download of exam results.
- A Relay release that names a new model in its own tier lists also waits for that model's exam.

**Amendment, 25 Oct 2026.** Harness watch: new versions of harnesses sit the exam too, the harness side of "new models and harnesses, tried the week they come out" (round 3; `core/meta/router/harness-watch.ts`, with D-101's amendment of the same day).
- **Recorded** in `<agentDir>/meta/harness-watch.json`: for Claude Code, Codex and each harness the person declared (D-98's amendment), every version the router's probe found (`--version`) and when. As with models, the first version found of a harness is known, so turning it on changes no route.
- **Held** like a model: a version found after the first is not started by the router until Relay's exam evidence includes it. For a harness that evidence is the imported benchmark outcomes (D-101), not an exam file: lines of that harness at that version (`ArmOutcome.version`) that were proven and picked on at least `selfModel.minSamples` tasks. A harness the person allowed (`relay router allow`) is theirs, as a model set in `models.tiers` is, and is never held. Relay itself is not watched.
- **Shown** in `relay router` (each version found: used as before, proven on the exam, used since the person allowed it, or waiting since a date) and in the plan's reason of a task it changed.
- **THE SWITCH: `RELAY_HARNESS_WATCH`** (`HARNESS_WATCH_DEFAULT`, false), through `metaPartEnabled`: on with `RELAY_META=1` unless it says `0`. It acts only inside the router, so with the router off it changes nothing. Off, no version is read or recorded.
- **Not done.** No exam of a harness version is run from here: relay-bench's runs make the outcomes and the person imports them (`relay router learn --import`), and relay-bench does not write `version` yet. The queue run's log says nothing of its own about a held version; the plan's reason does. The self record has no part for it.

### D-94 Teaching: proven lessons may be shared, graduate into base skills only through the gate, and skill packs carry skills to any agent

Decided 23 Oct 2026, v7 step 5, teaching. Built behind switches that are off by default; nothing is merged, released or published, and the website's receiver is built but not deployed. The privacy page's wording is the founder's.

**Context.** Safe local learning (D-90) made a lesson a proposal that records its model, its source and its taint, and lets it live only while it helps. Every lesson stays on its machine: what one machine proves helps nobody else. Relay ships twelve skills (D-91) and loads skills in the Agent Skills format, but has no way to give a skill to another agent, and no path from "many machines learned this" to "every Relay knows this" that goes through the gate.

**Decision: the switches.**
- **`RELAY_TEACHING`** (`core/teaching/switch.ts`): `1` on, `0` off, unset takes `TEACHING_DEFAULT`, which is false. Off, there is no "Share what Relay learned" line on the Learning page, its routes answer 404, there is no `relay skills` command, and nothing of teaching reads, writes or sends anything.
- **The person's opt-in**, off until they turn it on, on the Learning page. Turning it on writes `<agentDir>/teaching.json` (0600): when, to which words (`lessons-v1`, `SHARE_WORDS`), and a random machine id (`m_` and 32 hex digits, made on the machine, tied to nothing else: not the install id the counts hash, not the account). Never turned on, nothing is written. Read only from the agent folder, so a repository cannot turn it on.
- **A send is the person's act**: Share now on the Learning page. Nothing sends on a timer.
- **The website's receiver** answers only with `RELAY_LESSON_RECEIVER=1` (relayevals, below), off by default.

**Decision: which lessons qualify** (`core/teaching/qualify.ts`). All of these:
- accepted: live in the store with the content the gate let in, and passed by the gate itself (a lesson the gate held and the person kept is theirs to use, not to spread);
- clean: not tainted (D-90);
- proven: used in at least 3 (`MIN_PASSING_TASKS`) different queue tasks that then passed their checks, counted since this version of it went live (`verifiedUses` in `learning/proposals.ts`, the same records D-90's expiry reads);
- a prompt note, a memory or a sub-agent spec; a skill entry is a pointer to Python code, and code is never shared;
- still passing the gate's checks today (no secret, no instruction to skip checks or send data away, within 2,000 characters);
- and through redaction.
With the learning gate off nothing qualifies: without it nothing records a lesson's model or what its session read.

**Decision: redaction** (`core/teaching/redact.ts`): redact first, refuse when unsure.
- A secret is refused, never redacted: the gate's shapes, keys this machine holds, and long random-looking runs (a commit id or UUID too, on purpose).
- A fenced code block is refused.
- Replaced: links (`<link>`), email addresses (`<email>`), @handles and this machine's own names (its user and home folder, its host, the git name and email, the Relay account's GitHub login) with `<name>`, and the repositories its queues work on with `<repo>`.
- Then refused when anything may still name someone or somewhere: any file path (absolute, `~/`, `./`, Windows, `a/b/c`, `a/b.ext`); an `owner/repo` shape; a capitalised word in mid-sentence that is not a known tool, language, service, model or Relay's own word; more than three placeholders; or past the lengths once redacted.

**Decision: exactly what is shared.** One request of at most 20 lessons, with the machine's Relay sign-in as its bearer token:

    { "consent": "lessons-v1", "machine": "m_<32 hex>",
      "lessons": [ { "kind": "prompt|memory|subagent", "title": "...", "text": "...", "model": "...", "passes": 3 } ] }

- `title` and `text`: the lesson's words as redacted.
- `model`: `provider/id` only for a public provider's catalogued model, `provider/other` for another of its models, else `unknown`, since a custom provider's name can be a company's.
- `passes`: the passing tasks.
- Never the session, the conversation, the task, the code, a file, the repository's name, this machine's name or this machine's own key for the lesson.
- **Where:** `<RELAY_SERVER or relayevals.com>/api/teaching/lessons`. `RELAY_LESSONS_URL` replaces it, and empty sends nowhere. There is no address under a test runner unless `RELAY_LESSONS_URL` names one, and none in offline mode.
- **Repeats:** a lesson is sent again only when it has passed more tasks.
- **Delete what was shared:** asks the receiver to delete every lesson this sign-in sent, then forgets what was sent and takes a new machine id.
- The page shows the words, the switch, every lesson as it would be sent, the request itself, and why the rest are not sent. The switch, each send and each delete are written to the panel's audit log.

**Decision: graduation is Central's, and goes through the gate** (relay-bench `teaching/`, `TEACHING.md`, cicada0007/relay-bench#9).
- `teaching/graduate.mjs` reads shared lessons, from files until the receiver's export exists, and skips anything malformed, without `lessons-v1`, or still holding a secret, path, email or link.
- **Near-duplicates are grouped:** the same kind, the same negation, word sets that overlap by 0.6 or more (Jaccard), transitively.
- **A group qualifies** with at least 5 independent machines and at least 25 passing uses, each machine counted at its best so re-sending cannot inflate it. It becomes a **skill candidate** in the harness's skill format (`SKILL.md` with `name` and `description`, and `candidate.json` with the evidence).
- **A candidate becomes a base skill only through the improvement loop's prompts-and-skills lane and the gate:** `loop/cycle.mjs --teaching` turns it into a proposal that adds one new `SKILL.md`, checked against every invariant, pre-screened, gated on the exam and signed like any other change. Nothing writes into the harness directly.
- The loop's invariants now cover `teaching/**` and `**/core/teaching/**` (tenant data), so no lane can change how lessons are shared or graduated.

**Decision: skill packs** (`core/teaching/skill-pack.ts`, docs/skills.md "Skill Packs").
- The Agent Skills format the harness already loads is enough. A pack is `<name>/skill-pack.json` (schema 1, format `agent-skills`, and each skill's name, description, `skills/<name>` path, file count, sha256 and origin) and `<name>/skills/<skill>/` exactly as Agent Skills defines a skill. There is no Markdown at its root.
- A skill's sha256 uses relay.arch's scheme, so a packed base skill matches the release's hash.
- **Loading it:** Relay loads a pack as a local package (its `skills/` folder by convention), with `--skill <pack>`, or from a settings entry. Any other agent that reads Agent Skills loads a copied folder.
- **`relay skills pack <name> [--skill <name>]... [--out <dir>] [--json]`** packs the base skills, or the named ones, the person's own skill by that name winning as it does when Relay loads it. It refuses an existing folder. `readSkillPack` checks a pack against its manifest.

**Decision: training data is documented only** (TEACHING.md, "Training data"). Trajectories are never collected by default. Collecting them would need its own written opt-in, with its own words and version, signed by the person and revocable, saying exactly what, with what redaction, for what and kept how long. Nothing in Relay exports trajectories, and nothing here was built to.

**The website** (cicada0007/relayevals#125, recorded in its docs/PLAN.md §19.1).
- `POST` and `DELETE /api/teaching/lessons`, behind `RELAY_LESSON_RECEIVER` (off: every method is a 404 before anything is read).
- It takes the bearer token as `/api/fleet/sync` does, with a closed schema exactly as above, 64 KB at most, and 12 requests an hour per credential, failing closed.
- It redacts again and refuses secrets, so it trusts no client.
- Each machine keeps one machine id; a new one replaces that machine's earlier lessons.
- Deletion works by the machine's token, or by the signed-in account on the website.
- It stores `shared_lessons` in Neon. Migration `0029_the_shared_lessons.sql` is written and not applied. The account and producer are kept only to limit and to delete; graduation reads machine, kind, title, text, model and passes.

**Consequence.** With both switches on and a person's yes, a lesson that helped three tasks pass on one machine can reach Central as a few words, a kind, a model tag and a count. When five machines prove the same lesson, it can become a skill every Relay gets, but only by passing the same gate as any change to Relay. With either switch off, nothing changes for anyone.

**Not done.**
- The receiver is not deployed and its migration not applied. The privacy page does not describe sharing yet; that is the founder's.
- The receiver has no export for graduation yet; relay-bench reads files.
- Independence is per machine id, tied to a sign-in: one person signed in on five machines counts as five. The gate is what keeps such a candidate out.
- `passes` is the machine's own count. Nothing measures whether a shared lesson helps elsewhere; the gate on the exam is the measure for a candidate.
- The name check is a heuristic, conservative by choice: it refuses many lessons that name nothing, and a name written in lower case can pass it.
- Sending is by hand. Nothing shares on a schedule.
- The thresholds (3 here; 5 machines, 25 passes and 0.6 similarity there) are starting choices, not measured ones.

## 2026-10-24

### D-96 Relay keeps a model of the person it works for, and gives its surest facts to every plan and chat

Decided 24 Oct 2026 at the founder's direction: "a meta harness that personalizes and is conscious enough to understand the client", simple, and nothing in the way. Built behind a switch that is off by default; nothing is merged, released or published.

**Context.** Relay knew four answers about the person (About you, D-82), wrote them into the project's instructions file (D-83), and learned lessons about how to work (D-90). Nothing recorded what the person prefers, the rules they set, their deadlines and budget habits, or what they did with Relay's pull requests, and no plan or session was told any of it.

**Decision: the client model.** One file per person, `<agentDir>/client.json` (0600), `core/client/model.ts`:
- `person`: facts about the person, for every project; `projects`: per project, keyed as the queue keys a repository (D-05), its facts and the pull requests already read. Outside a repository a fact is the person's.
- **A fact** has its words (`text`, written to read as an instruction: "Keep pull requests small"), its `kind`, its `topic` and `value`, its `scope`, its `source` (chat, corrections, a pull request or the About you answers, with the session or the pull request, in words, and the person's own sentence when there is one), its `confidence` (0 to 1, said as sure, likely or a guess), `at` (learned), `confirmedAt` and `confirmations`.
- **Kinds.** Preferences: package manager, test framework, pull request size, naming, comment density, programming language, the language replies are in, how long reports are and whether they use plain words, indentation, and "I prefer ...". Goals: the About you goal and idea, "my goal is ...", "I'm building a ...". Constraints: "never touch X", "always/never ..." rules, deadlines, budget habits ("keep each task under $2", "a tight budget"). Dislikes: "I hate ...", corrections, what the person edits away, closes or reverts.
- **The same thing again** (same scope, topic and value) confirms the fact. **A contradiction** (same topic, another value) replaces the older fact, which goes to `history` with when and by what. A project's fact wins over the person's on the same topic.
- **Held, like a tainted lesson (D-90).** A fact that may have come from someone else waits for the person's Keep or Forget and is never used until kept; a held fact never replaces one in use until then. Held: what a long message says (more than 1,200 characters or 15 lines: it may hold pasted text), what commits by anyone but the person teach, a close or revert by someone else or by nobody Relay can name, and a title taken from an issue.
- **Forget** deletes a fact's words everywhere in the file and keeps only its id, so nothing inferred learns it again; the person saying it again does. **Forget everything** leaves a file holding only when it happened, so About you answers given before it are not used until they change.

**Where facts come from.**
- **The chat** (`detect.ts`, `chat.ts`): what the person types at Relay's own interactive chat, read by a small set of rules. Statements ("use pnpm", "I prefer small PRs", "never touch vendor/", "the deadline is Friday") are learned at once. Fenced code, quoted lines, links, questions, sentences starting with "if" and anything unsure are left out; the rules are written to miss rather than guess. No model is asked, so learning's budget (D-90) is not spent.
- **Repeated corrections**: "stop adding comments", "too many emojis", "shorter" are counted, and become a fact the second time, with a confidence that grows with each time.
- **The About you answers** (D-82): the goal and the idea, read from their own record each time, never copied.
- **Pull requests** (`pulls.ts`), read from GitHub with the publisher's token at the start of `relay queue run`, for at most 8 seconds before the run goes on: merged as Relay left it confirms the facts in force when the task started; merged after edits reads what changed between Relay's commit and the head that merged (GitHub's compare) for comments taken out or added, a package manager switched, names renamed to another case, emojis removed, tests moved to vitest, re-indentation and Markdown notes deleted; closed without a merge, and reverted within 14 days by the revert rate's rule (D-56), each a dislike naming the task. A pull request is read until its outcome is final, and a merged one until its 14 days are over.

**Using it.**
- **"About the person"** (`block.ts`): at most 600 characters, heading included, of the surest facts in use, the rest left out rather than cut. A top-level session's system prompt has it after the project's instructions, read once when the session starts so the prompt stays the same all session; a child agent has none. The planner has it after its instructions, asked to add `"followed": [...]` to its answer when a fact shaped the plan. Both are in relay.arch (`client.session`, `client.plan`; version 4) and its topology (session, worker, planner).
- **The adapter** (D-92) reads a budget habit ("keep a task under $X") as one more limit for its choices, never as a budget; its reason says "the budget you usually keep a task to", without the amount, and the amount is kept on the task's evidence (`habitUsd`).
- **The run report** says "What Relay knows about you went into this run: keep pull requests small, as you prefer; ..." (from `run.started`'s `client.used`) and "The plan for t0003, t0004 followed what you prefer: ..." (from the plan record's `followed`). `relay queue plan` prints "Planned as you prefer: ...".

**Showing it.**
- **`relay me`** prints "What Relay knows about you": the facts that wait for you, then about you, then about this project, each with where it came from and when, how sure Relay is, and `Forget: relay me forget <n>` (and `Keep` for a held one); `--all` adds every project and the replaced facts, `--json` the facts; `relay me forget --all` forgets everything. **`/me`** in the chat says the same. A message that teaches Relay something gets one dim line: "Relay will remember: ... /me shows what Relay knows about you."
- **The panel's Learning page** has "What Relay knows about you", one line per fact with Keep and Forget and a Forget everything (`POST /api/learning/client-keep`, `client-forget`, `client-forget-all`; the audit log names ids, never words).
- **The self record** (D-77) has a `client` part: counts (the person's facts, this project's, held, replaced) and the five surest facts with their sources. Building it writes nothing.

**Privacy.** Everything stays on this computer. Nothing that sends anything reads the file: teaching (D-94), the counts (D-72), fleet sync, traces and the Relay account do not import it, and a test holds that. A task's report on its branch and its pull request never carry a fact; only the run report, which stays here, names them. The only thing that leaves the machine is the "About the person" block inside the prompt, to the model provider, as every prompt does.

**THE SWITCH: `RELAY_CLIENT_MODEL`.** `1` turns it on and `0` off; unset takes `CLIENT_MODEL_DEFAULT` (`core/client/switch.ts`), which is false. Off, nothing reads or writes `client.json`, no prompt changes, no run report line or adapter reason changes, the self record and the Learning page have no client part and its routes answer 404, and there is no `relay me` (it is a prompt as before) and no `/me`.

**Where code reality changed the plan.**
- **No model call for statements.** Rules alone found what the brief listed, so nothing is spent; D-90's learning budget is not used.
- **"Chat" is Relay's own interactive chat.** `relay -p`, RPC, ACP, the panel's chats and agents' messages are not read: `relay -p` can carry a file's text (`@file`), and the others are not the person typing.
- **"Goals from stated intents"** are "my goal is ..." and "I'm building a ...": "I want to ..." is how most tasks are asked.
- **The per-project part is in the same file**, keyed by project, so one Forget everything clears it all.
- **"Merged as-is" confirms rather than adds:** an unchanged merge says the facts in force were right, not something new.

**Not done.**
- No real model or GitHub was called: tests use the faux provider and a stand-in for GitHub. The chat's line and `/me` were not seen in a real terminal, nor the Learning page's section in a browser. The Relay window's About you page does not show the facts.
- The rules read English only, and reading code edits is a heuristic.
- Two processes learning at the same moment can lose one update: the file is read, changed and written whole.
- A fact learned during a chat reaches the next session, not the one it was said in.
- `followed` is the planner's own word. Nothing measures whether the block helps.

### D-97 Saved workflows, and a task may build on several

Decided 24 Oct 2026, from the founder's v6 plan item 3.3 ("Saved workflows: a plan that runs again on its own (every night, on an email, on an issue label); it shows on the Board; any task can depend on several others, not just one"). Built behind a switch that is off by default; nothing is merged, released or published.

**THE SWITCH: `RELAY_WORKFLOWS`** (`core/workflows/switch.ts`). `1` turns it on and `0` off; unset takes `WORKFLOWS_DEFAULT`, which is false. Off, there is no `relay workflow` command (the word is a prompt, as before), no `/workflow` in the chat, nothing about workflows on the panel (its routes answer 404), no scheduler in the background service, and no workflow file, run record, schedule or proposal is read or written; `--after` takes one task as it always did, and the engine's reading of a queue file is unchanged for every queue file Relay has written. A scheduled workflow fires from Relay's background service, so that process needs the switch too.

**Decision: a task may build on several** (amends D-12 and D-74, the queue core).
- **Stored.** `Task.dependsOn` is one task id, as queue files have always held it, or a list of them when there are several (`upstreamsOf` reads either, `dependsOnValue` writes one as a string). A list of one collapses to a string, and repeats to one entry.
- **When it runs.** Once every task it builds on is verified (`claimNext`).
- **Where it starts.** On one task: that task's branch, as D-12 says. On several: a commit merging their branches in the order they are named, made without a checkout (`git merge-tree --write-tree` and `git commit-tree`, `mergeCommitOf`) when its branch is first made, and kept on the task as `mergedBase`. Its branch descends from that commit, so no ref is left in the repository. What it changed (its scope check, "changed nothing", its report, its review, its retry brief) is measured from that commit, so the other branches' changes are never counted as its own. Its pull request targets the first task's branch, as D-12 does for one, and the log, its events and its report say every branch it starts from.
- **Branches that do not merge.** When two of them change the same lines no attempt can start from all of them, so the task is set aside at once with one sentence and without spending an attempt (`parkUnmergeable`); a person merges one of them, or changes what it builds on, and sends it back.
- **Settling (D-74, D-84, D-88).** Each upstream is settled by the rules one upstream always had: verified or still to come is kept; a parked set-up task, or one held for another release, is waited for; a parked task of the same plan is replaced by that task's own upstreams, and joins `passedOver`; a parked task outside the plan, a removed one or a missing one parks the task, naming that one. A task whose upstreams all collapse to none starts from the queue's base. `task.rebased` carries `dependsOn` as a string for one and a list for several, and the report and the panel's timeline word either.
- **Everything else that walked one upstream** walks them all: a retry is refused while any of them is set aside; splitting a task rewires each task that built on it onto its last part, beside whatever else it built on; the set-up task's checks (D-84) are found down any of them.
- **Making one.** `relay queue add` and `relay queue plan` take `--after` more than once, or `--after t0001,t0002`, while the switch is on. The Decider's plans (D-47, D-62) still chain each task to one task; nothing about planning changed.
- **What leaves the machine** (D-57): the snapshot's task keeps one `dependsOn`, the first task it names, so relayevals.com's shape is unchanged.
- **Older Relays.** An older Relay reading a queue file with a list parks that task as "upstream … is missing", rather than running it before its upstreams; every other task reads as before.

**Decision: the workflow file** (`core/workflows/format.ts`). `.relay/workflows/<name>.yaml`, in the repository beside the blueprint, so a workflow is shared by committing it. YAML, not JSON: it is written and read by people, a request of several lines stays readable as a block, it takes comments, and Relay already reads YAML (the `yaml` package). When Relay changes a file (a kept improvement) it edits that one value in place, so the person's comments and layout stay. Only `.yaml` is read, so one name is one file.
- **Fields:** `name` (what the file is called), `description`, `trigger`, what each run does, `budget`, `checks`, `results`, and an optional `version: 1`.
- **`trigger`:** `manual`; `schedule: <when>` (a cron expression or `every <n>m|h`, as `relay schedule` reads them, repeating, at most every 10 minutes); or `issue-label: <label>` with `poll: <when>`, how often Relay looks for new issues (relay.arch's `defaultPoll`, `every 1h`, when it does not say). `email` is reserved for later: a file that names it is refused with that sentence.
- **What each run does,** exactly one of: a `request`, planned by the Decider as `relay queue plan` plans one (D-47); `tasks`, each `id`, `title`, `brief` and `after` (one id or several), added as written; or `issues: { label }`, the open issues with that label through the label import (D-28), one task each, with the `request`, when there is one, said to every issue's task. An `issue-label` trigger takes its label's issues when `issues` is left out.
- **`budget`:** `usd`, the most a run may spend (the queue run the workflow starts gets it as its spend cap, and each task's attempt may spend no more), and `turns` per task's attempt. Both are held to relay.arch's `workflows.limits` (set here) and to the ceilings in force (D-56).
- **`checks`:** only stricter. `add:` lists commands every task must also pass, after the project's own gates (`taskCommands`, `Task.workflow.checks`). Any other key is refused: a workflow cannot turn a check off or take one away.
- **`results`:** `pr: draft` (the default) or `pr: ready`. A draft is asked for on each task (`Task.workflow.draft`, `opensAsDraft`); a workflow cannot turn the `propose` level's drafts into ready ones.
- **Checked by a schema and in plain words.** `WORKFLOW_SCHEMA` (typebox, a JSON Schema) is the shape; the checks before it say every problem as one sentence naming the field ("trigger.schedule "in 5m" runs once; a workflow's schedule repeats ..."), then what a schema cannot say (a schedule Relay reads, tasks that build on tasks that exist and not in a circle, the limits). A file that is not a workflow is listed with why, and never runs.

**Decision: the commands.** `relay workflow list | add | run | show | history` (`cli/workflow-command.ts`), and `/workflow` in the chat with the same verbs (a built-in extension, `core/workflows/extension.ts`, answered in a notice: nothing goes to the model).
- `add <name> --template <nightly|weekly|on-label>`, or `add <name> [--schedule <when> | --label <label>] <what each run asks>`, writes the file; it refuses a name that is taken.
- `run <name> [--no-start]` runs it now; `--fired-by schedule|issue-label` is what the background service passes, and is not in the help.
- `show` says what it does and the change that waits; `history` lists its runs, newest first, each with its tasks as the queue has them now.
- The panel's queue page lists each workflow with when it runs, when next, its last run and the change that waits (`PanelQueueDetail.workflows`).

**Decision: a run is an ordinary queue plan** (`core/workflows/run.ts`). A run reads the file as it is now, adds its tasks to the repository's queue, each with `workflow: { name, run }`, and records the run in `<queue>/workflows/runs.jsonl` whatever came of it: planned (and its task ids, plan and planning cost), nothing to do (no new issues, an empty plan, or a fire for a trigger the file no longer has), refused (a ceiling, or the plan's answer for a run nobody is at, D-63: asked before anything is added, so a refused run adds nothing), or failed. Written tasks are one plan, so D-74 holds inside a run. The queue then starts as any run does: at a terminal it is worked there; from the chat, or fired by a schedule, it starts unattended (D-22), with the workflow's budget as its spend cap; a run already working the queue takes the tasks next. The task's report and pull request name the workflow and its run ("From the saved workflow `nightly`, run …: t0004, t0005.").

**Decision: triggers, through the cron-jobs machinery** (`core/workflows/schedule.ts`). A workflow on a `schedule`, and one on an `issue-label` (on its `poll` schedule), is a job in an `AgentCronJobStore` of its own, `<agentDir>/workflows/schedules.json`: the same store, schedule grammar, claims, fires and recovery as `relay schedule`'s jobs. The jobs follow the files: every `relay workflow` command, `/workflow`, the panel and a kept change sync them (a job for each workflow that fires by itself, cancelled when its schedule or trigger changes or it is gone; a broken file keeps its job until it is fixed). Relay's background service (the daemon supervisor) runs an `AgentCronScheduler` over that store while the switch is on in its process, and looks again every minute for jobs a command added; a fire starts `relay workflow run <name> --fired-by <trigger>` in the repository, detached, logged to `<agentDir>/workflows/fires.log`, and nothing else. The issue-label trigger is the label import on a timer: a fire adds only the open issues with the label that are not in the queue yet, and records nothing to do when there are none. `relay workflow list` says when nothing on the machine runs the scheduler.

**Decision: workflows that improve themselves, locally** (`core/workflows/improve.ts`). After relay.arch's `improveAfterRuns` (5) finished runs of one version of a file (runs record the file's SHA-256), Relay may propose one change to it from their outcomes, first match:
- every run found nothing to do: run less often (a daily or weekday cron weekly, an hourly one every 6, then 12 hours, then daily, `every N` doubled), never less than weekly;
- in every run a task was set aside on the same check: ask every task to make it pass (a request or issue workflow), or add a first task that makes it pass and that every other task builds on (written tasks);
- in every run a task ran out of its budget: raise it by half (spend, or turns), never past the limits;
- every run's tasks were verified for a quarter of the budget or less: lower it to twice the most a run spent, never under `minRunUsd`.
The proposal is a diff to the file (the file's own comments kept), kept on this machine beside the queue (`<queue>/workflows/proposals/<id>.json`): local and personal, never sent anywhere. It is shown as one line with Keep and Forget on the panel's Learning page ("Workflow changes · personal"), as a held lesson is (D-90), and in `relay workflow show` and `list`. Keep writes it only to the version of the file it was made from, once the result passes every check a file gets, and the schedule follows; Forget drops it. One waits at a time, and only runs after a Keep or a Forget count towards the next.

**Decision: templates in relay.arch.** Three built-in templates (`core/workflows/templates.ts`): `nightly` (every night, triage and fix the new open issues labelled `relay`), `weekly` (every Monday, update the dependencies within their major versions) and `on-label` (when an issue gets the label `bug`, fix it test first). relay.arch's new `workflows` section lists each with its SHA-256 (read from the code) beside the limits (set here), and two rules in words (`workflow-run`, `workflow-improve`), so the central improvement loop can propose changes to the templates as it does to a prompt. It never changes a person's own workflow files; those change only by their Keep.

**Shared changes** (kept small; other builders work beside this one). `main.ts` adds the `/workflow` extension to a session's factories while the switch is on, and the daemon supervisor starts and stops the workflows' scheduler (three lines each); `queue-command.ts`'s `addPlannedTasks` takes a workflow and a spend budget, and `policyOf` is exported; the engine's `Task` gains `workflow`, `taskCommands` adds its checks and the publisher asks `opensAsDraft`; relay.arch gains a section and three rules.

**Not done (workflows).**
- Nothing fires a workflow while Relay's background service is not running, or is running without the switch: the daemon supervisor must be started with `RELAY_WORKFLOWS=1` in its environment.
- Workflow schedules live in their own store, so `relay schedule list`, the Schedules page and relayevals.com do not show them, and nothing about workflows is synced to relayevals.com. The Board (D-87, PR #215, not merged) does not show them; the queue page does.
- Email triggers are documented and refused, not built. A GitHub App or webhook trigger is not built: labels are polled.
- No real run: every test uses a stand-in Decider, a stand-in label import, a fake clock and no queue run. The improvement rules and their thresholds are starting choices, not measured ones, and nothing measures whether a kept change helped.

**Not done (several upstreams).** The window's plan and the Board show the tasks a task waits for, but no screen adds one with several. `relay queue plan --after` with several makes the plan's first tasks build on all of them; a plan's own chain stays one line (D-62). The merged commit is never refreshed: a task that waits on its upstreams' later changes should be sent back after them.

### D-98 The arm runner: several attempts at a queue task at once, and the one that passes is kept

Decided 24 Oct 2026, the meta-harness's Run arms part, and the switch the whole meta-harness sits behind. Built switched off: nothing a person sees or pays for changes until it is turned on.

**Context.** A queue task was worked by one attempt at a time: one Relay session in the task's worktree, checked when it said it was done, tried again when it failed. The meta-harness (`core/meta/types.ts`) works a task with several arms at once (a harness, a model, a strategy and a budget each), verifies what each left and keeps the proven one, and learns which arm wins which kind of task. Four parts are built separately (Understand D-100, Route and Record D-101, Verify D-99); this one runs the arms, and puts the meta-harness in the queue.

**Decision.**
- **Each arm in its own copy, at once** (`core/meta/arms/run-arms.ts`). For every arm of the plan: a detached git worktree of the repository at the task's base commit, in `<queue>/meta/arms/<task>/<arm>`, readied on this machine as the supervisor readies a task's worktree (`initialize`, then `maintenance`), and the arm's harness run there. The base is the task's worktree as it is, uncommitted work included, written as a commit without touching it (`armBaseCommit`), so an attempt that carries on from earlier work starts every arm there and the picked change applies to the task's worktree as one patch. Every arm leaves a `FinishedAttempt`: its whole change against the base read through an index of its own (new and deleted files included), its steps, its cost, how long it ran and how it ended. One arm failing never fails another, or the task. An arm whose harness this run cannot work ends `failed`, saying so.
- **Steps are actions, never words** (`arms/steps.ts`). Relay's from its session file, Claude Code's from its stream-json, Codex's from its `exec --json` items: each call and what came back. What the harness said about its work is dropped, as the benchmark's picker drops it (ported from relay-bench `meta/pick.mjs`).
- **Relay's arm** (`arms/relay-arm.ts`) is the queue's own worker (`QueueTaskRunner`) on the arm's copy of the task: a fresh session, the arm's budget as its spend limit, its model on the route, its strategy added to the brief. Each arm gets a runner of its own, so a person's steer, budget, pause or cancel reaches every Relay arm. In E2B it works exactly as a D-89 attempt: session and model calls here, tools there, work back to its worktree.
- **Claude Code and Codex arms** (`arms/cli-arm.ts`, `arms/harnesses.ts`) run on the person's own install and login, on this machine; Relay never ships, installs here or signs in to either. A missing install or login ends that arm `failed` in one plain sentence before anything runs (`claude auth status --json`, `codex login status`). Claude Code: `claude -p <prompt> --output-format stream-json --verbose --permission-mode acceptEdits --allowedTools Bash --no-session-persistence --max-budget-usd <budget>`: edits in its copy accepted, commands run, anything else that would ask refused since nobody answers. Codex, from the installed 0.146's own `exec --help`: `codex exec --json --cd <copy> --sandbox workspace-write -c sandbox_workspace_write.network_access=true --ephemeral`. Costs: Claude Code's own (each message's usage at Relay's prices as it comes, then its result's total); Codex's tokens at Relay's price for its model (the arm's, else the one in the person's `~/.codex/config.toml`; a model the price list lacks at its provider's dearest, so a budget still holds). Each is stopped, with everything it started, at its budget or the task's abort.
- **The model proxy, for Claude Code and Codex in E2B** (`arms/model-proxy.ts`). In the sandbox (D-89's, brought to the arm's worktree), the harness is installed from npm at the version installed here, and a small Python program (standard library only, on the runtime every template carries) listens on 127.0.0.1 and starts the harness with that address as its endpoint and a stand-in key. Each model call is a line on the program's stdout, which reaches this machine over envd's process stream; it is made here with the person's key from this machine's environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`), and the answer goes back chunk by chunk over the process's stdin, so streams stream. The real key never enters the sandbox: not its variables, its files or any process. Every call is metered here at Relay's prices against the arm's budget; once spent, the next call is refused in the provider's own error shape and the arm is stopped. Claude Code there runs with `bypassPermissions` and Codex with `--dangerously-bypass-approvals-and-sandbox` and a model provider of Relay's: the sandbox is the run's isolation.
- **Parallel attempts in the queue** (`core/meta/queue-runner.ts`). While the switch is on, the supervisor's runner is `MetaTaskRunner`: understand, route, run arms, verify, record, then the picked attempt's change applied to the task's worktree. The supervisor then does what it always does: commits it, verifies it with the queue's checks in a clean checkout, writes the report, and publishes it through the existing publisher, which adds "How this change was chosen": the verifier's reason and each attempt in a line. No pick ends the attempt with the verifier's reason, and the queue retries or parks it; attempts that only reported they were blocked bring their BLOCKED.md, so D-38 and D-74 hold. A person's cancel or pause stops every arm (this runner follows the control channel too, for the arms that do not). Every arm's spend and the verifier's count as the attempt's. A task with no checks (a fresh project's set-up task, D-84) is worked by the queue's own runner as before: there is nothing to tell its attempts apart by.
- **The parts registry** (`core/meta/parts.ts`): `metaParts(context)` gives each part a builder set with `setMetaPart`, else its stand-in. Understand: kind `other`, the queue's difficulty (its profile's size) when it has one, the queue's checks as `runnable.checks`. Route: one Relay arm with the task's budget, or `meta.attempts` (1 to 5) Relay arms with an equal share each, in E2B when the queue's tasks work there; the Claude plan route gets one. Verify: the first attempt, in order, that finished or stopped at its budget with a change whose queue checks pass (`MetaContext.queueChecks`: a clean checkout of a commit of it, as the queue verifies). Record: nothing. A task with no spend limit gives its arms none, as it had none.
- **THE SWITCH: `RELAY_META`.** `1` turns it on and `0` off; unset takes `META_DEFAULT` (`core/meta/parts.ts`), which is false. Off, `queueRunnerFor` hands the supervisor the queue's own runner and publisher, the very same objects, and nothing here runs: no worktree, no log line, no event, no setting read.

**Shared changes** (kept small). `queue-command.ts` builds the runner's options once and hands them, with a runner per arm, to `queueRunnerFor`; `E2BTasks` gains `openAt` (a sandbox brought to any worktree) and `E2BTaskSandbox` gains `runCommand`, `upload` and `startProcess`; settings gain `meta.attempts`. `types.ts` is unchanged.

**Not done.**
- No real Claude Code, Codex, model, E2B sandbox or GitHub call: every test uses fake CLIs on a PATH of their own, the faux provider, the fake E2B (whose sandboxes are local folders running their commands for real, so the Python proxy, envd's streams and the bring-back all run) and a stand-in provider. Not exercised: npm installing either harness in a real E2B template, the real CLIs behind the proxy (Claude Code's `ANTHROPIC_BASE_URL`, Codex's custom provider over the Responses API), and the real CLIs' permission flags on this machine.
- Claude Code and Codex in E2B need an API key on this machine; a Claude or ChatGPT subscription login is used only on this machine. Codex on this machine is held to its budget only when it ends a turn, since it reports usage only then.
- A cancel reaches Claude Code and Codex arms within two seconds; a steer or budget change reaches only Relay's arms. Attempts do not resume across runs: a stopped run starts the task's arms afresh.
- The stand-ins decide nothing: until D-99 to D-101 are on, a task is worked by Relay arms alone and the first that passes is kept. The report shows no per-arm table, and an arm's E2B sandbox cost is logged, not reported.

**Amendment, 25 Oct 2026.** Round 2 closes the gaps the first round left in the arms, still behind `RELAY_META` (off means off: none of this runs, reads or writes anything while it is off).
- **A strategy is words every harness is told** (`arms/strategy.ts`). `reproduce-first`: write a test that shows the problem, confirm it fails for the reason the task describes, then make the change, see the test pass and leave it in the change. `plan-first`: write a short plan of the change in the arm's own notes (`.relay/arm-notes.md` in its copy), then follow it; the notes are left out of the arm's change (its diff, the patch brought to the task's worktree), so they never reach a branch or a pull request. `direct`: nothing added. The same words reach Claude Code and Codex in their prompt and Relay's worker in its brief. relay.arch lists them as prompts (`meta.reproduceFirst`, `meta.planFirst`), with the prompt Claude Code and Codex get (`meta.arm`), and a new `arm` agent that names them. Version 11.
- **Arms resume.** When the daemon or `relay queue run` stops in the middle of a task, or a person pauses it, the arms that finished or stopped at their budget are kept: their copy, their `FinishedAttempt` and a Relay arm's session in `<queue>/meta/arms/<task>/<arm>.json`, and what Understand and the router said for the attempt in `plan.json` beside them (`arms/resume.ts`). The next run of the same attempt from the same base commit goes on with that plan, uses the kept arms and starts only the others; a kept arm is used only for the same task, attempt, base commit and arm (harness, model, way of working, budget and where), and only while its copy is still a worktree at that base. The base of an attempt with uncommitted work is now dated as its HEAD (`armBaseCommit`), so the same files on the same HEAD are the same commit in every run. A kept arm's spend is counted once: in the run it ran in, or, when that run was killed before it could hand its spend to the queue, in the run that uses it. An arm sent back for its one repair try is kept again only once the try ends. The copies and what was kept are removed once the attempt is done, picked or not, or the task is cancelled, and, as each run starts, those of tasks no longer waiting or worked.
- **Each arm on the report and the pull request** (`arms/table.ts`). The `meta.pick` event carries a row for every arm, in words: its harness, model, way of working, where it worked, how it ended, its cost (its E2B sandbox's shown), its time and whether it was kept. The supervisor's report shows them as a table, "Attempts at once", at the end of the task's Tasks section; Verify's proof shows the same rows in its cost table, which gains a Where column. A pull request with a proof leaves the report's table out, so the rows are said once; one without keeps it, and "How this change was chosen" is now the reason alone.
- **An arm's E2B sandbox is in its cost.** What a Claude Code, Codex or Relay arm's sandbox cost at E2B's prices is added to the arm's cost (`FinishedAttempt.sandboxUsd` shows the part), so it counts in the task's spend, against the task's budget (what the verifier may spend) and in the arm's recorded outcome. Each sandbox is an `attempt.sandbox` event, as the queue's own attempts' are, marked `inSpend`, and the report's E2B line says how much of the E2B total is already in the spend.
- **A steer and a budget change reach every arm** (`arms/control.ts`). Relay's arms read the control channel themselves, as before. For Claude Code and Codex the meta-harness's runner reads it for them: a person's message is queued and given as one more round once the arm's current round ends, in the same copy, through the same follow-up as the verifier's repair try, held to what is left of its budget, and the run's log has a `control.applied` for it. A budget a person sets is the most each arm may spend from then on, never more than the share the router gave it (Claude Code holds the `--max-budget-usd` it started with): an arm that has already spent it is stopped at once, on this machine or in E2B (the model proxy refuses its next call), and one that reaches it later is stopped then.
- **Codex's budget, mid-turn.** The installed Codex (0.146) writes usage in `exec --json` only on `turn.completed`; the events its binary names are `thread.started`, `turn.started`, `turn.completed`, `turn.failed`, `item.started`, `item.updated`, `item.completed` and `error`, so there is no per-response usage to read. On this machine a Codex arm is therefore stopped on time: after as long as what is left of its budget lasts at `CODEX_MINUTE` (20,000 fresh input tokens, 180,000 read from the cache and 4,000 written a minute, at its model's price: a little over 4 minutes for $1 on gpt-5.6-sol), counted again from each turn it says it spent. Stopped that way it ends `stopped-at-budget`, its cost is counted as that budget, since what it really spent is never said, and the run's log says so when it starts and when it stops. In E2B its calls pass through the model proxy, which meters each one, so there it was already held to its budget mid-turn.
- **Cancelled and paused arms are recorded.** `ArmEnding` gains two values, `cancelled` and `paused` (`types.ts`; the only change there besides `FinishedAttempt.sandboxUsd`, both additions). A Relay arm a person cancelled or paused ends so; when a person's cancel or pause stops the task's arms, the Record part gets every arm of that run ending `cancelled` or `paused` (one that had finished says so in its words) with nothing picked, and the router's learning (`router/learn.ts`, D-101) leaves out a run with any such arm, so a stopped run neither wins nor loses. A paused task's run that resumes it is a run of its own.

**Not done (25 Oct 2026).**
- Still no real Claude Code, Codex, model or E2B: the tests use the fake CLIs (which now wait to be steered and hang mid-turn), the fake E2B and the real supervisor with scripted workers.
- `CODEX_MINUTE` is a starting estimate, not a measured rate: a Codex arm on this machine may be stopped before its budget is really spent, or after.
- A Relay arm that was working when the run stopped starts a fresh session; its unfinished session is not resumed (D-40) in the arm's copy.
- A message that arrives after a Claude Code or Codex arm finished, while the others still work, is not given to it, as a Relay session that has ended is not steered.
- A kept plan stands for the attempt: a spend limit a person changed for the task between the two runs does not change the kept arms' budgets; one sent to the live run reaches them as above.

**Amendment, 25 Oct 2026.** Round 3: an arm can be any command-line harness the person declares, and every attempt says the version it ran at. Still behind `RELAY_META` (with it off, nothing here reads a declaration or runs one).
- **A declared harness** (`arms/declared.ts`). The founder's design has arms for any harness, not three in code. A declaration in the person's own settings (`meta.harnesses`, the global settings only, since a repository's settings must not declare a command this machine runs) or in `<agentDir>/meta/harnesses.json` says: its name (`aider`, which the meta-harness names `cli:aider`) and label; the command and its arguments (`{prompt}`, `{promptFile}`, `{cwd}` and `{budgetUsd}` filled in, `modelArgs` with `{model}` only when the arm names a model); how the prompt is passed (an argument, stdin, or a file of its own outside the copy, removed afterwards); the folder of the copy it runs in; how its output becomes steps (plain text, where a line after a declared prefix is a call and the lines after it its output, and nothing without a prefix since plain text is mostly words; or JSON lines, with dot paths for the call, its name and its output, and the values a line must hold); how its spend is read when it says it (a field of a JSON line or a pattern's first group, a running total or one call's cost each); how its version is read; how to ask whether the person is signed in; and its time limit (30 minutes by default, 600 at most). A declaration that cannot be used is said in plain words ("harness 2 in your settings (meta.harnesses): name is missing"), in the run's log and in `relay router`; a name declared twice is taken from the settings.
- **Worked as Claude Code and Codex are**: on this machine, on the person's own install and login, in the arm's own copy, never in E2B (the router never sends it there, and the driver refuses it); found on the PATH, its sign-in asked before anything runs, stopped at its budget when it says its spend, at its time limit (`timed-out`, "Aider was stopped at its time limit (30 min)") and at the task's abort. A harness that never says its spend is held only by its time and counted at its whole share, as Codex stopped on time is, so the task's budget still holds; the run's log says so. A person's message reaches it as one more round and the verifier's repair try as a follow-up prompt, through the arm runner's existing paths. The router decides when it is started (D-101's amendment).
- **`HarnessId` gains declared names** (`types.ts`: `BuiltInHarnessId`, the three names as before, and `DeclaredHarnessId`, `` `cli:${string}` ``; `HarnessId` is their union). The prefix keeps a person's own `codex` declaration apart from Relay's Codex, and any name Relay adds later apart from theirs. The names and the order sets of arms are written in are kept in one place (`core/meta/harness-ids.ts`); the report's table, the proof and the router's words say a declared harness by its label.
- **The version on every attempt.** `FinishedAttempt.harnessVersion` (new, optional): `claude-code@2.1.300` from the installed command's `--version` as the arm runs (in E2B the version installed there, which is the one here), `cli:aider@0.86.1` for a declared one; a Relay arm is recorded as `relay@<version>` by the Record part. `ArmRunOutput.version` (optional) carries it from the driver.
- **Shared changes** (kept small; another builder changes `run-arms.ts` and `queue-runner.ts` in the same round). `run-arms.ts`: `ArmRunOutput.version?`, `finish` copies it to `harnessVersion`, a steered round keeps it, and an arm's name comes from `harnessLabel` (`HARNESS_NAMES` is now Relay's three names only). `queue-runner.ts`: `MetaTaskRunnerOptions.harnesses?` and its drivers added to the run's drivers. `cli-process.ts`: `startCli` takes `stdin`. `cli-arm.ts`: the version. Settings gain `meta.harnesses` (`getMetaHarnesses`, global only). `queue-command.ts` reads the declarations once a run while the router is on, logs any it cannot use, and gives them to the arms and the router.
- **Not done.** No real harness was declared and run: the tests drive a fake command line through each way of passing the prompt and of reading its output, and every way it can end. The docs' Aider example is how a declaration reads, not a tested setup. A declared harness has no E2B path and no model proxy, and a person's lowered budget stops it only when it says its spend.

**Amendment, 25 Oct 2026 (round 3).** Four gaps between the founder's system design and the arm runner, closed behind `RELAY_META` (off means off: with it off none of this runs, reads or writes anything, and the queue starts its machines as it always has).
- **Every arm and every check starts from the same runnable snapshot** (`arms/start.ts`). Once the attempt's profile is known, its runnable snapshot (D-100) is taken as current only when the profile names the snapshot the repository's record (`runnable.json`) has now and the files that decide its setup are the same at the attempt's base commit as where it was made (Understand's own `staleReason`). Then an arm in E2B starts its sandbox from the snapshot instead of building D-89's template (`E2BTasks.openAt` with `snapshotId`, through `relayRunner`'s new `start` and `OpenArmSandbox`'s `snapshotId`): the snapshot's setup is done there, the worktree is brought onto it from the snapshot's commit, and `maintenance` runs as before. An arm's copy on this machine is set up with the snapshot's `setup` commands, in its `workingDirectory`, instead of the blueprint's `initialize` and `maintenance`, and so is the copy of the one repair try. Only a snapshot in the person's own account is used, never one of Relay's sandboxes (`runnableOf` already leaves those out). When there is no snapshot, it is out of date, this machine no longer keeps it (`DirectSandboxControl.keptTemplate`), E2B cannot start a sandbox from it, or the sandbox lacks Relay's Python runtime (an arm's kernel and the model proxy run on it; a snapshot made while the runtime could not be read has none), the arms start as before and the run's log says why ("t0001's attempts start as the queue readies a task: the runnable snapshot was made at commit 1a2b3c4d5e6f and is out of date for this attempt: package-lock.json changed since it was made").
- **An arm still working when another attempt is proven is stopped.** The arm runner tells a watch each attempt as its arm ends (`RunArmsOptions.watch`), and the queue runner hands it to the verifier at once (`Verify.start`, D-99's amendment below). Once one attempt is proven (no project check or reproducing test failed, each ran and passed, and every requirement written from the request is met), the arms still working are stopped through the watch's signal, and each ends `superseded` ("it was stopped before it finished: another attempt, a1, was proven first"). It is never kept for a later run, never checked, its spend so far is its cost and the attempt's, its row says "stopped: another attempt was proven first", and the run's log has a `meta.proven` event naming the proven arm and the ones stopped. The router (`router/learn.ts`) keeps such a run, unlike a person's cancel or pause: the stopped arm stays in its run's set, which counts by whether an attempt was proven and picked, so the arm itself counts neither for nor against it; `superseded` is one more value an imported outcome may have. Budget: while arms work, what they may yet spend (`heldForArm`: each arm's budget, and for an arm in E2B an hour of its sandbox at E2B's prices, the life E2B's Hobby plan gives one, D-89) is held back from what the early checks may spend, and the queue counts what verifying spent once, with the pick, or on its own when a person's stop or an error ends the attempt before one.
- **Nothing proven after the repair try: an honest stop, work kept** (`arms/kept.ts`). The closest attempt (the fewest failed project checks and reproducing tests, then the most checks passed, then the fewest failed in all, then finished before stopped at its budget or failed, then the smallest change; never one that changed nothing, only wrote a BLOCKED.md or was stopped) is kept as a commit on the local branch `relay/<task>/best-attempt`, made with `git branch --force` (so a branch checked out somewhere is never moved) and never pushed, and as a patch, `<queue>/meta/best/<task>.patch`. The other copies are removed as before. One plain sentence ("Relay made 2 attempts at once (Relay and Claude Code) and gave a1 one more try, but none was handed over: the closest, a1's, still fails `npm test`, and its work is kept on the local branch relay/t0004/best-attempt (never pushed) and in ~/.relay/agent/supervisor/acme/app/meta/best/t0004.patch.") goes on the `meta.pick` event as `kept`, which the supervisor's report shows under "Attempts at once" (`ReportArms.kept`), in the run's log, and at the end of the attempt's failure, so the queue's next try reads it. A later try of the task keeps its own closest attempt in the same place.
- **Limits across tasks** (`core/meta/limits.ts`, `utils/slot-pool.ts`). Parallel tasks times arms must stay within the person's E2B plan and each provider's rate limits, whichever repository each task is in, and every repository's queue run is its own process. So the limits are slots shared through files every Relay process on this machine sees (`<agentDir>/meta/slots/<pool>/slot-<n>.json`, taken with an exclusive create, given back by removing it, taken back from a process that is gone). One machine pool: every sandbox `DirectSandboxControl` makes while the meta-harness is on (an arm's, a check's, a template build's, Understand's clean machines in the person's account) takes a slot before it is created and gives it back when it is killed. Relay's broker's sandboxes are on Relay's plan and take none. One pool per provider: every model call of a Claude Code or Codex arm in E2B through the model proxy takes a slot of its provider's pool for as long as its answer streams, and is checked against the arm's budget again once it has one. One that finds no slot free waits, in the order it came within a process, never fails, and the log says so when it starts and ends ("t0001-a2's sandbox waits for a free E2B machine: all 20 that this machine runs at once are in use (...)"). relay.arch gains `limits` ("set here"): `e2bMachines` 20, what E2B's Hobby plan runs at once (the plan D-89 assumes), and `providerCalls` 8 for each of Anthropic and OpenAI, a starting choice; the global settings `meta.machines` and `meta.providerCalls` change them. relay.arch version 14. `relay queue run` makes the pools only while `RELAY_META` is on.
- **Shared changes** (kept small, each the same behaviour with the meta-harness off). `types.ts`: `ArmEnding` gains `superseded`; `Verify` gains the optional `start` and the new types `VerifyStart`, `EarlyVerdict` and `VerifySession`; no existing field changed. `DirectSandboxControl`: `keptTemplate`, the optional `slots`, and a signal on `prepareTemplate`, `startCheck` and `startTask`. `SandboxCheckRunner`: `checkFrom` (a check from a given template, else as `check`). `E2BTaskSandbox.open`: `fromSnapshot` and `SnapshotUnusableError`. `E2BTasks`: `open(request, snapshotId?)`, `openAt`'s `snapshotId`, `checksFrom` and `slots`. `RelayArmDriver.runnerFor` takes the arm's runnable. The supervisor's report: `ReportArms.kept`. Settings: `meta.machines`, `meta.providerCalls`.

**Not done (round 3).**
- Still no real run: the snapshot, the pools and the stops were exercised against the fake E2B, scripted workers, the faux provider and the real supervisor. Not exercised: a real E2B snapshot made by Understand started by an arm, and a real provider's rate limit.
- The pools' sizes are starting choices. Relay's own model calls (a Relay arm's session, the verifier, Understand) are not in the providers' pools; only the proxied calls of Claude Code and Codex in E2B are. E2B's own count of the person's sandboxes is not read: another tool using the same E2B account is not seen.
- An arm in E2B is held at an hour of sandbox while it works; one that lives longer on E2B's Pro plan can leave the early checks less than they were given (the pick, made once every arm has ended, is exact).
- A Relay arm stopped because another was proven has its session ended, not paused: a later try starts its arms afresh.
- A later try of a task replaces the earlier try's kept best attempt; the branch is not pruned when the task is verified or removed.

**Amendment, 29 Oct 2026 (the end-to-end run).** The first real run of `relay queue run` with `RELAY_META=1` (the built CLI, a scripted model server, a scratch repository) found three things in the arms that the tests with fakes missed. Still behind `RELAY_META`.
- **The model that ran.** `FinishedAttempt.model` (new, optional, `provider/id`): a Relay arm's is read from its session's replies (the last reply's provider and model, else its last model change); Claude Code's from its stream (each message's `model`, else the start event's); Codex's from an event that names one, else the one it was started with or the person's config names. `ArmRunOutput.model` carries it, a steered round and the repair try keep it. The record (D-101), the report's and the proof's table of arms, and the pick's sentence say it instead of "default", which only means the harness chose.
- **The turns it took.** `FinishedAttempt.turns` (new, optional): a Relay run's `RunResult.turns`, Claude Code's `num_turns`, Codex's finished turns, added up over a steered round and the repair try. The queue runner returns the picked arm's as the attempt's `turns`, or every arm's together when none is picked, so the task's report says them (a task whose arm took 8 said 0). A harness that does not say its turns (a declared one, unless its output does) adds none.
- **A lockfile an install made stays out of the change.** In a repository with no lockfile, the queue's `initialize` in the task's worktree and each arm's in its copy made a `package-lock.json`, which the task's commit took. When the picked change is brought to the task's worktree, a lockfile (the verifier's noise rule: `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `Cargo.lock`, `poetry.lock`) that git does not track there, or that the attempt added, is left out of the patch and removed, and the run's log says so; unless the task asked for dependency changes (Understand called it a chore, or its request names dependencies or a lockfile).
- **Not done.** Codex's `exec --json` names no model in the events 0.146 writes, so its model is the one it was started with or configured with. The plain queue (`RELAY_META` off) still commits a lockfile its `initialize` made.

**Amendment, 30 Oct 2026 (D-107).** With the plan meter given (`CliArmOptions.plan`, which `relay queue run` gives), a Claude Code or Codex arm on this machine whose harness says it is signed in with a plan (`CliHarness.billing`: `claude auth status --json`'s `authMethod`, `codex login status`'s words) runs on the plan (`core/plan-usage/plan-arm.ts`): no `--max-budget-usd`, Codex without `--ephemeral`, stopped at the task's share (ending `stopped-at-budget`), and paused at a plan limit with its work on `relay/<task>-<arm>`, going on after the reset. An arm whose harness moves to another model is treated as at a limit, never accepted. An arm in E2B, one on an API key, and every arm without the meter run on dollars as before.

### D-99 Verify and pick: every attempt is checked, and only a proven one is handed over

Decided 24 Oct 2026, the meta-harness's Verify part (`core/meta/types.ts`: `Verify`, `PickResult`), from the founder's "PROVE (reproduce first) → OUT (PR with proof)". Built switched off: nothing a person sees or pays for changes until it is turned on.

**Context.** The meta-harness runs several arms on one task (Relay, Claude Code, Codex; D-98) and must hand over one result, or none. The queue's own proof of a task is its gates on a clean checkout (D-33, D-50); a bug's fix had nothing that showed the bug was there before and gone after, and nothing compared two attempts that both pass the gates. relay-bench's blind picker (`meta/pick.mjs`) chose between such attempts by evidence alone and, on round 1's Terminal-Bench pairs, scored 86 to 87 percent where Claude Code alone scored 83 (`results/meta-pick-round-1.md`).

**Decision** (`core/meta/verify/`).
- **Reproduce first** (`reproduce.ts`). For a task Understand calls a bug, before any attempt is read, the verifier's model writes one new test file and the command that runs only it, from the request, the project's check commands and the repository at the base commit (its AGENTS.md or CLAUDE.md, manifest, tracked files, the files the request names or whose code holds a name the request writes as code, and an existing test or two). It is laid over the base commit and run on a clean copy. A test that passes there is not used; one that cannot run (exit 126 or 127, timed out, preparation failed) is not used; one that fails is shown, with the end of what it printed, to the model once more, which says whether it fails because of the bug or because the test is wrong, and a wrong one is not used, nor one whose failure could not be looked at (no answer, or no budget). The test runs as one of the project's tests, so the blueprint's services come up for it (REPO-08), from the folder the checks run in, which the model is told. A test whose command the setup guard refuses (`guardProposal`, REPO-05: one line, nothing fetched, nothing written so it cannot fail), whose path git cannot lay into a commit, or that would replace a file the base commit has, is not used. Each test not used is said, with why, in the pick's reason. An arm with strategy `reproduce-first` gives its own test the same way: the test files its change added or changed, the command the model gives for them, the same base-commit run and the same look. Every test that is used is run on every attempt, laid over its commit, and an attempt is proven only if it passes them all.
- **Project checks** (`machine.ts`). The profile's `runnable.checks`, then the queue's own gates, each once, run on a clean copy of each attempt through the queue's check machine: the `CheckRunner` the queue verifies with (a clean checkout beside the repository, or an E2B sandbox under `RELAY_E2B_TASKS`), prepared as the queue prepares one. A copy that cannot be prepared (`initialize` or `maintenance` fails) fails its first check, as the queue counts it; a machine that fails, services that do not come up, or a budget that is spent is a check that did not run. Not the person's own runners (D-69): they report one run for every command, read as one verdict for them all, and a GitHub Actions runner pushes the branch it checks. An attempt's worktree is made into a commit through a throwaway index on top of the base (new files in, ignored files out), so nothing in the worktree, its index or its branch changes; a copy that is not a worktree of the repository (one brought back from a sandbox) is fetched from by the commit's hash. Each command is its own check; ones after the first failure are "not run". Where the profile says the checks do not run in a clean machine, none runs and no test is written, and that is said.
- **Requirement checks** (`requirements.ts`), the request check (D-75) made into a list. From the request alone, at most relay.arch's `verify.maxRequirements` (8) checkable requirements in its own words; each attempt is judged on all of them as D-75 judges a task's details (met, not met or unsure), each with the line of its change or its checks' output that shows it, reading D-75's diff (code first, then docs, then tests, lock files out) without a harness's own notes, cut to `verify.diffChars` (60,000).
- **Cross-review** (`review.ts`). One call shows every attempt's change under a letter (at most eight), in an order fixed by the task, sharing twice `verify.diffChars` between them, with nothing that names a harness (a `.relay`, `.claude` or `.codex` folder at any depth is left out), and asks whether the person who merges would merge each as it is; with two or more, it compares them. "Would not merge" fails the review check.
- **One repair try.** When no attempt that may be handed over fails no check, the best one with at most `verify.repairMaxFailures` (2) failed checks and at least one passed is sent back once through the injected `repair(attempt, failures, { budgetUsd, signal })` (D-98 supplies it; without it nothing is sent back), then checked again in full. It may spend what is left less what checking it again could cost, and gets no try when that does not fit. `repairSendBackText` words the failures for the arm. A repair should work in a copy of the attempt's worktree: then the repaired attempt replaces the first only when it does at least as well, and otherwise the attempt as it first finished stands; a repair in the same worktree always stands, since the first result is gone. The one that stands is `PickResult.repairedAttempt`, its cost the first run's and the repair's together.
- **The pick.** An attempt may be handed over only when no project check or reproducing test failed on it, and it is proven (every one of those ran and passed, and there was one) or meets every requirement and review with at least one check passed: an attempt nothing could check is never handed over, and `picked` is null with every attempt's reason. Among those: proven first, then complete, then the most checks passed. Attempts still level go to the blind picker; when it cannot choose (no answer it can use, or no budget), the smallest change wins (lines added and removed, notes and lock files out), then the cheapest.
- **The blind picker** (`pick.ts`), ported from `meta/pick.mjs` with its tests: the attempts shown as A, B, ... in an order fixed by the task; each shown only as evidence, the results of the project checks and reproducing tests on its clean copy (the model-judged checks left out), its change without lock files or a harness's notes, and its actions and their outputs (`ArmStep`s, which never hold an arm's own words; the transcript readers for Relay sessions, Claude Code's stream and ATIF trajectories drop prose), each tool's name made one neutral word (run, edit, read, ...) and plan-keeping steps left out, since every harness names its tools its own way. Never the arm, its harness or its model. Its instructions are the exam's with one sentence changed: there the result was checked by a hidden test suite, here by tests it cannot see once it is chosen. The exam showed tool names as they were and left a harness's folder out only at the root.
- **Proof on the pull request** (`proof.ts`). `renderProof(pick, attempts)` is a "Proof" section: the reason (which arm won and why, what every other attempt failed, every test not used and the repair try), a table of every check on a clean copy of each attempt, the reproducing tests with what they printed on the base commit and their files, a table of each attempt's harness, model, way of working, ending, cost and time, what checking cost, and what each check saw. The engine carries it: `RunResult.proof` from a run, then `PublishContext.proof`, and `pullRequestBody` puts it after the report and before "Closes". `proofForPullRequest` gives it only while the switch is on.
- **Models and money** (`context.ts`, `budget.ts`). Every call goes through the Decider's `askForJson` (one checked JSON answer, sent back once) on the run's model for relay.arch's `verify.tier`, strong (`verifierModel`). What the verifier may spend is the task's budget less what its arms spent. A call is priced at its most before it is made (both rounds, whole answers, list prices, long-context prices past their threshold, a token taken as three characters) and made only when that fits; that cost is held while it runs, so attempts checked at once cannot both spend it. A check machine's cost (`CheckResult.sandbox.usd`) is counted when known, and none starts once the budget is spent. A check that does not fit is `passed: null` with why. `PickResult.costUsd` is the verifier's calls, its check machines and a repair try that did not stand; a repair that stands is in its attempt's cost, so nothing is counted twice.
- **relay.arch.** A new `verify` section ("set here": `tier`, `maxRequirements`, `repairMaxFailures`, `diffChars`), the seven prompts (`meta.reproduce`, `meta.reproduceJudge`, `meta.testCommand`, `meta.requirements`, `meta.requirementCheck`, `meta.crossReview`, `meta.pick`) and a `verifier` agent. Version 7.
- **THE SWITCH: `RELAY_META_VERIFY`.** `1` turns it on and `0` off; unset takes `META_VERIFY_DEFAULT` (`core/meta/verify/switch.ts`), which is false. Off, `verifyPart` returns the arm runner's stand-in without resolving a model, no verifier call or check runs, and no pull request carries a proof. relay.arch's section is compiled in either way.

**Where code reality changed the plan.**
- **`PickResult` gained two optional fields**: `repairedAttempt` (after a repair the worktree and diff to hand over are the repaired ones) and `reproducingTests` (the proof shows the tests, which no check holds whole). `costUsd` gained a comment saying what it counts; its type is unchanged.
- **Diffs are read whatever git's settings.** A path git quotes, a `diff.mnemonicPrefix` or `diff.noPrefix` header and a rename are read for their path; a part whose header cannot be read is kept, never taken for noise.
- **The reproducing test is judged once more.** A test written without running anything often fails on the base for its own reasons (an import it gets wrong); failing on the base is not enough, so one more call reads its output. Without it one broken test would fail every attempt.
- **The request check is reused, not called.** D-75 keeps only the details it finds unmet, each attempt its own list; the pick needs one list every attempt is held to, so the list is written once from the request and each attempt is judged on it, with D-75's diff, verdicts and wording.

**Not done.**
- Not wired into a queue run: D-98's runner calls `verifyPart`, supplies `repair` and sets `RunResult.proof`. Nothing calls the verifier yet.
- Money can run a little over in two ways: a check machine's cost is known only after it ran, so with attempts checked at once the last sandboxes may pass the budget; and the model layer's replacement of a refused model (D-61) asks again without a round the price allowed for.
- No real run: every test uses the faux provider, attempts in real git worktrees in a temp folder and a check machine that answers by the files of the commit it gets; one test runs real commands in clean checkouts with node. No E2B sandbox, no real model.
- A reproducing test is not added to the change handed over; the proof shows it so a reviewer can add it.
- Nothing judges a reproducing test beyond failing on the base for the bug: a test that is wrong in a way the look misses fails every attempt, and nothing is handed over.
- The picker's 86 to 87 percent was measured on pairs with transcripts or patches, not on attempts with this verifier's checks; whether the order before it (proven, complete, checks passed) helps is not measured.

**Amendment, 25 Oct 2026.** Round 2 closes the gaps the first round left in verifying and picking (no new decision; `RELAY_META_VERIFY` and `RELAY_META` are unchanged, and with them off nothing here runs).
- **The reproducing test goes into the change** (`verify.ts` `addTests`, `queue-runner.ts`). A test that failed on the base commit for the bug and passes on the picked attempt is laid into the change handed over, so the pull request carries it, when the picked attempt has no file of its own at its path (one it already has, as it is, counts as there: `ReproducingTest.inChange` is `present`), the blueprint's `scope` lets a task change that path, the repository does not ignore it (the task's commit would never hold it), and the project's checks pass on a clean copy with the test in. Otherwise it is not added, and the reason says why ("a1 has a file of its own at test/repro.test.js", "the blueprint's scope does not let a task change ...", "the repository ignores ...", "`npm test` fails with it in"); nothing of the attempt is ever replaced. The queue runner writes an added test into the task's worktree with the attempt's change, and the proof says "It is added to the change handed over" (`inChange: added`).
- **A wrong reproducing test cannot veto everything** (`findSuspects`). When every attempt fails a reproducing test while at least one passes every project check (at least one ran) and meets every requirement written from the request (at least one), the test is taken to be wrong itself: `ReproducingTest.suspect` says why, the reason says "It decides nothing, and is not added to the change", it counts for nothing in the pick, the picker's evidence or the repair's failures (so no arm is sent back to make a wrong test pass), and the proof marks its row "taken to be wrong, not counted". A repaired attempt that then passes it makes it count again. Without such an attempt the test stands, as before.
- **A worse repair never stands.** The repair works in a copy of the attempt's worktree (D-98's `repairArm`, below in D-103's amendment), so the attempt as it first finished is still there; the verifier keeps the repaired one only when it does at least as well (`atLeastAsGood`: it may be handed over when the first may, it is no worse on the evidence and it fails no more checks), also when neither may be handed over, where the first round's rule let any repair stand. `PickResult.repairTry` (new, optional) says whose attempt was sent back, the attempt as the repair left it, whether it stands and what it spent; the queue runner removes the copy that lost at once.
- **Repair cost is counted, once.** `PickResult.costUsd` now holds the repair try unless the repaired attempt is the one handed over (then it is in `repairedAttempt.costUsd`, as before); a repair that stood but was not picked was in neither. The queue runner still counts the repair as it is spent, so a stop never loses it, and takes it out of the pick's cost when the pick holds it. The proof shows each arm as it stands after the try, with the repair in that arm's row when it stood and in what checking cost when it did not ("with a repair try that did not stand ($0.20)").
- **No budget overrun.** When the model layer moves a refused model's call to the model that takes over (D-61), the same round is asked again there; that ask is now priced on the new model and held as well, and when it does not fit, the call ends there ("... was refused, and asking ... in its place does not fit: ..."). A check on a machine that bills by the second (an E2B sandbox in the person's account, D-89) is held before it runs at what the machine's last check cost, else at relay.arch's new `verify.sandboxCheckUsd` ($0.05), so checks started at once cannot spend the same money and none starts that would not fit ("a check here is expected to cost about $0.05, and the task's budget has $0.04 left"); the repair's room for checking it again includes its runs at that price. relay.arch moves on with it (version 13, with round 2's other changes).
- **The person's own runners (D-69) as the check machine** (`machine.ts` `verifierMachine`). Where the blueprint names a runner and the run uses it: over ssh, each command is a run of its own on it, so every verdict is that command's (ones after the first that fails do not run, as in one run); a runner command, which runs the checks its own way and gives one verdict for them all, and a GitHub Actions workflow, which gives one verdict and needs a branch pushed for each attempt, are not used: those checks run in a clean checkout on this machine, and the reason says why. The verifier never pushes a branch: the runner setting lets Relay push the task's own branch for its checks (D-70), not one for each attempt. The stand-in verify's checks do not use a workflow either, since pushing an attempt's commit to the task's branch would also refuse the task's own push later.
- **Shared changes.** `types.ts` gains `ReproducingTest.inChange?`, `ReproducingTest.suspect?`, `RepairTry` and `PickResult.repairTry?`, all optional; `PickResult.costUsd`'s comment says what it now counts (its type is unchanged). `MetaContext` gains `checkMachine?`; `MetaTaskRunnerOptions` gains `ownRunner?`, which `relay queue run` fills from the blueprint's runner.

**Not done (round 2).**
- Still no real run: every test uses the faux provider (a refused model included), a check machine that answers by the files of the commit it gets, real git worktrees, and real local checks with node for the GitHub Actions case. No E2B sandbox, ssh host, workflow or model was reached.
- A check can still cost more than its estimate, when it runs much longer than the machine's last one; the estimate keeps checks started at once from both spending the same money, not a long check from running long. A queue run's verifier call has no `onRefused` today, so the re-ask is held only when a caller gives one.
- An added reproducing test is checked with the project's checks once more on a clean copy, which costs one more run of them; a project whose checks do not run in a clean machine has no reproducing test to add.

**Amendment, 25 Oct 2026 (round 3).** Each attempt is checked as soon as its arm ends, so the queue can stop the arms still working once one is proven (D-98's amendment of the same round); `RELAY_META_VERIFY` and `RELAY_META` are unchanged.
- **`Verify.start`** (`verify.ts`, `VerifyRun`; `types.ts` `VerifySession`) begins a verification before every arm has ended. `check(attempt)` runs on that one attempt what can run on one attempt alone: the reproducing tests known by then (the verifier's own, written from the request at the first check, and the tests of test-first arms that have ended, each taken as its arm ends), its project checks and its requirements, and says whether it is proven: no project check or reproducing test failed, each ran and passed, and every requirement written from the request is met (requirements that could not be written leave nothing proven). `pick(attempts)` then works as before, once every arm has ended: an attempt checked already is not checked again, only run against a reproducing test that came after it and judged again on the requirements when they were written again; one stopped before it finished (`superseded`) is never checked, and the reason says it was stopped and why; the cross-review, the one repair try and the blind tie-break, which need every attempt, come there. Checking each attempt as its arm ends gives the same checks as checking every attempt at the end, on as many clean copies, nothing run twice (a test holds it to that). Without early checks (`Verify` called as before), the pick is the verifier as it was. The stand-in Verify (D-98) has the same `start`: each attempt's queue checks as its arm ends, read again by the pick.
- **Money.** `VerifyBudget`'s limit may move: while arms still work it is the task's budget less what the ended arms spent, less what the arms still working may yet spend (`VerifyStart.armsHeldUsd`); at the pick, the task's budget less what every arm spent, as before. A view of the budget (`view`) shares its money and counts its own refusals, so a check, a reproducing test or the requirements that the budget cut short while the arms worked are made again at the pick, when every arm's money is known (what they spent counts either way); an attempt is checked early only while there is room. `PickResult.costUsd` holds what the early checks spent too; with no candidate it is what was spent early (nothing when nothing was). `VerifySession.spentUsd` says what verifying has spent, for an attempt that ends before a pick. `prepareReproduction` is now the verifier's test (`verifierReproduction`) and each arm's (`armReproduction`), numbered as before.

**Amendment, 29 Oct 2026 (the end-to-end run).** Three things a real run found in verifying, with `RELAY_META_VERIFY` and `RELAY_META` unchanged.
- **A reproducing test stays a gate for one attempt** (`findSuspects`). "Every attempt fails it" is always true of one attempt, so a test confirmed to fail on the base for the bug was taken to be wrong whenever that attempt passed the project's checks and the requirement check said met, and a wrong fix was handed over (the run's t0004: `add` made to multiply, which the project's tests did not catch). A test is now taken to be wrong only when every attempt fails it and at least two attempts each pass every project check and meet every requirement written from the request: one such attempt is what a wrong fix looks like. With one arm, an attempt that fails the test fails: it gets the one repair try, then an honest stop with its work kept (D-98's round 3).
- **An arm that failed is never checked** (`isCandidate`). An arm whose session was given up as stuck ended `failed`, yet its copy held a change, which was checked, picked and recorded as proven (the run's t0001). It is now never checked, so never picked or proven, whatever its copy holds; the reason says "a1 failed (its session was stuck: ...), so its change is not checked or handed over." D-101's record also never writes `proven`, `verified` or `picked` for it.
- **Failures said once.** "No attempt is good enough to hand over" said an attempt's failures, then the same failures again in the repair try's sentence. When the one more try leaves the same failures, one sentence says both: "a1 fails the test written from the request, even after it was given the failures and one more try."
- The pick's sentence names the model the arm ran on (D-98's amendment of today).

**Amendment, 30 Oct 2026 (the harness redesign's E4 and E5).** At the founder's direction to build the terminal to the design canvas (C07, C08, T12, T13; redesign decision 7), with `RELAY_META_VERIFY` and `RELAY_META` unchanged.
- **One list of requirements** (`requirements.ts`). When Understand wrote the task's requirements before any arm started (`TaskProfile.requirements`, D-100's amendment of today), the verifier holds every attempt to exactly that list, as the person left it on the task's card, and writes none of its own; without one it writes its own from the request, as before. Every requirement check carries its id (`VerifierCheck.requirement`, "R1"), so the card, C07's checklist and the proof name the same R1..Rn; the proof's rows read `R1: "..."`, and the reason names "R1 \"...\"".
- **Test integrity** (`integrity.ts`), a deterministic check with no model, kind `integrity`, run on every attempt from its whole change against the base commit (`git diff -U0`, or the arm runner's diff when no commit could be made). It fails when the change deletes an existing test file, removes or rewrites lines of one (moved or re-indented lines and new lines do not count), or adds a skip or focus marker (`it.skip`, `xit`, `describe.only`, `@pytest.mark.skip`, `@unittest.skip`, `t.Skip(`, `#[ignore]`, `@Disabled`, `[Ignore]`, `markTestSkipped`, rspec `skip`/`pending`) or a runner option that leaves tests out (`--deselect`, `--ignore=`, `testPathIgnorePatterns`, `collect_ignore`, `-k not`). A test task (Understand's kind `test`) and a request that names the test file may change existing tests: counted and shown, failing nothing; skips and deletions never. It counts as a project check does (`provenBy`, `standingOf`): an attempt that fails it is not proven and never handed over, and the repair's send-back says to put the tests back. It proves nothing alone: proven still needs one project check or reproducing test, and it is not counted among the checks passed or shown to the blind picker, since every candidate passes it. `VerifierCheck.touched` lists what it found (`TestTouch`).
- **Cross-review by the other vendor** (`review.ts`). When a Claude Code arm and a Codex arm both worked the task, Claude Code's change is reviewed by an OpenAI model and Codex's by an Anthropic one, each vendor's in its own call: the model the other arm ran on (`FinishedAttempt.model`) when the verifier's registry can ask it, else that vendor's dearest model it can ask (`vendorReviewers`; `VerifyOptions.reviewerFor` replaces it). Any other attempt, and one whose other vendor cannot be asked here, is reviewed by the verifier's model as before, in one call, with why in its detail. Every review check names its reviewer (`VerifierCheck.by`). The review prompt also asks, per change, what neither the checks nor the change can show (`unverified`).
- **Not verified** (`PickResult.notVerified`): for the picked attempt, or with none picked the closest one, every project check or reproducing test that did not run, a bug no counting reproducing test showed, a test taken to be wrong, every requirement nobody could judge, a review that did not happen, and what its reviewer named; at most eight. The proof lists them under "Not verified".
- **Proof levels** (`levels.ts`). L1 is Relay's checks on a clean copy (the verifier's proven rule on the picked attempt, then the queue's gates before it publishes); L2 adds the pull request's CI passing on its head commit (its check runs and commit statuses together: one failed fails it, one running keeps it pending, none is "no CI"); L3 adds an approval (each reviewer's latest review, approved with nobody still asking for changes) or a merge. A ladder: L3 needs L2, so a repository without CI on its pull requests stays at L1 and says so. The proof opens with "**Proven L1 of 3**" when the picked attempt is proven. `relay queue run`, with the meta-harness and its verifier on, wraps its publisher (`withProofLevels`): each pull request it opens is polled with the same GitHub token every 30 seconds for up to two hours (a new one's CI gets three minutes to show up), and at the start of each run the published tasks of the last 14 days whose level can still rise are read once (`refreshProofLevels`). Nothing is written to GitHub. Kept at `<queue>/meta/proof-levels/<task>.json` for the task view (D-104).
- **One repair** (redesign decision 7): relay.arch's `verify.repairMaxFailures` is 1, so only an attempt with one failed check gets the one more try, as the canvas's "one repair, if anything fails" shows. relay.arch is version 18 (the new `understand.requirements` prompt, the review prompt's `unverified`, and this).
- **Shared changes.** `types.ts`: `VerifierCheck.kind` gains `integrity`; `VerifierCheck` gains the optional `requirement`, `by` and `touched`; the new `TestTouch`; `PickResult.notVerified?`. `crossReview` returns each attempt's check with what its reviewer named (`ReviewResult`). `cli/queue-command.ts`'s `publisherFor` also gives the repository and token as a `GitHubSource`. Two wire tests make their in-memory registry's catalogue refresh a no-op, since Understand's requirements call resolves the run's routing, which refreshes it and would drop the faux provider.

**Not done (E4, E5).**
- No real GitHub was reached: CI and reviews are read from a fake `fetch`. A watch that is still polling when `relay queue run` exits stops there; the next run reads the task again.
- `arms/kept.ts` (another lane's) still counts only project checks and reproducing tests as hard when it words a kept attempt; an integrity failure there is said as "could not be proven".
- The proof's test counts (C08 "419 passed · 0 failed · 4 new") are not read from the test output, and requirement lines are not yet matched to the test that proves each one.
- The integrity check reads markers by pattern: a skip made some other way (a renamed test function, a deleted assertion inside an otherwise kept line) is not caught; a moved assertion is not counted.
- With both vendors' arms, an attempt is compared only with the other attempts its reviewer reviews.

### D-100 Understand: what a task is, how hard, and whether its repository runs in a clean machine

Decided 24 Oct 2026, the meta-harness's first part (builder 3 of 6), coded against the shared shapes in `core/meta/types.ts` (`Understand`, `TaskProfile`, `Runnable`). Built behind a switch that is off by default; nothing is merged, released or published.

**Context.** In a mined set of 150 real repositories, 46 could not run their own tests in a clean machine. Every arm and every check of the meta-harness depends on the repository running, so whether it does is found once per repository and reused. Routing (D-46) already profiles a planned task (size, risk, kind) for its suitability table, and setup (D-64, REPO-05) already reads how a repository installs and checks itself and asks the light model once to fix a command that fails. Queue tasks in E2B (D-89) already build a repository's template in the person's own E2B account and start fresh sandboxes from it. Understand reuses all three rather than doing any of it a second way.

**Decision: kind and difficulty, rules first** (`core/meta/understand/rules.ts`).
- **What routing knows is taken as it is.** A task the planner profiled keeps its kind (`tests` is a test task, `research` is other, `code` is never docs-only or tests-only) and its difficulty (S easy, M medium, L hard; high risk one step harder). A task made to make a failing check pass (`Task.fixes`, REPO-06) is a bug. These are read from the queue's own file for the task's id.
- **Then the request's words.** A conventional-commit type or a `[tag]` at the start counts 4, the opening (its first verb, or phrases such as "add tests for", "update the README", "bump the dependencies") 3, a strong word anywhere (crash, regression, README, lockfile) 2 and a weak one 1. The rules are sure when the top kind has at least 2 and at least twice the next.
- **Then the area it touches.** The files and folders the request names that the repository has at the task's commit (`git ls-tree`), with their sizes, and the files that mention the code names it gives (`git grep -w`, at most 8 names). One or two small files lean easy, more than eight lean hard; words of a large or risky change (rewrite, migration, concurrency, security, public API) lean hard and words of a small one (typo, wording, one line) easy; four numbered parts or more, or a request over 300 words, lean hard. The rules are sure when the area is known and the signals agree, or when the words alone say it strongly.
- **The fast model only for what the rules are not sure of**: one request through the planner's plumbing (`askForJson`, never sent back), on the fast tier as setup's model pass chooses it (D-63), skipped when offline, when no model is signed in, or when less than $0.02 of the task's budget is left. Its answer replaces only the unsure parts. Every answer says why in plain words, the model's included.

**Decision: the runnable snapshot** (`snapshot.ts`, `recipe.ts`, `machines.ts`).
- **The recipe** is the main checkout's blueprint as `relay queue run` reads it (`initialize` and `maintenance` set up; test, lint and build check), otherwise setup's own detection (`detectProject`, `proposeBlueprint`) on a clean copy of the task's commit: npm, pnpm, yarn and bun, pyproject, requirements, uv and poetry, Makefile, Cargo, go.mod, the Gemfile, .NET, task runners and CI workflows.
- **One try** in a clean E2B machine with the person's key: D-89's check runner builds the repository's template from the commit (the setup commands as `initialize`, Relay's Python runtime as its kernel layer, a snapshot) and its control plane starts a fresh sandbox from that snapshot, where each check runs once. The template is kept with the queue's own (three per repository) and named by the same repository hash, so when the setup equals the blueprint's `initialize` the queue's tasks in E2B and the snapshot share it. A setup command that fails is told apart from trouble with E2B by a typed error the check runner now throws (`TemplateCommandError`, same message as before).
- **One repair** when the setup or a check failed: the fast model is shown the recipe, the failing command's last 40 lines and what setup's model pass shows (manifests, CI, README, AGENTS.md or CLAUDE.md, the tracked files' names; never a file of secrets or a line naming one). It answers system packages (Debian names, at most 20, installed by Relay's own `apt-get` line first, in the clean machine only), the whole setup and the whole checks, or no fix. A command it adds must pass setup's guard (`guardProposal`) and a check it adds may not narrow (`narrowingReason`); it may not drop a check that passed or leave none. It is tried once in a fresh machine and kept only when more of it passed; otherwise the first try stands. It is not asked when `setupProposals` is off or when less than $0.05 of the task's budget is left.
- **The verdict.** Runnable when the setup passed and at least one check did. The checks that passed are the clean checks; a check that failed is left out with its reason, as setup leaves out a command that fails today (D-09). Not runnable says why ("its setup failed in a clean machine: `npm ci` ended with exit 1"), and the task still runs: `runnable.ok` is false and the arms get no clean checks.
- **Kept and reused.** `<queue>/runnable.json`: the recipe tried and kept, the checks left out, the snapshot id, the git ids of the files that decide the recipe at the commit (lockfiles, manifests, runtime pins, task runners, `.github/workflows` and the main checkout's blueprint), every try, the cost and when. It is reused while those ids are unchanged, the snapshot is still in the kept templates and the record's recipe version is current; otherwise it is made again. Trouble with E2B, no key and not macOS or Linux are never kept, so the next task tries again. Tasks of one repository starting together make one snapshot.
- **Counted against the task's budget.** What Understand spent (the classify call, the clean machines by E2B's published prices, the repair call) is `TaskProfile.costUsd`.

**Decision: `relay queue runnable [--rebuild] [--json]`** (`cli/queue-runnable.ts`), registered and documented as the other queue commands are, and only while the switch is on. It prints whether the repository runs in a clean machine, what it was read from, the setup, the checks, what was left out, the snapshot, the repair, the cost, and whether it is still up to date (and which file changed); `--rebuild` makes it again now at the base branch's commit.

**Shared changes** (kept small; other builders work beside this one).
- `core/meta/types.ts` gains three optional fields: `Runnable.setup` (the project's setup commands, already done in the snapshot, for an arm working on this machine; never the system packages), `Runnable.workingDirectory`, and `TaskProfile.costUsd`.
- `core/sandbox/check-runner.ts` throws `TemplateCommandError` (a `SandboxError`, with the command and its run) for an `initialize` command that fails while a template is built.
- `queue-command.ts` dispatches `runnable`; `command-registry.ts` adds its spec behind the switch.

**THE SWITCH: `RELAY_META_UNDERSTAND`** (`core/meta/understand/switch.ts`). `1` turns it on and `0` off, with the usual yes and no words; unset takes `UNDERSTAND_DEFAULT`, which is false. Off, `understandFor` gives the stand-in (`kind: other`, `difficulty: medium`, `runnable.ok: false`, no cost), which reads nothing, starts no machine and writes nothing, and `relay queue runnable` is an unknown command.

**Where code reality changed the plan.**
- **"Find routing's profile" found the planner's.** Routing has no rule-based profile of its own: its profile is the planner's answer, which exists only for planned or routed tasks. Understand reads it from the queue's file when it is there, and otherwise sizes the task itself.
- **Detection already existed.** Setup's detection reads every manifest the brief names, so the recipe is that detection, not new detectors; the tests run each detector through it on fixture repositories.
- **A check that fails on a clean base is not a reason to call the repository unrunnable.** It cannot verify anything either way, so it is left out, as setup does, and the others are the clean checks.

**Not done.**
- No real run: every test uses a fake clean machine, the fake E2B (`test/fixtures/fake-e2b.ts`) and fake model replies. The rules' weights and thresholds are starting choices, not measured ones.
- Relay's broker (D-50, Relay's own E2B key for a signed-in machine) is not used: a machine without `E2B_API_KEY` is "not runnable" with that reason, and is tried again by the next task.
- Nothing calls Understand yet outside its tests and the command: the meta-harness's run (D-98) wires it in. `relay queue runnable --rebuild` does not read the plan, so on Free it may ask the fast tier set in settings rather than the default model.
- A check that needs the blueprint's secrets or services usually fails in a clean machine and is left out; the cost of a template build is estimated from its time at E2B's base size.

**Amendment, 25 Oct 2026** (round 2: closing the gaps above; still behind `RELAY_META_UNDERSTAND`, and `RELAY_META=1` with it).
- **Relay's sandboxes for a signed-in machine.** The person's own E2B key is used first, as before. Without one, the snapshot is made in Relay's sandboxes through its sandbox service (D-50), the way the queue's sandbox checks use them: the `sandboxChecks` setting on, signed in, and a plan that includes them (`relaySandboxAccess` in `core/sandbox/relay-sandboxes.ts`, which the queue's `sandboxChecks` now asks too, with the same words). This machine gives the service only its sign-in, and the sandbox the commit's tracked files, as the queue's sandbox checks do; Relay's key stays on the service, which keeps the templates. Such a template carries no Python runtime and its snapshot id is not handed to the arms (`Runnable.snapshotId` stays unset), because queue tasks work in E2B only with the person's key (D-89); a record made there is made again in the person's account once their key is set here. `runnable.json` says whose sandboxes made it (`sandboxes`), and `relay queue runnable` prints "Tried in: your own E2B account" or "Tried in: Relay's sandboxes, on your plan's sandbox minutes". Without either, the reason names both ("no E2B key is set (E2B_API_KEY) and this account's plan does not include Relay's sandboxes").
- **Checks that need the person's environment, secrets or services** (`here.ts`). A check that failed in the clean machine and needs what only this machine gives (the values `relay env` keeps for the repository, a blueprint secret this machine has a value for, or the blueprint's services for a test command) is tried once more where the queue runs it: a clean checkout of the commit here, after the setup, through the queue's check machine given the person's environment as D-103 gives the verifier's (`withCommandEnv`, `core/meta/check-env.ts`, now shared by both), with the services started by Docker (REPO-08). One that passes is kept as a clean check and listed in `ranHere` with what it got; one that fails here too is left out with both reasons. A clean machine still never gets a value (D-50); here the values reach only the commands. The record keeps the variables' names (`envNames`), never a value: whatever a check printed is kept with every value of the person's environment and of the blueprint's secrets replaced by `[redacted]`, and a line naming one cut after the name. The repair is asked only about a failure that did not pass here.
- **`--rebuild` reads the plan.** `relay queue runnable --rebuild` asks Relay for the account's plan (`relayPlan`) and gives Understand's fast model its router, as a queue run does (D-63): on Free the default model answers, not the fast tier in settings. The plan also decides whether Relay's sandboxes may be used.
- **A measured template cost.** In the person's own account, a template build is priced at the size E2B reports for its sandboxes (the same call the checks already make), for as long as the sandbox lived, snapshot included, at E2B's published prices; a check as before. When E2B does not say a size, its base size is assumed and the record marks the cost as an estimate. In Relay's sandboxes the cost is the plan's sandbox minutes, not dollars: each check's minutes as the service booked them, and a build's (which the service does not report) timed here, so marked as an estimate. `runnable.json`'s `machines` holds `usd`, `minutes` and `estimated`; `relay queue runnable` says "measured: each machine's size as E2B reported it, ..." or "about ..., an estimate: ...". `FinishedSandboxCheck` gains an optional `estimated`.
- **The snapshot follows the repository.** The main checkout's blueprint is fingerprinted by the setup it gives (its setup, checks, folder, services, test commands and secret names), so an edit of its setup or checks makes the snapshot again and an edit of anything else (its scope, say) does not; the reason reads "the blueprint's setup or checks (.relay/blueprint.yaml) changed since it was made". The files setup's detection reads to choose the checks are fingerprinted too: compose files, every Taskfile spelling, mypy, ruff, pytest, pyright, RuboCop and Cypress settings, `conftest.py`, and .NET projects and solutions. A repository keeps at most one older snapshot (`older`): when a new one is made, the one before stays as the older and the rest are deleted through the sandbox code (`DirectSandboxControl.dropTemplate`) when the person's key made them and is set here; one of Relay's is never deleted from here, since its service manages its own. D-89's three templates per repository still hold for the queue's own.
- `SNAPSHOT_RECIPE` is 2, so a record from round 1 is made again once. `types.ts` is unchanged.
- **Shared changes** (kept small, each the same behaviour with Understand off): the queue's `sandboxChecks` asks `relaySandboxAccess` and says what it said before; `MetaTaskRunner`'s check machine is `withCommandEnv`; `createRealParts` takes the run's `plan` and `commandEnv` (the queue run reads `relay env` once for both); `DirectSandboxControl` gains `dropTemplate` and marks a check's cost `estimated` when E2B did not say its size; `FinishedSandboxCheck` gains the optional `estimated`.
- **Not done, still.** No real run: every test uses the fake E2B, a fake Relay sandbox service on top of it (`test/fixtures/fake-broker.ts`), a fake Docker, real clean checkouts here and fake model replies. A check tried here proves less than one that passed in a clean machine (this machine's own tools are there), and the record says which it was. Another builder's queue templates of the same repository in the person's account are not pruned by Understand. A snapshot in Relay's sandboxes is never used by an attempt; an attempt in E2B needs the person's key.

**Amendment, 25 Oct 2026** (round 3: the language and the size the router chooses by; still behind `RELAY_META_UNDERSTAND`, and `RELAY_META=1` with it).
- **Why.** The founder's design has the router choose by a task's kind, the repository's language and size, the task's difficulty and what tasks like it did here. Understand gave the kind and the difficulty only.
- **The languages** (`understand/repo-shape.ts`). From the tracked files at the task's commit (`git ls-tree`, as the rules already read them), with the usual vendored and generated folders and files left out: `node_modules`, `vendor`, `third_party`, `Pods`, `.venv`, `dist`, `build`, `target`, `coverage`, `.next`, `generated` and the like at any depth, and minified bundles, source maps, lockfiles, `*.generated.*` files, protobuf and Dart output. Each file's language comes from its extension and is weighed by the file's size, as GitHub weighs a repository's languages. Data and prose (JSON, YAML, Markdown) are not languages here. A `.h` header goes with whichever of C, C++ and Objective-C has the most source files. The main languages are the largest one and any other with at least a tenth of the code, at most three: `TaskProfile.languages`, largest first.
- **The size.** The files that are left, and their lines of text (`git grep -c -z -I -e ''` at the commit, binary files passed over), bucketed small, medium or large by relay.arch's new `router.repoSizes`: medium from 100 files or 10,000 lines, large from 2,000 files or 200,000 lines. When git cannot count the lines in 30 seconds, the files alone decide. `TaskProfile.repoSize` holds the bucket, the files and the lines. One Understand reads each commit once, so the tasks of one commit share what git said; a read that failed is not kept.
- **Said.** The profile's reason gains one sentence: "The repository is written mostly in TypeScript (88%), then Shell (12%), and it is medium: 412 files, 38,200 lines, with 1,204 vendored or generated files left out." When git cannot list the files, both fields are left unset and the reason says so; the task is understood all the same. The stand-in reads nothing, as before, and the run's "understood" log line is unchanged.
- **Shared changes.** `types.ts` gains the types `RepoSizeBucket` and `RepoSize` and two optional fields, `TaskProfile.languages` and `TaskProfile.repoSize`. `RepoFacts` gains an optional `lines()`. relay.arch gains `router.repoSizes` (optional in the schema, so an older relay.arch still reads), and Understand's words in `meta.parts` name the languages and the size.
- **Not done.** Languages are named by extension only: nothing looks inside a file, at a shebang or at `.gitattributes` (`linguist-vendored`, `linguist-generated`), and an extension two languages share goes to one (`.m` to Objective-C, `.pl` to Perl). The edges and the tenth are starting choices, not measured ones. Nothing has measured yet whether the language or the size changes which arms win.

**Amendment, 25 Oct 2026 (round 3).** The runnable snapshot is now used by the meta-harness's arms and checks (D-98's round-3 amendment): an arm in E2B and the verifier's E2B checks start from `Runnable.snapshotId`, and an arm's copy on this machine is set up with `Runnable.setup`, while the snapshot is current for the attempt's commit (the record's snapshot, the same setup files, `staleReason`), otherwise as before with why in the log. The "Not done" line "Nothing calls Understand yet ... the meta-harness's run (D-98) wires it in" was already closed by D-103; the snapshot's id is now read by more than the record. While the meta-harness is on, Understand's clean machines in the person's account take slots of the machine's E2B pool (`DefaultUnderstandOptions.machineSlots`, from `createRealParts`), so they count with the arms and checks against what the person's plan runs at once. `types.ts` is unchanged here.

**Amendment, 30 Oct 2026 (the harness redesign's E4).** Understand writes what done means before any arm starts (C03, T06, T07, P1), behind `RELAY_META_UNDERSTAND` as before.
- **The contract** (`contract.ts`, `understanding.ts`). One call, the new `understand.requirements` prompt (`CONTRACT_SYSTEM_PROMPT`), on the verifier's tier (strong), since the verifier holds every attempt to what it writes (D-99's amendment of today): shown the request, the person's own done criteria from the queue (the Decider's), the repository's lessons that bear on the task, and the files the request touches (the ones it names first, then those its names are in; at most six, 40,000 characters, never a file of secrets) with line numbers. It answers at most relay.arch's `verify.maxRequirements` requirements and four assumptions. A requirement the request does not state is kept only as inferred, with its source as `path:line` when Relay showed that file and it has that line, else the file, else "the repository". It is asked only while at least $0.10 of the task's budget is left (`CONTRACT_RESERVE_USD`), and what it cost is in `TaskProfile.costUsd`. Without an answer, the person's done criteria stand as the list (never inferred); without those, there is none, and the verifier writes its own.
- **Similar tasks and lessons.** The earlier tasks of the same kind in the repository's arm outcome store (D-101), how many had an attempt proven, and their ids, latest first (`TaskProfile.similar`). The lessons are the bullets under a heading that says "lesson" in the repository's AGENTS.md, else CLAUDE.md, at the task's commit, kept when they share a word of four letters or more with the request or the touched files' names, at most three (`TaskProfile.lessons`). The lesson writer for arms (redesign E9) should write accepted lessons there.
- **Kept for the card** (`<queue>/meta/understanding/<task>.json`): the request, commit, requirements, assumptions, similar tasks, lessons, who wrote the requirements (`understand`, `criteria` or `person`), the model and the cost. `editRequirements` is the card's edit (T07): lines renumbered R1..Rn, an empty line dropped, a line kept word for word keeps its inferred mark. A kept list is reused rather than written again: always when the person edited it, and Understand's own while the request is the same, so every attempt and retry of a task is held to one contract.
- **On the profile.** `TaskProfile` gains the optional `requirements` (`RequirementSpec`: id, text, inferred source), `assumptions`, `similar` (`SimilarTasks`) and `lessons`; each is set only when there is something. The reason gains one sentence ("Its 4 requirements were written before any arm started, 1 inferred from src/api/upload.ts:31."). `RepoFacts` gains an optional `read(path)`; `UnderstandModel` an optional `requirements`.
- **Not done.** Nothing yet pauses between Understand and the arms to show the card (C-b's gate): today the list is written and verified within one queue attempt, and an edit made before the task's attempt starts is the one used. The person's earlier chat messages are not shown to the call ("your earlier message" in C03). Lessons are matched by shared words only, and the lessons heading is the convention this reads, not one any writer has used yet.

### D-101 The router that learns: which arms work a task, what each one did, and what Relay learned each week

Decided 24 Oct 2026, the meta-harness's Route and Record parts (`core/meta/types.ts`), at the founder's direction to build the whole architecture. Built behind a switch that is off by default; nothing is merged, released or published.

**Context.** In round 1 of Relay's benchmark, a second attempt and a good pick beat Claude Code on Terminal-Bench (86 to 87 percent against 83), and two Claude Code attempts did as well as Relay plus Claude Code; on easy tasks a second attempt added nothing and doubled the cost. The meta-harness runs several arms on one task and keeps the proven result (D-98, D-99), so something has to decide how many arms a task gets and which, spend the second (or third) only where it pays, and learn from what each arm did which arms win which tasks in each repository. Nothing recorded what an arm did, and nothing learned from it.

**Decision: the arm outcome store** (`core/meta/router/store.ts`).
- **Recorded.** `createRecordOutcomes` is the Record part: one `ArmOutcome` per arm that left an attempt, appended in one write to `<queue>/meta/arm-outcomes.jsonl` beside the repository's queue (`~/.relay/agent/supervisor/<owner>/<repo>/`, D-05), readable by the person alone. `verified` means the verifier ran checks on the arm and every one passed (an arm with no checks is not verified); `picked` means the verifier picked it.
- **Append-only, filled in later.** A line is never changed in place. When a pull request's outcome becomes final, the run that opened it (the task's latest run with a picked arm) is appended again with `pullRequest` set, and a reader keeps the last line of each arm. For that, `ArmOutcome` gains one optional field, `armId` (the arm's id within its task); every line Relay writes has it.
- **From the client model's watch** (D-96), whose behaviour for the client model is unchanged: right after `learnFromPullRequests` at the start of `relay queue run`, and in the weekly rebuild, only while the client model is on in that process (its file is read only then). Final means closed, reverted, or merged once its 14 days of watching for a revert are over; the client model's `merged`, `edited`, `closed` and `reverted` become `merged`, `merged-after-edits`, `closed` and `reverted`.

**Decision: Route** (`route.ts`, `table.ts`, `harnesses.ts`).
- **The starting table**, relay.arch's new `router` section (set here; relay.arch version 7), first match wins: easy, one Relay arm; medium, one Relay arm; hard bug fixes and test tasks, Relay reproducing the problem first and Claude Code; other hard tasks, Relay and Claude Code. Each Claude Code arm names the arm that takes its place when Claude Code cannot be used here (Relay working straight at it, or planning first), so a hard task always gets two arms that go about it differently. Each row carries its evidence in words.
- **The budget.** The plan's budget is the task's own, never more. `router.verifierShare` (a fifth) is kept for checking the results and the arms split the rest evenly, in whole cents; an arm's share under `router.minArmUsd` ($0.50) drops the extra arms, one always stays. A task with no budget gets one Relay arm that may spend nothing.
- **Learned.** From the repository's router table (below): per kind and difficulty, each set of arms that ran (its harnesses and strategies; the model inside an arm stays the harness's own choice, `default`, and for Relay the queue's routing, D-46, D-92). A run counts `router.values`: nothing unless an arm was verified and picked, then 1, or once its pull request's outcome is final 1.5 merged, 1.25 merged after edits, 0.5 closed, -1 reverted. Below `selfModel.minSamples` (5) runs of one set the starting table stands. Above it, `chooseArmSet` takes, among the sets with enough runs whose harnesses can be used now and whose usual cost and per-arm share fit the task's budget, the one that proved the most: cheapest first, a dearer set taking its place only when it did at least `router.minGain` (0.05) better. A queue rule in relay.arch (`router-choice`) ties those words to `chooseArmSet`'s code.
- **Harnesses.** Relay always. Another only when it may be used, it is installed and it is signed in. May be used: it has won on Relay's exam (relay.arch's `router.provenHarnesses`, Claude Code from round 1; or imported benchmark results where its arm was verified and picked on at least `minSamples` tasks), or the person allowed it (`relay router allow codex`, `<agentDir>/meta/allowed-harnesses.json`). Installed: on the PATH, or for Claude Code the copy Relay installed for the Claude plan (D-85). Signed in: Claude Code with a Claude account, as `claude auth status` and the Claude plan's guard read it; Codex with a saved login (`~/.codex/auth.json` or `$CODEX_HOME`), whose contents are never read. A harness that may not be used is never probed, and a probe's answer is kept ten minutes.
- **Where.** Relay's arms work in E2B only when the caller says the run may and the task's profile has a runnable snapshot (D-89, D-100); Claude Code and Codex run on the person's own install, on this machine.
- **Every plan says why**, in plain words: what the task is, which arms and why (the row's evidence, or "Here, that gave a proven result 7 of 9 times, for about $3.10 a task: the best of what fits this task's budget"), what took a harness's place and why, what did better but was passed over ("Relay and Claude Code together did better here, but Claude Code is not installed here"), how far the starting table is from learning, and what each arm may spend.
- **`routerParts`** gives the meta-harness `createRoute` and `createRecordOutcomes` while the switch is on, and the plain stand-ins (one Relay arm with the whole budget; nothing recorded) while it is off.

**Decision: learning the router** (`learn.ts`, `schedule.ts`, `cli/router-command.ts`).
- **The table.** `learnRepository` rebuilds the repository's table from its outcomes and the imported ones, after the fill-in, and writes `<queue>/meta/router.json`: every kind and difficulty that ran, each set's runs here and imported, proven, merged and reverted counts, its weighted score and cost, and the set it would choose with every harness usable and no budget limit (`best`). The router reads the file; until it exists the starting table stands.
- **Weekly.** Relay's background service (the daemon supervisor) keeps one job in an `AgentCronJobStore` of its own, `<agentDir>/meta/router-schedule.json`, on relay.arch's `router.learnSchedule` (`0 6 * * 1`, Monday 06:00), through the same cron machinery as `relay schedule` and saved workflows (D-97); a job on a schedule relay.arch no longer says is replaced at start. A fire rebuilds, in that process and with no model call, every repository that has outcomes (every one, once benchmark results were imported), then writes its note; one that fails is logged and does not stop the rest.
- **`relay router`** shows the repository's table, what is still on the starting table, the starting table itself and which harnesses can be used here (`--json` as JSON); `relay router learn [--import <file>]...` imports benchmark results, then rebuilds now; `relay router allow|disallow <claude-code|codex>`.
- **Shared evidence.** A JSONL of `ArmOutcome` lines made from benchmark runs (documented in `docs/queue.md`, with an example). Each line is checked, and the import says which lines were left out and why in plain words ("line 6: kind is not one of ..."); lines already imported are not added again. They are kept once for the machine, `<agentDir>/meta/shared-outcomes.jsonl`, and every repository's table counts each for `router.sharedWeight` (a quarter) of a run there, in its sample and its averages: twenty benchmark runs weigh as much as five local ones, and local results win when the two disagree.

**Decision: the weekly note** (`note.ts`). One or two plain sentences made with each weekly rebuild from what changed since the last note: the kinds of task that now start other arms ("for hard bug fixes here it now starts two attempts at once, Relay and Claude Code (proven 7 of 9 times)", at most two named, then "2 more changes (relay router shows them)"), the lessons the local gate let in (D-90: applied by the gate since then, read from the lesson proposals, archived ones included; nothing there is written), and relay.arch's version when it moved ("Relay's own setup changed (version 6 to 7)"). Nothing changed, no note. Notes are kept per repository in `<queue>/meta/learned-notes.json` with what the last one saw. The chat shows the newest note not shown yet once, as its own dim line, the first time Relay starts in that repository after it was made; that note and any older unshown one are marked shown, and a note that cannot be marked is not shown, so no note is shown twice.

**THE SWITCH: `RELAY_META_ROUTER`** (`core/meta/router/switch.ts`). `1` turns it on and `0` off; unset takes `META_ROUTER_DEFAULT`, which is false. Off, the meta-harness gets the stand-ins, nothing of the router reads or writes a file (no outcome is recorded or filled in, no table, no note), there is no `relay router` (the word is a prompt, as before), the background service starts no job and the chat shows no note. relay.arch's `router` section is compiled in either way. The weekly job runs only in a background service whose own environment has the switch on.

**Where code reality changed the plan.**
- **"Logged in" is a Claude account.** Claude Code signed in with an API key, a key helper, a gateway or a cloud provider is not used, by the same guard as the Claude plan (D-85), so an arm never bills a key behind the person's back.
- **The exam, for a harness,** is relay.arch's list (the round-1 evidence) and imported benchmark wins. There is no harness exam file like model watch's (D-93).
- **Append-only with a fill-in** is a later line for the same arm, hence `armId`.
- **The note is per repository**, since the router table is; lessons and relay.arch are the machine's, so two repositories' notes can both say them.

**Shared changes** (kept small; other builders work beside this one). `types.ts` gains `ArmOutcome.armId?`. `queue-command.ts` fills in outcomes right after the client model's pull request watch (one block, behind the switch). The daemon supervisor starts and stops the weekly job (five lines), and the interactive chat shows the note (one block and one method). `command-registry.ts` and `public-command.ts` add `relay router` behind the switch. relay.arch gains the `router` section, one queue rule and their words in `relay arch`.

**Not done.**
- Nothing calls Route or Record yet: the meta-harness's orchestrator (D-98) composes the parts and should take `routerParts`.
- No real run: tests use made-up outcomes, a fake clock and fake harness probes; `claude auth status` and `codex` were not run. The starting table, the values, the shares, the minimum gain and the weight are starting choices, not measured ones.
- No exploration: once a set of arms wins a kind of task here, the others gather no more evidence for it here (as D-92).
- relay-bench does not write the JSONL yet; the format is documented, not produced.
- The note shows only in the interactive chat, not in the Relay window, the agents view or the panel. A Relay arm's strategy is a name the arms (D-98) must act on; the router only chooses it.
- Two processes rebuilding one repository's table at once each write it whole; outcome lines are appended and never lost.

**Amendment, 25 Oct 2026.** Round 2 closes four gaps the first round left in the router.
- **Exploring** (`router/explore.ts`). Once a set of arms led a kind of task here, the others gathered no more evidence for it. Now, on relay.arch's new `router.exploreShare` of tasks (0.1, one in ten), chosen by a hash of the task's id alone (so a task's every try, on every machine, explores alike, and a test can say which tasks do), the router adds one arm to the set it chose (at most five in all) or swaps one of its arms for another, for a set with fewer than `selfModel.minSamples` results here, imported ones at their weight: the one with the fewest, then the one the id draws. Only harnesses that can be used here, reproducing first only on bug fixes and test tasks, and never the same arm twice. Never on a task worked one attempt at a time (the Claude plan route: the queue runner now says so, `MetaContext.oneAtATime`), on a task with no budget, or on one whose budget, with the checks' share kept back, cannot give one more arm than the chosen set `router.minArmUsd` each, whether it then adds an arm or swaps one. The plan's reason says so: "To learn, this task also tries Relay planning first: easy docs changes worked with these attempts have no results here yet, too few for the router to choose them itself (it needs 5). About one task in 10 tries a way like this." A queue rule (`router-explore`) ties those words to `explorationFor`. The run is recorded as any other, so the set it tried gathers results, and once it has its five it is chosen or passed over like every set.
- **What became of the pull requests, without the client model** (`router/pulls.ts`). The fill-in read only the client model's watch, so it needed `RELAY_CLIENT_MODEL=1`. While the client model is off, the router now reads from GitHub itself each pull request it waits on (one a run of the meta-harness here opened, whose outcome is not filled in yet), at most 20 a pass, by D-96's own rules and functions (`client/pulls.ts` now exports `editedAfterRelay` and `revertOf`, and `gitHubPullReader` takes where it reads and how it finds the token): merged as Relay left it, merged after edits (its head moved on from Relay's commit), closed without a merge, or reverted within 14 days of its merge. A merge is final once its 14 days are over, and none is called final while the default branch's reverts cannot be read. The token is the publisher's (`GH_TOKEN`, `GITHUB_TOKEN`, then `gh`); with nothing waiting, no token is looked for and nothing is read, and GitHub is sent nothing but the reads. While the client model is on, its record is used, so GitHub is not asked twice. `relay queue run` fills in as it starts whenever the router is on (waiting at most 8 seconds, as for the client model's watch), and so do the weekly rebuild and `relay router learn` (`learnRepository` and `learnTheWeek` are now async).
- **The weekly note everywhere a person looks.** Besides the chat, the Relay window's Home shows its project's note under the project's name, and the panel's Overview shows each repository's under "Learned this week", both through `POST /api/learned-notes` (with `path`, that repository's; without, every repository's), which marks what it gives as shown, and gives nothing and reads nothing while the router is off. The notes file is read and written under a lock every Relay process shares, so a note is shown once across the chat, the window and the panel, and the weekly writer never loses a mark. A place keeps the note it took while it stays open.
- **The central table can change.** The harness declares no lanes; they are relay-bench's (`loop/lanes.mjs`, which another builder changes). What the harness declares is relay.arch's schema: `router.table`, `router.verifierShare` and `router.minArmUsd` now each say that the central improvement loop's routing lane may propose a change to it, as the workflow templates say it of themselves. Those three paths are what the loop may now change here. They stay "Set here", so a change is an edit to relay.arch.json that `npm run arch` records as a new version, like any other. The rest of the section, `router.exploreShare` included, stays a person's change.
- relay.arch version 11: `router.exploreShare` (optional in the schema, so an older relay.arch still reads), the queue rule `router-explore`, and their line in `relay arch`.
- **Shared changes.** `types.ts` is unchanged. `MetaContext` gains `oneAtATime?`, set by the queue runner and passed to the router by `wire.ts` (D-103). `client/pulls.ts` as above, D-96's behaviour unchanged. The panel gains one route and shows the note in two places; the window's test server takes an environment.
- **Still not done.** No real GitHub was reached: the tests read a fake GitHub API through the real reader. A pass reads at most 20 pull requests, and the default branch's last 100 commits since the earliest merge, as D-96 does, so a revert past those is missed. The agents view shows no note. The share explored and the way a set is picked are starting choices, not measured ones.

**Amendment, 25 Oct 2026** (round 3: the router chooses by the repository's language and size too; still behind `RELAY_META_ROUTER`, and `RELAY_META=1` with it).
- **The starting table.** A row may name `languages` (the repository's main language is one of them, in any case) and `sizes` (small, medium or large). First match wins as before, and a row that names either never matches a task whose repository's is not known. A row that matched on them says so in the plan: "A hard feature in a large repository: two Relay attempts at once, ...". Relay's own table names neither yet: nothing shows that either should change how a task starts. The central improvement loop's routing lane may propose such rows, since `router.table` is one of its paths. `relay router` and `relay arch` print what a row names.
- **The outcome store.** Every arm's line carries the repository's main language and size bucket when Understand gave them (`ArmOutcome.language` and `ArmOutcome.repoSize`, both optional). An imported benchmark line may carry them too: a language's name of at most 40 characters, and one of the three sizes. A line with anything else is left out, and the import says why ("line 3: repoSize is not one of small, medium, large"). Lines without them import and count as before.
- **Learning by finer groups** (`learn.ts`, `features.ts`). Beside each kind and difficulty, the table keeps the same measures for the runs whose lines say the repository's language and size, grouped three ways: by both, by language, and by size (`RouterTable.groups`; a table from before has none and still reads). Languages are compared without regard to case. `chooseFromGroups` asks the finest group the task belongs to first. A group that cannot choose a set (no set has `selfModel.minSamples` results there, imported ones at their weight, or none fits the task's budget and the harnesses here) passes the task to the next coarser group, down to the kind and difficulty alone. Below that, the starting table stands as before. A queue rule (`router-groups`) ties these words to `chooseFromGroups`.
- **Said in the plan.** "Learned from hard bug fixes in Python repositories (too few have run in medium-sized Python repositories to choose by: at most 2 of the 5 it takes)." or "Learned from every hard bug fix here (what did best in medium-sized Python repositories, in Python repositories or in medium-sized repositories does not fit this task)." The words for a task whose repository's language and size are not known are as before. `relay router` lists the finer groups that choose a set, under "By the repository's language and size, which the router asks first".
- **Within one repository** the language and size seldom change, so the finer groups mostly sort the imported benchmark results: a Python repository learns first from the benchmark's Python repositories. Its own runs count in its groups as in its kind and difficulty.
- relay.arch version 14: `router.repoSizes`, the optional row fields `languages` and `sizes`, the queue rule `router-groups`, the route part's words, and their lines in `relay arch`.
- **Shared changes.** `types.ts` gains `ArmOutcome.language?` and `ArmOutcome.repoSize?`, at the end of `ArmOutcome`, beside the fields another builder adds there this round. In `store.ts`, `outcomesOf` adds them from the profile and `parseArmOutcome` reads them, both through `features.ts` (six lines in all). Exploring still counts the kind and difficulty alone, and so does the weekly note.
- **Still not done.** The weekly note says nothing when only a finer group's choice changed. Exploring does not aim at a finer group with too few results. relay-bench does not write `language` or `repoSize` yet: the format is documented, not produced. The meta run's `meta.route` event does not carry them.

**Amendment, 25 Oct 2026.** Round 3: the router starts the harnesses a person declares (D-98's amendment), harness watch holds a new version of a harness until Relay's exam has it (D-93's amendment), and the record says more of each arm. Still behind `RELAY_META_ROUTER` (and `RELAY_META`).
- **Declared harnesses in the router** (`harnesses.ts`, `route.ts`, `explore.ts`). Each is one more harness under the rule Codex is under: it may be used once it has won on Relay's exam (imported results naming `cli:<name>`, proven and picked on `selfModel.minSamples` tasks) or the person allowed it (`relay router allow aider`, kept in `allowed-harnesses.json`; allowing a name nothing declares is refused, so a typo is not allowed by mistake); installed is its command on the PATH, and signed in is what its declaration's check says. Exploring may try one once it can be used (`ExploreInput.harnesses`, optional): the starting table names only Relay and Claude Code, so exploring is how an allowed harness gathers results here at all. A learned set with one is chosen as any set is; a set naming a harness no longer declared cannot be used, and says so ("... is not declared on this machine"). `RouterOptions.harnesses` and `RealPartsOptions.harnesses` (optional) carry the declarations. relay.arch version 15 (with the language-and-size amendment above) records `explorationFor`'s change for the `router-explore` rule, whose words still hold.
- **Harness watch** (`harness-watch.ts`). While it is on, the probe also reads each harness's version (`HarnessState.version`, optional), and `harnessUsability` records it and holds a version found after the first one of that harness until the imported outcomes include it: lines of that harness with that `version`, proven and picked on `selfModel.minSamples` tasks (`versionGate`). A held harness is replaced in the plan as one that is not installed is, and the plan says why ("Claude Code 2.1.301 is new here and has not won on Relay's exam yet, so Relay working straight at it takes its place"). A harness the person allowed is never held. `relay router` lists every version found of each harness, used as before (the first found), proven on Relay's exam, used since the person allowed it, or waiting since a date with how many of the results it takes it has and the command that uses it now; `--json` gives them as `versions`, with the declared harnesses and why any declaration is not used.
- **The evidence record** (`store.ts`). `ArmOutcome` gains four optional fields (`types.ts`): `version` (`claude-code@2.1.300`, `relay@0.6.121`); `requirementsMet` and `requirements`, the verifier's `requirement` checks the arm met and how many there were; and `proven`, the verifier's proven rule (`provenBy`, now exported from `verify.ts`: every project check and reproducing test that counts ran and passed, and there was one; a reproducing test the verifier took to be wrong does not count). Every line Relay writes has them; a line without them is read as before, and an import checks each one in plain words ("version is not a harness and its version, such as claude-code@2.1.300", "requirementsMet and requirements go together"). `arm.harness` may be `cli:<name>`. docs/queue.md's import format says so, with an example line.
- **Learning uses `proven`** where a line has it (`armProvenIn`): a run is proven when an arm of it was proven and picked, and an exam win is a proven, picked arm; a line without it counts by `verified`, as before. `verified` (every check passed, the requirement and review checks too) was stricter than the verifier's own rule.
- **Not done.** No real Claude Code, Codex or declared harness was asked its version: the tests use injected probes and the fake command line, whose version a test changes. relay-bench does not write `version`, `requirementsMet`, `requirements` or `proven` yet, so until it does a new version of a proven harness waits until the person allows it or imports results with versions. A version is compared as written: `2.1.300` and `2.1.300-beta.1` are two versions.

**Amendment, 29 Oct 2026 (the end-to-end run).** Two things a real run found in the router, still behind `RELAY_META_ROUTER`.
- **Learning read nothing.** A task with no spend limit, the queue's default, gives its arms an infinite budget, which `JSON.stringify` writes as null, and the reader refused every such line ("arm.budgetUsd is not an amount"), so `relay router learn` learned from no task. A line now leaves `budgetUsd` out for no limit (`outcomeJson`, also for imported lines and their hashes), and the reader takes a line without it, with null (the lines already on people's machines) or with "unlimited" as no limit. The lines written before are read now, with nothing to migrate.
- **Exploring never replaces the only arm** (`explore.ts`). Exploring swapped an easy task's one Relay arm for a declared harness that had proven nothing here, which then worked the task alone. A set of one arm now only gets a second arm added beside it, within the budget; when the budget, with the checks' share kept back, cannot give two arms `router.minArmUsd` each, the task does not explore. Only a set of two or more may have an arm swapped. relay.arch version 17: the `router-explore` rule's words say so.
- **The record says the model that ran** (D-98's amendment of today), `provider/id`, in `arm.model`. Learning groups arms by harness and strategy, never by model, so this changes no table.

### D-102 The GitHub App: an issue in, a pull request with proof out

Decided 24 Oct 2026, from the founder's MVP plan ("IN (GitHub App) → KNOW → SOLVE → PROVE → OUT (PR with proof)"): assign an issue to Relay, or comment `@relay` on it, and a pull request comes back. Two halves, one pull request each: relayevals.com (cicada0007/relayevals, `apps/web`, the App, its webhook and the hand-off) and this repository (the machine that works the issue). Built behind a switch on each side that is off by default; nothing is registered, deployed, released or merged.

**THE SWITCHES.** Here, `RELAY_GITHUB_TASKS` (`core/meta/github/switch.ts`): `1` turns it on and `0` off; unset takes `GITHUB_TASKS_DEFAULT`, which is false. It is read by the process that syncs (`relay remote run`), so it goes in that process's environment. Off, the snapshot has no `github` block, so relayevals.com never hands this machine an issue; a `github.issue` command that arrives anyway is refused with one sentence ("This machine does not take GitHub tasks. Turn them on with RELAY_GITHUB_TASKS=1 in the environment of its sync."); nothing is read, cloned, queued or written, and there is no `github-tasks.json`. On relayevals.com, `RELAY_GITHUB_APP=1` on the Worker; anything else is off, and off the webhook and the token route answer 404 before they read a header or the database, the sync route drops a snapshot's `github` block unread and never touches the GitHub tables, and migration 0030 can stay unapplied.

**Decision: how an issue reaches a machine** (relayevals.com's half, `apps/web/lib/github-app/`).
- **The webhook** (`POST /api/webhooks/github`) checks GitHub's `X-Hub-Signature-256` (HMAC-SHA256 of the raw body under the App's webhook secret, in constant time) before anything is parsed. A replay does nothing: the delivery is claimed in `webhook_events` by the hash of its BODY, because GitHub signs the body and not the delivery id, so a resend under a new id is the same claim; a request older than an hour is ignored besides.
- **Two things start work.** `issues` `assigned` to Relay (the App's bot `<slug>[bot]`, or `RELAY_GITHUB_ASSIGNEE`, a plain account standing in for it, since GitHub does not let an App be an assignee on most repositories), and `issue_comment` `created` on an open issue mentioning `@relay` (or `@<slug>`) as a whole handle, by the repository's OWNER, a MEMBER or a COLLABORATOR: on a public repository anyone can comment, and the work runs on the installer's machine at the installer's expense. A bot's comment, a quoted or fenced mention, a comment on a pull request, an edit and a closed issue start nothing. `installation` and `installation_repositories` are kept, because they are the only place GitHub says who installed the App. Everything else is answered 2xx and ignored without a write.
- **Whose machine.** The Relay accounts that connected the installation: the GitHub account that installed it or added repositories to it, when it is a Relay account (matched by GitHub's numeric id, never a name), and for an App on a person's own account, that person. Their machines take its issues when signed in (a live CLI token), with control on (`relay remote on --control`) and GitHub tasks on (the `github` block in their last sync).
- **Through the fleet sync** (D-57). A request is a `waiting` row in `github_tasks`. When such a machine syncs, up to five waiting rows become `github.issue` commands for it in the statement that marks them `sent` (`FOR UPDATE SKIP LOCKED`, so two machines never take one issue), and they go out in that same reply. `github.issue` is a command only the site sends: it is not in what `POST /api/fleet/commands` takes from a person, and not in a person's command list. It carries ids only: the task's ref, `owner/name`, the issue's number, the comment that asked, and the GitHub login that asked. No machine online: the task waits, and the issue says so.
- **A machine's token** (`POST /api/github-app/token`): with its CLI bearer token and the task's ref, a machine gets an installation token for that ONE repository (contents and pull requests to write, issues and metadata to read), for an hour, only for a task sent to that very machine and still open. It is minted per request, never stored or logged, `no-store`.
- **What moves a task on:** the machine's ack (applied: `working`; refused: `stopped` with its words), its snapshot's `github` block (`working`, `opened` with a pull request in the SAME repository, `stopped` with one line of Relay's words), and a command nobody collected in ten minutes (back to `waiting`). Only the machine a task was sent to can move it.
- **What the issue hears,** with the installation token, after the answer is on its way (`after()`): picked up and working on it, or waiting for a machine, or nobody on Relay connected the installation; "a connected machine came online" for one that waited; then the pull request's link, or why it stopped. Each once (`github_tasks.commented`), never a machine's name, never `@relay`.
- **No issue text reaches relayevals.com's database.** The machine reads the issue from GitHub itself.

**Decision: how a machine works one** (this half, `core/meta/github/`).
- **The command** (`command.ts`) only records the task in `<agentDir>/github-tasks.json` and says so ("Took issue #12; Relay works it here and opens a pull request."); the same ref twice is one task. Like every command it needs control on and arrives within ten minutes, and its audit line is `remote.github.issue` with `owner/name#<n>`.
- **The work** (`worker.ts`), one step per task on each turn of the sync loop, in the background so a clone or a push never holds up a sync: the site's token (`site.ts`); the repository found among this machine's queues, or cloned into `<agentDir>/repos/` with the token (`cloneRepository` takes one now: the env credential helper for that one git, so a private repository clones, and no token is ever in an address, an argument, the clone's config or a log); its queue opened or made; the issue and the comment that asked read from GitHub (`getIssue`, and the new `getIssueComment`); added as `relay queue add #<n>` adds an issue (D-28), past the plan's gate, so its pull request says "Closes #<n>"; a set-aside task for the same issue is sent back for one more attempt rather than added twice; then a run started as relayevals.com's Run starts one (unattended, so on Free the plan's own sentence and nothing starts).
- **The queue run works it as it works every task:** through the meta-harness when `RELAY_META` is on (D-98), otherwise the normal queue. Nothing here chooses.
- **The pull request** is the queue task's: the run opens it with the existing publisher (`publish.ts`) when this machine has a GitHub token that can push there. A verified task the run could not publish is published here with the same `GitHubPublisher` and the App's token, its committed report as the body, so it links the issue all the same. Under `propose` it opens as a draft, as the run's own publisher would. Set aside, taken off the queue, or verified with nothing changed, it stops, in the queue's own words. A run that ended while the task waits is started again, at most every five minutes and twice; a third run that ends without it stops the task with the run's last line (most often a repository with no check Relay could verify on this machine).
- **The report** is the snapshot's `github` block (`snapshot.ts`, an extension, PRO-05): each task's ref, `working`, `opened` with the link, or `stopped` with one line through `sanitizeLine`. A finished record is kept a week, so the site hears its end however long the machine was away. The site turns that into the comment.
- What may pass (the site or GitHub out of reach) is tried again, five times; what will not (the site no longer has the task for this machine, a folder in the way, the plan's refusal) stops the task at once.

**Decision: registering the App in one click** (relayevals.com). `/admin/github-app` (founders only, not in the admin's navigation) posts the App's manifest to GitHub (`lib/github-app/manifest.ts`: issues, contents and pull requests to write, metadata to read; events `issues` and `issue_comment`; the webhook; public). GitHub sends the browser back with a one-hour code, and `node scripts/github-app-secrets.mjs <code>` turns it into the Worker's three secrets (`RELAY_GITHUB_APP_ID`, `RELAY_GITHUB_APP_PRIVATE_KEY`, `RELAY_GITHUB_APP_WEBHOOK_SECRET`) through `wrangler secret put`, printing none of them. The steps are `docs/GITHUB_APP.md` there.

**Shared changes** (kept small; other builders work beside this one). `fleet/snapshot.ts` gains the action `github.issue`, the optional `github` field and one line building it; `fleet/extensions.ts` one extension; `fleet/actions.ts` one branch and an optional `github` dependency; `fleet/remote.ts` one step before the snapshot and the dependency; `fleet/nudge.ts` one event; the supervisor's `cloneRepository` an optional `token`, and `github.ts` `getIssueComment`. No field of `meta/types.ts` changed.

**Not done.**
- No real GitHub, App, relayevals.com or model was reached: every test plays them with fakes (signed fake deliveries, a fake GitHub API checking the App's JWT, a fake fleet reply, a fake publisher). The App is not registered, its secrets are not set, migration 0030 is not applied and nothing is deployed; the founder's steps are in relayevals.com's `docs/GITHUB_APP.md`.
- The App's JWT is signed with `node:crypto` RSA on the Worker, which `nodejs_compat` provides as it provides the RSA verify the CI exchange uses; it was not run in workerd.
- Assigning works only to an account standing in for Relay, which must be a collaborator on the repository; a mention always works.
- An installation made while the site's App was off is not heard: it must be installed again (or its repositories changed) so the site learns who installed it, unless it is on a person's own account.
- A machine that took a task and never reports again holds it as `sent` or `working` until someone asks again after it is reopened; there is no timeout yet. The site's privacy page does not yet say what the App keeps; it should before the switch is on.
- Only issues: a comment on a pull request does not start work, and nothing answers review comments.

**Amendment, 25 Oct 2026.** The second round closes the five gaps above; both halves keep their switches, off. One pull request each again (cicada0007/relayevals and this repository).
- **The App's sign-in token runs on the Worker.** relayevals.com signs the App's JWT with WebCrypto (`lib/github-app/jwt.ts`: RS256; the PKCS#1 key GitHub gives is wrapped in PKCS#8's few bytes of DER, which WebCrypto imports, and a PKCS#8 key is taken as it is), checks the webhook's signature with WebCrypto's HMAC (`crypto.subtle.verify`, which compares in constant time) and fingerprints a delivery with its SHA-256, so none of it needs `nodejs_compat`. A test bundles those modules into a Worker and serves it with the workerd binary wrangler ships, with no Node compatibility at all (neither Buffer nor process there), signing with a generated key pair and checking the answers with Node's own RSA and HMAC.
- **Installations made while the App was off are heard.** After a machine's sync, at most once an hour across the site (a gate row in `rate_limits`, as the telemetry's retention keeps one), the site lists the App's installations (`GET /app/installations`) and records the ones it had not heard (`recordInstallations`), matched to Relay accounts as the installation event matches them, as far as GitHub's list says: on a person's own account, that person. The list never says who installed the App on an organization, so such an installation is recorded with nobody connected, and its first issue says how to connect it (install again, or change its repositories, which sends the event). The first sync after the switch turns on runs it (the switch is a deploy, and a deploy starts fresh), and the hourly run also connects a person who signed up after installing.
- **A machine that never reports gives its task back** (relayevals.com, migration 0031). `TAKEN_WITHOUT_AN_ANSWER_SECONDS` (15 minutes) for a task collected and not acknowledged, and `WORKING_WITHOUT_A_REPORT_SECONDS` (2 hours) for one worked with no word: every snapshot that names the task is word from its machine (`reported_at`), so a long task on a machine that syncs is never taken back. The next sync of a machine of the accounts that connected the installation puts it back to waiting and, when that machine takes GitHub tasks, hands it over in the same sync. The issue hears it once each time ("stopped answering, so Relay took it back", or "handed it to another connected machine" when both happen in one sync), and after `MAX_HANDOFFS` (3) the task stops with why. The quiet machine, when it reports again: while the task still waits, it takes it back; once another machine has it, it is sent `github.stop` (at most once in ten minutes); and a pull request it opened meanwhile is the task's answer (the first one wins), the command still on its way to the other machine is cancelled, and the machine holding it is sent `github.stop`. Here, `github.stop` stops the record at once (`STOPPED_FROM_SITE`) with `cancel`, and the worker cancels its queue task as the panel's Cancel does, trying again while a running task has no live run to receive it; a step under way when the stop came finishes without moving the task on, keeping only where its work is. A task this machine had stopped that the site hands it again is taken afresh.
- **`@relay` on a pull request Relay opened** (by its owner, a member or a collaborator, the same rules as an issue), or a review asking for changes on it (`pull_request_review`, a new event in the App's manifest; a review whose words say `@relay` too), is a follow-up. The site records one only for a pull request a task of the same repository (by its id) ended `opened` with, says nothing on anybody else's, keeps one open follow-up per pull request, sends `github.pull_request` (ids only: the pull request's number and the comment or review that asked) and comments in words for a pull request ("Relay pushed its changes to this pull request"). Here the worker reads the pull request (it must be open, its branch in the same repository and a name git may push to), fetches its branch with the App's token (`fetchRemoteBranch`, through the env credential helper as a clone is), and adds the queue's follow-up: a task with `followsUp` (the pull request and its branch), which starts from `origin/<branch>` as GitHub has it (`taskBase`), so a person's commits on the pull request are under it, and whose verified commit `GitHubPublisher` pushes to that branch instead of opening a pull request, by the run's publisher or the App's alike. A push GitHub refuses because the branch moved meanwhile is `PullRequestMovedError` and stops the task in those words; nothing is ever forced. Its brief is the pull request's title and link, then what was asked: the comment, or the review and its comments on lines (`getPullRequestReview`, `listReviewComments`). Its answer is the same pull request.
- **The privacy page says what the App keeps** (relayevals.com/privacy, "The GitHub App, if you install it"): for an installation its id, its account, whether it is suspended and who connected it; for a request the ids, the repository's name, who asked, where it stands, the machine, the link and a line in Relay's words; for a delivery a fingerprint. Never an issue's, a comment's or a review's text, or code. A finished request and a delivery's fingerprint are deleted 90 days after (`GITHUB_KEEP_DAYS`, in the same hourly housekeeping), an installation when the App is uninstalled. `docs/GITHUB_APP.md` drops that step from the founder's list; migration 0031 follows 0030.
- **Where code reality changed the plan.** The queue's follow-up (`dependsOn`) starts from another task's branch but opens a pull request of its own against it, a stacked one; a task asked on a pull request must land on that pull request, and the pull request may have been opened by another machine, so the queue gained `Task.followsUp` (optional; the supervisor's `types.ts`, `store.ts`, `upstreams.ts`, `publish.ts`) rather than reusing `dependsOn`. A machine that went quiet is told to stop by a command of its own (`github.stop`), since a snapshot cannot carry the site's answer. No field of `meta/types.ts` changed.
- **Shared changes** (kept small). `fleet/snapshot.ts`: the two actions. `fleet/actions.ts`: their branch and audit lines (`remote.github.pull_request owner/name#<n>`, `remote.github.stop <ref>`), and `addSuggestedQueueTask` takes a `NewTask`. The supervisor: `followsUp`, `fetchRemoteBranch`, `getPullRequest`, `getPullRequestReview`, `listReviewComments`, `PullRequestMovedError`, and `ENV_CREDENTIAL_HELPER` exported.
- **Not done.** Nothing real was reached: every test plays GitHub, relayevals.com and the clock with fakes (signed deliveries, a fake GitHub API checking the App's JWT, times moved back in the test database, an injected clock here), and the App is still not registered, its secrets not set, 0030 and 0031 not applied, nothing deployed. The workerd test runs the JWT and signature modules, not the whole Worker bundle. An installation on an organization made while the App was off still needs one more event from GitHub before its issues have a machine. A follow-up asked while another follow-up on the same pull request is open is not answered (the first one carries on). A pull request whose branch moved while Relay worked is stopped, not rebased.

### D-103 The meta-harness wired: the real parts in a queue run, and one switch for a person

Decided 24 Oct 2026, the integration of the meta-harness's parts (D-98 to D-102), at the founder's direction to build the whole architecture. Built switched off: nothing a person sees or pays for changes until `RELAY_META=1`.

**Context.** Each part was built alone behind its own switch against `core/meta/types.ts`: Understand (D-100), Route and Record (D-101), Run arms and the queue runner (D-98), Verify (D-99), GitHub tasks (D-102). D-98's runner went through the parts with stand-ins only: nothing called Understand, the router, the outcome store or the verifier, nobody gave the verifier its repair try, and no pull request carried its proof. A person who wanted the whole of it had to know four variables.

**Decision: the real parts in the meta run** (`core/meta/wire.ts`, `core/meta/parts.ts`, `core/meta/queue-runner.ts`).
- **`metaParts` gives each part a builder set (`setMetaPart`), else the real part while it is on, else its stand-in.** The real parts come from `MetaContext.real`, which `createRealParts` makes once per queue run from what the run already has: Relay's agent folder, the run's settings and model registry (for Understand's fast tier), whether the plan includes the router, whether tasks work in E2B, and the verifier's model (the run's model for relay.arch's `verify.tier`). Each part is made only through what its module exports: `understandFor`, `routerParts`, `verifyPart`. A part that is off is left out, so D-98's stand-in works in its place (the queue's own checks and difficulty; one Relay arm or `meta.attempts`; the first attempt that passes), not the part's own stand-in.
- **Made once per run, used per task.** Understand and the router are made once per run, so tasks of one repository starting together make one runnable snapshot, and a run of tasks asks Claude Code and Codex whether they are signed in once every ten minutes. Verify is made for each attempt, on the queue's check machine, with that attempt's commands (its gates), the queue's worktrees folder and the repair try. A verifier model this machine cannot resolve leaves the stand-in in place, and the run's log says so.
- **What each part gets from the queue run** (`MetaContext`, all fields added optional): the attempt's abort signal (the run's stop and a person's cancel or pause), the queue's commands, its check machine, its worktrees folder, the repair try, and the real parts. The check machine is the run's own (a clean checkout beside the queue's worktrees, or its E2B sandbox), given the person's environment for checks (`relay env`) as the supervisor gives it to its own, so a test that needs one of those values passes in the verifier where it passes in the queue. A cancel or pause while Understand or the router is asked ends the attempt as a cancel or pause, as one during the arms does.
- **Budgets.** What Understand spent (`TaskProfile.costUsd`) is the attempt's spend and comes off the task's budget before the router splits it; the arms, the one repair try and the verifier count as before.
- **The queue's own checks stand in** (`withQueueChecks`). Where Understand found no checks that run in a clean machine (most often: no E2B key here), the profile the arms and the verifier get has the queue's own gates as its checks, since the queue checks every attempt where it checks its tasks anyway; Understand's kind and difficulty stand, and its reason says so. Without this, on a machine without an E2B key the verifier would run no project check and could prove nothing.
- **Record runs after every attempt the verifier looked at,** picked or not, with each attempt as the verifier last checked it (the repaired one in place of the first). The fill-in from the pull request watch (D-101) is reached on this path: `relay queue run` fills in final outcomes right after the client model's watch while the router is on, which `RELAY_META=1` now makes it.
- **A task worked one attempt at a time** (the Claude plan route) gets the router's first arm alone, with what all its arms could spend (`oneAtATime`), as the stand-in route already gave it one.

**Decision: one switch for a person** (`core/meta/switch.ts`). `metaPartEnabled(partVariable, partDefault, env)`: the part's own variable when it says yes or no, else on while `RELAY_META` is, else the part's own default. Every part's switch is it (`understandEnabled`, `metaRouterEnabled`, `metaVerifyEnabled`), so the rule is in one place and every place that reads a part's switch follows it (the queue run, `relay queue runnable`, `relay router`, the weekly job, the chat's note, the proof). With `RELAY_META=1`, every part is on unless its own variable says off; with `RELAY_META` off, no queue task is worked by the meta-harness, whatever the parts' variables say, and a part's own variable turns on only what it turned on before. Run arms has no switch: it is the meta-harness. GitHub tasks keep their own switch (`RELAY_GITHUB_TASKS`): it decides what relayevals.com may hand this machine and is read by `relay remote run`, not how a task is worked. The run's line says which parts are off (`metaRunNote`).

**Decision: the one repair try** (`arms/run-arms.ts` `repairArm`, `arms/relay-arm.ts`). The verifier's `repair(attempt, failures, { budgetUsd, signal })` sends the close attempt back to the arm that made it, in its own copy (the same worktree), told `repairSendBackText(failures)`, held to the budget the verifier gives and stopped by the attempt's signal or the verifier's. A Relay arm goes on through its runner as the queue's next try of a task does: its session resumed, the send-back as the retry brief, attempt number one more so nothing the first round used counts against the repair's budget. Claude Code and Codex are run again in the same copy with a follow-up prompt (`armPrompt` with the send-back: the work is already there, here is what failed). The result is the attempt as the arm left it: its whole change, its steps, its cost and time with the first round's. Since the repair works in the same copy, by D-99's rule the repaired attempt always stands.

**Decision: proof on the pull request.** The picked attempt's `PickResult`, with the attempts as last checked, goes out as `RunResult.proof` (`proofForPullRequest`), so the supervisor's publisher writes Verify's "Proof" section after the report. A pull request with a proof does not also get D-98's "How this change was chosen", which says less of the same; with the verifier off it gets that section as before.

**`relay arch`.** relay.arch gains a `meta` section read from the code (`META_ENV`, `META_SWITCH_WORDS`, `META_PARTS`: each part, its decision, the variable that turns it off, its words and its file), a queue rule `meta-switch` tied to `metaPartEnabled`, and an `understander` agent for Understand's two fast-tier prompts. `relay arch` prints "Meta-harness (D-98 to D-103)": the rule, then each part in a task's order. Version 10.

**Where code reality changed the plan.**
- **A task with no spend limit had nothing to spend.** The queue gives such a task an infinite budget (D-98), and the router read anything not finite as no budget, so its one arm could spend nothing. `planRoute` now gives a task with no limit its arms from the table with no limit each, and nothing kept back, and says so.
- **Understand took one signal for its whole life.** `createUnderstand` and `understandFor` now take each task's signal with the task (`UnderstandWithSignal`, still an `Understand`), so one Understand serves a run.
- **D-99's repair cost when a repair that stood was not picked** is not in `PickResult.costUsd` nor in a `repairedAttempt`; the runner counts what the repair spent itself, as it is spent, so nothing is lost or counted twice.

**Shared changes** (kept small). `parts.ts`: `MetaContext` gains `signal`, `commands`, `checkRunner`, `worktreesDir`, `repair`, `real` (all optional), `metaParts` consults `real`, and the switch moves to `switch.ts` (re-exported). Each part's switch module calls `metaPartEnabled`. `understand.ts`: the per-task signal. `route.ts`: an unlimited budget. `run-arms.ts`: `ArmDriver.followUp?`, `armPrompt`'s optional send-back, `repairArm`. `relay-arm.ts`: `followUp`. `queue-runner.ts`: the wiring above. `queue-command.ts`: `real: createRealParts(...)` and the run's line. `types.ts` is unchanged.

**THE SWITCH: `RELAY_META`** (`core/meta/switch.ts`), unchanged: `1` on, `0` off, unset `META_DEFAULT`, which is false. Off, `queueRunnerFor` hands the supervisor the queue's own runner and publisher, the very same objects, and nothing of the meta-harness runs.

**Not done.**
- No real run: the end-to-end test works a real supervisor with a scripted Relay worker, the fake `claude` on a PATH of its own (the router's real probe finds it and asks whether it is signed in), the faux provider for the verifier, a check machine that answers by the files of the commit, and a capturing publisher. No real model, Claude Code, Codex, E2B or GitHub.
- A cancelled or paused attempt is not recorded for the router: nothing finished.
- The repair works in the attempt's own copy, so a repair that does worse is what stands (D-99's rule for that case); a copy of the copy would let the first result stand, at the price of the Relay session's paths.
- A verified task the GitHub worker publishes itself (D-102, when the run could not) carries its report, not the proof.
- `meta.attempts` is used only while the router is off; with it on, the router chooses.

**Amendment, 25 Oct 2026.** Where the queue runner changes for D-98's amendment of the same day (`core/meta/queue-runner.ts`):
- **A kept attempt is gone on with.** Before Understand, the runner looks for what an earlier run of the same attempt kept (`ArmResumeStore.loadPlan`, same task, attempt and base commit): when there is one, Understand and the router are not asked again, their answers and the arms' budgets stand, and only the arms that had not finished are started; what Understand spent was counted in that run. Otherwise anything the task's arms left is removed and the attempt starts as before. When the run's own signal stops the attempt or a person pauses it, the finished arms' copies are kept and the others removed; any other end (picked, nothing picked, a failure, a cancel) removes them all. The first task of each run removes the arms of tasks that are no longer queued or running.
- **The control channel, for every arm.** The runner that already followed the channel for a cancel or pause now hands a person's messages and budget changes to the arm runner too (`ArmSteering`), for the arms that do not read the channel themselves.
- **A cancel or pause is recorded** before the attempt ends with it: Record gets the attempts with the endings D-98's amendment gives them and a pick of none, so the router's store has the run, and its learning leaves it out. D-103's "Not done" line "a cancelled or paused attempt is not recorded for the router" no longer holds.
- **The pull request says each arm once.** With a proof, the report's table of attempts is taken out of the pull request's copy of the report (`withoutAttemptsTable`, the supervisor's); the committed report keeps it.

**Amendment, 25 Oct 2026.** The wiring changes with D-99's amendment:
- **The one repair try works in a copy** (`arms/run-arms.ts` `repairArm`, `arms/worktrees.ts`). A new detached worktree beside the arm's, `<queue>/meta/arms/<task>/<arm>-repair`, at the base with the attempt's files laid over it and left uncommitted (new and deleted files included, ignored ones out), readied as the arm's own copy was (`initialize`, then `maintenance`, on this machine; in its sandbox in E2B). The arm works its round there: a Relay session that goes on is first told its work was copied there and to change files only there, since it knows the first copy's paths; Claude Code and Codex are asked in the copy, and the follow-up says the change is in this copy's working tree. Should the round change the first copy all the same, that copy is put back as it first finished, through an index of its own, and the log says so. A copy that cannot be made or readied is removed, and the try fails with why; the first attempt stands. The "Not done" item about a worse repair standing is closed.
- **The queue runner** keeps the attempt the verifier says stands (`PickResult.repairTry`) for the record and the pick's event, removes the copy that lost right after the pick, and the rest with the arms' copies. It counts the repair as it is spent and takes it out of the pick's cost unless the repaired attempt is handed over, so it is counted once (the item in "Where code reality changed the plan" about a repair that stood but was not picked is closed). It writes an added reproducing test into the task's worktree with the picked change.
- **Proof on every pull request the meta run makes.** The proof of each task's picked attempt is kept beside the queue, `<queue>/meta/proofs/<task>.json`, with the attempt's number, and an attempt of the task that picks nothing, or that the queue's own runner works, forgets it. The GitHub worker (D-102), publishing a verified task the run could not, opens it with the committed report and that proof when its attempt is the one verified (`publishContextFor`), so its pull request carries the proof as the run's own would. The "Not done" item about it is closed.
- **With D-98's resume and steering.** The repair no longer changes the arm's copy, so what an earlier run kept of the arm stays kept while the try runs, and the repair's copy is never kept for a later run (a kept arm is used only in its own copy, `<arm>`): a run stopped while the verifier works goes on next time with the arm as it first finished, and may send it back again. Once a repair stands, what was kept of the arm is forgotten, as its first copy is removed. This replaces D-98's amendment's "An arm sent back for its one repair try is kept again only once the try ends." A round for a person's message still works in the arm's own copy; its follow-up and the repair's now both say "your change is in this copy's working tree". The repair's round puts its E2B sandbox in the arm's cost and in the run's log, as the first round's.
- **The check machine.** The verifier's machine is made once per run (`verifierMachine`), so each check's estimate follows the machine's last one; `relay queue run` tells the meta runner the blueprint's runner and whether the run uses it (`ownRunner`). The queue's own last check of the task's commit is unchanged: it runs where the queue checks every task, on the person's runner included.

**Amendment, 25 Oct 2026.** Two wiring changes with D-101's amendment. The queue runner tells the parts when a task is worked one attempt at a time (`MetaContext.oneAtATime`, optional), and `createRealParts` passes it to the router, so it never explores on such a task; the plan is still cut to its first arm by `oneAtATime` as before. And `relay queue run`'s fill-in of the pull requests' outcomes no longer sits inside the client model's block: with `RELAY_META=1` alone it reads them from GitHub itself, and with the client model on it uses the watch's record.

**Amendment, 25 Oct 2026 (round 3).** The wiring changes with D-98's and D-99's round-3 amendments (`core/meta/queue-runner.ts`, `cli/queue-command.ts`):
- Once the profile is known (Understand's answer, or a kept plan's), the runner works out where the arms start (`armStartFor`) and logs it; with a current snapshot the arms' profile keeps its `snapshotId` and `setup`, the verifier's machine is the queue's E2B checks from that snapshot (`snapshotChecks`, which `relay queue run` gives only when the queue's checks run in the person's E2B account and no runner of theirs takes their place; one machine per snapshot, made once for the run, so each check's estimate still follows the machine's last one), and the Verify part is made again for that machine.
- The arm runner's watch hands each ended attempt to `Verify.start`'s session; the first proven one stops the others (`meta.proven`), and the session's pick is the pick. What verifying spent is counted once: with the pick, or on its own when a person's cancel or pause, or an error, ends the attempt first.
- With nothing picked, the closest attempt's work is kept (`keepBestAttempt`) before the copies are removed, and its sentence goes on `meta.pick` and the attempt's failure.
- While `RELAY_META` is on, `relay queue run` makes the machine pool and the providers' pools (`machinePool`, `providerPools`) and gives them to E2B tasks (`slots`), Understand (`machineSlots`) and the arms' model proxy (`callSlots`).

**Amendment, 29 Oct 2026 (the end-to-end run).** The queue runner returns the picked arm's turns as the attempt's (`RunResult.turns`), and with none picked every arm's together, so the report counts them, and brings the picked change to the task's worktree without a lockfile an install made (D-98's amendment of today). The regressions are held on the real path in `test/meta-e2e-regressions.test.ts`: a real supervisor, the meta queue runner with the real parts, a scripted worker and the faux model answering as the run's model server did.

### D-104 The task view: one shape every redesigned screen reads

Decided 30 Oct 2026, slice S0 of the harness redesign (redesign SPEC §5, Wave 0), at the founder's direction to build the terminal to the design canvas. Types and fixtures only: nothing a person sees changes.

**Context.** The redesign's chat blocks (C01–C12), board rows and states (M02), status line and title (M03) and the new shell verbs all show a task the same way: one of six states, the agents racing on it, what Relay proved and did not, a parked question, an honest stop. Today that is spread over the supervisor's `Task` and run log, the meta-harness's route, pick and arm outcomes, and several things nothing records yet (plan usage, questions, proof levels). Six builder lanes start at once; they need one contract to build against before the engine fills it.

**Decision** (`packages/coding-agent/src/core/tasks/view.ts`).
- **`TaskView`**: id, name ("#214" or the slug), title, repo, branch, times; `state` (queued, running, waiting, needs-answer, stopped, proven) and, while it is still worked, `phase` (said-done, verifying, stalled); `requirements` R1..Rn with an `inferred` source; `arms` (name, model, plan, sandbox, step, tokens, usage5hPct, phase, change, checks, ended, branch); `proof` (level L1/L2/L3, checks, notVerified, testsTouched, tests, scope, review); `question` (text, choices, recommended); `stop` (cause, whose, next, branch); the pull request and when a waiting task resumes. Each field's comment names the canvas screens that read it.
- **`PlanUsage`** {provider, plan, fiveHourPct, weekPct, resetsAt} for the status line's right side.
- **`TaskEvent`**, a stream union a screen applies in order: state, requirements, arm started/step/usage/phase/ended, a proof check, a question and its answer, proven, stopped, waiting, the pull request, and plan usage.
- **`TASK_STATE_ORDER`**, the board's urgency order.

**Decision: a view from today's records** (`core/tasks/from-records.ts`). `taskViewFromRecords` is pure: the `Task`, its queue's repository, its lines of the run log (`meta.route`, `meta.proven`, `meta.pick`, `attempt.started`, `check.*`), the verifier's checks while the runner holds them, and its arm outcome lines. queued and running map as they are, verified is proven at L1, parked and removed are stopped (removed is the person's). A field today's records cannot fill is left unset with a `TODO(<lane>)`: E1 states and the per-task log (said-done, stalled, steps, tokens, change), E2 plan usage, E3 waiting, E4 requirements before start (today the Decider's done criteria, else the verifier's requirement checks), E5 proof levels beyond L1, notVerified and test integrity, E6 whose and next on a stop, E7 questions.

**Decision: one set of sample numbers** (`test/fixtures/task-views.ts`). The canvas contradicts itself on #231 (SPEC §4b items 5 and 6). The fixtures take C08: codex picked and proven at 11% of its 5-hour window, claude stopped when codex was proven at 9%, 9m 04s, 4 files +74 −2, 419 tests, L1 when proven and L2 once CI passed. #224 waits for Claude's 11:40 reset (01), since the race at 09:14 runs in that window. The fixtures (upload-limits at C03, C04, C06, C07 and C08; PR #231; #214; #224; #230; #229 for the stalled phase) cover all six states and the three phases.

**Amendment, 30 Oct 2026 (slice E1: task states and the per-task log).**
- **The per-task log** (`@relay/supervisor` `events.ts`, `TaskLogEntry` in `types.ts`): `<queue>/tasks/<id>/log.jsonl`, append only, numbered on across runs. One line for every command an agent or Relay ran with its exit code, every edit, each claim ("said done"), each of Relay's checks and verdicts, each state change (in the six states' words), plan steps, tokens every 5,000 and stalls. `RunEventLog`, given the queue's folder, writes it from the events it already gets (`TaskLogWriter`), so the queue's own runner and the meta runner both write it without writing it themselves; the queue command turns it on for every run. `formatTaskLogLine` prints Main §05's columns; a scripted run replays to Main §05 line for line.
- **New events, all additive.** Every arm's runner (`meta/arms/activity.ts`) sends `arm.started`, `arm.command`, `arm.edit`, `arm.plan`, `arm.usage`, `arm.stalled`, `arm.active`, `arm.said` and `arm.ended`, read live from Claude Code's stream-json and Codex's `exec --json` (`ArmRunInput.report`, `ArmDriver.reportsLines`). The queue's own worker sends `arm.command` and `arm.edit` at the end of each turn and `arm.stalled`/`arm.active` after 90 s of silence (`StallWatch`). The meta runner adds `meta.checks` and, on `meta.pick`, `failed` and `requirements`. The worker's claim (`attempt.said`) goes to the task's log only, through `RunEventLog.note`, so the run log is as it was.
- **States.** The supervisor's five statuses stay. `Task.waiting` (since, resumesAt from `ProviderLimit.retryAt`, provider, reason) is set when a task goes back to the queue at a provider's usage limit and cleared when it is claimed again; `ProviderLimit.provider` is new. `Task.question` is E7's slot. `stateOfTask` maps queued + waiting to `waiting` and queued or running + question to `needs-answer`. Until the plan-usage meter (E2) lands, a waiting task's reset is the provider's word, else `TaskRecords.planUsage`'s `resetsAt`, which nothing passes yet.
- **Reading it.** `core/tasks/reduce.ts` `applyTaskEvent` applies a `TaskEvent` to a `TaskView` without changing the one it was given; `core/tasks/log.ts` streams a task's log as `TaskEvent`s (`readTaskEvents`, `TaskLogReader`), with the task's phase derived from its agents (verifying once Relay checks, said-done once one said done, stalled while every working agent is). `taskViewFromRecords` takes the log (`TaskRecords.log`) and fills S0's E1 fields: said-done, stalled, steps, tokens and change.
- **Not done.** Arms are matched by name, as S0's events name them, so two arms of one harness share a row. Task logs are never pruned. Relay arms log their commands at each turn's end, not as each runs.

**Amendment, 30 Oct 2026: the shell verbs read it** (V1 of the redesign, PR stacked on S0). `relay status`, `watch [task]`, `log`, `answer`, `why`, `diff`, `open`, `merge`, `retry`, `stop <task|agent>`, `resume <agent>`, `snapshot` (a front for `queue runnable`) and `lessons` (D-90's held proposals, then the store's lessons in use) read tasks only as `TaskView`s, built at run time by `taskViewFromRecords` from the queue file, every run's `events.jsonl` and `arm-outcomes.jsonl` (`cli/task-ports.ts`). Each prints plain lines (`cli/task-words.ts`, golden files from the fixtures at 137 and 80 columns) and takes `--json`. A task is named by its id, name, issue number, pull request number or branch. The chat runs the same code as /status, /watch, /log, /answer, /why, /diff, /merge, /retry, /stop and /lessons, off the front page; /watch there prints and does not follow. `relay help` shows eight core commands (init, queue, status, watch, answer, why, merge, retry), `relay help --all` everything. Choices made where the engine has nothing yet:
- **`stop <task>`** is `queue cancel`: today's only way to stop one task. Its branch is kept, and it cannot be retried (the store refuses a removed task), so `retry` says to add it again. Stopping one agent of a task waits for E1.
- **`resume <agent>`** starts a stopped agent session again in the background (`daemon create --resume`); a task word is refused with `retry`'s name.
- **`answer`** appends `{taskId, at, answer, choice?, question?, arm?}` to `<queue>/answers.jsonl` (`core/tasks/answers.ts`); a number picks that choice. Nothing gives it to an agent yet: E7 reads it.
- **`merge`** squash-merges through GitHub's API with the token `relay queue` uses, only for a proven task with a pull request.
- **`log`** lines come from the run log today (tries, agents chosen, each check command with its exit code, how it ended) and from the `TaskEvent` stream once E1 writes one; a turn's progress is one line.
- A word after `log`, `why`, `open`, … that used to reach the chat as a prompt is now a command.

**Amendment, 30 Oct 2026 (E4, E5).** `taskViewFromRecords` fills the E4 and E5 fields: `TaskRecords` gains the optional `understanding` (Understand's kept list, D-100's amendment of today) and `proofLevel` (the pull request's CI and approval, D-99's amendment of today), and `pick` may carry `notVerified`. The requirements are Understand's list as the person left it, with its inferred marks, ahead of the Decider's done criteria and the verifier's own; a requirement check is matched to its id by its words, then by the id it carries. `TaskView` gains the optional `understanding` (assumptions, similar count and proven, lessons, whether the person edited the list; C03, T06). `ProofView.level` is L1 when proven, L2 or L3 from the pull request's record; `notVerified` is the verifier's list, then what the level still waits for ("your CI hasn't run yet (L2)", "your approval (L3)", "your CI failed: e2e (L2)", "no CI ran on the pull request (L2)"); `testsTouched` is the integrity check's count; `review` is the picked attempt's reviewer (its model id) and its words. Still a TODO(E5): the test counts (`tests`).

### D-105 The terminal's colour, title, notifications and control keys

Decided 30 Oct 2026, slices R3, R4 and R5 of the harness redesign (canvas M03, M04, M05, T00, T19), on the founder's "go" for SPEC.md §6.

**Context.** Relay drew colour whatever NO_COLOR said, its diff backgrounds were fixed RGB per theme, it set the window title with OSC 0 to "relay - session - folder", it never rang the bell or sent a desktop notification, and ctrl+c interrupted and then exited on a second press, so a burst of taps while an agent worked closed the chat. ctrl+j toggled edit diffs, so the composer's "ctrl+j newline" was false on every terminal where shift+enter looks like enter.

**Decision: colour and theme** (`modes/interactive/theme/display.ts`, `theme.ts`, `glyphs.ts`; `tui/output-filter.ts`).
- Colour is off for a stream with NO_COLOR set and not empty, `--no-color`, TERM=dumb, or that stream not a TTY; stdout and stderr are decided apart. Off removes colour only: the terminal's write strips colour from every SGR sequence, so bold, underline and reverse survive in every component, including ones that write their own codes.
- `--ascii` (or RELAY_ASCII=1) folds box drawing, the braille spinner and the state marks to ASCII at the same write, one cell for one cell, and diffs mark changed words `[-old-]` and `{+new+}`.
- Diff tints are blended at 15% from the background the terminal reports (OSC 11) into green and red, or blue and orange with `diffColors: "colour-blind"`; with no reply, in 256 colours or with colour off, there is no tint and the line takes the diff colour. The OSC 11 question is asked again on focus-in, so an OS light/dark switch follows.
- `high-contrast` is a built-in theme: the terminal's own palette, full foreground, no dim text, state words in bold.
- `~/.relay/themes` holds short themes laid over a built-in (`"extends"`, relay by default), with `diff.added`, `diff.removed`, `diff.addedWord`, `diff.removedWord` winning over syntax colours on diff lines.
- The light theme's green, red, yellow, grey and three syntax colours were darkened so every diff, syntax and state pair reads at 4.5:1 or better on its background; a test holds it.
- Not done here: ANSI 16 as the default palette (the relay theme stays truecolor), and the live preview in `/theme`.

**Decision: title and notifications** (`core/notify/*`, `tui/terminal.ts`, `tui/terminal-focus.ts`).
- The title is OSC 2, counts only ("2 need you · 1 working — scriptonia — relay"), written when it changes and never while RELAY_MOTION=off; the person's own title is saved with XTWINOPS 22 before the first write and put back on exit.
- Focus reports (`CSI ?1004h`) are on while Relay runs. A notifying transition (needs your answer, proven, stopped or proof failed, limit reached) rings BEL every time, once per transition, and sends OSC 9 or OSC 777, picked per terminal, only while unfocused (or after three idle minutes with no focus reports), wrapped for tmux passthrough inside tmux. RELAY_NOTIFY=osc9|osc777|bell|off overrides.
- After three minutes away, the hub fires "While you were away" with how long and what happened meanwhile; the chat draws the line. The phone push hook is called at the same point and does nothing yet.
- The task lanes report transitions through `getNotifyHub()`. Until they do, only the title's working count is wired.

**Decision: control keys** (`modes/interactive/control/*`, `core/keybindings.ts`, `tui/keybindings.ts`).
- ctrl+c is one step per press: cancel this chat's running work and keep the draft; else clear the prompt into history (up brings it back); else arm exit for 1000 ms (any other key disarms); armed, exit. esc is the first step too. A ctrl+c or esc within 1000 ms of an interrupt is absorbed. It never stops a background agent.
- ctrl+j is a newline beside shift+enter; toggling edit diffs moved to alt+e. No binding was removed.
- `~/.relay/keys.json` is read as an alias of `~/.relay/agent/keybindings.json`; where both bind an action, keys.json wins.
- ctrl+] is reserved as `app.leader` for attaching to an agent (d detach, b board, n next, s stop, l log; twice sends one ctrl+]), with a tested state machine; only an attached pane will listen, so in the chat ctrl+] still jumps to a character.
- The Kitty keyboard flags, focus reports and bracketed paste are popped on exit even when the process ends without stopping the terminal.

### D-106 The chat draws inline, on one clock, and asks the terminal what it can do

Decided 30 Oct 2026, the redesign's renderer slice (SPEC §5 L1: R1, R2 and R6; canvas T00, M01, M02 and M07), at the founder's direction that fullscreen is opt-in only (redesign DECISIONS item 2).

**Context.** Fullscreen was the default (`terminal.fullscreen ?? true`). The inline renderer already drew differential frames inside synchronized output, but a resize, a forced redraw and every change above the visible window that shrank the transcript cleared the screen with `CSI 2J`, which many terminals push into scrollback, so history doubled. Every spinner kept its own timer (80 or 120 ms), nothing honoured reduced motion, nothing said a run had gone quiet, a screen reader had no way to follow the chat, the probe for what the terminal supports was three separate queries, and `/copy` never tried tmux's buffer.

**Decision: inline by default** (`tui/tui.ts`, `core/screen/*`).
- `getFullscreen()` defaults to false. One switch with three spellings turns fullscreen on: `/screen fullscreen`, `--fullscreen`, `RELAY_SCREEN=fullscreen`; `/fullscreen`, `RELAY_FULLSCREEN` and `terminal.fullscreen` are the same switch. Precedence: `--screen-reader`, `--fullscreen`, `RELAY_SCREEN`, `RELAY_FULLSCREEN`, the setting.
- A fullscreen start is marked pending in `~/.relay/agent/terminal-state.json` and confirmed after 1.5 s or on a clean exit. A start that throws, or one still pending at the next start (the run died), is a failed start; after two in a row Relay starts inline, turns the setting off and says so in one line.
- No inline frame emits `CSI 2J` or `CSI 3J`. A resize or forced redraw homes the cursor, repaints the last screenful and erases below (`CSI J`); every other repaint rewrites the rows the last frame occupied, in place, starting from the old top row when the transcript grew so lines that scroll off reach scrollback exactly once. `TUI.renderStats` counts frames, full redraws, full clears and the live region (rows of an earlier frame one frame rewrote); `LIVE_REGION_MAX_ROWS` is 12. A scripted chat-shaped session at 80×24 and 137×40 is the gate: full clears 0, live region 12 or fewer.
- Fullscreen itself is unchanged and still clears the alternate screen on entry and resize.

**Decision: one clock and three motion modes** (`tui/motion.ts`, `components/loader.ts`).
- `motionClock`: one 100 ms tick, running only while something listens; timers on every 10th tick, counters on every 5th. Every `Loader`, the chat's tool markers and `workingIconFrame` turn on it.
- `motion = full | reduced | off`: `--motion`/`--reduced-motion`, then `RELAY_MOTION`, then `terminal.motion` (`/motion` sets it), then macOS Reduce motion read once at start. Reduced and off show a still `●` and never freeze timers or counters; off also drops OSC 9;4. `--screen-reader` implies off.
- A `Loader` with a stall option shows `◌ no output for 1m30s` in the attention colour after 90 s without `markActivity()`, still counting at 1 Hz; the chat's working line marks activity on every agent event.
- `PlainStatusLog` writes the plain lines for output that is not a terminal (`17:52:04 upload-limits codex running 4m12s`), one per state change plus a 60 s heartbeat per running task, for the board and verbs that print task states.

**Decision: ask the terminal once** (`tui/capability-probe.ts`, `tui/tmux.ts`, `utils/clipboard.ts`).
- DECRQM 2026, DECRQM 2027, `CSI ? u`, OSC 11 and DA1 go out in one write after the chat starts; replies are swallowed; no DA1 within 200 ms means assume nothing. Skipped under `TERM=dumb` or without a terminal. The flags (never the colour) are cached per `TERM_PROGRAM@version` in `terminal-capabilities.json`. Frames keep synchronized output only when the terminal says it has it.
- Inside tmux, `allow-passthrough`, `extended-keys` and `focus-events` are checked and the missing ones named once, ever (`tmuxHintShown`).
- `/copy`: the system tool, then `tmux load-buffer -w -`, then OSC 52 wrapped in tmux's passthrough; the message names the path ("copied 42 lines · tmux buffer").
- `--screen-reader` (or `RELAY_SCREEN_READER=1`): `TUI.enterLinear` prints the transcript line by line, once, and rewrites only the input line on its own row with a carriage return. A line that changes after it was printed is said again: its new tail when it only grew.

**Not in this decision.** Numbered choices and typed y/n for screen readers, OSC 133 marks per turn and the bell rules (M07 §07) belong to the chat surfaces; the board's stalled rows and sort, title counts and notifications to the board and notification slices.

### D-107 The plan meter: budgets in plan %, a pause at a plan limit and a resume at its reset

Decided 30 Oct 2026, the founder's decision 4 for the harness redesign (slices E2 and E3 of its build plan; the canvas's T21, P2, M03 and C04). Built inside the meta-harness, so it is off with it (`RELAY_META`), except the status line's meter and the first run's budget words, which are on for everyone.

**Context.** Every budget was in dollars: an arm's `budgetUsd`, `claude -p --max-budget-usd`, and first run's "$25 a task / $100 a day" (D-81). A person on a Claude or ChatGPT plan does not pay in dollars, and nothing read how much of their plan's 5-hour window or week was used. `classifyRateLimitEvent` only noticed a rejection; Codex's limit was only a message.

**Decision: the meter** (`core/plan-usage/`).
- `PlanUsage{provider, fiveHourPct, weekPct, resetsAt}`, the shape the redesign's shared contract names; it is defined here because that contract (`core/tasks/view.ts`) had not landed. Percentages are 0 to 100; times are epoch milliseconds.
- **Claude** (`claude.ts`): the `rate_limit_event` the Agent SDK yields and `claude -p --output-format stream-json` prints. `rate_limit_info.unifiedWindows.{five_hour, seven_day}` (fractions, epoch seconds) when Claude Code sends them, else the window `rateLimitType` names with its `utilization`. Read from Claude Code 2.1.303 and Agent SDK 0.3.286 as installed. The chat's own Claude plan turns report into the meter, and so do Claude Code arms.
- **Codex** (`codex.ts`): `codex exec --json` says no usage (0.146's events are read from the binary), so the meter reads Codex's session file, whose `event_msg` `token_count` lines carry `rate_limits.{primary, secondary}` with `used_percent`, `window_minutes` (300, 10080) and `resets_at`. An arm on a plan keeps its session (no `--ephemeral`) and is read by the thread id of its first event; the chat reads the person's newest session once a minute. A limit is Codex's own words, "You've hit your usage limit … try again at 9:00 PM".
- **Kept**: the latest reading of each provider, in `~/.relay/agent/plan-usage.json` (`store.ts`), a window a reading leaves out kept while it has not reset. A process reports into it only once it installs the store as its sink: the chat and `relay queue run` do.
- **Shown** on the status line's right side (`status.ts`, `session-strip.ts`), by M03's rules: "claude 5h 34% · wk 52% │ codex 5h 18% · wk 30%"; full at 76 columns and up, compact (34%·52) at 52 to 75, minimal under 52 (only providers at 80% or more); quiet under 80%, amber to 94%, red from 95%; "↻21:00" once a 5-hour value reaches 50%. Never a model name, and no dollars on the strip for a chat on a plan.

**Decision: budgets in plan %** (`budget.ts`). On a plan, a task may use 25% of each 5-hour window, all its arms on that plan together (`PlanShares`), counted from the window's use when it started and across a reset; and no arm starts or goes on once the week is at 80%. The dollar cap applies, and is shown, only with an API key (D-81's and D-98's amendments). The router's own units stay dollars.

**Decision: a pause at a limit, a resume at the reset** (`plan-arm.ts`, `checkpoint.ts`, `waiting.ts`).
- A plan's refusal (a rejected `rate_limit_event`, Codex's limit words), a full 5-hour window before the arm starts, or a move to another model than the arm started on stops the harness; its copy is committed on top of the base and `relay/<task>-<arm>` moved there (never pushed).
- The arm waits until the reset and a minute more, then goes on in the same copy, told its work is there. After a restart, the next run lays the branch into the arm's fresh copy first. A cancel, a pause or another attempt proven ends the wait at once.
- The run's log has `meta.waiting` and `meta.resumed` for each arm, and `task.waiting` once every arm still working waits; `<queue>/meta/waiting/<task>.json` says the same while it lasts. The queue's own task stays `running`: the redesign's task states (its E1) map it to "waiting".
- Relay never buys extra usage and never moves to another model.

**Decision: keep-awake** (`keep-awake.ts`). While a meta task works or waits, one `caffeinate -i -w <pid>` (macOS) or `systemd-inhibit --what=idle:sleep … sleep infinity` (Linux) is held for the process, and stopped when the last task ends. Relay stops only the process it started.

**Not done.**
- No real plan: the readers are tested on synthetic events in the installed versions' exact shapes and on a Codex session line's real fields. The check that needs real Claude Max and ChatGPT Pro logins: with a task running, the status line's claude 5h and wk within 2 points of `claude /usage`, and codex's within 2 points of Codex's `/status`.
- A Relay arm on the Claude plan reports into the meter but is not held to the plan share; its budget is still dollars.
- The SDK's `get_usage` answer is read only in tests: it is marked experimental.
- What the person uses in their own Claude Code or Codex while a task runs counts against the task's share: the plan cannot tell them apart.
- The router still learns in dollars; T21's "start claude only when the window has room, or route to codex" is not built.
- Tasks of a queue run one after another in a run, so a waiting task holds its run until the reset; other queues and the chat go on.
