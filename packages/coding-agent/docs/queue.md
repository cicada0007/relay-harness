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

`relay queue run` exits with 0 when every task it finished was verified, and 2 when it parked one.

## What happens to a task

1. **Worktree.** The task gets its own git worktree on `relay/<slug>`. It starts from the base branch, which is origin's default branch, or from the branch of the task it builds on.
2. **Preparation.** `initialize` runs once in the new worktree, and `maintenance` runs before every attempt.
3. **Session.** The agent works in one autonomous session. The task is its goal, the blueprint's test, lint and build are its gates, and the turn budget is its limit.
4. **Verification.** The supervisor commits the worktree. It then runs `initialize`, `maintenance`, test, lint and build itself, in a clean checkout of that commit. Files git ignores are not there, so the session's own view of its work does not count.
5. **Verified.** The branch is pushed and one pull request is opened. It lists the commands that passed and each attempt, and a task from an issue closes that issue. Nothing is merged.
6. **Not verified.** The task gets one more attempt. That attempt is told what failed, which command it was, and which files the task has changed so far. After a second failure the task is parked with its reason. Tasks that build on it are parked too, and the queue moves on.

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
```

- **Command fields:** each takes one command or a list. `working_directory` runs every command in a subdirectory.
- **`secrets`:** names only. The values come from your environment.
- **No blueprint:** the first `relay queue run` without one reads the Makefile, package manifests, lockfiles and CI workflows. It tries each command it finds, once, in a clean checkout of the base branch, and writes the file with the commands that passed. A comment in the file says which commands were left out and why. The file is not committed.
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

A task's session also records each change to the task as a `relay.queue` entry.
