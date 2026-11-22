# Working a backlog with `relay queue`

`relay queue` turns a backlog of coding tasks into verified branches and, on GitHub, pull requests. It works on the repository you run it in, and it keeps going without you.

The queue is free for one repository at a time, worked in an open terminal, on one model, with its checks on this machine. Working several repositories, running after the terminal closes, choosing a model for each task and checking in Relay's sandboxes are part of Pro — see [Plans](plans.md), or run `relay plan`.

## Connect a repository: `relay init`

A queue works on the repository you run it in, so most of the time there is nothing to connect. `relay init` is for the rest: a machine with no clone yet, or a headless one.

```bash
relay init
relay init --repo acme/api
relay init --repo https://github.com/acme/api --blueprint --yes
```

**Inside a repository, at a terminal, with no flags,** `relay init` is one screen, "Set this up once": the agents (claude and codex, installed and signed in as you), the proof commands the repository's own files declare, the rules (Allowed, Never), the budget in plan % (25% of a 5-hour window a task, 20% of each week kept for you), how Relay tells you (the terminal bell and the desktop) and how the screen looks. Under it, one choice:
- **1. Looks right, save to .relay/config** (Enter) writes `.relay/config.toml`, the file first run writes and a team commits to share (one already there is kept as it is), and opens the repository's queue. Where the repository has an `AGENTS.md` and no `CLAUDE.md`, it also writes a `CLAUDE.md` that imports `AGENTS.md` (`@AGENTS.md`), so both agents read one file; the screen's Rules row says "CLAUDE.md kept in sync" only then. A `CLAUDE.md` of your own is never touched.
- **2. Change something** saves the same way, then opens the file in `$VISUAL` or `$EDITOR`.
- **Esc** saves nothing.

Elsewhere (outside a repository, or with `--repo`), it asks which repository, one question at a time, with Enter for the default:
1. **Use this directory**, when it is a git repository (the default), or **Clone from a URL**. Outside a repository it asks only for the address. Enter alone stops.
2. **Set it up now?** Enter runs the same setup as a queue's first run: it works out how to install, test, lint and build the repository, tries each command once and writes `.relay/blueprint.yaml` ([The blueprint](#the-blueprint)). When it wrote the file, it offers once to commit it.

Connecting opens the repository's queue, so it shows in `relay panel` with the others.

**Cloning.** `--repo` takes `owner/name`, `https://github.com/owner/name` (with or without `.git`) or `git@github.com:owner/name.git`. The clone goes to `~/.relay/agent/repos/<owner>/<name>`, in lower case:
- **The latest commit first.** Work can start at once; the rest of the history is fetched in the background (`git fetch --unshallow`), and nothing waits for it. Its output is in the clone's `.git/relay-history-fetch.log`.
- **Public repositories on github.com only, for now.** The clone asks for no password and uses no stored credentials. A private repository fails at once, saying so: clone it yourself and run `relay init` inside it.
- **Anything else is refused before git runs:** another host, a `file://` address or a folder on this machine, a user name or token in the address, a port or query, and anything starting with `-`. Whatever is typed is read down to an owner and a name, and the clone is always of `https://github.com/<owner>/<name>.git`. A refusal never repeats what was typed.
- **A clone already there is used as it is,** and its history fetched if it is still shallow. A folder there that is not a finished clone of that repository, or a symbolic link, is refused and left alone. A clone that fails or is stopped leaves nothing behind.

**Headless machines.** `--yes` asks nothing: it does what the flags say. Without `--repo` it uses the repository this directory is in; without `--blueprint` it connects and sets nothing up. It never commits the blueprint; `relay blueprint commit` does. `relay init --repo acme/api --blueprint --yes` exits 1 when no test, lint or build command passes, since no task could then be verified.

