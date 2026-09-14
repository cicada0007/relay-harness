# Working a backlog with `relay queue`

`relay queue` turns a backlog of coding tasks into verified branches and, on GitHub, pull requests. It works on the repository you run it in, and it keeps going without you.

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

For task text, the first line is the title and the whole text is the brief. For an issue, the brief is its title, body and link. An issue already in the queue is not added twice.

Tasks run by priority, then in the order they were added.

```bash
relay queue list          # the queue in the order it runs
relay queue list --json
relay queue rm t0003      # take a task off the queue
```

## Run the queue

```bash
relay queue run
relay queue run --unattended --until 07:00 --spend-cap 25
```

A run stops starting new attempts when:
- the queue is empty;
- the `--until` time is reached;
- or model spend reaches `--spend-cap` US dollars.

Running attempts finish either way. `--until` takes a time of day (`07:00`, the next time it comes round), a duration (`8h`, `90m`), or a date and time (`2026-09-16T07:00`).

`--unattended` starts the run in the background, so it keeps working after the terminal closes. It prints the process id and the log file; stop it with `kill <pid>`. Ctrl+C stops a foreground run. In both cases, running attempts go back to the queue.

`relay queue run` exits with 0 when every task it finished was verified, and 2 when it parked one. When it finishes, it writes the run report and prints the queue's status.

## What happens to a task

1. **Worktree.** The task gets its own git worktree on `relay/<slug>`. It starts from the base branch, which is origin's default branch, or from the branch of the task it builds on.
2. **Preparation.** `initialize` runs once in the new worktree, and `maintenance` runs before every attempt.
3. **Session.** The agent works in one autonomous session. The task is its goal, the blueprint's test, lint and build are its gates, and the turn budget is its limit.
4. **Checks.** The supervisor commits the worktree, then checks the commit:
   1. It must not report a blocker. When something outside the worktree stops the agent, it writes `BLOCKED.md` at the root of the worktree, and its session stops at the end of that turn. The task is parked at once, with the note as its reason, because another attempt would meet the same blocker.
   2. It must change something. An attempt that leaves no changes is not verified.
   3. Every changed file must be inside the blueprint's scope.
   4. `initialize`, `maintenance`, test, lint and build all pass. The supervisor runs them itself, in a clean checkout of the commit; files git ignores are not there, so the session's own view of its work does not count.
5. **Verified.** The supervisor commits the task's report on the branch, pushes it, and opens one pull request whose body is the report. A task from an issue closes that issue. Nothing is merged.
6. **Not verified.** The task gets one more attempt. That attempt is told what failed, which command it was, and which files the task has changed so far. After a second failure the task is parked with its reason, and its report is committed on its branch, which stays local. Tasks that build on it are parked too, and the queue moves on.

## When a run stops

A run can stop part-way through an attempt: Ctrl+C, `kill`, a crash, or the machine going down. The next `relay queue run` picks the attempt up where it was.

- **The session continues.** A tool call that was still running gets the result "outcome unknown", and the agent is told to check whether it took effect. The call is never run a second time.
- **Budgets carry over.** The turns, spend and time the attempt had used count against its budgets. After every turn, the session writes them, with the state of the worktree, to `<session>.checkpoint.json` beside the session file.
- **The agent is told about changes.** If the worktree changed after its last completed turn, the resume prompt says so.
- **Stops don't use up attempts.** Ctrl+C and `kill` put the attempt back in the queue without using an attempt. When runs die three times during the same attempt, the task is parked.

**Liveness:**
- While a run works, it touches its lock every 30 seconds.
- `relay status` and `relay queue list` say "not responding" when the run's process is alive but has not touched the lock for five minutes.
- Every turn also adds an `attempt.progress` line to the run's `events.jsonl`.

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

## Reports

Every report has the same sections, from docs/plan.md's "The run report":

