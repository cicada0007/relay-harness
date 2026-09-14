# @relay/supervisor

The task queue engine behind `relay queue`. It takes tasks from a queue, runs each one in its own git worktree, verifies the result in a clean checkout of the final commit, retries once, parks what still fails, and publishes what passes.

It has no command of its own and depends on nothing of Relay's. People use it through `relay queue`, described in the [queue guide](../coding-agent/docs/queue.md). The agent session that does the work for each attempt lives in coding-agent (`src/core/queue/task-runner.ts`), behind this package's `TaskRunner` interface.

## What is here

| File | What it does |
|------|--------------|
| `store.ts` | The queue file: priority then arrival order, dependencies, removal, and the lock that keeps one run per queue |
| `supervisor.ts` | The run loop: worktree, `initialize` and `maintenance`, the agent run, verification in a clean checkout, one retry, parking, publishing |
| `blueprint.ts` | `.relay/blueprint.yaml`: loading, validation and the file relay writes |
| `detect.ts`, `blueprint-detect.ts` | Proposing a blueprint from a project's files, and keeping only the commands that pass on the base branch |
| `identity.ts` | Which repository a checkout belongs to, and where its queue lives |
| `events.ts` | The per-run `events.jsonl` |
| `git.ts`, `gates.ts` | Worktrees, commits, pushes, and running commands with a timeout |
| `github.ts`, `publish.ts` | Issues, pull requests, and the pull request body |

## Tests

```bash
npm test
```

The tests drive real git repositories in temporary directories, with a scripted `TaskRunner` in place of a model. The end-to-end tests with real agent sessions are in coding-agent (`test/queue-task-runner.test.ts`).
