# Changelog

## [0.6.89] - 2026-09-14

- Added first-run onboarding to `relay-supervisor`: GitHub login (GitHub CLI, environment token, device code, or pasted token), a repository picker with clone, a live model check, setup commands verified and saved as a blueprint, and a suggested first task. The clone's credential helper answers only for github.com.
- Added pull requests for done tasks on onboarded repositories, including commits the agent made itself, per-worktree setup commands, and the `login`, `logout`, `stop`, `run --detach` and `--repo` options.
- Added `relay-supervisor`, a long-running task queue that runs each coding task in its own git worktree and agent session. Each attempt is committed, and the task is accepted only when its gate commands pass in a clean checkout of that commit. Retries resume the session with the failure output. A task is blocked when it runs out of attempts or a failed check shows no progress, and an agent run that outlives its attempt time is stopped. `run --budget-usd` stops starting attempts once the run has spent that much on models, and `--max-cost-usd` stops a single attempt.