- **Summary:** what the run was asked to do, what it delivered, and what it did not.
- **Needs you:** a checklist of what the run left for you:
  - every pull request to review and merge;
  - every parked task, with its reason;
  - every `BLOCKED.md` note;
  - every failing test;
  - every budget that ran out.
- **Tasks:** each task's model, outcome, turns, spend and pull request. A parked task's failure follows the table.
- **Tests:** every test that ran, from the JUnit files the blueprint names, and where it ran. A gate without JUnit output shows only whether it passed.
- **Changes:** every changed file, sorted into major or minor by file type, followed by each task's commits.
- **Decisions and steering:** stuck signals, the model's answers, fresh sessions, and `BLOCKED.md` notes.
- **Cost and models**, and **Learning**: what refine wrote in the task sessions.
- **Timeline:** every state change, in UTC.

**Where the numbers come from:** the run's `events.jsonl`, its test files and git. A table longer than 50 rows becomes a count, and the full table goes in a file beside the report.

**Where reports go:**
- **Task report:** each task's report is at `.relay/reports/<date>-<slug>.md` on its branch, and its pull request body is the same text.
- **Run report:** each run writes one under the queue's `reports/` folder, including a run that an error stopped.
- **Status:** `relay status` shows the queue for the repository you are in: tasks by status, what is running, and where the last run report is.

## The blueprint

A repository says how it is prepared and verified in `.relay/blueprint.yaml`:

```yaml
runtime: node 22
initialize:
  - npm ci
maintenance: []
test:
  - npm test
lint:
  - npm run lint
build:
  - npm run build
services: []
secrets:
  - DATABASE_URL
scope:
  allow: ["**"]
  deny: [".git/**", ".relay/blueprint.yaml", "**/.env", "**/.env.*", "**/*.pem", "**/*.key"]
junit:
  npm test: .relay/junit/test.xml
```

- **Command fields:** each takes one command or a list. `working_directory` runs every command in a subdirectory.
- **`secrets`:** names only. The values come from your environment.
- **`scope`:** says which files a task may change. A changed file must match an `allow` pattern and no `deny` pattern, and deny wins. Without a `scope`, everything is allowed except the paths in the example above.
- **`junit`:** maps a gate command to the JUnit file, or folder of XML files, that the command writes, relative to the working directory. After the gates run in the clean checkout, the supervisor keeps that XML with the run's events, and the report lists every test in it. `.relay/junit/` is never committed.
- **No blueprint:** the first `relay queue run` without one reads the Makefile, package manifests, lockfiles and CI workflows.
  - It tries each command it finds, once, in a clean checkout of the base branch, and writes the file with the commands that passed.
  - For Node's test runner, Vitest and pytest, it also asks the test command to write JUnit output to `.relay/junit/test.xml`, and keeps that only when the file appears.
  - A comment in the file says which commands were left out and why.
  - The file is not committed.
- **No gates:** a queue whose blueprint has no test, lint or build command does not run, because nothing could be verified.

## GitHub

Issues are read and pull requests are opened with a token from:
1. `GH_TOKEN`;
2. then `GITHUB_TOKEN`;
3. then `gh auth token`.

Pushes use the same token, passed to git for github.com only and never written to its config.

Without a token, or when origin is not on GitHub, verified tasks keep their branches, and no pull requests are opened.

## Where things are

Everything a queue keeps is under `~/.relay/agent/supervisor/<owner>/<repo>/`. A repository without a GitHub origin uses `local/<folder>-<hash>`.

| Path | Contents |
|------|----------|
| `queue.json` | The queue |
| `worktrees/<task-id>` | A task's worktree, kept when the task is parked |
| `sessions/` | Task sessions; `relay --resume <file>` opens one |
| `runs/<run-id>/events.jsonl` | Every state change in a run |
| `runs/unattended.log` | Output of unattended runs |
| `reports/<date>-run-<run-id>.md` | One report per run |

A task's session also records each change to the task as a `relay.queue` entry.
