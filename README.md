<h1 align="center">RELAY</h1>

<h3 align="center">
A coding agent for long, unattended work
</h3>

<p align="center">
  <a href="packages/coding-agent/docs/index.md">Documentation</a> &bull;
</p>

<p align="center">
</p>

Relay is a coding and research agent for general and long-running work. It is designed around two core abstractions:

- The **Recursive Language Model (RLM)** treats context as variables (*prompt-as-a-variable*) and tools like recursive subagents as function calls (*programmatic tool /sub-agent calling*) inside a persistent REPL.
- The **[Continual Harness](https://arxiv.org/abs/2605.09998)** stores supplemental prompts, memories, skill descriptions, and reusable subagent specifications as durable state that Relay can refine through small updates based on what happened in the session, local to the session by default.

Relay combines a persistent Python control environment with durable harness state, so useful working context and reusable operating patterns can outlive a single chat window.

- **Everything is programmatic:** a persistent Python REPL is the built-in model tool; file operations, shell commands, tool use, subagents, and context management happen through code.
- **Subagents are built in:** `rlm(...)` spawns real child agents for parallel or background work and returns their results programmatically.
- **The harness can improve:** `/refine` reviews the current trajectory and can apply small updates, based on what happened in the session, to supplemental harness state. It never rewrites the immutable base system prompt, and recorded snapshots support rollback.
- **Skills are executable:** skills are importable Python packages, and the built-in skill creator can turn recurring workflows into project or personal skills.
- **Sessions run in the background:** daemon-backed agents keep running when the terminal disconnects and can be reattached later.
- **Agents communicate directly:** running agents can exchange messages and orchestrate one another without routing everything through the user.
- **Long tasks keep moving:** automatic compaction, persistent goals, heartbeats, schedules, autonomous mode, and retained subagents preserve progress across turns and terminal sessions.

## Getting Started

Install the latest stable release on macOS or Linux:

```bash
curl -fsSL https://relayevals.com/install.sh | bash
```

The installer downloads a versioned release, verifies its SHA-256 checksum, installs the `relay` command, and can prepare the Python runtime used by the agent.

Relay and its installer send only anonymous counts, signed in or not: never your code or prompts. `DO_NOT_TRACK=1` sends nothing. See [Anonymous usage counts](packages/coding-agent/docs/settings.md#anonymous-usage-counts) and relayevals.com/privacy.

Start Relay from the repository or directory you want it to work in:

```bash
cd /path/to/project
relay
```

On first launch, run `/login` to choose a subscription or API-key provider. Relay works in the current directory and can run commands and modify files there. Use a disposable clone, clean worktree, or another checkpoint you can inspect and restore.

> [!WARNING]
> Relay executes model-generated Python and project commands with your user permissions. Its worker and kernel processes improve lifecycle isolation and recovery; they are **not** a security sandbox. Review changes and use trusted repositories, instructions, skills, and extensions only. Run untrusted code or instructions in an external sandbox or restricted environment.

Useful commands:

```bash
relay agents                   # Browse running, idle, and saved sessions
relay attach <agent>           # Reattach to a running session
relay --resume [path|id]       # Browse sessions or resume one directly
relay status                   # This repository's tasks: what needs you, runs, waits
relay service status           # Inspect background service state
relay plan                     # The plan this machine is on, and what it allows
relay logout                   # Sign this machine out of Relay and revoke its token
relay doctor [--fix]           # Inspect or repair background services
relay update [--force]         # Update Relay
relay shutdown [--all] [--force]  # Stop this Relay's agents and background service
relay uninstall                # Remove Relay from this computer, and say what was removed
```

The agent is free, and no plan changes what it does in a session. Working several repositories' queues at once, keeping a queue run going after the terminal closes, choosing a model for each task, and running a task's checks in Relay's sandboxes are part of a paid plan — see [Plans](packages/coding-agent/docs/plans.md).

## Built for Long-Running Work
Relay is built for long-running work, especially for evaluations in research. These features are available in the TUI, and when run autonomously.

- **Continual Harness:** `/refine` can persist focused, reviewable lessons as supplemental prompts, memories, reusable skill descriptions, or subagent specifications, with recorded refinement history. It does not replace packaging and reviewing new executable skills.
- **Direct agent-to-agent communication:** running agents and retained subagents can discover one another, exchange messages, and steer active work.
- **Daemon-backed continuity:** active sessions, Python REPL state, schedules, and subagents keep running when the terminal detaches and can be reattached later.
- **Heartbeats and schedules:** `/heartbeat`, `rlm_heartbeat`, and `relay schedule` can re-enter a session periodically or at a specific time.
- **Persistent goals:** `/goal` keeps an objective and its progress active across turns until it is completed, paused, or cleared.
- **Bounded autonomous mode:** `/autonomous` continues within configured turn, token, and time budgets and can run user-defined quality gates. A passed gate checks only what that gate verifies; reaching a limit does not imply task success.

## Documentation

- [Quickstart](packages/coding-agent/docs/quickstart.md) — install, authenticate, and run a first session
- [Usage and CLI reference](packages/coding-agent/docs/usage.md) — commands, sessions, autonomous limits, and output modes
- [Long-running and background agents](packages/coding-agent/docs/long-running-agents.md) — detach and reattach, goals, heartbeats, and schedules
- [RLM programming model](packages/coding-agent/docs/rlm.md) — the persistent Python REPL, subagents, skills, and the trust model
- [JSON mode](packages/coding-agent/docs/json.md) and [RPC mode](packages/coding-agent/docs/rpc.md) — headless automation and integrations
- [Skills](packages/coding-agent/docs/skills.md) — install and create reusable capabilities
- [Plans](packages/coding-agent/docs/plans.md) — what is free forever, what Pro and Team add, and how `relay plan` knows
- [Provider setup](packages/coding-agent/docs/providers.md) — subscription and API-key providers
- [Architecture overview](packages/coding-agent/docs/architecture.md) — daemon, worker, kernel, and persistence boundaries
- [Development](packages/coding-agent/docs/development.md) — build and run from source

## Contributing

This repository is developed privately by the Relay founders. Bug reports, feature requests, and questions about Relay belong here, or by email to arnav@relayevals.com.

Read the [contribution guidelines](CONTRIBUTING.md) for the full process. Report security vulnerabilities privately by following the [security policy](SECURITY.md).

## Who builds Relay

Relay is built and maintained by Relay, an independent company. Its source code is managed by the Relay founders: arnav@relayevals.com.

## License

Relay is closed source. Copyright 2026 Relay. All rights reserved. Use is subject to the [Relay Terms](https://relayevals.com/terms); see [LICENSE](LICENSE). The notices for third-party code it includes are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
