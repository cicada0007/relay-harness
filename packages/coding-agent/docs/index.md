# Relay Documentation

Relay is an RLM-native coding and research harness built around a persistent Python REPL kernel, recursive subagents, durable sessions, and a multi-process local runtime. Relay is the product, CLI, install source, and development repository; its lineage is recorded in the README and the LICENSE.

## Quick Start

Install the latest stable release on Linux or macOS:

```bash
curl -fsSL https://relayevals.com/install.sh | bash
```

Then run it in a project directory:

```bash
cd /path/to/project
relay
```

Authenticate with `/connect` for subscription or stored API-key providers, or set an environment variable such as `ANTHROPIC_API_KEY` before launch. See the [Quickstart](quickstart.md) for the complete first-run flow.

Public releases are currently installed from versioned release artifacts. The inherited npm workspace names in the source tree are implementation details, not the public install path.

## Start Here

- [Quickstart](quickstart.md) - install, authenticate, and run a first session.
- [Using Relay](usage.md) - interactive mode, RLM subagents, slash commands, context files, and CLI reference.
- [Architecture overview](architecture.md) - client, daemon, worker, session, kernel, provider, and storage boundaries.
- [RLM programming model](rlm.md) - programmatic execution, native subagents, Python skills, and durable state.
- [Long-running and background agents](long-running-agents.md) - daemon workers, messaging, heartbeats, goals, schedules, and autonomous mode.
- [Working a backlog](queue.md) - `relay init`, `relay queue`, `relay blueprint` and `relay test browser`: connect or clone a repository, then tasks in, verified branches and pull requests out.
- [The local panel](panel.md) - `relay panel` or `relay dashboard`: setup, queues, runs, spend and brakes in your browser.
- [The task horizon](task-horizon.md) - how the panel measures the length of task your queues finish at 50% and 80%, and what the number cannot tell you.
- [The learning ablation](learning-ablation.md) - the three arms (off, on, frozen) that measure whether continual learning helps on your own task stream, and when the answer is "not enough data yet".
- [Model team](model-team.md) - top models plan, lighter models execute, and a refused model is replaced automatically.
- [Plans](plans.md) - what is free forever, what Pro and Team add, and how `relay plan` knows.
- [Remote sync](remote.md) - `relay remote`: show this machine in your control room at relayevals.com/control, and optionally take commands from it.
- [Providers](providers.md) - subscription and API-key setup for built-in providers.
- [Environment variables](environment.md) - `relay env`: the variables your product needs (DATABASE_URL…), for every chat and queue run, never sent to a sandbox.
- [Settings](settings.md) - global and project settings.
- [Keybindings](keybindings.md) - default shortcuts and custom keybindings.
- [Sessions](sessions.md) - session management, branching, and tree navigation.
- [Compaction](compaction.md) - context compaction and branch summarization.

## Customization

- [Extensions](extensions.md) - TypeScript modules for tools, commands, events, and custom UI.
- [Skills](skills.md) - markdown and Python-backed skills, including how to ask Relay to create them.
- [MCP integrations](mcp-integrations.md) - use MCP servers through Python skills without expanding the model's tool surface.
- [Prompt templates](prompt-templates.md) - reusable prompts that expand from slash commands.
- [Themes](themes.md) - built-in and custom terminal themes.
- [Relay packages](packages.md) - bundle and share extensions, skills, prompts, and themes.
- [Custom models](models.md) - add model entries for supported provider APIs.
- [Custom providers](custom-provider.md) - implement custom APIs and OAuth flows.

## Programmatic Usage

- [SDK](sdk.md) - embed Relay in Node.js applications.
- [ACP mode](acp.md) - drive Relay from any Agent Client Protocol client.
- [RPC mode](rpc.md) - integrate over stdin/stdout JSONL.
- [JSON event stream mode](json.md) - print mode with structured events.
- [TUI components](tui.md) - build custom terminal UI for extensions.

## Reference

- [Session format](session-format.md) - JSONL session file format, entry types, and SessionManager API.
- [CLI package reference](../README.md) - complete user and CLI reference.

## Platform Setup

- [Windows](windows.md)
- [Termux on Android](termux.md)
- [tmux](tmux.md)
- [Terminal setup](terminal-setup.md)
- [Shell aliases](shell-aliases.md)

## Development

- [Development](development.md) - local setup, configuration, debugging, and validation.
- [Architecture overview](architecture.md) - system topology and end-to-end prompt flow.
- [Daemon Architecture](daemon.md) - supervisor, catalog, worker, lifecycle, and recovery details.
- [Agent Connection Architecture](agent-connection.md) - client/runtime connection boundary.
- [RLM Runtime Architecture](rlm-runtime.md) - stdio kernel transport and recursive subagent execution.
