# Relay admin panel: the build plan

Written 17 September 2026 from the brief "Relay admin panel" (14 September). This file turns that brief into work against the code as it stands today. D-53 records the decisions it makes.

**Status (17 Sep, D-56, D-57):**
- **Shipped:** the brief's twelve pages and the engine controls under them. D-54 built login, onboarding and the first pages; D-56 added the rest:
  - the queue controls (move, budget, split, cancel, quarantine), the live-run control channel, and the ceilings with draft pull requests;
  - retention, learning snapshots, and the indicators that can be measured.
  - DASH-06 (19 Sep) added a thirteenth page, Usage, from DASHBOARD §4's Free set, and the Overview's status card and "Needs you" (D-56's amendment).
  - DASH-08 (19 Sep) added a fourteenth, Reports: every run report and task report, each with its "Needs you" as a checklist, and the note record a tick writes (section 3.6, D-44's amendment).
  - DASH-10 (19 Sep) added pause now beside the queue's drain: a run page's Pause and `relay queue pause --now` stop the live attempt at the end of its turn, and the next run resumes its session. Every other pause still drains, and the running attempt finishes. The run page gained Pause, Resume, Message and Stop (D-56's amendment).
  - DASH-11 (19 Sep) linked each attempt to its session and added an attempt's Session view: its session as a timeline in DASHBOARD §4's words, paged and windowed as a run's is, and followed while the attempt works (section 3.2, D-53's amendment).
  - DASH-12 (19 Sep) opened a check's files by digest where their line is (a text, JUnit results as their tests, anything else as a download), and added the subagent tree to the Session view, each subagent opening its own session there (section 3.2, D-53's amendment).
- **Hosted (D-57, D-58):** the same twelve pages at relayevals.com/control, fed by machines that turn on `relay remote`. They carry titles and numbers only, and take commands only when their person allows it. relayevals.com/admin is the founders' company view: every user, organization and machine, as numbers. D-57 and D-58 replace the two paragraphs below on where the hosted view lives.
- **Not yet:**
  - rewind to an earlier turn;
  - triggers beyond label import, notifications, and a shell deny-list;
  - the observe and merge autonomy levels;
  - GitHub-derived roles.

The brief stands for everything it does not contradict:
- the four roles and the page list;
- the indicators and their counter-indicators;
- the permissions table;
- the design rules;
- the refusals.

Section 2 lists where the code, or a decision already made, changes the brief. Section 3 lists what the engine must gain before the panel can show or do each thing.

Two rules from earlier work bind every page:

- **A surface may not claim more than its data can prove** (`relay_reliable/docs/internal/plan6-control-surface.html`). The same document says never to build any of these:
  - token graphs (D-64 made one exception, DASH-07: tokens by bucket as each attempt's record gives them, on Usage and a run's page, with unknowns named; never a live token counter);
  - agent thought streams;
  - huge log panels;
  - raw JSON as a UI;
  - a confidence number with no computation behind it;
  - any control that changes a run before the engine enforces it;
  - any screen implying the cloud has seen your code.
- **The last local dashboard was removed in 0.6.60** (`relay_reliable/docs/DASHBOARD-RELAY-AUDIT.md`). It "re-rendered what the terminal already showed and held the drive process open". This panel must earn its place with control and with numbers the terminal cannot give. It must never be the process a run depends on.

---

## 1. Where it lives and what it is

**The panel is local first.**
- `relay panel` starts a small HTTP server on `127.0.0.1` and prints a URL that carries a one-time token, as Jupyter does. The panel's pages sit under `/` on that server.
- `relay dashboard` is the same command (D-64). Either one, run while a panel is running, opens that panel with a link that works once, rather than starting a second server.
- It is its own process. Queue runs and the daemon never wait on it, and closing it changes nothing about a run.
- It reads what the engine already writes on this machine, and it acts only through engine commands that exist, and are tested, before the button does.

**Not `relayevals.com/admin`** (superseded by D-57, then D-58: a person's control room is at `/control`, and `/admin` is the founders' company view, still 404 for everyone else). That path is Relay's staff admin (`apps/web/app/admin`, allowlisted by GitHub id, 404 for everyone else), and it stays that way.

**The hosted view is a later phase (P9), and it goes in the team console** (`/teams/[slug]`, which already has Machines, Runs, Analytics, Members, Audit and Billing). It shows only what the server already holds:
- machines;
- spend, tokens and session time (`agent_sessions`);
- sandbox minutes (`sandbox_runs`);
- CI checks.

The server holds no task titles, prompts, file paths, branch names or run logs, and this plan keeps it that way. Run detail stays on the machine that ran it.

**No database at first.** The panel builds each view when a page asks for it, from the queue folders, the saved sessions folder, and the daemons for the sessions they hold. What it keeps between requests is each run log's parsed records and its run's summary (DASH-03, D-64):
- It reads every `events.jsonl` once at start, and after that from the byte where the last read stopped, parsing only the lines appended since. A last line without its newline yet waits for it.
- A log that shrank, has another inode or birth time, or was rewritten in place (same size with a new modification time, or its first bytes changed) is read again from the start.
- A run's summary is folded from the same new records, so listing every run costs a stat per log, not a read. A listing stats 16 logs at a time, and looks for runs pruned since only when a log the panel has read, listed or opened, is gone (DASH-04).
- The summary carries the run's turns and how many attempts each budget (turns, spend, time) stopped, from the same `attempt.progress` and `attempt.finished` records the report reads, and its tokens by bucket from each `attempt.finished` (DASH-07).

Nothing it holds is a second source of truth. A SQLite index comes only if that stops meeting DASHBOARD §11's targets, and it can be rebuilt from the logs, as the brief says. Since DASH-04, tests hold every target (`packages/coding-agent/test/panel-perf.test.ts`) on logs they generate: §14's fixture runs, 5,000 runs over ten repositories, and a day-long run of exactly 15,000 records. Measured on 19 Sep 2026 on a laptop (D-53's amendments):
- listing 5,001 runs: about 70 ms once read, against 300 ms, and about 300 ms for the first read, which the panel does at start (DASH-03 left these at about 100 ms and 580 ms);
- listing their 5,001 reports (DASH-08, held to the same 300 ms): about 60 ms once each report's heading was read, and about 160 ms for the first read;
- a 15,000-event run page's first data: about 20 ms for a log not read yet, 3 ms for one already read, over loopback: the newest 200 events, then the run's summary (DASH-05; the whole log, 2.4 MB, took about 30 ms and 10 ms before);
- a record reaches an open page in under two seconds, which a test holds to;
- that run's page, first paint: about 120 ms with the panel's own script run in Node over a stand-in document (there is no headless browser in the repository; DASH-04 measured about 150 ms there and 175 ms in Chrome when the page took the whole log). Drawing all 15,000 lines took about 3.6 s, so the timeline is paged and windowed (below).

**The frontend is small and has no framework.**
- Static HTML plus TypeScript modules, bundled by the harness's existing esbuild step (`packages/coding-agent/scripts/bundle.mjs`).
- One stylesheet in Relay's design tokens, with light and dark themes and verdict colours only inside terminal blocks.
- Keyboard first: j/k, /, Enter; every control is a native button, link, field or menu, and a test drives the run page by keyboard. Text meets WCAG AA contrast in both themes, which a test computes from the stylesheet (DASH-05).
- The run timeline is paged and windowed (DASH-05). The page asks `…/events` for the newest 200 events and for 200 more as the reader scrolls up, and draws only the lines in view and 25 either side, with spacers for the rest. Each attempt's consecutive turn updates fold into one line, across pages. The type chips, the task, the search and Go to turn ask the server, which pages by the same rule the page applies to what the run's own stream pushes, so they look through the whole run.
- No React: the panel is optional and must stay small, and the last dashboard was vanilla too.

## 2. Where this plan changes the brief

| Brief says | Code or decision today | Plan |
|---|---|---|
| "No routing. A run uses the model its manifest names" | D-46: the queue routes each task once to the strong or fast tier; D-47 plans; D-48 and D-49 consult and review with the Decider | **Models** shows tiers, the suitability table, each task's route and the Decider's share. It changes tiers for future runs only, never for a task already routed. |
| A web panel "served by the daemon" | The daemon speaks newline-delimited JSON over a Unix socket (`relay.daemon` v7) with no HTTP. A queue run is a separate process the daemon does not see. | A separate `relay panel` process. It talks to the daemon with the existing client (`modes/daemon/daemon-client.ts`) and reads queue folders directly. `relay dashboard` is the same command, and it reuses a running panel (D-64). |
| Login with GitHub, "same App as the CLI"; roles from GitHub org and repo permissions | There is no GitHub App. The CLI signs in with an OAuth device flow and the website with GitHub OAuth (`read:user user:email`). Nothing reads org or repo permissions. | **Local:** no login. The operator is the machine's user, and the URL token keeps other local users and browsers out. **Hosted (P9):** the existing team roles (owner, admin, member). GitHub-derived roles need `read:org` and are a later decision. |
| `budgets.json`, run manifests | Not written. Budgets live on the task (`budgets.turns`, `budgets.usd`), in run options (`--until`, `--spend-cap`) and in `run.started`. | Budget bars read those. A run header shows what `run.started` recorded. |
| "judged-complete runs" | No judge in the engine. A task is `verified` when its gates pass in a clean checkout or sandbox, and the Decider then reviews it. | Indicators count `verified` tasks. An external judge exists only in Experiments (the bench verifier) and is labelled so. |
| Pause: "every run checkpoints and enters PAUSED" | A paused queue (P0), which drains: the running attempt finishes. Since DASH-10, pause now also sends `pause` on the control channel: each running attempt stops at the end of its turn, after that turn's checkpoint, and the next run resumes the same session (D-40). | Drain on the queue page, Fleet and Pause all; Pause (pause now) on the run page; Resume on both. A run does not wait in a paused state: it stops, and a new run picks the attempts up. |
| "Rewind to here" from a checkpoint | A checkpoint holds turns, spend, elapsed time and a digest of the worktree, not a git ref. | P6 records a git ref per checkpoint (section 3.4). Until then, Runs shows checkpoints read-only. |
| Revoke key: "revoked immediately" | Keys and logins live in `auth.json`. Relay cannot revoke a key at the provider. | The brake is **Sign out provider on this machine**: it removes the login and pauses runs that need it. The page links to the provider's console for real revocation. |
| Merge on green | The queue never merges; its PR body says so. | A separate step after P8. It is off at every ceiling, needs an owner, a named repo and a scope policy, and shows the revert rate beside the toggle. |
| Triggers: run on label, failing CI, schedule, PR comment | `relay queue add --from-label` imports by label. `relay schedule` is cron for agent prompts, not for the queue. | Repos shows the triggers that exist. New triggers are a later step with their own decision. |
| Dark and light | The website console is light only. | The local panel has both, from the same tokens. |
| Spend shown against the customer's price sheet, never metered by Relay | True for model spend. Sandbox minutes are Relay's, metered against quotas (60 per task, 600 per day). | Model spend in dollars from the dated price sheet. Sandbox minutes as quota used, never as money. |

## 3. What the engine must gain first

The plan6 rule says no control before the engine enforces it. Each item here is engine work with tests, merged before the page that uses it.

### 3.1 Queue control (P0)

These are new `relay queue` subcommands, each a locked transition in `QueueStore.mutate`:

| Command | Effect | Notes |
|---|---|---|
| `pause` / `resume` | `queue.json` gains `paused {at, reason}`. The work loop checks it before claiming a task and stops with a new `stopReason` of `paused`: a drain. `pause --now` (`pauseQueueNow`, DASH-10) also sends `pause` on the control channel to each attempt a live run is working, and a resume sends `resume` to one that has not reached its turn's end yet. | Drained, running attempts finish. Paused now, a running attempt stops at the end of its current turn, keeps its session and goes back to the queue unspent; the next run resumes it (below). |
| `stop` | Sends SIGTERM to the pid in `supervisor.pid`, as `kill <pid>` does today. | Attempts go back to the queue (D-40). |
| `cancel <id>` | Queued: status becomes `removed`, keeping the branch. Running: the task is marked for cancel, and the attempt stops at the next turn boundary. | The checkpoint and branch are kept, as the brief asks. |
| `retry <id> [--turns n] [--usd x]` | A parked task goes back to `queued` with its attempts reset and its budgets raised. | "Resume with the fix applied." |
| `split <id> "<part>"…` | A parked task becomes its parts, each depending on the one before (D-47's single-dependency chain). | "Narrower scope." |
| `move <id> --before <id>` / `priority <id> <level>` | Reorders the backlog. | The scheduler still decides what runs. |

**A control channel for a live run.** A queue run already touches `supervisor.pid` every 30 seconds.
- It reads `<queueDir>/control.jsonl` when an attempt's session starts and, synchronously, as each turn ends, so a command sent during a turn is settled before the next one starts.
- Each line is one of:
  - `{id, at, action: "message", taskId, text}`, which reaches the session as a steer;
  - `{id, at, action: "budget", taskId, turns?, usd?}`;
  - `{id, at, action: "cancel", taskId, note?}`: the attempt stops at the end of its turn and the task leaves the queue;
  - `{id, at, action: "pause", taskId, reason?}`, sent by a pause now only (a drain sends nothing): the attempt stops at the end of its turn, as a turn budget or a stuck signal stops it, never inside a turn. That turn's checkpoint is written before the session closes, and the task goes back to the queue with its session, so the next run resumes it (D-40, DASH-10);
  - `{id, at, action: "resume", taskId}`: calls off a pause the attempt has not reached yet.
  - Stop is not a line: it is a signal to the run's process.
- The run appends `control.applied {commandId, action}` to its `events.jsonl`, so the panel shows when a command took effect, not just when it was sent. A pause is logged when the session stops for it, with the turn.

**"Stop everything"** stops every live queue run (all `supervisor.pid` files under `~/.relay/agent/supervisor`) and every daemon (`relay shutdown`). Today `relay shutdown` does not reach queue runs. New command: `relay stop --all`.

### 3.2 Runs (P1)

- **Tokens by bucket** (built, DASH-07; D-54's amendment). `attempt.progress` carries `tokens {input, output, cacheRead, cacheWrite}`, the attempt's running totals counting those before a resume, and `attempt.finished` and the attempt record carry this run of the attempt's tokens, the same span as its `costUsd`. The turn checkpoint keeps them too. A record without `tokens` that used a model is counted as unknown, never as zero. Spend is still summed from `costUsd`, never from tokens times a rate. The Decider's calls and the fleet snapshot carry none.
- **Handoff chain.** A fresh session after a stuck handoff overwrites `task.sessionFile`, so earlier sessions are lost from the record. `AttemptRecord` gains `sessions: string[]`, and `attempt.handoff` gains `from` and `to`.
- **Attempt to session** (built, DASH-11; D-53's amendment). An attempt's session is not known when `attempt.started` is written for a first attempt: the runner makes it later. So:
  - `attempt.started` gains `sessionFile` when the attempt goes on with the task's session (a retry, or an attempt a stopped run cut short);
  - a new record, `attempt.session {sessionFile}`, names each session file the runner starts for the attempt: its first, and a fresh one after a stuck session. It goes in the run's log only, not the session, and the report leaves it out.
  - Both are optional, so an older log still reads everywhere. For a log without them, the panel opens the task's latest session (`task.sessionFile`) and says so.
  - The paths stay on the machine: the fleet snapshot, the report and relayevals.com never carry them (D-57), and the panel's page gets only each file's name.
  This also answers the handoff chain above for the panel: an attempt's `attempt.session` records list every session it started, in order. `AttemptRecord.sessions` and `attempt.handoff {from, to}` are not built.
- **Artifacts by digest** (built, DASH-12; D-53's amendment). The files a check kept (`check.tests`, `check.artifact`, D-45 and D-51) open by their SHA-256 from the run's folder, and only one the run's log names, at the supervisor's own path, a plain file inside that folder whose bytes still match. Text goes to the page as text and anything else only as a download. The session format keeps no tool output by digest: a shell's long output goes to a temporary file outside the session's folders, and Show more reads a session's own records, so there is nothing of a session's to serve by digest.
- **Subagent tree** (built, DASH-12). Read from the folders the harness keeps a session's subagents in (`session-artifacts/<session>/sub-…/`, and a child's children under its folder), which is where the terminal's context tree reads them too. A parent's session names a child's folder only in a failure, cancel or no-reply notice, so the folders are the list, and those notices are shown beside the child they name. Each child's session file is held to its parent's folder as DASH-11 holds an attempt's to the queue's sessions folder.

### 3.3 Budgets and ceilings (P3)

- **Three layers:**
  - the machine's `~/.relay/agent/policies.json` (the org layer, until P9);
  - the repo's `.relay/agent/settings.json`;
  - the task's budgets.

  `queue add`, `queue plan` and `queue run` refuse a value above the layer over it, and say which layer set the limit.
- **Spend per day and per month** come from a local ledger: `run.finished` and `attempt.finished` across all queues, by UTC day. A run checks the ledger before each task and stops with `stopReason` `ceiling`.
- **Autonomy levels on a task:**

  | Level | Worker's tools | What happens to the work |
  |---|---|---|
  | `observe` | read-only | no commit, a plan in the report |
  | `propose` | full | a draft PR |
  | `deliver` | full | a ready PR (today's behaviour) |
  | `merge` | full | reserved; refused until its step ships |

  The publisher gains `draft`.
- **Scope policy.** The blueprint's `scope.allow` and `scope.deny` exist. New keys:
  - `dependencies: allow | deny`, checked against lockfile changes;
  - `migrations: allow | deny`, checked against the blueprint's named migration paths.

  Force-push is never allowed.
- **Shell deny-list.** Nothing stops a destructive shell command today. Queue sessions gain a deny-list, checked by the bash tool before a command runs: force-push, `git reset --hard` outside the task's worktree, `rm -rf` outside it, and the blueprint's own additions. A refused command is logged as `policy.block`.

### 3.4 Learning (P6)

- **Provenance.** Refine writes to `harness_state.json` and `refinements.jsonl` with no run, task or turn. `RefinementResult` gains `{sessionId, turn, taskId?, runId?}`, and the queue logs `learning.write {id, kinds, expected}`.
- **Observed outcome.** The next attempt, or run, that loads a refined entry records `learning.used {id}`. The outcome is joined from that attempt's result, and each entry is labelled "expected" until one exists.
- **Snapshot and freeze.** `relay refine snapshot` copies the harness state to `harness/snapshots/<id>/`. `relay refine freeze <id>` makes runs read that snapshot and makes refine write nothing. `autoRefine.enabled=false` already pauses writing, and rollback already exists.
- **Checkpoint refs for rewind.** At each turn checkpoint in a queue attempt, write `refs/relay/checkpoints/<task>/<turn>`: a commit of the worktree, including uncommitted changes, made with a temporary index. "Rewind to here" starts a new task from that ref on a new branch. The original is never rewritten.

### 3.5 Indicators (P5, P6)

These definitions are as the brief wrote them, applied to this engine.

- **Cost per resolved task.** Spend at the dated price sheet over `verified` tasks in the window, per model family, where spend is the attempts' `costUsd` plus the task's share of Decider spend. It is computable today.
- **Unattended share and revert rate.**
  - The panel reads merged PRs and reverts through the GitHub API, with the token the publisher already uses (`GH_TOKEN`, `GITHUB_TOKEN` or `gh`).
  - A PR counts as Relay's when its head branch is a task's `relay/<slug>` and every commit before merge is the task's.
  - The window is 30 days. A PR counts as reverted when it is reverted within 14 days.
  - It is computable once the panel has that read.
- **Task horizon at 50 and 80 percent** (TEAM-14). A versioned size function turns each verified or parked task's turns, files and lines into estimated human minutes. Success is fitted against ln(minutes) by logistic regression, and each horizon comes with a 95% bootstrap band and the tasks behind it.
  - Version 1 is calibrated on 31 tasks Relay verified, whose features are measured and whose human times are estimates, not measurements. The tile says so.
  - Below 30 sized tasks with 5 verified and 5 parked, or when success is not clearly seen to fall with size, the tile says **not yet measurable** and why. The parked-task rate stays beneath it.
  - The method, its limits and the simulation behind the minimum are in `packages/coding-agent/docs/task-horizon.md`.
- **Continual learning** (TEAM-15). The arms are off, on and frozen. Turned on by `relay policy --learning-ablation on` (`learningAblation` in the organisation's policy), each task is assigned to an arm from its task id — so the same task always lands in the same arm and no task is counted twice — and the arm is written onto the task and into `route.assigned`.
  - `on` reads and writes the learning store, `frozen` reads it and writes nothing back, `off` does neither. /refine still runs in `frozen`, so the arms cost about the same.
  - "On beats off" means non-overlapping 95 percent Wilson intervals on the resolved rate, at the same or lower cost. The interval is `wilson` in `packages/coding-agent/src/panel/experiments.ts`, the same function the Experiments page uses, rather than a second copy of the bench's.
  - Below 20 finished tasks in an arm the tile says **not enough data yet** and how many more each arm needs; with the ablation off it says **not yet measurable**. The method and its limits are in `packages/coding-agent/docs/learning-ablation.md`.

### 3.6 Notes on a report (DASH-08)

A person's tick on a report's "Needs you" is an engine record (`packages/supervisor/src/notes.ts`), written beside the run: `runs/<id>/notes.jsonl`, one JSON line per note.

| Field | Meaning |
|---|---|
| `at` | when the note was written, as an ISO time |
| `item` | the item's key: 16 hex digits of the SHA-256 of its words, less a closing full stop, with `-2`, `-3` for the same words again in one report (`needsItemKeys`) |
| `done` | whether the item is done as of this note |
| `text` | optional, what the person wrote with it, at most 2,000 characters |

- **Append only.** Unticking is a new note with `done: false`; the latest note on an item says whether it is done, and the file keeps every change. It is created `0600`.
- **One key per item, wherever it shows.** The key is the same for an item as `needsYou` gathers it (the Overview) and as the written report says it (the Report page, which reads the section back with `splitNeedsYou`), so a tick on either shows on both. A task's report takes its notes to the run its header names, and only when that run worked the task.
- **Local only (D-57).** No run, report or command reads the notes, `relay remote` never sends them, and retention deletes them with their run. The panel's audit log records `report.needs-you` with the key and `done`, never the words.
- **Refused:** a key the report does not list (or, for the Overview's run, that the Overview did not show: it gathers items as the repository is now, so one can be worded apart from the written report's), a run that is not on the machine, and text past 2,000 characters.

## 4. Pages, as built

Each page lists what P1 can show from today's data, and what later phases add.

**Overview**
- **P1:** a live strip of running tasks per repo (task, turn, minutes, spend, last event), parked tasks with their reasons, spend for today, this week and this month by repo and by model, and the latest run report.
- **P5:** the four indicator tiles, each with its counter-indicator and a link to the runs behind it.

**Queue**
- **P1:** backlog, running, parked, and done in the last 7 days, from every queue folder. A task card shows:
  - title, source, repo and priority;
  - budgets and attempts;
  - route (tier, model, row);
  - branch and PR;
  - the last failure.

  Parked cards show the reason from `parkedReason` and the attempt's outcome (`gate_failed`, `scope_failed`, `no_changes`, `blocked`, `stuck`, `error`), with the failing command and its output.
- **P2:** add, from text, an issue, a label or a plan. Also reorder, priority, retry, split, cancel, pause queue, and "run until", which starts `relay queue run --unattended --until`.

**Runs**
- **P1:** one row per queue run (from `runs/<id>`) and per daemon session (from the daemon's `list`). Run detail shows:
  - the header from `run.started`, with budget bars;
  - a timeline of the typed events, where tool calls show name and outcome and expand to their output, loaded on demand;
  - checks, with JUnit tests and browser artifacts by digest;
  - consults, with question and direction;
  - the Decider's reviews;
  - the diff per commit, from git;
  - the task report and the run report, rendered.

  No model thinking is shown, and no raw JSON.
- **DASH-09:** a view with one row per task session (each attempt, from its own records in the run's log, grouped under its run); the person's saved interactive sessions, opened read-only from their files a page at a time; and the run page's Changes tab, with each task branch's commits and one commit's diff at a time.
- **DASH-11:** an attempt's Session view, from its lines on the run page, the Tasks tab and the task sessions view. It reads the session file the run's log names for the attempt, only inside the queue's `sessions` folder or relay's sessions folder, through DASH-09's reader, and pages it with the run timeline's own paging, store and windowed view: context built, model calls with tokens and cost, actions, observations, commits, checks, compactions, checkpoints and subagents. Long outputs show their size and read the rest on demand.
- **P2:** pause, stop, message and raise budget, through the control channel.
- **P6:** rewind.

**Repos**
- **P1:**
  - blueprint status, from `.relay/blueprint.yaml` and the last run's gates;
  - worktrees, with prune;
  - open Relay PRs;
  - spend this month.
- **P4:**
  - the blueprint editor, which keeps comments (the browser profile's YAML edit already does);
  - "Verify now", which runs the blueprint's commands in a clean worktree, as `relay queue run` does on first use;
  - secret names;
  - scope policy;
  - version history, from git log of the blueprint.
- **Later:** triggers.

**Fleet**
- **P7:**
  - daemons, found as `relay status` finds them (`daemon-ps.ts`), with version, uptime and sessions;
  - queue runs, from `supervisor.pid` and heartbeat age;
  - provider waits, from `provider_limit` stops, with the reset time when the provider gave one. A queue run's retries stay inside its sessions today, so P7 also logs `provider.wait {provider, kind, retryAt?}` to `events.jsonl`.
- **Actions:** drain (pause that queue; the running attempt finishes), restart daemon (`restart`), stop.

**Models**
- **P7:**
  - providers and how each is signed in (source and type only, never a value);
  - tiers, the suitability table and `deciderShare`;
  - the dated price sheet from the model registry;
  - a per-model scoreboard from verified tasks: resolved rate, cost per resolved task, median turns;
  - the tier price-order warning (D-52).

**Reports** (DASH-08)
- Every run report (the queue's `reports/`) and every finished task's report, read with `git show refs/heads/<task branch>:<recorded path>` from the queue's repository, and only from a branch the queue made for that task (`taskBranchName`) at a path in `.relay/reports/`. A task whose branch is gone is not listed.
- Newest first, with title, run or task, when written, and how its tasks ended (from the run's `task.verified`, `task.parked` and `task.cancelled` records, each task counted once as the report decides it, or the task's status); filtered by repository, kind and date.
- One report is rendered as the run page renders a report, in two parts around "Needs you", whose items are a checklist that writes the note record (section 3.6). The Overview's "Needs you" has the same checkboxes, and its count leaves out what is done.

**Budgets and policies**
- **P3:** the three layers side by side, autonomy levels, and scope policy. Every change is an audit event.

**Learning**
- **P6:** entries with provenance, with pin, edit and delete; snapshot, freeze and roll back; the arms, with their intervals.

**Experiments**
- **P8:** reads bench `results.jsonl` (`relay.bench.reliability/1`) from a folder set in Settings. It shows arms, cells, reps, Wilson intervals, cost per resolved task and the manifest behind each number. "Re-run 5 random tasks" calls the bench runner. The bench lives in `relay_reliable`, so this page reads its artifacts and does not import its code.

**Brakes**
- **P2:** pause all (every queue's `pause`, a drain: running attempts finish), and stop all (`relay stop --all`).
- **P3:** quarantine a repo (pause its queue and refuse `queue run` there until lifted).
- **P7:** sign out a provider.
- Every brake asks twice and writes an audit event. The standing safety view is listed under **Audit**.

**Audit**
- **P2:** `~/.relay/agent/audit.jsonl`, one line per panel or CLI control action with actor (the OS user), before, after and time, chained by SHA-256 as the website's audit log is.
- The standing safety view, readable by an owner once a week, shows:
  - what runs at the highest autonomy level, where, and who enabled it;
  - recent reverts of Relay PRs;
  - recent policy blocks;
  - stuck and parked tasks in the last 24 hours.

**Settings**
- **P7:** retention for run folders, artifacts and sessions (default 12 months), with the job that enforces it; the morning report's destination; alerts; the bench folder.

## 5. API

These routes are local and bound to 127.0.0.1. Every request carries the session token. The CLI does the same things through the same engine functions.

```
GET  /api/queues                           every queue folder with counts and run state
GET  /api/queues/{repo}/tasks
POST /api/queues/{repo}/tasks              add (text | issue | label | plan)        P2
PATCH /api/queues/{repo}/tasks/{id}        priority, move, budgets                  P2
POST /api/queues/{repo}/tasks/{id}/retry | split | cancel                           P2
POST /api/queues/{repo}/pause | resume | run | stop                                 P2
GET  /api/runs?repo=&state=&model=&window=&from=&to=&bound=   filtered as the Runs page filters (DASH-06)
GET  /api/runs?view=sessions&…             adds a row per task session, from the attempt records (DASH-09)
GET  /api/usage?from=&to=&group=day|repo|model     spend between two UTC days, from the reports' events (DASH-06), and tokens by bucket (DASH-07)
GET  /api/prices                           the price sheet's date, and this machine's models.json (DASH-06)
GET  /api/reports?repo=&kind=&since=&window=      every run and task report, newest first (DASH-08)
GET  /api/reports/{run|task}/{repo}/{id}   one report, rendered, with its Needs you items and their notes (DASH-08)
POST /api/reports/{run|task}/{repo}/{id}/needs-you/{key}/done   {done?, text?}: a note beside the run (DASH-08)
GET  /api/runs/{repo}/{runId}              run.started, tasks, costs, report
GET  /api/queues/{repo}/runs/{runId}/events?before=&after=&type=&task=&q=&limit=&turn=   pages of 200 (DASH-05)
GET  /api/queues/{repo}/runs/{runId}/tasks what each task used in the run (DASH-05)
GET  /api/sessions?offset=&limit=          saved interactive sessions, newest first, with what the daemons hold (DASH-09)
GET  /api/sessions/{id}?after=byte         one page of a session, read-only, from its file (DASH-09)
GET  /api/queues/{repo}/runs/{runId}/commits            each task branch of the run and its commits (DASH-09)
GET  /api/queues/{repo}/runs/{runId}/diff?commit=sha    one commit on the run's task branches, cut at 256 KB (DASH-09)
GET  /api/queues/{repo}/runs/{runId}/sessions/{task}/{attempt}                  the attempt's session files, by name (DASH-11)
GET  /api/queues/{repo}/runs/{runId}/sessions/{task}/{attempt}/events?file=&before=&after=&type=&q=&limit=&turn=   pages of 200 lines (DASH-11)
GET  /api/queues/{repo}/runs/{runId}/sessions/{task}/{attempt}/record?file=&at=&part=   the rest of one line, up to 256 KB (DASH-11)
GET  /api/queues/{repo}/runs/{runId}/sessions/{task}/{attempt}/tree?file=      the session's subagent tree (DASH-12)
     …/events and …/record take agent=sub-…/sub-… for one subagent's own session (DASH-12)
GET  /api/queues/{repo}/runs/{runId}/artifacts/{digest}[?download=1]   a check's file: text/plain cut at 256 KB, or a download (DASH-12)
GET  /api/queues/{repo}/runs/{runId}/artifacts/{digest}/view           what the page's viewer shows of it (DASH-12)
POST /api/queues/{repo}/runs/{runId}/pause | resume | message | stop              the run header's controls (DASH-10)
GET  /api/repos, /api/repos/{repo}/blueprint
PUT  /api/repos/{repo}/blueprint; POST /api/repos/{repo}/verify                     P4
GET  /api/policies; PUT /api/policies                                               P3
GET  /api/indicators?window=30d                                                     P5
GET  /api/learning; POST /api/learning/snapshot | freeze | rollback                 P6
GET  /api/fleet, /api/models                                                        P7
GET  /api/experiments                                                               P8
POST /api/brakes/pause-all | stop-all | quarantine | sign-out                       P2, P3, P7
GET  /api/audit                                                                     P2
GET  /api/stream                           server-sent events: `change` when a queue or run log changed
GET  /api/queues/{repo}/stream             server-sent events: the queue's view and its commands when they change (DASH-03)
GET  /api/queues/{repo}/runs/{runId}/stream?from=n   server-sent events: the run's records appended after n (DASH-03)
```

## 6. Build order

Each phase ships on its own, with tests.

- **P0: engine control.** Section 3.1: pause and resume, stop, cancel, retry, split, move and priority, the control channel, `relay stop --all`, and the audit log.
  - **Done when:** a test run is paused, messaged, given more budget and stopped through `control.jsonl`, and `control.applied` lands in its log.
- **P1: `relay panel`, read only.** The server, token, SSE tail, daemon bridge and the Overview live strip, plus Queue, Runs and Repos as listed in section 4. Also the handoff and session fields (section 3.2).
  - **Done when:** it opens on this machine's queues, follows a live run turn by turn, and closing the panel changes nothing about the run.
  - This phase alone is worth shipping.
- **P2: actions.** Queue actions, run controls, pause all and stop all, and the audit view.
- **P3: ceilings.** Policies, the spend ledger, autonomy levels (draft PRs), scope keys, and quarantine.
- **P4: repos.** The blueprint editor and verify, secret names, and history.
- **P5: indicators.** Cost per resolved task first, then unattended share and revert rate, then parked rate. Task horizon once calibrated (TEAM-14): with size function v1, whose calibration times are estimated, not measured.
- **P6: learning.** Provenance, snapshot and freeze, the arms, checkpoint refs and rewind.
- **P7:** Models, Fleet, sign-out, Settings and retention.
- **P8:** Experiments.
- **P9: hosted.** Team console rollups from `agent_sessions` and `sandbox_runs`. Run detail stays local unless a separate, opt-in decision says otherwise.
- **Merge on green** is its own step after P8.

## 7. How each phase is checked

- Engine controls are tested at the store and supervisor level, as the queue already is (`packages/supervisor/test`), and end to end with faux providers (`queue-task-runner.test.ts`).
- Panel routes are tested against a temporary queue folder written by a real faux run. Each read route has a test showing that a missing field renders as a dash, never a zero.
- A render test pins the plan6 rules:
  - no inline JSON dump;
  - no assistant thinking text in the timeline;
  - verdict colours only inside terminal blocks.
- Before a phase ships, the panel runs against a real queue run on this machine, as D-52's arms did, and the timeline, spend and parked reasons are checked against the run report.
- The panel process is killed during a run to show the run does not notice.

## 8. What stays refused

The brief's section 9 stands. The panel will not:
- show a Relay token bill;
- route on its own (routing stays the engine's recorded decision);
- enable merge on green without an owner, a repo and a scope policy;
- delete logs outside retention;
- show an indicator without its counter-indicator;
- say the loop is improving before the arms separate.

The plan6 exclusions add these:
- no agent thought streams;
- no raw JSON as a UI;
- no control before the engine enforces it;
- no screen that implies the cloud has seen the code.