`relay queue run` started outside any repository asks the same way at a terminal, clones, and works the clone's queue. With nobody to answer, it is refused with how to clone one. The panel's [Add a repository](panel.md#get-started) clones the same way.

## Add tasks

```bash
relay queue add "Fix the session expiry off-by-one"
relay queue add '#42'                    # a GitHub issue
relay queue add --from-label relay       # every open issue with this label
```

| Option | Meaning |
|--------|---------|
| `--priority high\|normal\|low` | Run order. Imported issues read `priority:high` and `priority:low` labels; the default is `normal`. |
| `--after <id>` | Build on another task: start from its branch once it is verified, and open the pull request against that branch. |
| `--turns <n>` | Assistant turns per attempt. The default is 80. |
| `--usd <amount>` | Model spend per attempt, in US dollars. Without it, only the run's spend cap and the ceilings apply. |

For task text, the first line is the title and the whole text is the brief. For an issue, the brief is its title, body and link. An issue already in the queue is not added twice.

Tasks run by priority, then in the order they were added.

```bash
relay queue list          # the queue in the order it runs
relay queue list --json
relay queue rm t0003      # take a task off the queue
relay queue priority t0004 high
```

**Changing waiting tasks:**
- `relay queue move <id> --before <id>` puts a queued task just ahead of another queued task, with that task's priority. `--top` and `--bottom` move it within its own priority.
- `relay queue budget <id> [--turns <n>] [--usd <amount>]` changes a queued, parked or running task's budgets. For a running task, the run applies them at the end of the attempt's current turn.
- `relay queue split <id> <part> <part> [...]` replaces a queued or parked task with one task per part. The parts keep the task's priority and budgets, run one after another, and are each told which part of the original they are. The first part builds on what the original built on, and tasks that built on the original build on the last part.
- `relay queue cancel <id> [--note <text>]` takes a queued or parked task off the queue, and keeps the note as the reason.

The same queue, with its runs and spend, is in the browser with `relay panel` ([the local panel](panel.md)).

## Suggest a first task

```bash
relay queue suggest            # three suggestions; at a terminal, asks which to add
relay queue suggest --pick 1   # add the first one without asking
```

```
Three things Relay could do first on acme/api-gateway:

  1  Fix the failing test in src/auth/session.test.ts
     found during setup, failing under `pnpm vitest run`
  2  Issue #418: Rate limit headers missing on 429 responses
     labelled good first issue · 2 comments · opened 3 weeks ago
  3  Add tests for src/billing/invoice.ts
     0% covered, 340 lines (coverage/lcov.info)

  Or type your own task.
```

Type a number to add that suggestion, or type your own task, which is added as `relay queue add` adds text. Enter adds nothing. Either way the task is only queued; nothing runs until `relay queue run`.

**Where suggestions come from**, best first:
1. **Commands setup found failing**: one suggestion for each test or lint command that failed, tests first. A failing command is not a gate, so fixing it adds one (see [When a fix becomes a gate](#when-a-fix-becomes-a-gate)).
   - For a test command, setup keeps the failing tests' names from its JUnit output, so the brief names the command, each test and its file, and how many failed in all: "Fix the 3 failing tests in 2 files", or "Fix the 2 failing tests in src/auth/session.test.ts" when every failure is in one file.
   - For a lint command, the brief has the command, the files and the lines the linter printed.
   - The task is done when the command passes as a whole.
   - The title never names the command, because a task's title is what [sync](remote.md) sends to relayevals.com and a blueprint command stays on this machine. The line under it on the screen names it, as the brief does.
2. **Small open issues** on GitHub labelled `good first issue`, `help wanted` or `bug`. `good first issue`, a short title and body, few comments and a recent date score higher. An issue with an open pull request linked to it is left out: someone is already on it.
3. **Coverage gaps**: a file under 500 lines less than half covered, from a report the repository already has (`coverage/lcov.info`, `lcov.info`, `coverage/cobertura-coverage.xml` or `coverage.xml`). Relay never runs coverage itself.
4. **TODO and FIXME notes** in comments in tracked source files. Vendored and generated files are skipped.

**What is left out:**
- anything touching a path the blueprint's `scope` does not permit, since its change would fail verification. A failing command's fix touches every file its failures are in;
- anything already in the queue, and a command a task in the queue is already fixing;
- more than two suggestions of one kind while there is another kind to offer.

Issues are read with your own GitHub token, as `relay queue add '#123'` reads them (see [GitHub](#github)), and a chosen issue becomes the task that command makes: its title, and a brief of its title, body and link. Without a token, or when origin is not on GitHub, suggestions come from the repository alone, and a line under them says why issues are missing.

The panel shows the same three on Get started and on each repository's page ([the local panel](panel.md#first-tasks)).

### When a fix becomes a gate

A task added from a failing command's suggestion, in the terminal or the panel, is linked to that command, and the command is one of its own gates: the task is verified only when the gates this machine has and that command pass. For every other task, a command is a gate only once it passes on the base they start from, so the fix makes it a gate in two steps:

1. **On the task's branch.** The task is checked like any other, in a clean checkout of its commit, with its command after the gates. Once it is verified, the run log and the task's report, which is its pull request's body, say "`npm test` passes on relay/fix-the-3-failing-tests-in-2-files; it becomes a gate once that branch is merged". The pass is kept in `setup.json`, and the command is still not a gate for other tasks: they start from the base, where it still fails.
2. **On the base.** Before any task, each later `relay queue run` tries the command on the base branch whenever the base has moved since it last failed there. The first time it passes there, which it will once the branch is merged, it is written into the blueprint and is a gate from that run on.

Until then, the report's Needs you says the command is not a gate, and names the task queued to fix it or the branch it passes on.

**When main is red.** When the tests fail on the base already and no test, lint or build command passes there, the test command that ran them is not left out: setup keeps it in the blueprint, with a note at the top that it is failing already, and it is the check of every task. A task is proven only when it passes after the change. So "fix the add function so the test passes" is proven once the tests go green, and a task that leaves them failing is not: its run log, its retry and the reason it is parked say the tests were already failing on main before it, and so does Needs you in the report. A command counts as running when it exits with failing tests the way unittest, pytest, vitest, jest, mocha, go test, cargo test or TAP print them; one that cannot run at all (not found, a missing module, a timeout) is left out as before. It is tried on the base again only once the base has moved, and the first time it passes there it is a check like any other. When another command does pass on the base, the failing test command is not a check, as before.

**With no gate at all.** When no test, lint or build command is verified on this machine, and no test command runs on the base, for example because the only test command was not found, `relay queue run` works only the tasks chosen to fix a failing command, each checked by that command. Every other task stays in the queue, and the run says it waits for a gate. With no such task, the run refuses, and names each command it could not run with how it failed.

## Plan a request

```bash
relay queue plan "Add rate limiting to the public API, with tests"
relay queue plan --file overnight.md --dry-run
```

The Decider (`models.tiers.decider` in settings) reads the request, `.relay/blueprint.yaml`, the repository's AGENTS.md or CLAUDE.md, and its first 400 tracked files. It answers with 1 to 12 tasks, each with:
- a title and a brief;
- done-criteria, which become part of the task's goal;
- a size (S, M or L), a risk (low, medium or high) and a kind (code, tests or research);
- a suggested tier;
- at most one earlier task it builds on;
- the files it will change or add.

**Tasks that share a file go on one line.** Tasks that build on nothing start from the same branch, so two of them that change the same file would conflict when their branches are merged.
- A task that shares a file with earlier tasks it does not build on is made to build on the latest of them. The printed plan says "after tN (it also changes …)".
- When that is not enough, every task builds on the one before it.
- A task on a line starts once the task before it is verified. When that task is parked, it builds on the task before that one instead, or on the base branch, and its agent is told whose changes are missing. A task that builds on a task outside its plan, such as the one `--after` names, is parked with it.

The plan is printed with the tier each task would run on, then added. `--dry-run` only prints it.

- **Options:** `--after`, `--priority` and `--turns` work as they do for `add`. `--after` applies to the tasks that build on nothing.
- **Bad answers:** an answer that fails its check goes back to the Decider once, with the problems. After a second failure, nothing is added.
- **Research tasks** name the Markdown file their note goes in, because a task that changes nothing is not verified.
- **The plan is kept** under `plans/`, beside the queue, and the run report shows it.

### A new project

With `RELAY_FRESH_SETUP=1`, or with the Relay window on and `RELAY_FRESH_SETUP` unset, a plan for a project with nothing to build or test yet starts with one task of Relay's own: "Set up the project so I can test every change". A project is new when its base branch tracks only AGENTS.md, CLAUDE.md, a README, a LICENSE, .gitignore, .gitattributes or `.relay/`, and its blueprint names no test, lint or build command.

- **What it does:** chooses the simplest stack for the request (plain HTML, CSS and JavaScript for a small website or a browser app, a Node.js script for a tool, another language only when the request names one), creates the first files and a first small piece of the idea, and adds a test command, package.json's `test` script, with a test that passes. It uses no packages from the internet unless the idea needs them, and then the README says which.
- **Its check:** Relay's setup runs again, on the task's commit in a clean checkout, and the task is verified when it finds a test command that passes there. It is the only task that runs without the project's own checks.
- **The tasks after it** build on it, and are checked with the commands setup found on its commit. The planner is told not to plan a set-up task of its own; a queue that has one already builds the new plan on it.
- **Failed twice**, it is set aside with "Relay couldn't set the project up so it can test every change", and the tasks built on it wait for it. `relay queue retry <id>` sends it back.

## While it runs, in the chat

When a task starts its agents the chat stays open. On a tall terminal (100 columns and 42 rows or more) each agent is a block in the chat: its model, whose plan, its sandbox, its plan step, its latest reads and edits, and what it is doing now; above the prompt one line says "Working on <task> · 2 agents". On a shorter terminal each agent is one row above the prompt.

- `s` or esc on an empty prompt asks which agent to stop. `y` stops only that one: its current tool call finishes, its work is committed to `relay/<task>-<agent>`, and the others keep running (`relay stop <task> <agent>` from a shell).
- `w` then enter opens the task's log full screen (`/watch`): numbered rows, filters by agent (alt+0–3), the selected edit unfolded, and a composer that writes to the agent watched.
- ctrl+o opens one agent's whole transcript full screen, with its diffs and thinking. Keys go to the agent; esc asks before interrupting it.
- In every full-screen view `ctrl+]` is the leader: then `d` back to the chat, `b` the board, `n` the next agent, `s` stop it, `l` its log.
- The first ^D shows what keeps running without you; the second leaves the chat. The agents keep working.
- `relay queue "<text>"` or `relay queue "#219"` adds a task from the shell. `relay attach <task>` follows it; `relay attach <task> <agent>` opens a stopped agent's own screen (`claude --continue`, `codex resume --last`) in its sandbox copy, in a real terminal Relay hosts, with one row of Relay's at the bottom.

## Run the queue

```bash
relay queue run
relay queue run --unattended --until 07:00 --spend-cap 25
```

A run stops starting new attempts when:
- the queue is empty;
- the `--until` time is reached;
- model spend reaches `--spend-cap` US dollars;
- or the model provider refuses a session for its usage limit, such as a ChatGPT plan's allowance. That task goes back to the queue without spending its attempt, and resumes its session in the next run. The report's Needs you says when the limit lifts, when the provider said.

Workers always run at the standard service tier, even when `/fast` made priority processing your default: nobody waits on a queue session, and priority costs 2 to 2.5 times as much per token.

Running attempts finish either way. A session waits for a usage limit only when it lifts within the retry budget (`retry.unattendedBudgetMs`, two hours by default), and then waits until that time. `--until` takes a time of day (`07:00`, the next time it comes round), a duration (`8h`, `90m`), or a date and time (`2026-09-16T07:00`).

`--unattended` starts the run in the background, so it keeps working after the terminal closes. It prints the process id and the log file. It is part of Pro ([Plans](plans.md)); without it, a run in an open terminal does the same work. On Free, a run started from [the panel](panel.md#runs-on-free) works the same way: while the panel is open.

**Stopping and pausing:**
- `relay queue stop` stops the run working the queue, as Ctrl+C does for a foreground run. Running attempts go back to the queue and resume on the next run.
- `relay queue pause [reason]` drains the queue: it claims no more tasks, and a run working it finishes its current attempts, then stops with "the queue was paused". The panel's queue Drain, Pause all and a pause from relayevals.com drain the same way.
- `relay queue pause --now [reason]` also stops each attempt a run is working at the end of its current turn, as [a run page's Pause](panel.md#pausing-a-run) does. An attempt paused while it is still being prepared (its worktree or setup commands) stops before its session makes a call. The attempt keeps its session and goes back to the queue without using up the attempt, the run stops with "the queue was paused", and the next run resumes the session where it stopped ([When a run stops](#when-a-run-stops)). The queue is paused as well, so the run does not take the task straight back.
- `relay queue resume` lifts the pause, drained or paused now. An attempt paused now that is still finishing its turn goes on instead of stopping. With no run working the queue, start one with `relay queue run`. A paused queue says so in the run report's Needs you.
- `relay queue quarantine [reason]` pauses the queue and stops the run working it. Until `relay queue unquarantine`, the queue cannot be resumed or run.

**Steering a running task.** A run reads the queue's control channel, `control.jsonl`, when a session starts and as each turn ends:
- `relay queue message <id> <text>` tells the running session something. It arrives as "A person watching the run says: ...".
- `relay queue budget <id> ...` raises or lowers the attempt's budgets at once. A turn budget never drops below the turns already used plus one, and a raise that comes as the old budget runs out lets the attempt go on.
- `relay queue cancel <id> [--note <text>]` stops the attempt at the end of its turn. The task is taken off the queue with the note; its worktree and branch are kept, and the report shows it as taken off the queue.
- `relay queue pause --now` sends each running attempt a pause, and `relay queue resume` a resume for one still pausing (above). A plain `relay queue pause` sends nothing. While an attempt is pausing, `relay queue message` to it is refused: it would stop before reading the message, and the next run reads only what is sent after it starts. A draining attempt still takes messages.

Each command the run applies is logged as `control.applied` and shown under Decisions and steering. Commands sent while no run works the queue are not applied.

**Parked tasks:** `relay queue retry <id>` gives one more attempt. `--turns` and `--usd` raise its budgets, and `--note` tells the attempt what changed. The attempt resumes the task's session and is told why the last one stopped. A task parked by its `BLOCKED.md` note is told to delete the note once what it asked for is resolved.

`relay queue run` exits with 0 when every task it finished was verified, 2 when it parked one, 3 when the model provider's usage limit stopped it, and 4 when a spending ceiling did. When it finishes, it writes the run report and prints the queue's status.

**Outside a repository.** At a terminal, `relay queue run` offers to clone a public GitHub repository and works that clone's queue ([Connect a repository](#connect-a-repository-relay-init)).

**The first run of a new queue.** When a queue has never had a task, `relay queue run` ends setup with the three [first-task suggestions](#suggest-a-first-task). At a terminal it asks which to add, or takes your own task, then shows that task's [contract](#the-contract-before-the-first-task) and runs it. A run nobody is at, such as one started from the panel, prints the suggestions to its log with how to choose.

### The contract before the first task

Before a queue's first task runs, `relay queue run` at a terminal shows what the task is held to and what comes back. The first task is the one task waiting in a queue that has never started one, whether it was just chosen from the suggestions or added before.

```
Task:       Fix the 3 failing tests in 2 files
Done when:  `npm run lint` passes; `npm test` passes (this is what the task fixes); no changes to .git/**, .relay/blueprint.yaml, **/.env, **/.env.*, **/*.pem or **/*.key
Budget:     80 turns, which bind first; 12 h per attempt; $25.00 per task and $100.00 per day on your provider account
Branch:     relay/fix-the-3-failing-tests-in-2-files
Result:     a pull request on acme/api-gateway

On Free, this run works while this terminal is open. Closing the terminal stops it and puts the task back in the queue.

[Enter] run   [e] edit   [q] not now:
```

- **Done when** lists the test, lint and build commands verified on this machine, never one that failed during setup, then the files the task may not change ([The blueprint](#the-blueprint)). A task chosen to fix a failing command lists that command as well: it is the task's own gate ([When a fix becomes a gate](#when-a-fix-becomes-a-gate)). Done-criteria from a plan are listed too.
- **Budget** is the task's turn budget, which binds first, then the attempt's time limit, then the spend caps: the task's own, the per-task and daily ceilings from first run's spend-cap question or `relay policy`, and `--spend-cap` when you gave one.
- **Result** is a pull request only when origin is on GitHub and GitHub says your token can push there; otherwise a branch only, and why.
- **Enter** runs it. **e** asks for a line to add to the brief, then the turn and spend budgets, held to the ceilings, and shows the contract again. **q**, or Ctrl+C, leaves the task in the queue, and nothing starts.
- **Where the run lives.** On Free the run works while this terminal is open, and closing it stops the run and puts the task back in the queue. On a paid plan the last line says the run works in this terminal and that `relay queue run --unattended` keeps a run going after the terminal closes.

A run nobody is at does not ask; the panel shows the same contract before it starts one ([the local panel](panel.md#the-contract)). Every later run works the queue without asking.

### The first result

When the first task's run ends, one summary follows the queue's status:

```
First result: t0001 Fix the 3 failing tests in 2 files was verified.
  pull request  https://github.com/acme/api-gateway/pull/12
  report        .relay/reports/2026-09-19-fix-the-3-failing-tests-in-2-files.md, on relay/fix-the-3-failing-tests-in-2-files
  spent         $1.84 on your provider account over 31 turns; no budget ran out (the turns bind first, at 80)
Queue more with: relay queue add "<what to do>"
Running the queue while your laptop is closed is part of Pro. Run `relay upgrade` to start it, or `relay plan` to see the plan this machine is on.
```

It names the budget that bound, from the task's attempt records: its turns, its spend budget or the time limit, or else the run's spend cap or a ceiling. A task that was parked gives its reason, and one that went back to the queue says why. The last line is shown on Free only. When this machine is Free only because it could not reach Relay to ask, it says so instead, with `relay plan --refresh`.

## Budgets and policies

Ceilings come in three layers. Each task's budgets must be at or below all of them.

- **Team:** an admin publishes them once on relayevals.com, on the team's Policy page. Every member's machine pulls them and applies them above its own. They can only LOWER a ceiling or narrow autonomy, never raise one — see "A team's ceilings" below.
- **Organization:** `relay policy` sets them for every queue on this machine, in `~/.relay/agent/policies.json`.
- **Repository:** `relay queue policy` sets a repository's own. They may only be at or below the organization's.

```bash
relay policy --day-usd 50 --month-usd 500 --retention-days 30
relay queue policy --turns 100 --usd 4 --day-usd 20
relay queue policy          # the ceilings in force, and which layer sets each
```

| Option | Ceiling |
|--------|---------|
| `--turns <n>` | Turns per attempt |
| `--usd <amount>` | Spend per attempt, in US dollars |
| `--day-usd <amount>` | Spend in one UTC day: every queue together for `relay policy`, this repository's runs for `relay queue policy` |
| `--month-usd <amount>` | Spend by every queue in one UTC month (`relay policy` only) |
| `--autonomy <level>` | `propose` opens draft pull requests; `deliver`, the default, opens a draft and marks it ready for review once Relay's checks pass (L1) |
| `--retention-days <n>` | Days a queue keeps its history (`relay policy` only; see below) |
| `--learning-ablation on\|off` | Split each task between the learning arms (`relay policy` only; see below) |
| `--clear` | Removes every ceiling of that layer |

Flags change only what they name. The lowest of the layers applies.

- **Budgets.** `add`, `plan`, `retry` and `budget` refuse a budget above a ceiling, and say which layer to raise. A run holds each attempt to the ceilings in force when it starts, and a task without a spend budget takes the per-task spend ceiling.
- **Spend.** Before each task, a run adds up what the run logs and plans recorded today and this month. Once a daily or monthly ceiling is reached, it starts nothing more; the run ends with "a spending ceiling was reached", and the report's Needs you names the ceiling.
- **Autonomy.** `observe` and `merge` are not enforced yet, so they cannot be set.
### A team's ceilings

A team publishes one policy on relayevals.com, on its Policy page: turns per task, spend per task, per day and per month, and an autonomy level. Every member's machine asks for it, whether it syncs or not.

- **It can only restrict.** Each ceiling in force is the lowest of the three layers, so a team ceiling above this machine's own `policies.json` changes nothing at all. Your own file is the floor, always. A refusal names the layer that set the ceiling, and a team's says to ask a team admin rather than offering a command that would change nothing.
- **You agree to it.** A member who has not agreed on relayevals.com is not subject to the policy, and the team's Policy page lists who has not. Agreeing once covers later versions, because a later version can only ask for less.
- **When it arrives.** The machine asks when it next adds or starts work, and at most once an hour. A machine with `relay remote` on also learns the version from each sync reply, so a change reaches it within one sync. The document is kept in `~/.relay/agent/team-policy.json`.
- **Offline.** The last copy stands, with no expiry: forgetting a ceiling would raise it. It is dropped only when relayevals.com says there is nothing to apply — the team published nothing, you are on no team, or you have not agreed.
- **On the record.** A run's `run.started` event records the version of the team policy that bound it.

- **History.** `relay queue prune [--days <n>] [--dry-run]` deletes finished runs, their reports, and the sessions of verified or removed tasks older than that. It keeps the newest run, any run that never finished, and the sessions of parked tasks. With `--retention-days` set, every `relay queue run` prunes first.
- **The learning ablation.** `relay policy --learning-ablation on` splits every task a run claims between three learning arms — off, on and frozen — fixed by the task id, so the panel can measure whether continual learning helps on your own work. It is off by default, and then every task runs with learning on. A third of your tasks then run with no learning at all; `relay policy` says so when you turn it on, and each run says so again when it starts. [The learning ablation](learning-ablation.md).

## Routing

Each task runs on one model, chosen once, just before its first attempt.

1. **Profile.** A task from a plan already has a size, a risk and a kind. For a task added as text or from an issue, the Decider is asked for them, with done-criteria and a suggested tier. Its title and brief stay as you wrote them.
2. **Tier.** The first row of the suitability table that matches sets the tier:

   | Row | When | Tier |
   |-----|------|------|
   | `high-risk` | high risk | strong |
   | `tests` | the task writes tests | strong |
   | `research` | the task changes no code | fast |
   | `small-low-risk` | size S or M, low risk, one language, tests exist | fast |
   | `large-or-cross-file` | size L, several files, or medium risk | strong |

   When no row matches, the task takes the Decider's suggested tier.
3. **Route.** The tier's model, the row and the policy version are written into the task, and the run logs `route.assigned`. With the [learning ablation](learning-ablation.md) turned on, the task's learning arm is fixed just before this and logged on the same event.

**Rules:**
- **The route is fixed.** Retries, resumed runs and later runs keep it. A task's subagents use its model and no other.
- **Unset tiers** use the first model on their [model team](model-team.md) list that your sign-ins can run, or the default model when none can. When every tier is the same model, the run says so once and asks the Decider nothing.
- **A refused Decider.**
  - When the provider refuses the model the team chose for the Decider, the next model on the list takes over for the rest of the plan or run, and is asked the same question.
  - The run log, and the report's Decisions and steering and Timeline, say which model was refused and which took over.
  - A Decider set in `models.tiers.decider` is kept, and its error is shown.
- **Prices.** The Decider should be the dearest model and the fast tier the cheapest. When a tier's model costs more per token than the tier above it, `queue plan` and `queue run` say so at the start: workers do most of the work, so a strong tier dearer than the Decider makes the run cost more while the Decider's share of spend looks small.
- **Decider budget:** `models.deciderShare` of `--spend-cap`, 15 percent by default.
  - Its spend counts toward the cap. Without `--spend-cap`, the Decider has no limit.
  - Once the budget is used up, a task without a profile goes to the strong tier, and the report lists it under Needs you.
- **Settings:** tiers, the table and the Decider's share are under `models`; see [settings.md](settings.md#queue-routing).

### The adapter

With `RELAY_ADAPTER=1` (off by default; D-92), each task is fitted to this repository and its budget once it is routed, before its first attempt, from what tasks of the same kind did in this repository's queue on each tier:

- **Tier.** A task the table sends to fast goes to strong when tasks like it passed less than half the time on fast here, unless strong did no better or costs more than the task may spend. A task goes from strong to fast only when strong's usual cost here is more than the task may spend and fast did well enough. A high-risk task, your own `models.suitability` and a run on one model keep the table's tier.
- **Plan.** When tasks like it passed less than half the time on its tier here, the worker writes its plan first and checks it, with the Decider when the run has one, before it changes a file.
- **Sub-agents.** Never deeper than the session would go without the adapter; one level when tasks like it usually cost three quarters of what the task may spend, or more.
- **Checks.** The request check always runs. The Decider's look when the worker says it is done is skipped only for a small, low-risk task of a kind that passed at least 8 times in 10 on its tier here.

Until 5 tasks of a kind have finished on a tier here, relay.arch's defaults stand. Each choice is written on the task with its reason, "strong tier: tasks like this passed 3 of 10 times on fast here", and the report and pull request show it in one Adapter line under "Cost and models". The adapter never changes a budget, a spend cap or a ceiling, and only picks between the tiers the run already chose models for.

### New models

New versions of Claude Code, Codex and the harnesses you declare wait for Relay's exam the same way, inside the router: see [The router](#the-router).

With `RELAY_MODEL_WATCH=1` (off by default; D-93), a model the catalogue adds is not used by the model team until relay-bench's exam has passed it. The first time model watch runs, every model in the catalogue is taken as known, so turning it on changes no route; a model added after that waits, and the run and its report say "New model: X. Relay will use it after it passes the exam." for each one your sign-ins can reach. The exam's result goes in `~/.relay/agent/model-watch/exams/`; only a result whose hash holds and whose verdict is PASS lets the model be chosen. A model you set in `models.tiers` is yours and never waits.

### The router

On with the meta-harness (`RELAY_META=1`) unless `RELAY_META_ROUTER=0` (D-101, D-103); `RELAY_META_ROUTER=1` on its own turns on only `relay router`, its weekly job and its note. When Relay works a task with several attempts at once and keeps the one that passes its checks, the router decides which attempts (Relay's own, or Claude Code on your own install and login), each in its own copy of the repository, and how much of the task's budget each may spend. Its evidence is round 1 of Relay's benchmark: a second attempt and a good pick did better than one attempt on hard tasks, and on easy tasks it added nothing and doubled the cost.

- **The starting table** (relay.arch's `router.table`, first match wins): an easy task and a medium one get one Relay attempt; a hard one three at once, Relay, Claude Code and Codex (a hard bug fix or test task has Relay reproduce the problem first). When Claude Code cannot be used here, its attempt is Relay going about it another way: working straight at it beside the one that reproduces first, or planning first beside the one that works straight at it. Codex is the third only once it is installed and signed in here; otherwise it is left out, not replaced, and the plan says so ("Codex is not signed in here, so it is left out."). It is also the first left out when the budget fits only two. A row may also name the repository's main languages (`"languages": ["Python"]`, in any case) and sizes (`"sizes": ["large"]`) it is for; such a row never matches a task whose repository's language or size Understand did not give. Relay's own table names neither yet.
- **What it learns.** Every arm's outcome is recorded after every task's attempt the verifier looked at, kept or not: the task's kind and difficulty, the arm, how it ended, whether every check on it passed, whether it was picked, its cost and time, and later what became of the pull request. An attempt a person cancelled or paused is written down too, as cancelled or paused, and the router counts that run neither for nor against any set. Per kind and difficulty, each set of attempts that ran here gets its proven results (verified and picked, counting more when the pull request was merged and against when it was reverted) and its cost. Once one set has 5 results here (`selfModel.minSamples`), the router starts the set that proved the most within the task's budget; a dearer set must have done 5 points better than a cheaper one. Below that, the starting table stands.
- **By language and size.** Each arm's outcome also says the repository's main language and size, and the router keeps the same results for tasks of each kind and difficulty in repositories of the same language and size, of the same language, and of the same size. It chooses from the narrowest of those that has 5 results for a set that fits the task, and otherwise from the wider ones, down to every task of the kind and difficulty here. The plan says which: "Learned from hard bug fixes in Python repositories (too few have run in medium-sized Python repositories to choose by: at most 2 of the 5 it takes)." Within one repository the language and size seldom change, so this mostly sorts the imported benchmark results: a Python repository learns first from the benchmark's Python repositories.
- **Trying other ways.** So the attempts that do not lead still gather results, about one task in ten (relay.arch's `router.exploreShare`, chosen by the task's id, so its every try is the same) adds one attempt to the ones the router chose, or swaps one, for a set of attempts with fewer than 5 results here, using only what can run here. The plan says so: "To learn, this task also tries Relay planning first: easy docs changes worked with these attempts have no results here yet, too few for the router to choose them itself (it needs 5). About one task in 10 tries a way like this." It never does on a task worked one attempt at a time (the Claude plan) or one whose budget, with a fifth kept for checking, cannot give one more attempt $0.50.
- **The budget.** Never more than the task's own: a fifth of it is kept for checking the results, and the attempts split the rest evenly. When that leaves less than $0.50 an attempt, the extra attempt is left out. A task with no spend limit gets its attempts from the table all the same, each with no limit.
- **Harnesses.** Relay always. Claude Code only when it is installed (on your PATH, or the copy Relay installed for the Claude plan) and signed in with a Claude account, so nothing is billed to an API key. Codex only when it is installed and signed in (`~/.codex/auth.json`, or `$CODEX_HOME`). Claude Code won on Relay's exam in round 1, and Codex is on the starting table (relay.arch's `router.startingHarnesses`), so neither needs your permission; any other harness, such as [one you declared](#several-attempts-at-once), is used only after it wins in imported benchmark results or you allow it with `relay router allow aider` (`relay router disallow aider` takes it back).
- **New versions wait for the exam** (harness watch, D-93 and D-101; on with `RELAY_META=1` unless `RELAY_HARNESS_WATCH=0`). Claude Code, Codex and the harnesses you declare update on their own. Relay reads each one's version (`--version`) when it asks whether it is installed, and keeps every version it found in `~/.relay/agent/meta/harness-watch.json`. The first version it finds of a harness is in use as before, so turning it on changes no route; a version found after that is not started by the router until Relay's exam includes it: imported benchmark results where that harness, at that version, gave a proven result that was picked on at least 5 tasks. Until then the plan says so ("Claude Code 2.1.301 is new here and has not won on Relay's exam yet, so Relay working straight at it takes its place"). A harness you allowed is yours, and every version of it is used. `relay router` shows each version found: used as before, proven on Relay's exam, or waiting since when.
- **Every plan says why**, in plain words: "A hard bug fix: two attempts at once, Relay reproducing the problem first and Claude Code. Here, that gave a proven result 7 of 9 times, for about $3.10 a task: the best of what fits this task's budget. Each may spend up to $4.00, with $2.00 kept for checking the results."
- **Every week** (Monday 06:00, relay.arch's `router.learnSchedule`), Relay's background service rebuilds the router table of each repository with outcomes, after filling in the pull requests whose outcome became final, and writes one or two sentences on what it learned: which kinds of task now start which attempts, how many lessons the local gate let in (D-90), and whether Relay's own setup changed. The note is shown once, wherever you look first after it was made: the chat, the first time Relay starts in that repository; the Relay window's Home for that project; or the panel's Overview, which shows each repository's under "Learned this week". The background service needs `RELAY_META=1` (or `RELAY_META_ROUTER=1`) in its own environment.
- **What became of the pull requests.** A run fills in the pull requests whose outcome became final as it starts (waiting at most 8 seconds), and so does the weekly rebuild: merged as Relay left it, merged after edits, closed without a merge, or reverted within 14 days of its merge, a merge counting once its 14 days are over. With `RELAY_CLIENT_MODEL=1` it takes them from the client model's watch (D-96); otherwise it asks GitHub itself, with the token the publisher uses (`GH_TOKEN`, `GITHUB_TOKEN`, then `gh`), and only for the pull requests the meta-harness opened whose outcome it does not know yet, at most 20 at a time. With none waiting, it asks GitHub nothing.
- **`relay router`** shows the table for the repository you are in, what was learned by language and size, what is still on the starting table, which harnesses can be used here, the harnesses you declared (and why a declaration is not used), and with harness watch on each harness's versions; `--json` prints it. `relay router learn` rebuilds it now.

**Benchmark results.** `relay router learn --import <file>` takes a JSONL file of arm outcomes, one per line, made from Relay's benchmark runs, and keeps it for every repository on this machine. Each imported result counts for a quarter of one from your own repository (`router.sharedWeight`). A line looks like this (on one line):

```json
{"at":"2026-10-17T09:12:00.000Z","projectKey":"bench/terminal-bench","taskId":"tb-fix-git","kind":"bug","difficulty":"hard","arm":{"harness":"claude-code","model":"default","strategy":"direct","budgetUsd":4,"where":"local"},"ending":"finished","verified":true,"picked":true,"costUsd":2.31,"durationMs":412000,"version":"claude-code@2.1.300","requirementsMet":3,"requirements":3,"proven":true,"language":"Python","repoSize":"medium"}
```

`kind` is one of bug, feature, refactor, test, docs, chore, other; `difficulty` easy, medium or hard; `arm.harness` relay, claude-code, codex, or `cli:` and the name of a harness you declared (`cli:aider`); `arm.strategy` direct, reproduce-first or plan-first; `arm.where` local or e2b; `ending` finished, stopped-at-budget, timed-out, failed, cancelled or paused; `pullRequest`, when there is one, merged, merged-after-edits, closed or reverted. Six fields are optional. Every line Relay writes has four of them: `version`, the harness and its version as the arm ran it (`claude-code@2.1.300`, `relay@0.6.121`), which harness watch reads; `requirementsMet` and `requirements`, how many of the requirements the verifier wrote from the request the arm met and how many there were (both or neither); and `proven`, whether every project check and reproducing test that counts ran on it and passed (the verifier's proven rule). The router learns from `proven` where a line has it, and from `verified` where it does not, so lines written before these fields are read as before. The other two, when they are known: `language`, the repository's main language (`"Python"`, at most 40 characters, any case), and `repoSize`, small, medium or large by the edges above; a line with them also counts for repositories of that language and size. Lines with the same `projectKey`, `taskId` and `at` are one task's arms. A line that is not an arm outcome is left out, and the import says which and why. The imported results, the harnesses you allowed, the versions harness watch found, the harnesses you declared in a file and the weekly job are kept for the whole machine in `~/.relay/agent/meta/` (`shared-outcomes.jsonl`, `allowed-harnesses.json`, `harness-watch.json`, `harnesses.json`, `router-schedule.json`); nothing of the router leaves the machine.

## Consults and reviews

When the tiers name more than one model, the Decider also oversees each task.

**Consults.** A task's session asks the Decider for a short direction when:
- the worker has a design choice the task leaves open. It calls `ask_decider`, at most three times per attempt;
- the session looks stuck. The Decider answers in place of the task's own model;
- the session's own check fails twice on the same command;
- its changes pass twice the lines its size allows: S 150, M 500, L 1500;
- it claims done, after the request check (see What happens to a task) and before the supervisor verifies it.

The Decider sees the brief and its done-criteria, the last three turns, the changes so far and the failing check. It knows the queue commits the worktree when the session ends, so it does not ask the worker to commit. It tells the worker to carry on, change approach, split the task, or ask a person:
- **Change approach:** the instructions are sent to the running session. At done, the work goes back to the session, at most twice.
- **Split or ask a person:** the runner writes `BLOCKED.md` with the Decider's words, and the task is parked with them.

**Reviews.**
- **Each task:** once a task is verified, the Decider reviews its diff against the request. It writes a summary, calls each changed file major or minor with a reason, and lists what needs a person. The task's report and pull request use that review.
- **The run:** once the run ends, the Decider reviews the whole run for the run report's summary.

**Budget.** Consults and reviews spend from the same Decider budget as routing. Once it is used up, they are skipped, the task goes on without them, and the report says so under Needs you.

## What happens to a task

1. **Routing.** The first attempt fixes the task's model (see Routing).
2. **Worktree.** The task gets its own git worktree on `relay/<slug>`. It starts from the base branch, which is origin's default branch, or from the branch of the task it builds on.
3. **Preparation.** `initialize` runs once in the new worktree, or the worktree takes a kept install from the [dependency cache](#the-dependency-cache) instead, and `maintenance` runs before every attempt.
4. **Session.** The repository's own extensions, packages and command settings in `.relay/agent` load only when the repository is trusted (`relay trust`, or yes at an interactive start), and only while the worktree's copy of that code is what was trusted; a run never asks, and says once at its start when it leaves them out ([extensions.md](extensions.md#project-extensions-run-only-in-a-trusted-folder)). The agent works in one autonomous session on the task's model. The task and its done-criteria are its goal, the blueprint's test, lint and build are its gates, with the command it fixes for a task chosen to fix one, and the turn budget is its limit.

   **The request check.** When the session says the task is done and its gates pass, the task's own model reads the request, the task and the task's changes, and checks each detail the request states exactly: names, messages and output lines, formats, numbers, orders, errors and examples. Each detail it finds the changes leave out or build differently goes back to the session, which fixes it or leaves it when it is already met, at most twice per attempt. The check runs on every plan, with or without a Decider, before the Decider's own check at done. Its cost counts toward the attempt's spend, and a check that cannot run is skipped.
5. **Checks.** The supervisor commits the worktree, then checks the commit:
   1. It must not report a blocker. When something outside the repository stops the agent, such as a missing credential or a service it cannot reach, it writes `BLOCKED.md` at the root of the worktree, and its session stops at the end of that turn. The first report gets the task's second attempt: the note is taken out of the branch and goes into that attempt's brief, with what `BLOCKED.md` is for, because most reports are a conflict inside the repository that a second reading resolves. A second report, or a note the Decider wrote, parks the task with the note as its reason.
   2. It must change something. An attempt that leaves no changes is not verified.
   3. Every changed file must be inside the blueprint's scope.
   4. `initialize`, `maintenance`, test, lint and build all pass, and for a task chosen to fix a failing setup command, that command after them. The supervisor runs them itself, in a fresh sandbox (see Sandbox checks) or in a clean checkout of the commit on this machine; files git ignores are not there, so the session's own view of its work does not count.
6. **Verified.** A task chosen to fix a failing setup command has passed that command too, and the pass is kept ([When a fix becomes a gate](#when-a-fix-becomes-a-gate)). When the Decider oversees the run, it reviews the change. The supervisor commits the task's report on the branch, pushes it, and opens one pull request whose body is the report. A task from an issue closes that issue. Nothing is merged.
7. **Not verified.** The task gets one more attempt. That attempt is told what failed, which command it was, and which files the task has changed so far. After a second failure the task is parked with its reason, and its report is committed on its branch, which stays local. A task of the same plan that builds on it builds on the task before it instead; any other task that builds on it is parked too, and the queue moves on.

## The dependency cache

A new task worktree would run `initialize` again, which is most often a full dependency install. The cache keeps what that install left in one task's worktree, and gives it to the next worktree whose install would come out the same, instead of installing again.

- **What is kept:** `node_modules` (every one in the worktree, workspaces' included), `.venv`, and bundler's `vendor/bundle`, under `~/.relay/agent/cache/<key>`.
- **The key** is a SHA-256 of the lockfiles, the manifests and package-manager settings beside them (at the root and in `working_directory`), `initialize`, the blueprint's runtime and the version this machine runs, the platform, and the repository. A changed lockfile misses; an entry is never given to another repository, even one with the same lockfile, because an install runs the repository's own scripts.
- **When it is used:** only when skipping `initialize` loses nothing. Every `initialize` command must be a plain install (`npm ci`, `pnpm install`, `yarn install`, `bun install`, `uv sync`, `poetry install`, `pdm install`, `pipenv install`, `bundle install`, with flags); anything else, such as `npm ci && npm run build`, keeps the cache out, and the run's log says so once. An entry is kept only from a worktree still at the base branch's commit, and only when the install changed no tracked file and wrote nothing outside those folders. `maintenance` still runs before every attempt. Verification's clean checkout never uses the cache: it proves the commit installs on its own.
- **How a worktree gets it:** `node_modules` and `.venv` are copied, as copy-on-write clones where the disk can make them (APFS on macOS, reflinks on Linux), so the copy is the task's own and nothing it does reaches the cache. A copied `.venv` has its own paths rewritten. `vendor/bundle` is a link to the entry, which is read only; where git would not ignore the link, it is copied instead.
- **Bounded:** the cache holds 10 GB unless `dependencyCacheMaxGb` says otherwise, the least recently used entry going first; an install larger than that is not kept. An entry a worktree still links to is not removed.
- **Turning it off:** `dependencyCache: false` in [settings](settings.md#queue-setup). Removing `~/.relay/agent/cache` is always safe.

## A missing runtime

The blueprint's `runtime` (read from `.nvmrc`, `.node-version`, `.python-version`, `.tool-versions`, `go.mod` and the like) is compared, before a run prepares anything, with what this machine runs in the repository. A plain version matches on the parts it gives (`22` is any 22.x); `go.mod`'s is the least a toolchain must be; a range such as `>=18` or `>=3.10,<3.13` must hold. A uv project's Python is left to uv, and Go 1.21 or later fetches the toolchain `go.mod` asks for itself. A name this cannot compare (`lts/iron`, `stable`) lets the run go on. Asking for a version never installs one: the check turns off the fetch mise, rustup and Go would otherwise do on their own.

When it is missing:
- **At a terminal**, the run offers to install it with the version manager it finds here (nvm, fnm, volta, pyenv, uv, asdf or mise; asdf and mise first when the repository has a `.tool-versions`), showing the exact command, and runs it only on a yes. The run goes on once the runtime is there. On a no, it stops and prints the command; the queue is not paused.
- **With nobody to ask** (an unattended run, a run the panel started, or a question left unanswered for two minutes), the queue is paused with the command in its reason, and its tasks stay queued. Run the command, then `relay queue resume`.
- **Already installed, not in use.** nvm and fnm choose a version per shell. When one of them already has the version but the shell that started relay runs another, installing again would change nothing, so the run says to run `nvm use 22` (or `fnm use 22`) in that shell instead, and stops or pauses the same way.

A command is offered only for a plain version such as `22` or `3.12.4`, and it runs with the version as an argument, never inside a shell line. Anything else is described, not offered. To run with the version this machine has, take `runtime:` out of the blueprint.

## Sandbox checks

When this machine is signed in to Relay (`relay login`, or `/account login` inside `relay`), the supervisor checks each commit in a fresh E2B sandbox instead of a checkout on this machine. Relay's E2B key stays on Relay's server; the harness is given one sandbox at a time, with that sandbox's own access token. A blueprint that names a `runner` uses it instead ([Checks on your own runners](#checks-on-your-own-runners)).

- **Template.** A repository's first check builds its template. A sandbox gets the commit's tracked files, runs `initialize`, installs Playwright's Chromium when `package.json` names Playwright, and is saved as a snapshot. The template is named by `initialize`, the runtime and the lockfiles, so it is built again only when one of them changes.
- **Built early, unattended.** An unattended run (`--unattended`, or the panel or relayevals.com on a paid plan) starts that build as it begins, from the base branch, and does not wait for it: "Building this repository's sandbox image in the background; checks run on this machine until it is ready." The terminal that starts the first such run says so too. Checks that come before it is ready run on this machine, each saying why; once it is ready they run in sandboxes. A run that ends while the build is still going waits for it, so the next run does not start it again. A foreground run builds the template at its first check, as before.
- **Each check.** A new sandbox starts from the template. The supervisor sends the diff from the template's commit, or the commit's tracked files when the diff does not apply, then runs `maintenance`, test, lint and build there. It brings back the JUnit files the blueprint names, and the traces, screenshots and videos under `.relay/browser/results/`, and keeps them in the run's `artifacts/` folder by SHA-256. The sandbox is then shut down.
- **What leaves this machine.** The commit's tracked files and its diff go to E2B. Environment variables, secret values and credentials do not.
- **Limits.** A task may use 60 minutes of cloud time, and a sandbox is shut down after 30 minutes — a command still running then has timed out. A month's cloud time comes from the plan: 2 hours on Free, 5 on Pro, 10 a seat on Team and 25 a seat on Enterprise, and each top-up adds 70 minutes for every $10, which never expire. On older plans without credits it is counted in sandbox minutes: 300 on Pro, 600 a seat on Team, 1,500 a seat on Enterprise, with packs of 500 for $10 past that ([Plans](plans.md)).
- **Minutes.** A check's minutes are added to its task session's `/account` usage report, and the report's Cost section totals them.

**Local, not sandboxed.** The check runs on this machine, as it does without a sign-in, when:
- the machine is not signed in, or `sandboxChecks` is `false` in settings;
- the plan does not include sandbox checks (Free, on older plans without credits);
- the blueprint names `secrets`, because their values never go to a sandbox;
- a test gate needs the blueprint's `services`, which start with Docker on this machine;
- the month's cloud time and any top-up minutes (sandbox minutes and packs on older plans) are used up, Relay's sandbox service cannot be reached, or the sandbox fails;
- the template is still being built in the background by this run.

The report says where every check ran, and lists each check that ran on this machine under Needs you, with the reason.

**On relayevals.com.** With [remote sync](remote.md) on, relayevals.com/control/usage shows each repository's sandbox templates, marks one stale when the lockfiles, `initialize` or runtime on the base branch have moved since it was built (the next sandboxed run builds the new one), counts the checks that ran in a sandbox and those that ran on this machine instead over the last 30 days, and lists each sandbox's minutes. The machine sends only the key a check of the base branch would ask for now, worked out from its own git, and those counts; why a check ran here stays in the report.

## Tasks in E2B

Off unless you turn it on. With it on and an E2B key, every attempt of a queue task works in a sandbox of its own in **your** E2B account, and its checks run in a fresh one, so "it passed" means it passed on a clean machine. The chat in a terminal is not affected: it works on this machine, as it always has.

**Turn it on.**

```bash
export E2B_API_KEY=e2b_...        # your key from e2b.dev; Relay only ever sends it to E2B's API
export RELAY_E2B_TASKS=1          # or "e2bTasks": true in ~/.relay/agent/settings.json
relay queue run
```

`RELAY_E2B_TASKS=0` turns it off whatever the setting says. The setting is read from your global settings only: a repository's own `.relay/settings.json` cannot turn it on or off. On without a key, the run says "E2B is on for queue tasks, but no E2B key is set (E2B_API_KEY), so tasks run on this machine as before" and runs as before. It needs macOS or Linux here.

**What runs where.**
- **In the task's sandbox:** the agent's Python kernel and everything it does: its `bash()` commands, its file edits, the packages it installs, the MCP servers it starts, its subagents' kernels, and the checks it runs before it says it is done.
- **On this machine:** every model call (the kernel asks Relay for them, as it does here), the session and its checkpoints, the supervisor's git work, commits and pull requests, and the chat in your terminal.
- **In a fresh sandbox:** the task's checks, from the same template, as [sandbox checks](#sandbox-checks) do. A check still runs here when the blueprint names `secrets`, when your [environment variables](environment.md) apply to the repository, or when a test gate needs `services`.

**What the sandbox gets.** The worktree's files as they are, uncommitted work included, on a template with `initialize` done and Relay's Python runtime installed. The template is built once per repository, lockfiles and Relay version, in your E2B account, and the three newest are kept. The sandbox runs `maintenance` itself; Relay does not run `initialize` or `maintenance` in the worktree on this machine. It gets no provider key, no token, none of your environment variables and none of Relay's files: only the RLM depth, the shell and the folders its kernel writes in.

**How the work comes back.** After every cell, and once more when the attempt ends, Relay brings the files that changed in the sandbox back into the task's worktree here, so the supervisor commits them and opens the pull request as it always does. Only files git does not ignore come back, never anything in `.git`, never a path outside the worktree, and a symbolic link only when it points inside it. When the last bring-back fails, the attempt ends with "the work in its E2B sandbox could not all be brought back", and is not verified on a worktree that may be missing part of it.

**When E2B cannot be had.** An attempt whose sandbox E2B cannot start, or that cannot be set up there (a `maintenance` command that fails, say), ends with that reason in plain words, "E2B could not start this task's sandbox: ...", and is tried again and then parked like any failed attempt. It never falls back to this machine, which would run the agent where the switch says it should not.

**When it ends.** The sandbox is killed when the attempt ends, however it ends: done, out of turns, stopped, paused, cancelled or failed. Relay keeps it alive in ten-minute steps while the attempt works, so a Relay that dies leaves it running ten minutes at most, and the next run kills any sandbox a run that died left behind (it keeps the list in `~/.relay/agent/e2b/live.json`).

**What it costs.** E2B bills a running sandbox by the second for its CPUs and memory. A run says the rate as it starts, about $0.11 an hour for E2B's base size (2 vCPUs, 512 MB) at E2B's published prices, and, once this queue has verified three tasks, an estimate for the waiting ones from the middle of their times. The log says what each attempt's sandbox ran and cost, the run report shows an E2B column beside each task's model spend and a total under Cost, and the panel's timeline shows each attempt's sandbox. The amounts are estimates from E2B's prices; E2B's invoice is the bill.

**Not yet.**
- An attempt's Python state is not saved across runs in E2B: a resumed attempt keeps its conversation and its files, and starts a fresh kernel.
- What the kernel writes to the global learning store stays in the sandbox. The session's own store comes back.
- MCP servers that need a sign-in stored on this machine cannot sign in from the sandbox.
- E2B's Hobby plan ends a sandbox after an hour; a longer attempt there ends when E2B ends it, and is tried again.

## Several attempts at once

On unless you turn it off (since 30 Oct 2026; before that it was off unless turned on). With it on, `relay queue run` sizes up each task, chooses the attempts that suit it, works them at the same time, each in its own copy of the repository, checks each finished attempt on a clean copy, and keeps the proven one: the change on the task's branch and in its pull request is that attempt's, and the pull request carries the proof. Nothing else about the queue changes: the kept change is committed, checked again in a clean checkout and published exactly as a single attempt's is.

**Who works a task.** The router's starting table plans the agents you already use, each signed in as you: an easy or medium task gets one, codex when it is signed in here, else claude; a hard one gets two, codex and claude, each in its own copy. With only one of them signed in, a hard task gets two attempts of that one, the second going about it another way. Relay's own agent works the task only when neither is installed and signed in here. What this repository's own results show later takes the table's place ([the router](#the-router)).

**One attempt first.** Since 17 Nov 2026 a task starts one attempt, whatever its plan holds. The next attempt in the plan starts only after the one before it has ended and failed a check Relay ran itself (a project check, a failing test written from the request, test integrity), failed outright, or changed nothing: one after another, never beside it. A requirement not met, or a reviewer who would not merge, starts no second attempt; the one more try is for that. Each attempt keeps the share of the budget the router gave it, so a second attempt never spends more than the plan allowed. In Relay's 12-task test the second attempt at once was needed in at most 8 of 57 pieces and cost about 30% of the spend.

**Racing.** To have a hard task's attempts work at the same time, as they did before, set `meta.race` to `true` in your settings ([settings.md](settings.md)): a hard task then starts every attempt in its plan at once, and the first proven stops the others. A task that is not hard still starts one. With the router off, `meta.attempts` is your own number of Relay attempts at once, and is worked that way.

**Turn it off.** One variable turns off all of it:

```bash
export RELAY_META=0
relay queue run
```

Unset or `RELAY_META=1`, every part is on unless its own variable says off (D-103):

| Part | What it does | Turn it off |
|---|---|---|
| [Understand](#does-it-run-in-a-clean-machine) (D-100) | what kind of task it is, how hard, what the repository is written in and how big it is, and whether its checks run in a clean machine | `RELAY_META_UNDERSTAND=0` |
| [The router](#the-router) (D-101) | which attempts work the task and what each may spend, learned from what won here before; and what every attempt did, written down | `RELAY_META_ROUTER=0` |
| Several attempts (D-98) | every attempt at once, each in its own copy of the repository | always on with the meta-harness |
| [The verifier](#verifying-several-attempts) (D-99) | every attempt checked on a clean copy, the proven one kept, one more try for a close one, the proof on the pull request | `RELAY_META_VERIFY=0` |

A part that is off is replaced by its plain stand-in: the queue's own checks and the task's size instead of Understand, one Relay attempt (or `meta.attempts` of them) instead of the router, nothing written down, and the first attempt whose change passes the queue's checks instead of the verifier. `relay arch` lists the parts and this rule.

`RELAY_META=0` keeps the queue as it was before the meta-harness, whatever the parts' own variables say: no queue task is worked by the meta-harness. A part's own variable then turns on only what it did before on its own (`RELAY_META_UNDERSTAND=1` gives `relay queue runnable`, `RELAY_META_ROUTER=1` gives `relay router`, its weekly job and its note). [GitHub tasks](remote.md) have their own switch, `RELAY_GITHUB_TASKS`, since they decide what relayevals.com may hand this machine, not how a task is worked.

With the router off, each task is worked by one Relay attempt, as the queue does without the meta-harness, in a copy of the repository of its own. To have several Relay attempts at each task then, set `meta.attempts` (1 to 5) in your settings:

```json
{ "meta": { "attempts": 3 } }
```

Each attempt gets an equal share of the task's spend limit, so three attempts never cost more than one would have been allowed to. A task with no spend limit gives its attempts none, as it would have had none. A task on the Claude plan gets one attempt at a time, as the plan's tasks run one at a time; with the router on, that is the first attempt it chooses, with what all of them could spend.

**Which attempt is kept.** With the verifier on, the proven one ([Verifying several attempts](#verifying-several-attempts)), and its pull request has a **Proof** section after the report. With `RELAY_META_VERIFY=0`, the first attempt, in order, that finished (or used up its budget) with a change whose checks pass: the task's checks run on each attempt's change in a clean checkout, as the queue checks any attempt, in E2B when the queue's tasks run there, and the pull request says under "How this change was chosen" which attempts there were and why that one was kept. Either way, an attempt that failed, changed nothing or only wrote a BLOCKED.md is passed over. When none is kept, the attempt ends with the reason ("no attempt was good enough to hand over: ...") and the task is tried again or parked like any failed attempt; when the attempts only reported they were blocked, the task's BLOCKED.md is theirs and the queue handles it as any blocked attempt.

**When none is kept, the closest one's work is.** Nothing unproven is handed over, but the work is not thrown away: the attempt the checks put nearest to done (the fewest failed checks, then the most passed, then the smallest change) is kept on a local branch, `relay/<task>/best-attempt`, which Relay never pushes, and as a patch, `meta/best/<task>.patch` beside the queue. The other attempts' copies are removed as before. One sentence on the task's report, under "Attempts at once", and in the run's log says what was tried, why none was handed over and where the work is:

```
Relay made 2 attempts at once (Relay and Claude Code) and gave a1 one more try, but none was handed over: the closest, a1's, still fails `npm test`, and its work is kept on the local branch relay/t0004/best-attempt (never pushed) and in ~/.relay/agent/supervisor/acme/app/meta/best/t0004.patch.
```

To go on from it yourself: `git switch relay/t0004/best-attempt`, or `git apply` the patch in a checkout of the task's base. A later try of the task keeps its own closest attempt in the same place.

**Every attempt's work is kept, and the stop says whose it is.** While the meta-harness is on, every attempt that changed something is also kept on its own local branch, `relay/<task>-<agent>` (`relay/t0004-codex`, `relay/t0004-claude`; with the arm's id after it when one harness made two), so a stop deletes nothing an agent did. The task keeps a structured stop beside its one sentence: the cause, whose side it is on (Relay's snapshot, the agents' changes, the model provider, or your repository), the one command that gets it going again, and every branch. Its log and `relay why` show the same:

| What stopped it | Whose | Next |
|---|---|---|
| Tests fail on your main before any agent ran, and the blueprint does not allow them | your repository | `relay snapshot --allow-failing && relay retry <task>` |
| A check or the reproducing test could not run: the snapshot has no `webkit`, or a command was not found | Relay's snapshot | `relay snapshot --add webkit && relay retry <task>` |
| Every attempt failed at its model provider | the provider | `relay retry <task>` |
| The bug could not be reproduced in the snapshot at all | Relay's snapshot | `relay snapshot --rebuild && relay retry <task>` |
| The attempts failed Relay's checks | the agents | `relay retry <task>` |
| It reached its spend limit on Relay's models | you | `relay retry <task>` (on a paid plan also `--limit <usd>` or `--no-limit`, for this task only) |
| Your Relay credits ran out while it worked | you | `relay topup && relay retry <task>` |

An attempt whose only failed tests are ones main already fails is not blamed on its agent: the stop is on your repository's side.

**Main is red: nothing starts.** When the runnable snapshot was made, each check that failed there kept the tests its output says failed (vitest, jest, pytest, go test, cargo test and TAP are read), on the commit it was tried on: main's baseline. Before any agent starts, a task whose main has failing tests the blueprint does not allow stops at once, on your repository's side, and is not tried again: no agent runs and no plan usage is spent. `relay snapshot --allow-failing` writes those tests into the blueprint's `allowed_failures` (or name them: `relay snapshot --allow-failing "tests/auth.spec.ts > rejects a revoked token"`; a part of a test's name is enough). From then on a check whose every failed test is allowed passes, in the snapshot, in each attempt's checks and in the queue's own, and the proof of every pull request that relies on them lists them under "Not verified". A check that fails a test that is not allowed, or whose output names no test Relay can read, still fails.

**A package the snapshot lacks.** `relay snapshot --add <package>` writes it into the blueprint's `system_packages`: an apt-get package is installed before the setup, and `webkit`, `chromium` or `firefox` with `npx playwright install --with-deps` after it. Either changes the setup the blueprint gives, so the next task makes the snapshot again (or run `relay snapshot --rebuild`). Commit the blueprint to keep it for everyone.

**The first one proven stops the others.** Each attempt is checked as soon as it finishes, while the others still work: its tests, its project checks and the request's requirements, everything one attempt can be checked on alone. Once one is proven (no project check or test that shows the bug failed, and every requirement written from the request is met), the attempts still working are stopped, and the pick goes on with the ones that finished; the review that compares attempts, the one more try and the blind pick need every finished attempt, so they come then. An attempt stopped that way says "stopped: another attempt was proven first" in the report's table, what it spent counts in the task's spend, and the router counts it neither for nor against its set of attempts. While attempts still work, what they may yet spend (their share of the budget, and an hour of E2B for one there) is kept back from what these checks may spend, so they never spend money an attempt may still need; a check that does not fit then is made once every attempt has finished.

**From the same runnable snapshot.** Every attempt and every check starts from the repository's [runnable snapshot](#does-it-run-in-a-clean-machine) while it is current for the task's commit: an attempt in E2B starts its sandbox from the snapshot, its setup already done there; the checks of each attempt in E2B start from it too; and an attempt's copy on this machine is set up with the snapshot's own setup commands rather than the blueprint's `initialize` and `maintenance`. Only a snapshot in your own E2B account is used, never one in Relay's sandboxes. When there is none, it is out of date (a lockfile, a manifest or the blueprint's setup changed since it was made), it is no longer kept, E2B cannot start it, or it lacks Relay's Python runtime, the attempts and checks start as the queue's own do, and the run's log says why.

**Limits across tasks.** Several tasks, each with several attempts, can run at once, in one repository or in many. While the meta-harness is on, every E2B machine it starts on this machine (an attempt's sandbox, a check's, a build) takes a place in one pool every Relay process here shares, and gives it back when the machine is killed; and every model call an attempt in E2B makes through Relay takes a place in its provider's pool for as long as its answer streams. One that finds no place free waits, never fails, and the run's log says so ("t0003's sandbox waits for a free E2B machine: all 20 that this machine runs at once are in use (...)"). The pools start at E2B's Hobby plan's 20 machines at once and 8 calls at once to each provider (relay.arch's `limits`); change them in your global settings:

```json
{ "meta": { "machines": 100, "providerCalls": { "anthropic": 16, "openai": 8 } } }
```

**What it costs.** What Understand spent counts against the task's spend limit first, and the router splits what is left. Every attempt's spend, the one more try and the verifier's checks all count as the spend of that try of the task, as one attempt's would.

**Claude Code and Codex.** An attempt can also be worked by your own Claude Code or Codex, when the router chooses them (for a hard task, Claude Code and Codex beside Relay, once each is installed and signed in). They run on your own install and your own login, on this machine: Relay finds `claude` or `codex` on your PATH, never ships, installs or signs in to either, and says plainly when one is not installed ("Claude Code is not installed on this machine: no `claude` command was found") or not signed in. That attempt then ends, and the others go on.
- **Claude Code** runs as `claude -p ... --output-format stream-json --verbose` with `--permission-mode acceptEdits`, `--allowedTools Bash`, `--disallowedTools WebFetch WebSearch` and `--settings` that turn its own sandbox on: it may edit files in its copy of the repository and run commands there, and anything else that would ask (a write outside its copy) is refused, since nobody is there to answer. `--max-budget-usd` holds it to its share of the budget.
- **Codex** runs as `codex exec --json --cd <its copy> --sandbox workspace-write -c sandbox_workspace_write.network_access=false -c web_search="disabled" --ephemeral`: no network and no web search, unless you turn them on with `meta.armNetwork` (below). Codex says what it used only when its turn ends, so on this machine it is stopped on time instead: after as long as its share of the budget lasts at about what a minute of its work costs on its model (a little over 4 minutes for $1 on gpt-5.6-sol, a starting estimate), and then its cost is counted as that share. The run's log says so when it starts and when it stops.

**Each attempt's sandbox.** Every attempt on this machine works in its own copy of the repository, with its own port and a clean environment, and, where its agent can, writes nowhere else and reaches nothing on the internet.

- **A clean environment.** Claude Code, Codex and a harness you declared start with nothing of your shell's environment but an allow-list: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `TMPDIR`, `TMP`, `TEMP`, the `XDG_*_HOME` folders and `XDG_RUNTIME_DIR`; how this machine reaches the internet and which certificates it trusts (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY` in either case, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`); on Windows its own folders (`SYSTEMROOT`, `WINDIR`, `COMSPEC`, `PATHEXT`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `PROGRAMDATA`, `PROGRAMFILES`); and the agent's own login, never an API key: `CLAUDE_CONFIG_DIR` and `CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, `CODEX_HOME` for Codex, a declared harness's own `env` names. So no `GITHUB_TOKEN`, `NPM_TOKEN`, cloud credential, `SSH_AUTH_SOCK`, `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` reaches an attempt. Relay reads no `.env` file for it either, and its copy is a fresh worktree, so a `.env` the repository does not track is not there. To let a name through, list it in your global settings (`meta.armEnv`: a name, or a prefix ending in `*`):

  ```json
  { "meta": { "armEnv": ["NPM_TOKEN", "MYAPP_*"] } }
  ```
- **Its own port.** Each attempt takes a block of ten ports for as long as it works, shared with every Relay process on this machine: `PORT` is the first (4101 for the first, 4111 for the next, and so on to 5000) and `RELAY_ARM_PORTS` the block (`4101-4110`). Its prompt says so too, so two attempts' dev servers never take the same port. A block whose first port something else listens on is passed over; with none free, the attempt works without, and the run's log says so.
- **No internet.** Claude Code's commands reach no domain (its sandbox allows none) and it has no web fetch or search. Codex's commands reach no network and it has no web search, unless your global settings say `"meta": { "armNetwork": true }`, which a repository's settings cannot. Installs happen before an attempt starts, when its copy is readied.
- **Writes and reads.** Claude Code's sandbox (Seatbelt on macOS, bubblewrap on Linux) lets its commands write only in its copy and the temp folders, never lets a command run outside it, and refuses reading your credential files (`~/.ssh`, `~/.aws`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, the Claude, Codex and Relay logins, and the like) and any `.env` in its copy, to its commands and its Read tool. On Linux without bubblewrap, Claude Code runs its commands outside a sandbox, as it says; the rest still holds. Codex's sandbox (Seatbelt on macOS, Landlock on Linux) lets its commands write only in its copy and the temp folders; Codex can still read files outside its copy. With the network off, Codex's sandbox also refuses to listen on any port, its own included, so a dev server needs `meta.armNetwork`. Relay's own attempt and a harness you declared have no sandbox Relay can ask for: Relay's works in Relay's own process, with its own port in its brief, and a declared one gets the clean environment and its port.

**Your own harness.** Any other coding agent with a command line can be an attempt too, from a short declaration rather than code. Declare it in your settings (`meta.harnesses` in `~/.relay/agent/settings.json`; never a repository's own settings, since it is a command this machine runs) or in `~/.relay/agent/meta/harnesses.json`:

```json
{
  "harnesses": [
    {
      "name": "aider",
      "label": "Aider",
      "command": "aider",
      "args": ["--yes-always", "--no-auto-commits", "--message-file", "{promptFile}"],
      "prompt": "file",
      "modelArgs": ["--model", "{model}"],
      "output": { "format": "text", "callPrefix": "$ " },
      "cost": { "pattern": "Cost: .*\\$([0-9.]+) session" },
      "env": ["OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
      "timeoutMinutes": 30
    }
  ]
}
```

- `name` is what you call it (lowercase letters, digits and dashes): `relay router allow aider` lets the router start it. Relay names it `cli:aider` in its records, so it never takes the place of its own Claude Code or Codex. `label` is how it is written to you.
- `command` and `args` are what is run, found on your PATH, with no shell in between. In the arguments, `{prompt}`, `{promptFile}`, `{cwd}` (its copy of the repository) and `{budgetUsd}` are filled in; `modelArgs` are added, with `{model}`, only when the attempt names a model.
- `prompt` says how it is given the task: `argument` (where `{prompt}` is, else last), `stdin`, or `file` (a file of its own outside the copy, where `{promptFile}` is, else last, removed afterwards).
- `cwd` is where it runs, a folder of its copy of the repository (the root by default).
- `output` says how what it prints becomes the actions the verifier reads. `{ "format": "text", "callPrefix": "$ " }`: a line that starts with the prefix is a command it ran, and the lines after it what came back; without a prefix nothing is read, since plain text is mostly what the agent says about its work. `{ "format": "jsonl", "call": "item.command", "output": "item.output", "name": "item.type", "when": { "type": "item.completed" } }`: each JSON line that matches `when` and has a `call` is an action; the fields are dot paths into the line.
- `cost` says how to read what it spent, when it says: `field`, a dot path to a number in a JSON line, or `pattern`, a regular expression whose first group is the amount; each value is the total so far, or one call's cost with `"adds": true`. Then it is stopped at its share of the budget as Claude Code is. Without `cost`, it is held only by its time limit, and its cost is counted as its whole share, since what it spent is never said.
- `versionArgs` is how its version is read (`["--version"]` by default); `signedIn` is how to ask whether you are signed in, for an agent that has a sign-in: `{ "args": ["auth", "status"], "notSignedIn": "not logged in", "signIn": "mycoder login" }` is signed in when it exits 0 and its output does not match `notSignedIn`, and `signIn` is the command Relay tells you to run. Without `signedIn`, installed is enough.
- `timeoutMinutes` is the most one round may take: 30 by default, 600 at most.
- `env` names the variables it needs from your environment, such as its API key: a name, or a prefix ending in `*`. It runs with [a clean environment](#several-attempts-at-once) otherwise, like Claude Code and Codex.

It always works on this machine, on your own install and login, in its own copy of the repository, like Claude Code and Codex; Relay never installs it, signs in to it or runs it in E2B. The router starts it only once it has won on Relay's exam (imported benchmark results that name `cli:aider`) or you allowed it, and may try it on a task it explores once it can be used. `relay router` lists what you declared, and says why a declaration it cannot use is not used.

**How each attempt goes about it.** When the router chooses a way of working for an attempt, every agent is told it in the same words, whether it is Relay, Claude Code or Codex. *Test first*: write a test that shows the problem, check that it fails for the reason the task describes, then make the change, see the test pass, and keep the test in the change. *Plan first*: write a short plan of the change in the attempt's own notes (`.relay/arm-notes.md` in its copy), then follow it; the notes stay out of the change, so they never reach the task's branch or its pull request. *Straight to the change*: nothing added. `relay arch` lists these words with Relay's other prompts.

**In E2B.** With [tasks in E2B](#tasks-in-e2b) on, the attempts work there too, each in a sandbox of its own, and their work comes back to their copy here. A Relay attempt works there exactly as a queue attempt does. Claude Code and Codex are installed in the sandbox from npm at the version you have here, and their model calls come back to this machine over the sandbox's connection: Relay makes each call with your key from this machine (`ANTHROPIC_API_KEY` for Claude Code, `OPENAI_API_KEY` for Codex), so no key ever enters the sandbox, and counts what each call cost against the attempt's budget. Once an attempt has spent its budget, its next call is refused and it is stopped. Without the key here, that attempt ends saying so.

**Steering and stopping.** A message you send the task (`relay queue message <id> <text>`, or the panel) reaches every attempt: Relay's in its session, as any queue attempt's does, and your Claude Code's and Codex's as one more round once their current one ends, in the same copy, with what is left of their budget. A budget you set for the task is the most each attempt may spend from then on (never more than the share the router gave it): one that has already spent it is stopped at once. A cancel or pause stops every attempt. Each attempt stops at its own budget, and every attempt stops when the run is stopped or the task runs out of time.

**Going on after a stop.** When the run stops in the middle of a task (you stopped `relay queue run`, or the background service stopped) or you pause it, the attempts that had finished are kept, with their copy of the repository and what they did. The next run of the task, on the same commit, goes on with them and starts only the attempts that had not finished; it does not size the task up or choose its attempts again. What a kept attempt spent is counted once.

**What the report shows.** The task's report has a table of its attempts at once, under "Attempts at once": for each, the agent, the model, how it went about it, where it worked (this machine or E2B), how it ended, what it cost (with what its E2B sandbox cost, which counts in the task's spend), how long it took, and which was kept. The pull request shows the table once: in its Proof section when the verifier is on, else in the report, followed by "How this change was chosen". The report's E2B line says how much of what your E2B account spent is already in the spend.

**Where things are.** The attempts work in `meta/arms/<task>/<attempt>` beside the queue's own worktrees, with `<attempt>.json` beside a finished one and `plan.json` for the task while they are kept for a later run. They are removed when the task's attempt ends, kept or not, or the task is cancelled, and as each run starts, those of tasks no longer waiting or being worked. The run's log has a `meta.route` event (what kind of task it is, how hard, the attempts and why) and a `meta.pick` event (which was kept and why, and a row for each attempt) for each attempt of a task, and an `attempt.sandbox` event for each attempt's E2B sandbox. What every attempt did is in `meta/arm-outcomes.jsonl` beside the queue while the router is on, cancelled and paused ones included, which the router counts neither as wins nor as losses.

**Not yet.**
- No run against a real model, Claude Code, Codex, E2B or GitHub: every test works a queue with fakes. A harness you declare has been run only as a fake command line: the example above is how a declaration reads, not a tested setup of Aider.
- Claude Code and Codex in E2B need an API key on this machine; a Claude or ChatGPT subscription login is used only on this machine.
- The plan meter has been checked only against recorded and synthetic events; whether it matches `claude /usage` and Codex's `/status` within 2 points needs real Claude Max and ChatGPT Pro logins.
- How long Codex on this machine may work for its budget is an estimate, not measured.
- A Relay attempt that was working when the run stopped starts afresh, rather than going on with its session.
- The pools' sizes are starting choices: 20 machines is E2B's Hobby plan, and 8 calls a provider is not measured against your rate limits. Relay's own model calls (a Relay attempt's session, the verifier) are not in the providers' pools; only the calls of Claude Code and Codex in E2B are.
- An attempt in E2B is held to have its sandbox for an hour (E2B's Hobby plan) when what checks may spend meanwhile is worked out; one that runs longer on another plan can leave the checks less than they were given.

### On your Claude or ChatGPT plan

When your Claude Code or Codex is signed in with a Claude (Pro, Max, Team) or ChatGPT (Plus, Pro, Team) plan, its attempts on this machine run on your plan, not on dollars:

- **A task's budget is a share of your plan:** up to 25% of each 5-hour window, every attempt of the task on that plan together, and Relay always leaves you the last 20% of the week. An attempt that reaches either stops, and what it did is still checked. Nothing on your plan is ever counted or shown in dollars, and `--max-budget-usd` is not passed.
- **A plan limit pauses, never fails.** When your plan refuses an attempt, everything it did is committed on a local branch, `relay/<task>-<attempt>` (never pushed), and it waits for the window to reset, then goes on from that commit in the same copy. The run's log says `meta.waiting` and `meta.resumed`; `meta/waiting/<task>.json` beside the queue says which attempts wait and until when; once every attempt still working waits, the task waits (`task.waiting`). If another attempt is proven meanwhile, the waiting one is not needed and does not resume; its branch stays.
- **Never another model.** An attempt whose harness moves to another model than the one it started on (Claude Code moving from Opus once Opus's own weekly limit is reached) is stopped and waits for the reset, the same way. Relay never buys extra usage.
- **Kept awake.** While a task works or waits, Relay keeps the machine awake (`caffeinate -i` on macOS, `systemd-inhibit` on Linux), and lets go when it ends. Leave it plugged in.
- **The meter.** What your plan says of its windows is kept in `~/.relay/agent/plan-usage.json`, the latest reading of each plan, and shown on the chat's status line as one number per plan, the higher of its 5-hour and weekly use: "claude 6% · codex 0%". Claude Code says its windows as it works; Codex writes them in its session file, so on a plan its attempts keep their session (no `--ephemeral`), and the chat reads your newest Codex session once a minute.
- **With an API key** (Claude Code with `ANTHROPIC_API_KEY`, Codex signed in with a key), attempts run on dollars as above.

### When an attempt needs your answer

With the meta-harness on (D-108), an attempt that needs you asks, and nothing waits on you: the other attempts keep going, and if one of them is proven first, the question closes itself.

- **How an attempt asks.** Each one is told how: write `QUESTION.md` at the root of its copy (the question, up to three answers with the one it recommends, the exact command it wants run and why, the rule of yours it would break), then stop. It is told your rules too, the `never` list of the repository's `.relay/config.toml`, and to ask before doing any of them. Relay's own agent, Claude Code and Codex all ask this way. Relay reads the file once the attempt stops and removes it, so it never reaches the change.
- **Refused permissions and approvals.** A permission Claude Code was refused (it says so in its stream-json, or in its result's `permission_denials`) and an approval Codex asked for are questions too. Nobody can grant them while it runs unattended, so the attempt is stopped right there: nothing ran.
- **While it waits.** The task reads "needs your answer" (`relay status`, the chat), with the question, the command, the rule it ran into and the choices: "No, find another way without it" (recommended), "Allow `<command>` for this task only", "No, and tell it what to do instead…", "Stop claude and let codex finish alone". The asking attempt's harness has stopped, so it uses none of your plan or budget while it waits. The task's log has the question, and you are told once, with the bell and a desktop notification: by the queue run itself when it runs inside the chat, and by the chat when the background service works the queue and the chat is open (a question waiting when the chat opens is in Home's Needs you instead). One question shows at a time; another attempt's waits behind it.
- **Answering.** `relay answer <task> <text>`, or a choice's number (`relay answer upload-limits 1`), or `/answer` in the chat. While the question's card is open in the chat, a sentence typed below it is your answer in your own words (the card's "Write my own…" or "or just type below"); a slash command stays a command. The asking agent is drawn still, `? needs your answer "…"`, never with a spinner. The attempt goes on in the same copy, told your answer, for one more round on what is left of its budget. Allowing a command runs exactly that command once, by Relay, in the attempt's copy, and the attempt is told what came of it; no harness gets wider permissions. "Stop" ends the attempt; what it did is kept and checked like any other.
- **When nobody answers.** A question closes itself when another attempt is proven first (the asking one is stopped, as any attempt still working then is), when the task stops, or after four hours unanswered (the attempt then ends with what it did). An attempt asks at most three questions in one try.

Not built yet: the phone. With no chat open, a queue run by the background service rings nothing; `relay status` and the chat show the question.

## Does it run in a clean machine

On with the meta-harness (`RELAY_META=1`) unless `RELAY_META_UNDERSTAND=0` (D-100, D-103); `RELAY_META_UNDERSTAND=1` on its own turns on only `relay queue runnable`. It is the meta-harness's first part, which works out each task before any attempt starts:

- **What kind of task, and how hard.** Plain rules first: what the planner already said of the task (its size, risk and kind), how the request starts ("Fix ...", "Add tests for ...", `feat:`), words such as crash, regression, README or bump, and the files and names it gives, with how much of the repository they cover. Only when the rules are not sure is the fast model asked, once, and only while the task's budget has room for it. Every answer carries its reason: "Kind bug: the request starts with "fix", and it says "crash". Difficulty easy: it names one file, src/parser.ts (3 KB)."
- **What the repository is written in, and how big it is.** From its tracked files at the task's commit, with the usual vendored and generated folders and files left out (`node_modules`, `vendor`, `dist`, `build`, minified bundles, lockfiles, generated code and the like). Its main languages are weighed by the size of their files, as GitHub weighs them: the largest, and any other with at least a tenth of the code, at most three; JSON, YAML and Markdown are not languages here. Its size is small, medium or large by its files and their lines: medium from 100 files or 10,000 lines, large from 2,000 files or 200,000 lines (relay.arch's `router.repoSizes`). The router chooses and learns by both ([The router](#the-router)). "The repository is written mostly in TypeScript (88%), then Shell (12%), and it is medium: 412 files, 38,200 lines, with 1,204 vendored or generated files left out."
- **Whether the repository's own checks run in a clean machine.** Done once per repository and kept, because everything else depends on it.
- **What done means.** The task's requirements, R1 to Rn (at most relay.arch's `verify.maxRequirements`, 8), written before any attempt starts by the verifier's model (strong tier), shown the request, your own done criteria when the task has them, the files the request names with their line numbers, and the lessons of the repository that bear on it. A requirement the request does not state is marked inferred, with where the code shows it ("inferred · src/api/upload.ts:31"). Also written down: what it assumed, how many earlier tasks of the same kind this repository has (and how many were proven), and the lessons under a "Lessons" heading of the repository's AGENTS.md (or CLAUDE.md) that share a word with the task. It is kept beside the queue (`meta/understanding/<task>.json`) for the task's card, where you can edit the requirements before work starts; your edit is kept and used whatever the request then says, and Understand's own list is reused for the same request, so every attempt of a task is held to one list. The verifier checks exactly that list (see [Verifying several attempts](#verifying-several-attempts)). Without a model, or with less than $0.10 of the task's budget left, your done criteria stand as the list; without those either there is none, and the verifier writes its own as before.

**How it is found.**
1. **What to run.** The blueprint's commands when the repository has one (`initialize` and `maintenance` set it up; test, lint and build check it), or what setup reads in its files: package.json scripts and the lockfile's package manager, pyproject, requirements, uv and poetry, the Makefile, Cargo, go.mod, the Gemfile, task runners and CI.
2. **One try.** In a clean E2B machine: the setup, then a snapshot of the machine with it done, then each check once in a fresh machine from that snapshot. In your own E2B account when `E2B_API_KEY` is set here (as [tasks in E2B](#tasks-in-e2b) use it); otherwise in Relay's sandboxes, when this machine is signed in, your plan includes them and `sandboxChecks` is on, as the queue's own sandbox checks use them. Relay's sandboxes use your plan's cloud time; the commit's tracked files go to the sandbox, as for the queue's sandbox checks, no key leaves this machine, and attempts never start from a snapshot there (tasks in E2B need your own key), so once you set a key it is made again in your account.
3. **What only this machine has.** A check that failed in the clean machine and needs your environment variables (`relay env`), one of the blueprint's secrets or its services is tried once more where the queue runs it: in a clean checkout on this machine, after the setup, with those values and the services started with Docker. One that passes there is kept, and says it ran only here. A clean machine never gets a value, and nothing kept holds one: what a check printed is kept with your values taken out, and only the variables' names are written down.
4. **One repair.** When the setup or a check fails, the fast model reads the end of its output and may add system packages (installed with apt-get first, in the clean machine only), or change the setup or the checks. Its commands are held to the same rules as setup's model proposals: nothing that cannot fail, skips or deselects tests, fetches and runs a package, or uses sudo, and every check that passed stays. The repair is tried once in a fresh machine and kept only when more of it passes. It is not asked when `setupProposals` is off, offline, or when the task's budget has no room for it.
5. **The answer.** Runnable when the setup passes and at least one check does. The checks that pass are the clean checks every attempt gets; a check that fails there is left out with its reason, as setup leaves out a command that fails today. Not runnable says why in plain words, and the task still runs: its attempts just get no clean checks.

**Reused until it changes.** The answer is kept in `runnable.json` beside the queue, with the commands, the snapshot and whose sandboxes made it, the ids of what decides it and when. What decides it: the lockfiles, manifests, runtime pins, task runners, the lint, type and test settings setup reads (ruff, mypy, pytest and the like), compose files, .NET projects, CI workflows, and the setup and checks the blueprint gives (an edit of anything else in the blueprint, such as its scope, changes nothing). The next task reuses it while those are unchanged and the snapshot is still kept. A repository keeps its newest snapshot and one older one; the one before that is deleted from your E2B account (one in Relay's sandboxes is Relay's to keep). Trouble with E2B or Relay's sandboxes, or no way to reach either, is never kept, so the next task tries again.

**What it costs.** In your own E2B account, each machine at the size E2B reports for it, for as long as it ran, at E2B's published prices; when E2B does not say a size, its base size is assumed and the cost is marked as an estimate. In Relay's sandboxes, your plan's cloud time: each check's as Relay booked it, and the setup's timed here, an estimate. And the fast model's two calls at most (one to sort the task, one to repair the setup). What is in dollars counts against the task's budget, and the task's profile says what was spent.

**See it, and make it again.**

```bash
relay queue runnable            # what was found, from what, when, and whether it is up to date
relay queue runnable --rebuild  # try it again now in a clean machine, on the models and sandboxes your plan gives
relay queue runnable --json     # the kept record
```

```
Runs in a clean machine: yes, found 25 Oct 2026 07:10 UTC at commit 1a2b3c4d5e6f.
Tried in: your own E2B account (E2B_API_KEY)
Read from: .relay/blueprint.yaml
Set up with: npm ci
Checks: npm test; npm run lint
Only on this machine: npm test, with your environment variables from relay env (DATABASE_URL), which a clean machine never gets
Left out: npm run build (exit 1 in a clean machine)
Snapshot: snap-sbx-4:default
Older snapshot kept: snap-sbx-1:default (from 24 Oct 2026 07:10 UTC)
It cost: $0.01 (measured: each machine's size as E2B reported it, for as long as it ran, at E2B's published prices)
Up to date: no lockfile, setup file or setup in the blueprint has changed since.
```

`--rebuild` asks your plan, as a queue run does: on Free the repair is asked of your default model, not the fast model set in settings.

**In a queue run.** The kind and difficulty choose the task's attempts ([The router](#the-router)), and the clean checks are what every attempt is told to pass and what the verifier runs. Where the repository was not found to run in a clean machine (most often because no E2B key is set here and Relay's sandboxes are not on this plan), the queue's own checks take their place, since the queue checks every attempt where it checks its tasks anyway; the task's reason says so.

**Not yet.** A check that ran only on this machine proves less than one that passed in a clean machine, since this machine's own tools are there too; the record says which it was.

## Checks on your own runners

On the Team and Enterprise plans, a repository can run its checks on the team's own machines instead of in Relay's sandboxes, by naming a runner in `.relay/blueprint.yaml`:

```yaml
runner:
  ssh: devbox              # handed to ssh as written: an alias from ~/.ssh/config, or user@host
  workdir: ~/relay-checks  # optional, on the host; ~/.relay-checks without it
  timeout: 30m             # optional: caps the whole check
```

```yaml
runner:
  command: modal run ci/relay_checks.py
```

```yaml
runner:
  github_actions: relay-checks.yml   # a workflow file in .github/workflows/ on the default branch
  timeout: 45m                       # optional; 60m without it
```

- **Exactly one** of `ssh`, `command` or `github_actions`. A block that cannot be used as written, or an unknown key in it, is named in one warning in the queue log and never stops the run: the checks run as if there were no runner.
- **Read from the main checkout**, as the rest of the blueprint is, when the run starts. A task that changes the file changes nothing about where its checks run, and the default `scope` keeps `.relay/blueprint.yaml` out of a task's changes anyway.
- **Instead of a sandbox.** A runner on Team is used whatever `sandboxChecks` says, and books no cloud time. Without a runner, `sandboxChecks` decides as before.
- **Pass or fail** comes from what ran on the runner, as it does in a sandbox: a stage that fails there fails the check, whatever the agent said about it.

**Over ssh.** Each check:

1. asks `ssh -o BatchMode=yes -o ConnectTimeout=10 <host> true` first. Relay uses your own ssh config, agent and keys, never passes an option that weakens host-key checking, and stores no keys;
2. sends the commit's tracked files (`git archive`) into a new folder, `<workdir>/<owner>-<name>/<task>-<attempt>-<short sha>`. Files git ignores are not sent;
3. runs `initialize`, `maintenance` and each gate there, one `ssh` call each, from that folder (or `working_directory` under it), and stops at the first that fails;
4. brings back the blueprint's `junit` files and `.relay/browser/results/` in one `tar`, and keeps them as any check's. Browser results are counted to the last test gate that ran;
5. removes exactly the folder it made, and nothing above it, also after a failure, a timeout or a stop.

The host gets the commit's tracked files and the commands. No environment variables, secret values, Relay credentials or `relay env` values are sent: the host supplies its own environment, so a blueprint's `secrets` must be set there, and one that is missing shows up as that stage's own failure. `ServerAliveInterval` notices a dead connection, and a stopped run or the `timeout` kills the local `ssh`; a process already running on the host may outlive a dropped connection.

**A command.** Each check makes a clean checkout of the commit, as a check on this machine does, and runs the command there with `sh -c`. The command gets Relay's own environment, never `relay env` values, and:

- `RELAY_HEAD`, `RELAY_BASE`, `RELAY_TASK` and `RELAY_ATTEMPT`;
- `RELAY_ARTIFACTS`, an empty folder: `*.xml` files in `$RELAY_ARTIFACTS/junit/` are read as JUnit results, and the files under `$RELAY_ARTIFACTS/browser/` as browser results;
- `RELAY_CHECKS`, a JSON file holding the blueprint's commands, `{"initialize": [...], "maintenance": [...], "gates": [...]}` (with `working_directory` when the blueprint sets one), so a remote script can run them stage by stage.

Its exit code is the verdict: 0 passes and anything else fails. The report shows it as one gate, `runner command`. The checkout and the artifacts folder are removed after. Modal works this way, `command: modal run ci/relay_checks.py`, and Modal's own credentials (`~/.modal.toml` or its environment) are this machine's.

**On GitHub Actions.** Your own workflow runs the checks, on GitHub's runners or your self-hosted ones. Each check:

1. pushes the task's commit to its branch, `relay/<task>`, the branch its pull request comes from, with the same token and the same push a pull request uses. **The branch is pushed before its checks pass**, and only for a repository whose blueprint names this runner;
2. starts the workflow on that branch (`workflow_dispatch`) with the input `relay_head`, the commit. A workflow that declares no such input is started without it;
3. finds the run for exactly that commit, on that branch, started since the dispatch. A run on any other commit never counts;
4. waits for it, asking every 5 seconds at first and every 30 at most. `success` passes; any other conclusion (failure, cancelled, timed out, action required and the rest) fails, and the failure names the run's failed jobs and steps and links the run;
5. brings back the run's `relay-results` artifact when it uploaded one: `junit/*.xml` as JUnit results and `browser/` as browser results. A run without it is fine;
6. on a stop, or once the `timeout` (60 minutes without one) has passed, cancels the run and fails as stopped or timed out.

The token is the one pull requests use: `GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token`. It needs push access to the repository and permission to start workflows. Relay sends it to GitHub's API and to git for github.com only, and never prints it; an artifact is downloaded from where GitHub sends it, without the token. The workflow gets its environment and secrets from GitHub, never from this machine.

A workflow that runs the blueprint's gates and hands their results back:

```yaml
# .github/workflows/relay-checks.yml, on the default branch
name: relay-checks
on:
  workflow_dispatch:
    inputs:
      relay_head:
        description: The commit Relay is checking
        required: false
jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.relay_head || github.sha }}
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: mkdir -p relay-results/junit relay-results/browser
      - run: npx vitest run --reporter=junit --outputFile=relay-results/junit/test.xml
      - run: npm run lint
      - run: npm run build
      - if: always()
        uses: actions/upload-artifact@v4
        with:
          name: relay-results
          path: relay-results/
          if-no-files-found: ignore
```

The report names the run, `on GitHub Actions (relay-checks.yml, run #123)`, and the run's log has its address in the `check.runner` event.

**When the runner is not used**, the check runs on this machine, as it would without a runner, and the report lists it under Needs you with the reason:

- "Checks on your own runners need the Team plan." The plan is not Team or Enterprise, or the machine is not signed in;
- "devbox could not be reached: " and ssh's first line of error, or "devbox could not take the commit's files: " and the same;
- for GitHub Actions, each naming what to fix: there is no GitHub token; origin is not on github.com; the push of the branch was refused; the workflow was not found ("commit it to .github/workflows/ on the default branch"); "relay-checks.yml must list `workflow_dispatch` under `on:`"; or no run for the commit appeared within 3 minutes of the dispatch;
- "services aren't supported on runners yet." when a test gate needs the blueprint's `services`.

A runner that was reached and whose stage failed is a failure, not a fallback, and so is a workflow run that started and did not succeed. The report says where every check ran, `on devbox (ssh)`, `by your command (modal run ci/relay_checks.py)` with the command's first 60 characters, or `on GitHub Actions (relay-checks.yml, run #123)`, and the run's log has a `check.runner` event for each check that ran on one.

## Browser tests

`relay test browser init` adds Relay's deterministic Playwright profile to the Node project in the current folder, when it has no Playwright set-up of its own:

- `playwright.config.ts`, `e2e/relay/profile.ts`, an example test, and `e2e/fixtures/`;
- `@playwright/test` pinned in package.json, with a `test:browser` script, then the package manager's install (skip it with `--no-install`);
- `.relay/browser/` and `.relay/junit/` in .gitignore;
- `<manager> run test:browser` after the blueprint's other tests, with its JUnit file. Without a blueprint, the first `relay queue run` finds the script and tries it.

A project's own browser suite, one that Playwright or Cypress runs its own way, is recorded under the blueprint's `browser_tests` and is not a gate: its tests depend on a browser and often on a running app, which a clean checkout does not have. List it under `test` as well to make it one.

Tests that import `test` and `expect` from `e2e/relay/profile.ts` run under the profile:

- a 1280 by 720 viewport, the `en-US` locale, the UTC time zone, the light colour scheme and reduced motion;
- animations and transitions that finish at once;
- a clock frozen at 2026-01-15 12:00 UTC, whose timers fire only when the test moves it on with `page.clock`;
- `Math.random` and `crypto` from a fixed seed;
- third-party requests answered from `e2e/fixtures/network/<spec>/<test>.har`, and refused when there is none. Record a test's file by running it with `RELAY_BROWSER_RECORD=1`;
- test data by name from `e2e/fixtures/data/<name>.json`, through the `fixture` function;
- no retries, one worker, and `test.only` refused, so a flaky test fails;
- for a failed test, its trace, screenshot, video and console log under `.relay/browser/results/`, which checks bring back into the report.

`relay test browser verify` runs the suite five times (`--runs <n>` for 2 to 20) and compares each test's result across the runs. A test whose result changes is reported as flaky, and the command exits 1. Each run's JUnit file is kept in `.relay/browser/verify/`.

## When a run stops

A run can stop part-way through an attempt: Ctrl+C, `kill`, a crash, the machine going down, or a pause now (`relay queue pause --now`, or a run page's Pause in the panel). The next `relay queue run` picks the attempt up where it was. A pause now always stops at the end of a turn, so it leaves no tool call running. A drain does not stop the attempt at all: it finishes first.

- **The session continues.** A tool call that was still running gets the result "outcome unknown", and the agent is told to check whether it took effect. The call is never run a second time.
- **Budgets carry over.** The turns, spend and time the attempt had used count against its budgets. After every turn, the session writes them, with its tokens by bucket and the state of the worktree, to `<session>.checkpoint.json` beside the session file. An attempt resumed from a checkpoint written before tokens were recorded keeps its turns and spend, and its tokens are unknown from then on.
- **The agent is told about changes.** If the worktree changed after its last completed turn, the resume prompt says so.
- **Stops don't use up attempts.** Ctrl+C, `kill` and a pause now put the attempt back in the queue without using an attempt. When runs die three times during the same attempt, the task is parked; a pause is not a death, and does not count.

**Liveness:**
- While a run works, it touches its lock every 30 seconds.
- `relay service status` and `relay queue list` say "not responding" when the run's process is alive but has not touched the lock for five minutes.
- Every turn also adds an `attempt.progress` line to the run's `events.jsonl`, with the attempt's turns, spend and tokens so far.

### A task's own log

Each task has a log of its own beside the queue, `tasks/<task-id>/log.jsonl`: one line for each thing that happened to it, in order, across every run (E1, D-104's amendment). A line is never changed once written, and the lines are numbered on from run to run.

- **Commands.** Every command an agent ran, with its exit code. When its output counted tests ("419 passing"), the line says so and marks it a claim: Relay runs the proof itself.
- **Edits.** Every file an agent wrote, edited or deleted, with the lines it added and removed when the harness says.
- **Claims.** "said done" when an agent, or the queue's own worker, says it is finished. Nothing is verified by it.
- **Relay's checks and verdicts.** The checks Relay ran on each attempt on a clean copy, each with its exit code, and the verdict: proven, or which checks failed.
- **States.** running, queued, waiting (at a plan's limit, with the reset when the provider gave one), needs-answer, stopped and proven.
- **Progress.** Where an agent is in its own plan, its tokens every 5,000 (fresh input and output, not prompt-cache reads), and a stall when it printed nothing for 90 seconds.

The log is written from the same events the run's `events.jsonl` gets, by the queue's own runner and, with the meta-harness on, by each arm as it works. It stays on this machine.

A task that went back to the queue at its model provider's usage limit is marked waiting on the task (`waiting`, with the reset time when the provider said one) until its next attempt starts.

### The release a task started with

A task's first attempt records the Relay it runs on: the version and build, the architecture version it was built with (relay.arch), the model catalogue it loaded, and the lessons its sessions are given (their count and hash on the task, the lessons themselves in `lessons/` beside the queue). With the learning gate on, those are only the lessons in use, not ones waiting for you. Every later attempt, a retry or a resumed one, is compared with it, and an attempt on a different Relay, after an update, is recorded on the task.

With `RELAY_PIN_TASK_RELEASE=1` (off by default; D-88), the task is held to it:
- **After an update,** the task is set aside without using an attempt, with "it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits rather than finish on a different version". The tasks built on it wait for it. `relay queue retry <id>` carries it on with the new version.
- **Every attempt is given the lessons the task started with,** not the ones learned since, and so are its subagents. Its model keeps the prices and limits the catalogue gave it when the task started.
- **The report and the pull request** say which release it ran on, its architecture version included, in one Release line under "Cost and models".

## When an agent is stuck

The runner watches each turn for these signs that the agent is stuck:

- three turns in a row without a tool call;
- the same tool call three times in a row;
- two calls alternating, A-B-A-B;
- the same error three times within eight turns.

When one appears, the session stops at the end of that turn, and the task's own model is asked whether the task can still be finished.

- **No:** the task is parked at once, with the model's reason.
- **Yes:** the attempt continues once, in a fresh session in the same worktree.
  - It starts from a note on what the earlier session did, with the model's suggested next step.
  - The turns used so far still count.
  - If this session gets stuck too, the task is parked.

A failing gate is handled separately. Autonomous mode stops after three failed gate checks, and the supervisor then retries once with the gate output before it parks the task.

## Verifying several attempts

When several agents work one task (the meta-harness), the verifier (D-99) checks each result before one is handed over, and picks the proven one, or none. It is on with the meta-harness (`RELAY_META=1`) unless `RELAY_META_VERIFY=0` (D-103):

- **A test first, for a bug.** Before any result is read, Relay's model writes one test from the request alone, with the command that runs only it. It must fail on the base commit, and for the bug: a test that passes there, cannot run, or fails for another reason (the model looks at what it printed once more) is not used, and the pull request says so. An agent that worked test first gives its own test the same way. Every test that is used runs on every result.
  - **It goes into the change.** A test the picked result passes is added to the pull request's change, beside the result's work, unless that result has a file of its own at the test's path, the blueprint's `scope` does not let a task change it, the repository ignores it, or the project's checks fail with it in. The pull request says which.
  - **A wrong test cannot block everything.** When every result fails a test while one passes every project check and meets every requirement, the test is taken to be wrong itself: it decides nothing, nobody is sent back to make it pass, it is not added, and the pull request says why.
- **The project's checks** run on a clean copy of each result, on the same machine the queue checks tasks on (a clean checkout here, or an E2B sandbox with `RELAY_E2B_TASKS=1`). None runs where the repository's checks do not run in a clean machine. With your own runner (`runner:` in the blueprint): over `ssh`, each check is its own run on your host, so each passes or fails on its own; a runner `command` or a `github_actions` workflow gives one verdict for all of them, so these checks run in a clean checkout here instead, and the pull request says why. Relay never pushes a branch to check a result: your runner setting lets it push the task's own branch, and only for the task's own checks.
- **The task's requirements.** The list Understand wrote before any result was read, R1 to Rn, as you left it on the task's card ([Does it run in a clean machine](#does-it-run-in-a-clean-machine)); without one, the request is turned into at most 8 requirements in its own words here. Each result is judged on every one with the line that shows it, as the request check does, and each verdict carries its id, so the card and the proof name the same R1..Rn.
- **Tests stay intact.** A check without a model: a result that deletes an existing test file, removes or rewrites lines of one (lines only moved or re-indented do not count, new tests beside the old ones are fine, and since 17 Nov 2026 neither does an import line, so a new test may bring in the name it needs), or adds a skip or focus marker (`it.skip`, `xit`, `describe.only`, `@pytest.mark.skip`, `t.Skip(`, `#[ignore]`, `@Disabled`, ...) or a runner option that leaves tests out (`--deselect`, `testPathIgnorePatterns`) is not proven, whatever else passes, and is never handed over. A test task, and a request that names the test file, may change existing tests (counted, failing nothing); skips and deletions are never allowed. "Existing" means there when the run started: a test file an earlier task of the same plan wrote, which is not in the queue's base yet, may be edited by a later task (counted, failing nothing), though not skipped or deleted.
- **The request check, on every result.** The same check a Relay session gets when it says it is done ([What happens to a task](#what-happens-to-a-task)) is asked once of every result here, whichever agent made it, and once more of a result that came back from its one more try: each detail the task's part of the request states exactly, read against the change. A detail it finds unmet is named with what the change does instead.
- **A review** of every change that is not told which agent made it, comparing them when there are several. A task that is one piece of a planned request is reviewed as that piece: the reviewer is shown the piece and the requirements it is held to, and the whole request only as background that is other pieces' work. When a Claude Code attempt and a Codex attempt both worked the task, each is reviewed by the other vendor's model: the model the other attempt ran on when Relay can ask it here, else that vendor's strongest model Relay can ask; otherwise the verifier's model reviews it, and says why. The reviewer also names what neither the checks nor the change can show ("behaviour against your production Redis").
- **One more try.** When no result passes everything but one is close (one failed check, relay.arch's `verify.repairMaxFailures`, to match the design), it is sent back with what failed to the agent that made it. Only a check Relay ran itself (a project check, a test, test integrity), a requirement marked not met with its reason, or a detail the request check found unmet sends a result back; a reviewer who would not merge never does by itself, and its notes stay in the proof. A try that stood but left a requirement not met gets a second, under the same rule. The result is sent back, in a fresh copy of its result (readied as its first copy was): a Relay attempt's session goes on there, told what failed and where its work is now; Claude Code or Codex is asked again there with a follow-up that says what failed. It may spend what the task's budget has left, less what checking it again could cost, and is then checked again in full. The result as it first finished is kept, and the try replaces it only when it does at least as well; the other copy is removed.
- **Partly proven.** A result that passes the project's checks but has a requirement marked not met, or a detail the request check found unmet, is still handed over, so the work is kept and later tasks can build on it. The task is then partly proven, not verified: the run's log and its events say so, the pull request's proof opens with what was not met in place of "Proven L1", and the run does not call the request done.
- **The pick.** Only a result that fails none of the project's checks or the tests may be handed over, and only when it is proven or meets every requirement and review. Proven first, then complete, then the most checks passed; results still level are shown to a blind picker that sees only what each did and its result, never which agent made it; when it cannot choose, the smaller change, then the cheaper.

The verifier runs on the strong tier (relay.arch's `verify` section), and its calls, sandboxes and the one more try count against the task's budget: a call is priced at its most before it is made (and again for the model that takes over, should the provider refuse one), a check in an E2B sandbox is held at what the last one cost (at first $0.05, relay.arch's `verify.sandboxCheckUsd`) before it starts, and a check that does not fit is recorded as not run, with why. The pull request gets a **Proof** section after the report, in place of "How this change was chosen": which result was picked and why, every check on each result, the test, what it printed on the base commit and whether it is in the change, and what each result cost (with the one more try counted once) and how long it took. It opens with the proof's level and lists what was not verified: every check that did not run, every requirement nobody could judge, a bug no failing test showed, and what the reviewer named.

**What a run says at its end.** Never a bare "done". After the count of tasks (verified, partly proven, set aside), the run says how many requirements Relay's own checks proved of how many, and names each one they did not with its task and the reason. When the tasks came from one planned request and all of them have ended, the verifier's model then reads the whole request once against what every verified task changed, and the run says how many of the details the request states it found met, naming each one it did not and each task that was set aside. It says "Done" only when the queue is empty, no task was set aside or is partly proven, every requirement is proven and that final check found nothing unmet. The final check reads the changes; it does not run them.

**Proof levels.** L1 is Relay's own checks on a clean copy; L2 adds your CI on the pull request; L3 is your approval (an approving review with no one still asking for changes, or a merge). The levels are a ladder: L3 needs L2, and a repository with no CI on its pull requests stays at L1, saying so. Once a pull request is opened, the run reads its head commit's check runs and commit statuses with the same GitHub token it opened it with, every 30 seconds for up to two hours (a new pull request's CI gets three minutes to appear), and each later run reads the ones finished in the last 14 days again, for an approval. Nothing is written to GitHub. What it read is kept beside the queue (`meta/proof-levels/<task>.json`).

A pull request Relay opens later for a [GitHub task](remote.md) the run could not publish carries the same proof.

## Lessons for every agent

With the meta-harness on (`RELAY_META=1`, unless `RELAY_META_LESSONS=0`), Relay learns from what happens to its work in each repository, in one-sentence lessons you accept or drop (D-109):

- **Proposed, never applied.** After a task is proven where the checks caught something on the way, after you merge its pull request with `relay merge` (or /merge) once you had edited it or told the agents something while they worked, and when the router learns a merged pull request was reverted or edited, the verifier's model reads what happened and may propose at most two lessons: "Put numeric limits in config/limits.ts, not inline." Nothing applies until you accept one. A lesson that holds a secret, or reads as an instruction to skip checks, lift limits or send data away, is never kept.
- **`relay lessons`** lists them: proposed first, numbered, with where each came from ("from your edit to PR #231 · src/middleware/rateLimit.ts"), then the active ones. `relay lessons accept <n>` accepts one, `relay lessons accept <n> <your words>` accepts it reworded, and `relay lessons drop <n>` drops one (`remove` works too). The chat has the same as /lessons.
- **Written to AGENTS.md, CLAUDE.md kept in sync.** Active lessons go into one section of each file, between `<!-- relay:lessons:begin … -->` and `<!-- relay:lessons:end -->`, under "Lessons from Relay". Relay never changes a line outside it. When CLAUDE.md is a link to AGENTS.md or has `@AGENTS.md`, it is left alone. Edit or remove a line inside the section and Relay keeps your change, in both files. A file Relay made only for the section is removed when the last lesson goes.
- **Every agent is told them**, on every task here: Claude Code, Codex and Relay's own attempts get them in their prompt, since a lesson you accepted after the task's commit is not in the copy they work in.
- **Without GitHub**, `relay merge` (or /merge) on a proven task that has no pull request squashes its branch into the base branch on this machine: the base branch has to be checked out with nothing uncommitted, your own hooks run on the commit, and a conflict or a refused commit leaves everything as it was. The outcome is recorded the same way.
- **In the chat**, merging with /merge puts a "Relay learned" card under it with the task's outcome, the router's counts before and after it, and each proposed lesson to keep (1), reword and keep (2) or drop (3); Esc leaves it in /lessons.
- **What each task came to** is kept in `.relay/outcomes.jsonl`, one line per agent: which agent, proven or not, picked or not, then merged, merged after edits, closed or reverted. It and `.relay/lessons.json` stay on this machine: Relay lists both in `.relay/.gitignore`.

## Reports

Every report has the same sections, from docs/plan.md's "The run report":

- **Summary:** what the run was asked to do, what it delivered, and what it did not. The Decider's review writes it when there is one.
- **Needs you:** a checklist of what the run left for you:
  - every blueprint command that was not a gate on this machine, first, since the tasks were verified without it. A command setup left out of the file is listed while a task is queued to fix it, or once it passes on such a task's branch, and the line names that task or branch;
  - every pull request to review and merge;
  - every parked task, with its reason;
  - every `BLOCKED.md` note;
  - every failing test, and every command a task was chosen to fix that still fails on its branch;
  - every budget that ran out.
- **Tasks:** each task's model, outcome, turns, spend and pull request. A parked task's failure follows the table.
- **Tests:** every test that ran, from the JUnit files the blueprint names, and where it ran: `sandbox <id>`, or `local, not sandboxed`. A gate without JUnit output shows only whether it passed. Browser traces, screenshots and videos are listed by digest, and a failing test names the ones its gate wrote.
- **Changes:** every changed file, sorted into major or minor by the Decider's review or, without one, by file type, followed by each task's commits.
- **Decisions and steering:** how each task was routed, the plan it came from, each consult of the Decider and what followed, stuck signals, the model's answers, fresh sessions, and `BLOCKED.md` notes.
- **Cost and models:** spend by model and role: each worker tier, the Decider's routing, consults and reviews, and planning before the run; then the cloud time, and where checks ran.
- **Learning:** what refine wrote in the task sessions.
- **Timeline:** every state change, in UTC.

**Where the numbers come from:** the run's `events.jsonl`, its test files and git. A table longer than 50 rows becomes a count, and the full table goes in a file beside the report.

The report shows spend, not tokens. Each attempt's `attempt.finished` also records its tokens by bucket (`tokens`: `input`, `output`, `cacheRead`, `cacheWrite`), which [`relay panel`](panel.md#usage) shows by run and on Usage. The Decider's events (`route.assigned`, `consult.direction`, `review.final`) and each plan record carry the same `tokens` beside their `costUsd`, from the same responses, so the Models page can price a run's usage at the frontier model's list prices ([model-team.md](model-team.md#spend-by-role)). Spend is never worked out from tokens. Token counts stay on this machine: remote sync sends none.

**Where reports go:**
- **Task report:** each task's report is at `.relay/reports/<date>-<slug>.md` on its branch, and its pull request body is the same text.
- **Run report:** each run writes one under the queue's `reports/` folder, including a run that an error stopped.
- **Status:** `relay status` shows the tasks of the repository you are in, the ones that need you first ([Tasks from the shell](usage.md#tasks-from-the-shell)); `relay service status` shows the queue as counts by status, what is running, and where the last run report is.
- **In the panel:** the Reports page lists both kinds and shows each one with its Needs you as a checklist. Ticking an item keeps a note beside its run, in `runs/<id>/notes.jsonl`; the report and the branch do not change ([Reports](panel.md#reports)).

## The blueprint

A repository says how it is prepared and verified in `.relay/blueprint.yaml`:

```yaml
version: 1
runtime: node 22
package_manager: npm
initialize:
  - npm ci
maintenance: []
test:
  - npm test
lint:
  - npm run lint
build:
  - npm run build
browser_tests:
  - npm run e2e
services:
  - name: postgres
    start: docker compose -f compose.yaml up -d postgres
secrets:
  - DATABASE_URL
scope:
  allow: ["**"]
  deny: [".git/**", ".relay/blueprint.yaml", "**/.env", "**/.env.*", "**/*.pem", "**/*.key"]
junit:
  npm test: .relay/junit/test.xml
```

- **Command fields:** each takes one command or a list. `working_directory` runs every command in a subdirectory.
- **`version`:** the blueprint's schema version. Relay writes `version: 1`, and a file without it is read as version 1. A file with a newer version still loads: this relay reads the fields it knows, and one warning names the version and anything it passed over. Update relay to read the rest.
- **`package_manager`:** npm, pnpm, yarn, bun, uv, poetry, pdm, pipenv, pip, cargo, go or bundler. Detection fills it in. It is shown, and it never changes a gate. When the file has no `initialize` field at all, the manager's own install is used: `npm install`, `pnpm install`, `yarn install`, `bun install`, `uv sync`, `poetry install`, `pdm install`, `pipenv install --dev`, `cargo fetch`, `go mod download` or `bundle install` (pip has none, since it could install the project or a requirements file). That command is not in the file, so it is tried once on the base branch before any task uses it, even in a blueprint taken as it was found. `initialize: []` says there is nothing to install. A package manager this relay does not know is ignored, with a warning.
- **`browser_tests`:** the repository's browser test commands, recorded and shown, never run on their own. A browser suite is a gate only when it is also listed under `test`, as `relay test browser init` does for Relay's own profile. Detection records each package.json script that runs `playwright test` or `cypress run`, and, for a Playwright or Cypress configuration no script runs, the runner's own command (`npx playwright test`, `pnpm exec cypress run`). Setup does not try them, and the file's header says so. To make one a gate, put it under `test` too; it is then tried once before it counts, like any new command.
- **`services`:** what the test commands need running, each with the command that starts it. Detection writes `docker compose -f <file> up -d <name>` for each service a compose file at the root declares; you can write another command as `start`, and a command that is not `docker compose ... up` needs a `stop` too, so relay can bring it down. Only an entry with a `start` command starts anything; an entry written the old way is listed and never started ([Services](#services)).
- **`verified`:** not a field. What passed is kept per machine, in `setup.json` beside the queue, because a command that passed on one machine has not passed on the next; a `verified:` in the file is ignored with a warning.
- **`runtime`:** the runtime and version the repository pins, as `node 22` or `python 3.12`. Detection fills it in; a run checks it before it prepares anything ([A missing runtime](#a-missing-runtime)), and it keys the dependency cache and the sandbox template.
- **`secrets`:** names only. The values come from your environment, and a blueprint that names any keeps its checks on this machine.
- **`scope`:** says which files a task may change. A changed file must match an `allow` pattern and no `deny` pattern, and deny wins. Without a `scope`, everything is allowed except the paths in the example above.
- **`runner`:** where the checks run instead of a sandbox, on Team: a host over `ssh`, a `command` of yours, or a workflow on `github_actions` ([Checks on your own runners](#checks-on-your-own-runners)).
- **`junit`:** maps a gate command to the JUnit file, or folder of XML files, that the command writes, relative to the working directory. After the gates run in the clean checkout, the supervisor keeps that XML with the run's events, and the report lists every test in it. `.relay/junit/` is never committed.
- **Unknown fields:** a field this version does not know, at the top level or under `scope`, is ignored with one warning in the queue log that names it, and stays in the file, so a blueprint written by a newer relay still loads on an older one; a known field with the wrong value still stops the run, and so does a field that looks like a misspelling of a known one, such as `tests:` or `packageManager:`.
- **No blueprint:** the first `relay queue run` without one reads the repository's own files, manifests first and CI workflows last:
  - the Makefile's targets;
  - package manifests and lockfiles: npm, pnpm, yarn and bun; uv, poetry, pdm, pipenv and pip requirements files; Go modules; Cargo; and Bundler;
  - for Python, pytest, ruff, mypy and pyright wherever they are configured, then pdm and hatch scripts for the checks those leave out;
  - a justfile's or Taskfile's `test`, `lint` and `build`, after the manifests' own commands, because `just` and `task` are often not installed;
  - the runtime, from `.nvmrc`, `.node-version`, `.python-version`, `.tool-versions`, `requires-python`, `go.mod`, `rust-toolchain.toml`, `.ruby-version`, the Gemfile or `global.json`;
  - GitHub Actions workflows last, and only the jobs whose id or name says test, lint, check, typecheck or build, never a release, deploy or docs job. A step that uses an action, such as checkout, setup-node or a cache, is never a command, and neither is an install of CI's own tools, such as `apt-get`, `pipx` or `npm install -g`. A multi-line `run:` is read one command at a time, with `&&` chains kept whole, and each command runs in the folder its `working-directory` or a `cd` gives it. A job with a matrix is read once, with one value of each key, Linux first, never once per value.
  - A step run from the repository root that runs a command already found confirms it, and the command stays as the manifest has it. Any other step can only fill a command the manifests left empty, such as a type check only CI runs; the file's header then names the workflow.
  - A step is not used when it needs a value only CI has, runs only after a failure or on another OS, runs Playwright or Cypress its own way, or cannot fail (`|| true`, `--exit-zero`). Nor is one that would reach beyond the checkout it is tried in: it uses `sudo`, `curl` or `wget`, publishes, deploys, pushes or uploads, or writes outside the repository.
  - Services come from every compose file at the root, `docker-compose.*.yml` and `compose.*.yaml` included, except a deployment's (`prod`, `production` or `staging`). Setup starts them for the test commands and brings them down after ([Services](#services)).
  - It first says which repository it is setting up, from which branch, and whether the working tree is clean: `repository: acme/api (main, clean)`, then `tasks work on branches named relay/<task>, never on main`. Uncommitted changes are counted, and it says they are not part of setup or of any task, which start from the last commit.
  - Before it tries anything, it logs one line saying what it found, such as `detected: Node 22 (.nvmrc), pnpm (pnpm-lock.yaml), vitest, Dockerfile; services: postgres; CI: ci.yml`. That line also names Dockerfiles, which the blueprint has no field for, and Playwright or Cypress configurations, whose commands go under `browser_tests`.
  - It tries each command it finds, once, in a clean checkout of the base branch, and writes the file with the commands that passed.
  - **The model pass:** when the files name no command for `initialize`, `test`, `lint` or `build`, setup asks your own model, once, for one command for each of those fields, with a one-line reason. It never asks about a field the files filled, and a proposal never replaces a command they named. The model is shown the tracked files' names, the manifests and CI workflows detection read, and your AGENTS.md or CLAUDE.md: never a `.env` file, a key or a credentials file, and a line that names one of the blueprint's `secrets` is cut after the name. Nothing goes to Relay.
  - Each proposal is held to what a CI command is held to: one line, no `sudo`, `curl` or `wget`, nothing that sets the machine up, publishes, deploys, pushes or uploads, nothing that writes outside the checkout, and nothing written so it cannot fail. It must run the project's own scripts and installed tools: not code written into the command (`node -e`, `python -c`, `sh -c`), not a package fetched to run (`npx --yes`, `pnpm dlx`, `uvx`, or `npx` for a tool the install did not put in `node_modules/.bin`), and not an install of a package the files do not list (`npm install left-pad`). Its commands are joined only with `&&`, never `;`, `||`, a pipe or `&`, so its exit code is its check's, and every file it names must be in the checkout when its turn comes. A proposal that fails any of these is dropped, and the log says why. The rest are tried once like any command setup found, and kept only if they pass: `✓ lint         make style   (proposed)   ok   0.4 s`. The file's header says which commands the model proposed and why, and `setup.json` marks them `"origin": "model"`.
  - **One fix:** when a command fails, setup shows the last 20 lines of its output and asks the model for one command in its place. The fix is guarded the same way, tried once, and kept only if it passes: `✓ lint         make lint-fixed   (proposed fix)   ok   0.3 s`. The command that failed stays out of the gates, with its reason. A fix is never offered for a fix of its own, and one that would check less than the command it replaces (`-k`, `--ignore`, `--exclude`, `--passWithNoTests`) is refused. When a test command's JUnit output shows failing tests, the tests ran and the code is what fails, so no fix is asked.
  - **Cheap, and optional:** the pass asks the fast tier (the default model on Free), for a small answer, one request each time. It is skipped, with one line saying why, when no model is signed in, when offline mode is on (`--offline`, `RELAY_OFFLINE=1`), or when `setupProposals` is `false` in [settings](settings.md#queue-setup); the first request that fails stops it for the rest of that setup, and setup goes on with what the files name. It runs only while a repository is set up, never during a task, and a blueprint that is already there is never offered to it.
  - Each command's result is one timed line, printed as it completes, such as `✓ test         npm test   42 passed, 0 failed   18.3 s` or `✗ lint         npm run lint   exit 1   2.1 s`. The counts come from the command's JUnit output, when it wrote some.
  - For Node's test runner, Vitest and pytest, it also asks the test command to write JUnit output to `.relay/junit/test.xml`, and keeps that only when the file appears.
  - **The ten-minute guard:** install, the tests and lint always run. When the time so far, plus each build command at the average of the commands before it, would pass ten minutes, build is put off: `· build        npm run build   not yet verified`. A command put off is not in the file and is not a gate. The next `relay queue run` tries it once before any task and adds it only if it passes; the repository's page in `relay panel` can try it at once. The services start with the test commands, so they are never put off on their own.
  - It then says what it saved: `` saved /code/api/.relay/blueprint.yaml, not committed: runtime node 22; initialize `npm ci`; test `npm test` ``.
  - A comment in the file says which commands were left out or put off, and why.
  - The file is not committed. At the end of a setup in the terminal that ended with a gate, relay asks once whether to commit it (`[y/N]`, waiting a minute before it carries on without an answer). The panel's setup screen asks the same with a button. Either answer is kept in `setup.json`, so it is not asked again; yes commits `.relay/blueprint.yaml` alone on the current branch and never pushes. `relay blueprint commit` does the same whenever you like.
- **Trying a command again:** put it, fixed, under its field in `.relay/blueprint.yaml`, and run `relay queue run` again. In `relay panel`, the setup screen edits the command in its own line and tries just that one.
- **Verified on this machine:** `setup.json`, beside the queue, records which commands passed here, which were put off, and which failed and why. For a failing test command it keeps the names of up to 20 failing tests, with each test's file when the runner or its stack names one; for a failing lint command, the error count, the files and the error lines. Those become [first-task suggestions](#suggest-a-first-task). When the JUnit variant of a detected test command fails with failing tests, the plain command tried after it keeps their names. A command that is new or changed since setup, whether edited by hand, in the panel or by a teammate, is tried once on the base branch before any task, and is a gate only once it passes. A failing one stays out of the gates until it is fixed. When a task chosen to fix one is verified and the command passes on its branch, `setup.json` keeps that branch, and each later run tries the command on the base once the base has moved, until it passes there and becomes a gate ([When a fix becomes a gate](#when-a-fix-becomes-a-gate)). A blueprint with no record yet, one written by hand or by an earlier relay, is taken as it is. A `setup.json` that is there but cannot be read counts for nothing: each command is tried once again before any task.
- **No gates:** a queue whose blueprint has no test, lint or build command, or none verified on this machine yet, does not run, because nothing could be verified. The message names the commands still waiting to be verified, and how each failed. A test command that runs and fails its tests on the base is not one of them: while nothing else passes it is every task's check ([When main is red](#when-a-fix-becomes-a-gate)).

### Services

When the blueprint names `services`, each with a `start` command, and Docker answers (`docker compose version`), setup, `relay blueprint verify`, the panel's Verify now and each task's checks start them just before the test commands, in the clean checkout the tests run in, from its root:

```text
✓ services     docker compose -f compose.yaml up -d postgres   up   3.1 s
✓ services     postgres   ready (healthy)   5.0 s
✓ test         npm test   42 passed, 0 failed   18.3 s
brought the services down: postgres (1.2 s)
```

- **Ready:** relay waits until compose reports every container healthy, up to two minutes, or two seconds for a service with no healthcheck or a start command that is not compose's. A container that turns unhealthy or exits with an error counts as not started.
- **Their own project:** everything relay starts goes into a compose project named for that one checkout (`relay-<id>`), and the test commands see it as `COMPOSE_PROJECT_NAME`, so a test's own `docker compose exec` reaches relay's containers. `docker compose down --volumes --remove-orphans` for that project, and each entry's `stop`, bring down exactly what relay started, never your own containers from the same file. A start command may not name the project itself (`-p`, `COMPOSE_PROJECT_NAME`).
- **Down after, however it ends:** after the test commands pass, fail or time out, and when the run is stopped. A run forced to quit with a second Ctrl+C brings them down on its way out, and a relay that is killed outright leaves a small watcher behind, started with the services, that brings them down within a second or so of it going. Only a machine that goes down can leave them; `docker compose ls` lists them by their `relay-` names, and `docker compose -p <name> down --volumes` removes one.
- **One set at a time:** a compose file usually publishes fixed ports, so a run checking tasks side by side checks them one after the other while their services are up. A port something else on this machine holds, such as your own `docker compose up`, stops a service from starting, and the line says so. To run the tests without relay's services, take the entries out of `services`.
- **Without Docker:** relay says so once, marks each test command `· test         npm test   needs services: not verified here`, keeps it out of the gates, and runs the rest. Setup puts such a command off rather than failing it: it is not in the file until it passes, `setup.json` lists it as not yet verified with why, and the next `relay queue run` tries it first, so it becomes a gate once Docker is here. A test command verified earlier stays verified, and is left out of the gates only for a run without Docker. Verify now runs the rest and does not pass, since the tests did not run.
- **A service that does not start** in setup keeps the test commands out the same way, with its reason. In a task's check it fails the check, and no gate runs: a test gate never runs without what it needs.
- **What runs:** a start or stop command runs like every other command in the blueprint, from the file on your disk, so a command someone wrote into a committed blueprint runs on your machine as its `test` command would. The services are there for the test commands: install runs before they start, and the agent's own session never has them.
- **Listed the old way, never started:** before relay started services, the field only named them, and detection wrote `postgres (docker-compose.yml)`. An entry without a `start` command — a bare name, a name with its file in brackets, a `docker compose ... up` line, a note — is listed and never started, and its file's test commands run as they always did, with nothing started for them: upgrading relay starts nobody's containers and changes no gate. Setup and `relay blueprint verify` say once: `services are listed but not started; write them as {name, start} (or run setup again) to have relay start them before tests`. A blueprint relay detects from now on writes each service as `{name, start}`.
- `setup.json` records which services were up for the test commands, or why none were.

### `relay blueprint`

- **`relay blueprint`** prints where the file is, whether it is committed, what it holds, and what this machine has verified of it: each command that passed here or was taken as found, each that is not a gate yet and why, and the last verification. The file is the main checkout's, the one `relay queue run` reads, even when you run it from a worktree.
- **`relay blueprint verify`** runs every command, `initialize`, `maintenance`, `test`, `lint` and `build`, in order, in a clean checkout of the base branch, as the panel's Verify now does, and prints the same timed lines. It stops at the first command that fails, shows the end of its output, and exits 1. The result is kept in `setup.json` beside the queue, so the repository's page in `relay panel` shows it too. A command that passes counts as verified on this machine; one that fails stays a gate until you change it, because taking it out quietly would change what verifies every task.
- **`relay blueprint edit`** opens the file in `$VISUAL` or `$EDITOR`, creating it when there is none, and prints its path when neither is set. When the editor closes, it says whether the file loads, names any field it passed over, and lists the commands that are not gates on this machine until they pass. A refused file exits 1: `relay queue run` does not start until it loads.
- **`relay blueprint commit`** shows the change and asks, then commits `.relay/blueprint.yaml` alone on the current branch, whatever else is staged or changed, with the repository's own hooks. It never pushes. It refuses on a detached HEAD, when git ignores the file, when the file has no changes, and when the file does not load, since every checkout would refuse it too. When the panel offers the commit, it commits only the change it showed: a file changed since is shown again first. `--yes` commits without asking; without it, a terminal nobody can answer commits nothing.

## GitHub

Issues are read, for `relay queue add` and for [first-task suggestions](#suggest-a-first-task), and pull requests are opened with a token from:
1. `GH_TOKEN`;
2. then `GITHUB_TOKEN`;
3. then `gh auth token`.

Pushes use the same token, passed to git for github.com only and never written to its config.

Without a token, or when origin is not on GitHub, verified tasks keep their branches, and no pull requests are opened.

## Where things are

Everything a queue keeps is under `~/.relay/agent/supervisor/<owner>/<repo>/`. A repository without a GitHub origin uses `local/<folder>-<hash>`. The [dependency cache](#the-dependency-cache), shared by every queue on this machine, is under `~/.relay/agent/cache/`.

| Path | Contents |
|------|----------|
| `queue.json` | The queue |
| `setup.json` | Which blueprint commands passed on this machine, which were put off, and which failed, with the failing tests and lint errors and the task branch a fix passed on; whether the working tree was clean at setup; the last verification; the answer to the offer to commit the blueprint |
| `worktrees/<task-id>` | A task's worktree, kept when the task is parked |
| `sessions/` | Task sessions; `relay --resume <file>` opens one, and the panel shows each attempt's ([An attempt's session](panel.md#an-attempts-session)) |
| `runs/<run-id>/events.jsonl` | Every state change in a run, and the session file each attempt wrote (`attempt.session`) |
| `tasks/<task-id>/log.jsonl` | The task's own log, across every run: each command an agent or Relay ran with its exit code, each file an agent changed, each claim ("said done") and verdict, and each change of the task's state ([A task's own log](#a-tasks-own-log)) |
| `runs/<run-id>/artifacts/` | JUnit files, traces, screenshots and videos from the checks, by SHA-256 |
| `runs/unattended.log` | Output of runs started in the background: `--unattended`, and runs started from the panel |
| `sandbox-image.json` | When an unattended run last saw the repository's sandbox image ready |
| `runnable.json` | While Understand is on (`RELAY_META=1`, or `RELAY_META_UNDERSTAND=1`): whether the repository's own checks run in a clean machine, the commands, the E2B snapshot and whose sandboxes made it, the one older snapshot, the files that decide it, every try, the checks that ran only here and the names (never the values) of the variables they got, and what it cost, measured or an estimate ([Does it run in a clean machine](#does-it-run-in-a-clean-machine)) |
| `reports/<date>-run-<run-id>.md` | One report per run |
| `plans/<plan-id>.json` | A plan: the request, the Decider, what it cost, and the tasks it added |
| `control.jsonl` | Messages, budgets, cancels, pauses and resumes sent to a running task |
| `meta/arms/<task-id>/` | With `RELAY_META=1`: each of a task's attempts at once in a copy of its own (`<attempt>/`), while it works; after a stop or a pause, the finished ones with what they did (`<attempt>.json`) and the plan (`plan.json`), for the next run to go on with ([Several attempts at once](#several-attempts-at-once)) |
| `meta/arm-outcomes.jsonl` | With the router on: one line per attempt per task, appended, never changed in place (a pull request's outcome is a later line for the same attempt) |
| `meta/router.json` | With the router on: the router table, rebuilt every week |
| `meta/learned-notes.json` | With the router on: the weekly notes, when each was shown, and what the last one saw |

With lessons for every agent on, the repository itself holds two more files in `.relay/`, both listed in `.relay/.gitignore`: `outcomes.jsonl` (one line per agent per task) and `lessons.json` (the lessons proposed, accepted and dropped, and what they were proposed from) ([Lessons for every agent](#lessons-for-every-agent)).

A task's session also records each change to the task as a `relay.queue` entry.

Repositories cloned by their address, with `relay init --repo`, a queue run outside a repository or the panel, are in `~/.relay/agent/repos/<owner>/<name>`. Each is an ordinary clone with its own queue in the folder above.
