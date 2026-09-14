# @relay/supervisor

Give a GitHub repository a queue of coding tasks and get verified pull requests back. It runs on top of Relay's headless agent sessions and keeps working for as long as you let it.

From this checkout, the command is `packages/supervisor/bin/relay-supervisor`.

## First run

```bash
relay-supervisor
```

Onboarding has five steps. Each is skipped when it is already true, so running it again asks almost nothing.

1. **GitHub.** GitHub is the only account.
   - An existing GitHub CLI login or `RELAY_GITHUB_TOKEN`/`GH_TOKEN` is reused after one confirmation.
   - Otherwise you log in with `gh auth login` or paste a token.
   - A device-code login appears when `RELAY_GITHUB_CLIENT_ID` names a registered GitHub App or OAuth App.
2. **Repository.** Pick from your repositories (type to filter), or enter `owner/name`.
   - It is cloned to `~/.relay/harness/repos/<owner>/<name>`.
   - The clone gets a credential helper that belongs to that repository and answers only for github.com. No token lands in a remote URL or git config, and no other host is offered one.
3. **Model.** The model a new relay session would use, checked with one live request. You sign in to a provider only if nothing works.
4. **Environment.**
   - Setup, test, lint and typecheck commands are detected from the Makefile, manifests, lockfiles and CI workflows.
   - You are asked before anything runs.
   - The commands are verified in a clean checkout of the default branch, and saved as a blueprint in `~/.relay/harness/blueprints/`.
   - A check that already fails becomes the first suggested task instead of a dead end.
5. **First task.**
   - Suggested from failing checks and small labelled issues, or typed.
   - One screen shows what "done" means, the limits, and where the result goes.
   - Then run it now, in the background, or just queue it.

Without a terminal, run `relay-supervisor onboard --repo owner/name --yes`.

## Day to day

```bash
relay-supervisor add "Add retry with jittered backoff to the sync client"
relay-supervisor add --file backlog.md          # one task per blank-line separated block
relay-supervisor run --detach --hours 8         # background; --watch picks up tasks added later
relay-supervisor status                          # queue, pull requests, whether it is running
relay-supervisor stop
```

Commands work from anywhere. They target `--repo owner/name`, `-C <dir>`, the current git repository, or the last onboarded repository, in that order.

To use a local repository without onboarding: `relay-supervisor init --gate "npm test"`.

## What happens to a task

1. **Worktree.** It gets its own git worktree on branch `supervisor/<id>`, started from the fetched default branch. The blueprint's setup commands run once in the new worktree.
2. **Agent session.** A session runs there in autonomous mode, with the task's gates as in-session quality gates.
3. **Verification.** When the session stops, the supervisor commits the worktree to the task branch. It then runs the setup commands and the gates itself, in a clean checkout of that commit. Files git ignores are not in that checkout, and the agent saying it is done counts for nothing.
4. **Pass.** All gates exit 0. If the branch has commits the default branch lacks, including any the agent made itself, it is pushed and a pull request is opened. The pull request lists the gates and each attempt. A failure to open it is recorded, and the task stays done.
5. **Retry.** A failed gate or run resumes the same session with the failure output.
6. **Blocked.** The task is blocked when it runs out of attempts. It is blocked at once when a failed check leaves the worktree exactly as the previous failed attempt left it. A failed agent run, such as during a provider outage, never blocks a task early. A blocked worktree is kept; `relay-supervisor requeue <id>` retries it.

A task without gates is blocked rather than run. Nothing is ever merged.

## Running for a long time

- **Restart safety.** The queue is a JSON file under `<git-dir>/relay-supervisor`, written atomically under a lock. A supervisor that dies mid-attempt returns that task to the queue without spending its budget. The next attempt resumes the same session.
- **One supervisor per queue.** A second `run` refuses to start while the first is alive.
- **Provider trouble.** A model stream that goes silent for five minutes is stopped and retried. Transient provider failures are retried for up to two hours (`retry.unattendedBudgetMs` in Relay settings) before the attempt fails.
- **Budgets:**
  - overall: `--hours` stops new attempts after a deadline, and `--budget-usd` stops them once the run has spent that much on models;
  - per attempt: `--max-turns`, `--max-tokens`, `--max-cost-usd`, `--attempt-minutes` (default 120). A run is stopped when it reaches `--max-cost-usd`, or when it is still going 10 minutes past its time;
  - per task: `--max-attempts` on `add` (default 4).
- **Spend** is what Relay's model pricing reports, subagents included; a model without pricing counts as $0. `status` shows the total and `show <id>` each attempt.
- **Where things are:**
  - background log: `<git-dir>/relay-supervisor/supervisor.log`
  - event log: `events.jsonl` in the same directory
  - sessions: `sessions/`, which `relay --resume <file>` opens

## Files

- `~/.relay/harness/config.json`: GitHub login source, onboarded repositories, last repository.
- `~/.relay/harness/github-token`: mode 0600, only for device-code or pasted logins. GitHub CLI and environment tokens are read fresh and never copied.
- `~/.relay/harness/blueprints/<owner>/<name>.yaml`: setup and gates per repository. Edit freely.

## Limits

- **Permissions.** The agent runs with your user permissions, as Relay always does. Worktrees isolate tasks from each other and from your checkout, not from your machine.
- **Setup cost.** Setup runs in each new task worktree and again in the clean checkout that verifies each attempt. There is no dependency cache yet.
- **Secrets and services.** Secret values come from your environment, and compose services are not started for you.
- **Gates.** A gate proves what it checks and nothing more.
