# Changelog

## [0.6.97] - 2026-09-18

- Relay now has four plans: Free, Pro, Team and Enterprise. The agent itself is free and unchanged — sessions, the daemon, goals and autonomous runs, subagents, memory, skills, MCP, recovery, reports and your own completion gate. Four things are part of a paid plan: `relay queue` across several repositories at once, `relay queue run --unattended`, a model chosen for each task, and running a task's checks in Relay's sandboxes. See `relay plan`, and [relayevals.com/pricing](https://relayevals.com/pricing) for what each plan includes.
- Added `relay plan`, `relay upgrade` and `relay downgrade`. `relay plan` shows the plan this machine is on, where it comes from, what it allows and the month's sandbox minutes; `--json` prints the answer and how old this machine's copy of it is, and `--refresh` asks again.
- A machine that is signed in to Relay asks relayevals.com which plan the account is on, at most once an hour, and keeps the answer for three days when the server cannot be reached. A machine that is not signed in runs as Free and asks nothing. The request carries the sign-in and nothing else, the answer is cached in `~/.relay/agent/plan.json`, and signing out deletes it. Nothing waits on the network: a session reads the file, and a queue run that cannot ask proceeds on what it has.
- On Free, a queue run's checks run on this machine rather than in a Relay sandbox, and the run report says so — as it already did when a sandbox could not be had.
- On Free, every queue tier is your default model and `models.tiers` is ignored, with a note in the run; the Decider is not consulted and does not review. Naming a model yourself still works everywhere: `--model`, `/model`, and `rlm(model="provider/id")`.

## [0.6.96] - 2026-09-17

- `relay queue` now handles a Decider model the provider refuses, as sessions already did. When the model team chose the Decider, the refusal is recorded and the next top model takes over for the rest of the plan or run. The run log, and the run report's Decisions and steering and Timeline, say so. A Decider set in `models.tiers.decider` is kept, and its error is shown.
- The Decider no longer tells a queue worker to stage or commit its changes. The queue commits the worktree itself when the session ends.
- `relay queue plan` now keeps a plan's branches mergeable. The Decider lists the files each task will change. A task that shares a file with an earlier task it does not build on is made to build on it, and the printed plan says which files it shares.
- A failed queue attempt's log line now says which gate failed. Long gate output used to leave only a fragment of the output there.

## [0.6.95] - 2026-09-17

- Fixed sub-agent orchestration: when a child agent finishes while its parent is still working, the parent now hears at its next step instead of only after it stops, so it no longer redoes work its children already finished.
- Improved the delegation guidance: a delegated task belongs to the child until it reports, children get their own files, and parents wait for completion notices instead of polling.
- Added the model team: new sessions plan on a top model (Fable 5.1, then Fable 5, Opus 5 and others) unless you choose one, and child agents run on lighter models (Sonnet 5, then Opus 4.7 and others), or on a fast tier with `rlm(..., tier="fast")` for small work. Unset `models.tiers` now take these lists instead of the default model; `models.autoPlanner: false` restores the old start.
- A model a provider refuses (an unsupported model, a plan that excludes it, a long usage limit) is now set aside and the agent continues on its tier's next model, when the team chose it. A model you chose is never replaced.
- The panel's Models page shows the model team, which tiers were chosen automatically, and each tier's list.

## [0.6.94] - 2026-09-17

- Usage reports now include the relay version, so relayevals.com shows what a signed-in machine runs now rather than what it signed in with. Remote sync's control room moved to relayevals.com/control.

## [0.6.93] - 2026-09-17

- Added `relay queue move`, `budget`, `split` and `cancel` to reorder, re-budget, split and cancel waiting tasks; `budget`, `cancel` and the new `message` also reach a running attempt at the end of its turn.
- Added `relay queue quarantine` and `unquarantine`, which stop a queue and keep it from resuming or running until the quarantine is lifted.
- Added spending ceilings: `relay policy` sets the organization's and `relay queue policy` a repository's. Budgets above them are refused, and a run stops starting tasks once a daily or monthly ceiling is reached (exit code 4).
- Added `--autonomy propose`, which opens draft pull requests, and `relay queue add --usd` for a per-attempt spend budget.
- Added `relay queue prune` and `relay policy --retention-days`, which delete a queue's old runs, reports and finished task sessions.
- Added `relay learning` to list, snapshot, restore and forget what refine has learned, and to pause or resume automatic refinement.
- `relay panel` now has the full control room: Overview with the four loop indicators and their counter-indicators, a Queue board with drag to reorder, Runs, Repos with a blueprint editor and verify now, Fleet, Models, Budgets & Policies, Learning, Experiments, Brakes (quarantine and provider sign-out) and Audit with export. A running task can be messaged, re-budgeted or cancelled from its drawer.
- Added `relay remote on|off|status`, an opt-in background sync that shows this machine's queues, runs and spend (titles and numbers only) on relayevals.com's control room, and with `--control` applies the commands sent from there through the same checks as `relay panel`, each written to the audit log.
- Added a relayevals.com control room section to the Settings page of `relay panel`, with switches for remote sync and control.
- Fixed spend totals, the cost indicator and the daily and monthly ceilings leaving out runs logged before attempts recorded their own cost; those runs now count their recorded total, as the run list already did.

## [0.6.92] - 2026-09-17

- New `relay queue stop`, `pause`, `resume`, `retry` and `priority`. A paused queue claims no more tasks and a run working it stops after its current attempts; a parked task can be sent back for one more attempt with raised budgets and a note.
- New `relay panel` opens a local control panel in the browser: first-run setup (model sign-in, default model, Relay sign-in, adding a repository, a first task and run), live queues and runs, spend, parked tasks with retry, pause-all and stop-all brakes, and an audit log of every change. It listens on 127.0.0.1 only, signs a browser in from the link it prints, and changes nothing the CLI cannot.

## [0.6.91] - 2026-09-17

- Fixed installing 0.6.90: the release now carries `@relay/supervisor` inside the package, as it does the other internal packages. 0.6.90 looked for it on the npm registry, and every fresh install stopped with a 404.

## [0.6.90] - 2026-09-16

- Renamed the last trust-layer wording. A broadcast from `agent_message.send` now lists each message under `deliveries`, and the TypeScript type is `AgentSessionMessageDelivery`. Refinement records keep their justification in `rationale`; a record written by an older version loses that text when read. An autonomous run that stops before showing the task is complete reports `missing_completion_signal`.
- Brought back `/account`. `/account login` signs this machine in to Relay with GitHub, `/account` shows who it is signed in as, and `/account logout` signs it out. A signed-in machine reports what each session costs to its account: counts and money only, never code, file names or prompts. Turn that off with `/account reporting off` or the `relayUsageReporting` setting. Signing in changes nothing else about how Relay runs.
- Added `relay queue`, which works a backlog of coding tasks into verified branches and pull requests. `relay queue add` takes task text, a GitHub issue (`#42`), or every open issue with a label (`--from-label`), with `--priority`, `--after <id>` and `--turns`. `relay queue list` shows the order tasks run in, and `relay queue rm` takes one off. `relay queue run` works the queue, stopping at `--until` or `--spend-cap`; add `--unattended` to keep it going after the terminal closes.
- Each task runs in its own worktree on `relay/<slug>`, as one autonomous session with the task as its goal and a turn budget. The repository's test, lint and build then run again in a clean checkout of the final commit. A verified task is pushed and gets one pull request. A task that fails is retried once with the gate output, then parked with its reason, and the queue moves on.
- How a repository is prepared and verified is read from `.relay/blueprint.yaml`. When the file is missing, `relay queue run` detects the commands, tries each one on the base branch, and writes the ones that pass.
- The `relay-supervisor` command and its interactive onboarding are gone; `relay queue` replaces them. Queues created with `relay-supervisor` are not carried over.
- `relay queue` now checks every file a task changed against the scope in `.relay/blueprint.yaml`. A task that touches a file outside the scope, or changes nothing at all, is not verified: it gets one more attempt, then it is parked with its reason.
- A task whose agent writes `BLOCKED.md` is parked at once with the agent's note as its reason, instead of being verified or retried. The session stops at the end of the turn in which the note appears.
- Each task's report is committed on its branch at `.relay/reports/<date>-<slug>.md`, and the same report is its pull request body. Every run also writes a report under the queue's `reports/` folder, including a run that an error stopped.
- `relay status` shows the queue for the repository you are in: tasks by status, what is running, and the last run report.
- `relay queue run` now resumes an attempt that a crash or a stop cut short. The attempt carries on in the same session, with the turns, spend and time it had already used counted against its budgets. A tool call that was still running gets an "outcome unknown" result instead of running a second time.
- A task whose attempt is cut short three times is parked, so it cannot hold the queue.
- `relay status` and `relay queue list` say when a run's process is alive but has stopped responding.
- Each turn of a queue attempt adds an `attempt.progress` line to the run's `events.jsonl`: turns and spend so far, tool calls, and whether the worktree changed.
- A session now writes each tool call to its session file before the tool starts, so a call cut short by a crash is known on resume.
- `relay queue run` now notices a stuck agent. The signs are three turns in a row without a tool call, the same tool call three times in a row, two calls alternating, or the same error three times within eight turns.
- When it notices one, it asks the task's model whether the task can still be finished. If not, the task is parked with the model's reason. If so, the attempt continues once in a fresh session; if that session gets stuck too, the task is parked.
- The run's `events.jsonl` now records `attempt.stuck`, `attempt.viability` and `attempt.handoff`.
- `relay queue run` now writes a run report in the format of docs/plan.md's "The run report": Summary, Needs you, Tasks, Tests, Changes, Decisions and steering, Cost and models, Learning, and Timeline. Every number comes from the run's event log, its test results and git.
- "Needs you" lists every pull request to merge, every parked task, every `BLOCKED.md` note, every failing test and every budget that ran out.
- A task's report on its branch uses the same format, and its pull request body is that report.
- A task title longer than 72 characters is cut to its first sentence, when that fits, in pull request titles, commit subjects and reports.
- A gate can name the JUnit file it writes under `junit` in `.relay/blueprint.yaml`. The run then lists every test that ran, and keeps the XML with the run's events.
- A blueprint detected for Node's test runner, Vitest or pytest asks the test command to write JUnit output to `.relay/junit/test.xml`. It keeps that only when the file appears on the trial run. `.relay/junit/` is kept out of every commit.
- The run's `events.jsonl` now records `attempt.finished` for every attempt and `check.tests` for every JUnit file.
- `relay queue plan "<request>"` (or `--file <path>`) has the Decider split a request into tasks. Each task gets a brief, done-criteria, a size, a risk and a suggested tier, and builds on at most one earlier task. The plan is printed with the tier each task would run on, then added; `--dry-run` only prints it.
- `relay queue run` routes each task once, before its first attempt. The plan's suitability table sends it to the strong or fast tier, and the task keeps that model for every attempt. A task added as text or from an issue is sized up by the Decider first.
- New `models` settings: `tiers.decider`, `tiers.strong` and `tiers.fast`, a `suitability` table that replaces the default, and `deciderShare`, the Decider's part of `--spend-cap` (15 percent by default). Unset tiers use the default model, and a run where every tier is one model says so once.
- A queue task's subagents use the task's model and no other.
- Run reports show each task's model and tier, how it was routed, the plan it came from, and spend by model and role. When the Decider budget runs out, Needs you says which tasks were routed without it.
- `relay queue list` has a tier column.
- `relay queue` tasks consult the Decider at five points: a design choice the task leaves open (the worker's new `ask_decider` tool), a stuck session, a check failing twice, changes past twice the expected size, and a claim of done. The Decider says to carry on, change approach, split the task, or ask a person. A change of approach is sent to the session, and a split or a question for a person parks the task with the Decider's words.
- The Decider reviews each verified task, and each run once it ends. The task's report and pull request take their summary, Needs you items and major/minor calls from that review, and the run report takes its summary from the run review.
- Consults and reviews share the Decider's budget with routing (`models.deciderShare` of `--spend-cap`), and are off when every tier is one model. Run reports list each consult, with its direction and what followed, and show what the Decider spent on consults and reviews.
- New `relay test browser init` adds a deterministic Playwright profile to a Node project: a fixed viewport, locale, time zone and colour scheme, finished animations, a frozen clock, seeded random numbers, recorded third-party responses, no retries, and a trace, screenshot, video and console log for every failure. It pins `@playwright/test`, adds a `test:browser` script, and adds that script to the blueprint's tests.
- New `relay test browser verify` runs the browser suite five times, or `--runs <n>`, and reports any test whose result changes between runs as flaky.
- Blueprint detection now proposes `<manager> run test:browser`, with JUnit at `.relay/junit/browser.xml`, for a project with that script and a Playwright config.
- When this machine is signed in to Relay, `relay queue run` checks each commit in a fresh E2B sandbox. A repository's template, with `initialize` done, is built once and rebuilt only when `initialize`, the runtime or a lockfile changes. Each check sends only the diff from the template's commit.
- Relay's E2B key stays on Relay's server. The harness gets one sandbox at a time with that sandbox's token, and never sends environment variables or secret values.
- Checks run on this machine, labelled "local, not sandboxed", when the machine is not signed in, `sandboxChecks` is `false`, the blueprint names secrets, the sandbox minutes are used up, or a sandbox cannot be had. The run report lists each such check under Needs you, with its reason.
- Sandbox checks bring back JUnit files and the traces, screenshots and videos under `.relay/browser/results/`, and keep them in the run's `artifacts/` folder by SHA-256. The report lists them by digest.
- Each check's sandbox minutes are added to its task session's `/account` usage report as `sandbox_minutes`, and queue sessions now report their usage as interactive sessions do.
- New setting `sandboxChecks` (default `true`).
- Files written by `relay test browser init` keep every line within 100 columns, so a project's own line-length lint accepts them.
- A usage limit from the model provider no longer keeps an unattended session retrying for two hours: it waits only for a limit that lifts within its retry budget, and an attended session never retries one. `relay queue run` puts the task back without spending its attempt, stops, says in the report when to run again, and exits with 3.
- `relay queue run` runs its workers at the standard service tier. A priority default set with `/fast` no longer doubles an unattended run's cost.
- `relay queue plan` and `relay queue run` warn when a tier's model costs more per token than the tier above it: a strong tier dearer than the Decider makes a run cost more while the Decider's share of spend looks small.
- The run report asks only test commands to name their JUnit output. Lint and build commands are listed without the note.
- A task's review in `relay queue run` is shown the other tasks planned from the same request, and the run's review what each task's review already listed, so Needs you no longer asks about work a sibling task covers or repeats an item.

## [0.6.89] - 2026-09-14

- Removed the `relay ci auth` command and its GitHub OIDC attestation exchange.
- Removed the Relay account: the first-run sign-in step, `/account` and `/relay`, `/connect relay`, session cost reporting, and the `relayUsageReporting` setting.
- Removed the bundled `relayevals` skill.
- Added `retry.provider.idleTimeoutMs` (default 5 minutes): a model response that sends nothing for that long is stopped and retried, instead of waiting on the provider's own timeout.
- Changed retries in autonomous mode and while a goal is active: transient provider failures keep being retried, with the wait capped by `retry.maxDelayMs` (5 minutes), until `retry.unattendedBudgetMs` (2 hours) or an autonomous limit runs out, instead of stopping after `retry.maxRetries`.
- Added `theme`, `openUrl` and `findInitialModel` to the package exports.
- A daemon session with an active goal no longer waits for a client after its worker process crashes. The daemon relaunches the worker and the goal continues. Relaunches wait 2 seconds at first and up to 5 minutes later, and stop after 5 in an hour; the session then waits for a client as before.
- Fixed a subagent whose model request failed being reported to its parent as "completed without sending a reply". The parent now receives a failure notice that includes the error.
- A daemon worker running an active goal that sends nothing for two minutes, with its connection still open, now gets a request. If the request is not answered within 10 seconds, the worker is replaced as if it had crashed.
- Added `rlmChildIdleTimeoutMs` (default 30 minutes, 0 disables). A subagent that sends nothing for that long is stopped. Its parent receives a failure notice saying so, and stops waiting on the subagent, even if the subagent never unwinds.

## [0.6.88] - 2026-09-13

- Fixed every documented install command pointing at the wrong product. The README and all five docs pages fetched the bare `/install.sh` path, which installs the evidence-gate CLI rather than the harness — then handed you `relay` commands that binary does not have. They now fetch the harness installer, and `npm run check` fails if one drifts back.
- The Relay account origin is read from a single constant rather than re-typed in three files. No behaviour change: it is the audience inside a signed device claim and the OIDC audience a CI token is minted for, so the value is unchanged by design.
- Fixed a rare case where cancelling a command left a late-starting background process running.

Relay's history starts at 0.6.71. The releases before the fork belong to a
different product; they are recorded in the repository and are not part of this
changelog. The released 0.6.71 note below is preserved verbatim and still
describes them as sections of this file.

## [0.6.87] - 2026-09-10

### Fixed

- **A fresh install of 0.6.86 could not run.** `npm install` reported success,
  the installer printed "Relay installed", and the first command died with
  `ERR_MODULE_NOT_FOUND` naming `node_modules/undici/index.js`. Reported from a
  clean Google Cloud Shell and reproduced here from the published bytes.

  0.6.86 bundled the internal `@relay/*` packages to get past npm 12 refusing
  HTTPS-URL dependencies. That opened two holes, neither of which makes npm
  exit non-zero. First, npm treats a bundled package's whole subtree as
  arriving inside the tarball, so it installed **none** of their dependencies —
  `openai`, the Anthropic, Bedrock, Google and Mistral SDKs, `proxy-agent`,
  `mime-types` — and the tarball did not carry them either. Second, any name
  declared by both the CLI and a bundled package got a directory created under
  `relay-worker/node_modules` with nothing extracted into it: an empty
  directory, which Node resolves and then fails on. That was `undici`, `chalk`,
  `marked` and `typebox`, with `undici` first because the CLI imports it on
  every run.

  Only a *fresh* install broke. Where an earlier version had already populated
  those directories npm left the contents alone, which is why every upgrade
  looked healthy and the first pristine container did not.

  The packer now hoists each bundled package's dependencies onto the CLI, where
  they have to be installed anyway for a bare import inside
  `node_modules/@relay/ai` to resolve, and empties the bundled packages' own
  dependency maps so npm has nothing left to mistake for bundle content. A pack
  now fails if a bundled package declares a dependency again.

- **`@opentelemetry/api` and `@opentelemetry/semantic-conventions` are declared.**
  The bundle imports both directly and neither was in any dependency field, so
  they resolved only by accident on machines where another package happened to
  hoist them. Unrelated to the install bug above and reachable on any machine.

### Changed

- **The installer runs what it just installed.** Success was gated on
  `command -v relay` — whether a file is on PATH, which was true the whole time
  0.6.86 was broken. It now runs `relay --version` and, on failure, prints the
  interpreter's own error and exits non-zero instead of leaving the crash for
  the user's first real command.

## [0.6.86] - 2026-09-05

### Fixed

- **The installer works again on current npm.** Since 0.6.85 the published CLI
  declared its three internal packages as remote HTTPS tarballs, and npm 12
  refuses those outright — `EALLOWREMOTE`, "Fetching packages of type remote
  have been disabled". The documented install died before it started on every
  machine with npm 12, which is every machine on Node 24 and up:

      npm error Refusing to fetch "@relay/agent-core@https://…-0.6.85.tgz"

  The CLI now bundles those packages inside its own tarball and declares them
  in `bundledDependencies`, so npm unpacks them and resolves nothing. Their
  specs are the exact release version rather than a URL — a statement about
  what is inside the tarball, not an address to fetch. Verified against npm
  12.0.2 rather than assumed. The standalone `relay-core`, `relay-ai` and
  `relay-tui` tarballs are still published, because installers already in the
  wild fetch them by URL.

  The CLI tarball grows from 9.0M to 13.1M, against roughly 10M previously
  pulled across four requests.

## [0.6.85] - 2026-09-04

- A first run no longer asks for an API key. The connect dialog offers
  subscription sign-ins only — Anthropic, ChatGPT and Copilot — so nothing you
  have to look after is requested before you have seen the product work. A key
  is still reachable: the full provider list is one keypress away, and
  `--api-key` still works for CI, where no browser can finish a sign-in.

## [0.6.84] - 2026-09-04

- Fixed the upgrade from 0.6.81 and 0.6.82, which failed with `EEXIST: file already exists … bin/relay`. Those releases created the `relay` alias themselves; 0.6.83 made it a real entry in the package, and npm will not overwrite a file it did not create. Both `/update` and the install script now remove that alias before npm runs — and only when it is a symlink to `relay-worker`, so a `relay` belonging to any other tool is left where it is.

## [0.6.83] - 2026-09-04

- Fixed 0.6.82, which announced the command as `relay` and shipped a tarball
  still calling itself `relay-worker`. The release packer rewrites the command
  name at pack time from constants of its own, so renaming it everywhere else
  changed nothing a user would ever see. `relay` is the command now, in the
  artifact as well as the source, and `relay-worker` remains as a second name so
  nothing already typed or scripted breaks.

## [0.6.82] - 2026-09-04

- The command is `relay`. One product, one name — being told to type
  `relay-worker` while a second binary called `relayevals` also existed read as
  two things to keep straight rather than one to trust. `relay-worker` still
  works, so nothing you have typed or scripted breaks, and the npm package and
  the SDK import specifier are unchanged: a command name is not a package
  identity. `~/.relay/agent` and every `RELAY_` variable stay exactly where they
  are.
- The name change reaches the help text, the prompt, the identity an ACP editor
  sees, and the lifecycle reported to herdr — all from one place, so they cannot
  drift apart.

## [0.6.81] - 2026-09-04

- `relay` opens Relay again. The command is still `relay-worker`; this is the short name people actually type, created by the installer when nothing else on your PATH is called `relay` — and never over a `relay` that belongs to some other tool. It is deliberately not declared in the package's `bin`, because then npm would own the name and would either overwrite somebody's existing `relay` or refuse to install at all. Existing installs get it on upgrade.

## [0.6.80] - 2026-09-04

- Added a bundled `relayevals` skill. In a repository set up for the Relay merge gate, the agent now produces signed evidence through the gate's own loop instead of running the suite itself and reporting what it saw, and it is told the four things it must never do — edit the policy, fabricate a receipt, approve this machine's signing key, or call the work done without a PASS. Where `relayevals` is not installed, nothing changes and nothing is said about it.
- A machine signed in to a Relay account now reports what each session costs when the session ends: how long it ran, prompt, run, tool-call and model-call counts, tokens in each direction, and the cost. Counts and money only — every field is a number apart from an opaque session id, so a path, a prompt, a branch, a repository name or a model cannot travel in it. It exists so a team paying per seat can see what its agents cost, which nothing else could tell them. It never blocks, never retries and never delays a turn; if the report cannot be sent it is dropped. A signed-out machine reports nothing.
- Added `/account reporting on|off` to turn that off and on again, per machine. Named `reporting` rather than `usage` because `/usage` already means the tokens and cost of the current chat.
- Fixed the signed-out account screen, which said signing in recorded which team the machine belongs to "and nothing else". It now says what a signed-in machine sends and names the command that stops it, and the status screen says which of the two is true on the machine you are reading it from.
- Fixed four strings that told you something untrue: three notes named `/relay login` and `/relay refresh` for commands now called `/account`, and `/logout` was advertised as signing you out of the Relay account, which it does not do — `/account logout` does.
- Added a clearer message when a machine's producer has already been claimed by another account, instead of printing the server's raw error string.

## [0.6.79] - 2026-09-03

- Made daemon shutdown wait for Bash completion without polling.
- Fixed `bash()` to capture all foreground command output before finalizing results by using an ordered per-command completion marker; output written after the marker (e.g. by `EXIT` traps or background jobs) is not in the awaited result but stays visible via `handle.output()`/`tail()`.
- Collapsed ipython cells that call the bash skill with a literal command now preview as `bash · <command>` instead of the python wrapper.
Agent messages now use core session admission to choose immediate or queued delivery.
- Kept available model lists in sync with the current catalog and configured providers.
- Kept heartbeat lists current when session or subagent scope changes.
- Fixed daemon session create when the worker process cannot be spawned (e.g. EMFILE from fd exhaustion): the create now fails with the real spawn error plus a resident-worker/ulimit hint, and the CLI prints a one-line error instead of crashing with a TypeError stack dump.
- Fixed `relay list` pinning an abandoned empty session at "working" forever; an empty session with nothing in flight now reports "idle".
- Fixed saved-session resume when its resident worker is still recovering after a daemon restart.
- Made the daemon supervisor own an event-driven agent roster: workers push roster deltas on session events and `list` is served from the supervisor's ledger with zero worker round-trips. Rows are as fresh as the owning worker's last delta; a silent worker's rows are annotated (recovering, last-heard-from) rather than dropped, and the surfaces that display those annotations ship in the follow-up PR.
- Tracked admitted subagent runs in the supervisor roster from the moment they are queued (they appear in `list` once their session exists), and kept passivated or evicted agents listed as inactive rows instead of disappearing (client-owned workers stay private: their rows are dropped when the worker goes away).
- Tracked worker liveness in the supervisor roster: a dead worker's rows are flagged "recovering" the moment its socket closes, and rows of silent workers carry a last-heard-from time. These fields are supervisor-internal here; the roster surfaces that display them ship in the follow-up PR.
- Replaced the agents view's 1-second polling with a subscription to the daemon's agent roster: the supervisor pushes coalesced roster updates, scope transitions reuse one shared connection and store without refetching, and rows render the ledger's statuses and lifecycle labels (queued, recovering, failed, last-heard-from staleness). Removed the poll path: the agents view now requires the daemon's agent_roster capability and fails fast against a daemon lacking it (unreachable in practice, since launch replaces daemons on any schema mismatch); the chat subagents bar degrades to snapshot-driven counts.
- Loaded the saved-session catalog only when a search query needs deep message text, once per view, instead of on every navigation.
- Fixed the agents view hiding running subagents whose worker is starting or recovering; the worker state now shows as the row's status label.
- Made spawned subagent sessions visible from creation, before their first message lands.
- Renamed the subagent summary bar label from "agents" to "subagents" and unified the status formula behind both surfaces.
- Fixed a reconnect deadlock where a daemon socket close during recovery or post-update restore parked the reconnect loop's own attach, snapshot, and list requests behind a hello that the stuck loop could never produce.
- Added a direct session transport: the TUI now talks to its session's worker over a supervisor-issued single-use ticket, falls back to supervisor routing on any direct-path failure, and keeps the session streaming while a lost supervisor socket reconnects in the background.
- Workers bind their identity to a fresh per-process instance id, enforced only when the authenticating supervisor presents one, so a downgraded supervisor can still adopt live workers.
- Evict an empty, unnamed session's worker as soon as its last client disconnects, instead of parking it for the idle sweep; the on-disk draft session is preserved.
- Fixed concurrent `execute_bash_and_wait` commands sharing one bash abort controller: each `executeBash` invocation now gets its own controller, so a finishing command no longer clears a still-running command's abort state and `abortBash` cancels every in-flight command.
- Namespaced kernel host handler results so handler fields cannot overwrite host reply protocol metadata.
- Render Mermaid code blocks in assistant messages as inline Unicode diagrams, with a "Mermaid diagrams" setting (off/final/streaming, default streaming).
- Fixed graceful Python kernel disposal so timed-out final snapshots are cancelled before teardown.
- Fixed passive RLM child metadata recovery from legacy registries without a session directory.
- Made cross-worker agent lists current without broadcasting duplicate peer rosters.
- Fixed a race where a concurrent open of a session already being opened by another client bypassed the session ownership check instead of failing with session-already-active.
- Removed the delay before continuing sessions after compaction.
- Tell the model explicitly to run shell commands through `bash()` instead of `subprocess`/`os.system`.
- Fixed invalid kernel protocol frames hanging requests by rejecting the affected request and replacing the kernel from its latest state snapshot.
- Fixed remote agent messages being delivered twice when the daemon request timed out or the response was lost: the message is now sent exactly once per call, and post-send failures surface as errors instead of triggering a resend.
- Removed internal test-only configuration cache reset hooks.
- Removed the test-only daemon active-session lookup override.
- Removed delayed cancellation callbacks from empty interactive selectors.
- Stopped treating `NODE_ENV=test` as an implicit telemetry opt-out.
- Removed unused host-request capability helpers and the `kernelManagerRef` option from `IpythonToolOptions`.
- Added an async-by-default `bash()` callable to the kernel runtime: it returns a live handle immediately (pid/tail/poll/kill/await), bounds in-memory output, and enrolls children in the orphan-process journal so kernel teardown reaps them.
- Fixed bash() orphan-journal writes marking a child inactive even when the kill signal was not delivered; the record now stays active on delivery failure so the host reaper still owns the process (on Windows a shell that already exited counts as delivered, so clean exits still retire their record).
- Changed the kernel to run on a minimal CPython REPL runtime speaking JSON lines over stdio.
- Changed the kernel to a minimal Python REPL: `%%bash` cells, `%cd`, `%env`, and `!` escapes were replaced by `bash('cmd')` and `os.chdir(...)`/`os.environ[...]` (magic-style cells fail with a plain Python `SyntaxError`); startup is faster and memory use is lower.
- Removed the Jupyter/ipykernel kernel client; existing kernel venvs are rebuilt once (slimmer, no ipykernel) on next start.
- Wait for RLM session activity changes without zero-delay polling.
- Fixed reattached sessions omitting queued child agents or showing the wrong child activity.
- Made session path detection consistent across direct and daemon commands.
- Fixed kernel teardown so session cleanup and signal handling share one bounded graceful shutdown path.
- Fixed queued-message editing so duplicate prompts always target the selected queue entry.
- Fixed supervised session renames failing after the supervisor approved an available name.
- Simplified model resolution and feature hint shuffling internals.
- Fixed new-chat hints to use the session message count.
- Accept contributions from sirouk as a vouched external contributor.
- Added Relay's identity to the system prompt, so an agent asked who it is answers Relay. Which model is running is still reported truthfully, and `/model` still names it.
- Changed `/share` to print the gist URL. It used to advertise a session viewer on a domain Relay does not run; set `RELAY_SHARE_VIEWER_URL` to point at a viewer you do run.
- Changed `/changelog` to show Relay's releases only. The inherited history from before the fork is kept in the repository instead, so the command no longer renders another repository's issue links, contributor handles, and version numbers that outrank the running one.
- Fixed user-visible text that named the project Relay was forked from: the extensions migration warning, the refused model switch, the self-update location line, the tmux keys notice, the missing-ripgrep offline reason, and the `$schema` line in the bundled themes and the theme docs users copy.
- Removed `/update pi` as an undocumented alias for updating Relay itself.
- Removed `PRIME_API_KEY` from the documented environment variables. Nothing has read it since the provider was dropped.
- Fixed the temp file `bash` spills into when output is too long to show. Its path is printed to you and handed to the model, and it was named after the project Relay was forked from; it is now `relay-bash-<id>.log` under the system temp directory.
- Changed the documented command list to the one the editor actually offers, with a table of every older name and the command it now runs. Nothing was removed: `/fork`, `/login`, `/effort`, `/resume`, `/hotkeys` and the rest all still work.
- Fixed install instructions in the Termux and development guides that had stopped saying how to install anything, and bug-report instructions that sent Relay users to another project's tracker.
- The palette is Relay's own: green for work and for success, amber for anything
  waiting on you, an orange chevron for what you typed. Violet has left the
  terminal. Two new theme roles, `successDim` and `prompt`, are optional and fall
  back, so a theme you wrote before today still loads.
- The dark bar behind your messages is gone. A prompt is `› what you asked`, with
  the time you asked it set quietly at the right margin, and the prompt you type
  into is a hairline box rather than two rules.
- A status line in the dock says what this session is and how far into it you
  are: session, branch, how long this run has been going, how full the context
  is, and what it has cost. It gives up its own identity before it gives up the
  context meter, because at thirty columns that is the number that changes what
  you do next.
- Finished turns collapse to the line that says what they were —
  `▸ Added the limiter. · 6 calls · 2 files · 3m 10s` — so the history of a long
  run is something you can scan. `alt+u` opens them all. A turn that called no
  tools never folds: that one is the answer.
- A running command shows the last few lines it has printed. Output used to
  appear only when a cell was expanded, so a seven-minute command showed a
  spinner, an elapsed time and nothing else at the one moment you most want to
  know what is happening.
- The subagent tray names the agents instead of only counting them:
  `● codex  reviewing diff for auth regressions  2m 04s`.
- Fixed: a call that took longer than a minute reported "780.0s" instead of
  "13m 00s" — the unit a long run is actually read in, on the row it repeats
  most.
- Fixed: every shell command was painted in the colour that means "this passed",
  including commands that had not run yet. Colour on that row belongs to the
  status glyph; the command is content.
- Fixed: a queued call was a diamond in one renderer and a circle in the other,
  and the diamond was the shape the working pulse is made of.
- Fixed: the shell's prompt zones (OSC 133, which terminals use to jump between
  turns) were emitted end-before-start on every single-line prompt.
- Fixed: the bundled themes all failed the schema they name — it had never
  learned four roles added in the previous release — and that schema, which
  ships to you, still called itself by the upstream project's name.

## [0.6.78] - 2026-09-03

The conversation itself is redesigned. Relay's palette, its own diff colours,
one grammar for every tool, and one shape for every menu.

- Tool rows lead with their state and say how long they took: `✓ bash · 3.1s`.
  The words "queued", "running", "done" and "error" are gone — the glyph said it
  already. Rows that are still working pulse in violet, whatever tool is running.
- Bash used to report every command faster than a second as "0.0s". It can say
  milliseconds now, like the Python cells always could.
- Edits no longer paint a full-width box that flips green on success and red on
  failure. The diff behind Ctrl+J is the rich one, in Relay's own sage and rose
  rather than the greens and reds of another product.
- Your own `!` commands are no longer fenced between two coloured rules, and
  there is one spinner in the product instead of two.
- A Python traceback used to render in the quietest colour on the screen. It is
  in the error colour now, and stderr is no longer dimmer than stdout.
- The dark bar behind a message means you typed it, and now only means that:
  command output, compaction notices and unreadable records used to wear it too,
  which put Relay's words and Relay's failures in your mouth.
- Every menu — settings, models, themes, thinking level, skills, the session
  tree — is the same menu, with a title that says what you are choosing. Several
  had no title at all.
- Warnings and links stopped shouting; the accent is spent on what you have
  selected, not on headings and borders.
- Fixed: a single mistyped colour name in a theme file used to swap the whole
  palette for another theme with no explanation. It now says which theme failed
  and why.

## [0.6.77] - 2026-09-03

- Typing `/` now shows thirteen commands with names you already know — /new,
  /resume, /rewind, /compact, /usage, /login, /account, /logout, /model, /mcp,
  /settings, /help, /quit — in one flat list. /login connects a provider the way
  it does everywhere else; /account is your Relay sign-in. Older names run
  silently: typing /chats simply offers /resume, with no row telling you where
  to go. Nothing you could type before has stopped working.
- /help fits on one screen: three groups, the less-used commands by name, and a
  single line noting that older names still work. /help all keeps the full table.
- The start screen draws the Relay mark with two quiet lines beside it, and the
  "Try …" hint appears once instead of twice.
- Thinking traces rest as a single dim line; Ctrl+T expands them, as before.
- The provider list shows one row per provider. It no longer showed Anthropic
  twice with an orange "subscription configured" on the row you did not use.
- Fixed a startup crash and a "built-in skills directory not found" warning that
  appeared only in released layouts: a package.json inside dist made the agent
  look for its own files in dist/dist. Four resolvers shared the flaw; the walk
  that caused it is fixed at the source.

## [0.6.76] - 2026-09-03

- Typing `/` now answers with twelve rows in four groups instead of about fifty.
  Typing a space after one offers its verbs, so the short list carries the whole
  product without a menu to drill through. Nothing you could type was removed:
  every older name still runs, and now shows as a row when you search for it.
- `/help` lists every command, including the ones off the front page, and says
  what each older name runs today.
- Relay says what it is. Asked "who are you", the agent used to answer that it
  was another company's CLI, because that was the only sentence in the prompt
  that named a product. It still tells you truthfully which model is running.
- Removed three things inherited from the project Relay was forked from: two
  easter eggs, and one that needed no command at all — it fired when you selected
  a particular model and painted someone's photo into your terminal.
- The published packages named someone else as author and pointed at another
  repository. Both now name Relay. The licence keeps its original copyrights,
  which is where attribution belongs.
- The compiled binary was named after the upstream project. It is now named after
  the command you actually type.
- Fixed a startup crash that only appeared in the layout a release builds: with a
  package.json inside `dist`, the theme loader looked in `dist/dist` and the agent
  died with a stack trace before it could draw anything.
- The release now runs the test suite before publishing. It previously gated on
  lint and types alone while the test job raced it in another workflow, which is
  how a suite that had been failing since 0.6.72 shipped three times. Those tests
  are fixed and the gate now waits for them.
- The npm tarball no longer carries 30 compiled Python files stamped with a
  developer's home directory.

## [0.6.75] - 2026-09-03

- Fixed advice that named the wrong program. When a daemon from an older version
  could not be stopped, the error said to run `relay shutdown` — but this command
  has been `relay-worker` since 0.6.72, and `relay` is a different product on the
  same machine. Following the instruction ran relayevals, which answered `unknown
  command 'shutdown'`, and the agent stayed unstartable. Fourteen strings named
  the old command; all of them now derive it from the one place that declares it.
  `relay-worker shutdown --force` is what stops a stuck daemon.
- The installer splash draws a relay instead of a particle field. Six lanes carry
  packets across the frame and two of them thread the carabiner — a thing handed
  along and clipped in. What it replaces was generic telemetry inherited from the
  project this was forked from, and it looked it.

## [0.6.74] - 2026-09-03

- First run now opens on signing in with GitHub, before connecting a provider.
  The machine mints an Ed25519 keypair, signs a claim over the server origin and
  a single-use nonce, and polls until the browser approves it — the same shape as
  GitHub's own device flow, so nothing is typed into the terminal that a phisher
  could ask for. The step is optional and says so; nothing in the agent needs an
  account, and skipping it leaves everything working.
- A signed-in machine now shows which team and plan it belongs to, in the setup
  summary, in `/session`, and in a new `/relay` command. It is display only. No
  behaviour anywhere branches on the plan, the feature list or the entitlement:
  the agent runs identically on every plan, offline, and with no account at all.
  Relay's pricing promises that the CLI never phones home to check a licence, and
  a feature that quietly made that untrue would be worth less than the promise.
- `/relay login` and `/relay logout` exist because the first-run flow marks
  onboarding as shown before it opens the screen. A single "Skip for now" was
  permanent, and so was a revoked token — there was no second chance at either.
- Signing out clears the cached team as well as the account, and a machine can no
  longer show one person's team above another person's name after a re-login on
  a shared laptop.

## [0.6.73] - 2026-09-02

- The installer splash draws the Relay carabiner. It had still been showing the
  stylised M inherited from prime-agent — another product's logo, on the first
  screen anyone sees when they install. The art is generated from the brand asset
  by scripts/render-relay-mark.py rather than drawn by hand.


## [0.6.72] - 2026-09-02

- Renamed the command from `relay` to `relay-worker`. Relay is the harness that
  drives coding agents; this is a coding agent, so it is one of the things Relay
  drives and could not keep the same name — the word was naming both sides of the
  relationship. 0.6.71 remains published as `relay`.
- Everything else stays where it is on purpose. Configuration and credentials are
  still `~/.relay/agent`, and the 54 `RELAY_*` environment variables keep their
  names: a rename should move the thing it names, not silently break every shell
  profile and CI job that sets one. The env namespace is now declared in
  `piConfig.envPrefix` rather than derived from the command.
- The installer now requires Node 22.8, the version the agent itself requires. It
  previously accepted 20.6, so a machine between the two installed cleanly and
  then could not start.


## [0.6.71] - 2026-09-02

Relay's first release as an independent fork. The version line restarts at
0.6.71 to match the relayevals CLI it ships alongside. Every section below this
one — 0.8.1 and earlier — belongs to the upstream project this was forked from
and describes a different product; the numbers there are higher because that
line kept counting. Nothing was downgraded.

- Rebranded the harness to Relay: command, config directory (`~/.relay/agent`),
  environment prefix, theme, wordmark and OAuth pages.
- Removed every Prime Intellect endpoint. Telemetry, update checks and trace
  uploads now send nothing unless explicitly configured, and the release channel
  is stamped into the package at pack time rather than hardcoded in source.
- Fixed the kernel test suites, which had been silently skipping on CI while
  reporting success — the only coverage that boots a real kernel.
- Fixed the config-dir, theme, provider and cron fixtures that the rename left
  pointing at names and offsets that no longer existed.


- Fixed background (unattributed) kernel output missing from the expanded IPython cell view: it is now surfaced in the tool details and rendered under a "background output (unattributed)" label after stdout/stderr/result.
- Fixed a protocol interrupt during a REPL state restore leaving a mixed old/new namespace: names are now staged first and applied atomically with SIGINT parked across the apply, and an interrupt landing anywhere between a committed snapshot or restore and its request finishing is recovered instead of misreporting the completed operation as failed.
- Fixed the REPL snapshot writer leaving a new payload beside a truncated manifest on mid-write failures: payload and manifest now commit via unique same-directory temp files and atomic renames with guaranteed cleanup, and an interrupt during cleanup can no longer misreport a completed destructive snapshot as failed.
- Fixed the REPL runtime `list_names` request crashing the serve loop when the namespace held a non-string key; non-string keys are now skipped and every runtime request fails individually through the shared backstop instead of killing the loop.
- Addressed REPL host-swap review findings: reworded stale IPython-specific busy/restart messages for the default kernel and stopped `restart()` from resurrecting a concurrently killed REPL kernel.
- Fixed graceful REPL kernel `shutdown()` losing teardown ownership to its own child's exit handler, which made `restart()` misread the shutdown as superseded and never start the kernel again.
- Fixed REPL kernel `start()` waiting out the full 30s ready timeout when the kernel process fails to spawn; the spawn error now rejects startup immediately.
- Fixed a cell that rebound or ignored SIGINT (or a restored prior handler) permanently breaking protocol interrupts: the REPL runtime now re-asserts its SIGINT handler between cells.
- Fixed the Python REPL runtime surviving its owning process's death while a non-yielding cell runs: an owner-watchdog thread now hard-exits the runtime (killing live bash children first) when the owner process dies.
- Fixed an interrupt parked during a snapshot's prune window misreporting the completed destructive snapshot as failed; it is now consumed once the manifest is committed, and an interrupt landing just after a completed snapshot/restore request is consumed too instead of failing its done.
- Fixed a REPL runtime interrupt gap where an interrupt landing during a cell's trailing-expression repr or output drain was dropped; the request now stays interruptible until its done event is emitted, so a slow user __repr__ can be cancelled.
- Fixed two REPL runtime request-lifecycle bugs: a cell closing sys.stdout/sys.stderr no longer kills the serve loop (done still arrives and later cells run), and an untargeted interrupt parked for a request that fails to compile is consumed with that request instead of spuriously cancelling the next cell.
- Fixed the REPL runtime leaking a finished cell's id onto late background-thread output: the current cell is now cleared right after the post-cell drain, so `done` stays the last event with that id and between-cell output carries a null id.
- Fixed bash() cells failing under strict-POSIX shells (dash) when the status pipe landed on a multi-digit fd.
- Fixed rlm.run outside a live kernel hanging forever instead of failing fast, which stalled CI shard 3 until timeout.
- Fixed two bash() spawn races: status-channel fds no longer leak when pipe creation fails mid-setup, and a status-socket gate keeps the command from starting until its pid is journaled (a kernel kill in that window now stops the child instead of orphaning it past the reaper).
- Fixed a compile-phase crash (e.g. RecursionError from a pathologically deep attribute chain) killing the REPL runtime instead of failing the one cell: any per-request failure now becomes error+done and the serve loop keeps running; rebinding sys.stdout/sys.stderr to flush-less objects no longer kills it either.
- Fixed the REPL runtime hanging before done when a cell closes fd 1/2 and a later open() reclaims the number: drain sync tokens now go through a private dup of the capture pipe, with a pump-liveness backstop so a dead pump can no longer wedge the serve loop.
- Fixed the Windows orphan reaper killing only the journaled bash() shell pid; it now uses taskkill /T so descendants die with the tree, matching the in-kernel bash() kill paths, and resolves taskkill via an absolute System32 path (with NoDefaultCurrentDirectoryInExePath) so a planted CWD taskkill.exe cannot hijack cleanup.
- Fixed a snapshot request with identical `path` and `manifest_path` silently clobbering the just-written state payload; the runtime now rejects it as a failed request.
- Fixed a snapshot request with a negative `max_bytes`/`max_variable_bytes` and `prune_oversized` writing an empty payload and then deleting every user variable; size caps must now be non-negative integers.
- Fixed an interrupt landing mid-snapshot leaving prune deletions half-applied: once the snapshot manifest is committed, SIGINT is deferred until every oversized name is removed, so the namespace always matches the on-disk snapshot.
- Hardened bash(): cancelling `await bash(cmd)` now kills the command's process group (background handles are unaffected), Windows helper binaries resolve via absolute System32 paths, kill() retries taskkill for already-reaped Windows trees, and orphan-journal enrollment fails closed when configured.
- Fixed cross-cell output misattribution in the REPL runtime: stream events are attributed at write time via context, and raw fd or user-thread output is emitted with a null id instead of being credited to whichever cell is running.
- REPL kernel: output from user threads, other cells' leftovers, and raw fd writes is no longer merged into the running cell's stdout; it is surfaced separately as unattributed background output.
- Hardened bash() further: the host now injects an absolute default shell into the kernel (no PATH lookup; /bin/bash else /bin/sh on POSIX), macOS start-id lookup uses /bin/ps, and Windows worker-teardown orphan kills go through hardened taskkill /T.
- Hardened Windows bash execution: the kernel shell is resolved only from trusted absolute paths (never PATH), and bash children are contained by kill-on-close job objects so a crashed kernel cannot leak process trees (taskkill remains only as a fallback when job creation fails).
- Hardened Windows bash() containment: children are now created directly inside the kill-on-close job (PROC_THREAD_ATTRIBUTE_JOB_LIST at CreateProcessW time), so no window exists in which a kernel kill can leak a suspended, never-run process; handle inheritance is restricted to exactly the child's stdio handles (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), so concurrent spawns cannot leak each other's handles; the journal start-id query still runs only while the job-contained child is suspended, and bash() still raises instead of falling back to jobless taskkill when containment fails.
- Fixed a Windows bash() PID-reuse hazard: the child process handle is now retained through job cleanup and every taskkill-by-pid fallback (watch reap, kill(), cancel escalation, shutdown cleanup) and closed exactly once only after the handle is marked reaped, so a recycled pid can never be killed by the fallback.
