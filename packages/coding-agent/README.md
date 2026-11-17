<h1 align="center">@relay/coding-agent</h1>

<h1 align="center">Relay CLI</h1>

<p align="center">
  RLM-native terminal coding and research harness.
</p>

Relay is built and maintained by Relay, an independent company. Public releases are versioned tarball artifacts installed by the scripts below. The workspace packages are `@relay/*` and are not a supported install path; release packaging rewrites the application package and command to `relay`.

## Table of Contents

- [Quick Start](#quick-start)
- [Providers & Models](#providers--models)
- [Interactive Mode](#interactive-mode)
  - [Editor](#editor)
  - [Commands](#commands)
  - [Keyboard Shortcuts](#keyboard-shortcuts)
  - [Message Queue](#message-queue)
- [Sessions](#sessions)
  - [Branching](#branching)
  - [Compaction](#compaction)
- [Settings](#settings)
- [Context Files](#context-files)
- [Customization](#customization)
  - [Prompt Templates](#prompt-templates)
  - [Skills](#skills)
  - [MCP Integrations](#mcp-integrations)
  - [Extensions](#extensions)
  - [Themes](#themes)
  - [Relay Packages](#relay-packages)
- [Programmatic Usage](#programmatic-usage)
- [Who builds Relay](#who-builds-relay)
- [CLI Reference](#cli-reference)

## Quick Start

```bash
curl -fsSL https://relayevals.com/install.sh | bash
```

To install the beta built from the latest commit on `main`:

```bash
curl -fsSL https://relayevals.com/install.sh | bash -s -- beta
```

Authenticate with an API key:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
relay
```

Or use your existing subscription:

```bash
relay
/login  # Then select provider
```

Then just talk to Relay. By default, Relay gives the model one tool: `ipython`. The model uses the persistent kernel to read files, run commands, edit code, and inspect data. Add capabilities via [skills](#skills), [prompt templates](#prompt-templates), [extensions](#extensions), or [Relay packages](#relay-packages).

The Python kernel runtime is set up automatically on first invocation. Set `RELAY_KERNEL_PYTHON` to use an existing Python environment with `relay-runtime`.

**Platform notes:** [Windows](docs/windows.md) | [Termux (Android)](docs/termux.md) | [tmux](docs/tmux.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

## Providers & Models

For each built-in provider, Relay maintains a list of tool-capable models, updated with every release. Authenticate via subscription (`/login`) or API key, then select any model from that provider via `/model`.

**Subscriptions:**
- OpenAI ChatGPT Plus/Pro (Codex)
- GitHub Copilot

**Claude:** use your Claude Pro/Max plan with `/login`, then Claude Pro/Max — sign in with your Claude account (or `relay login claude`). One step, no questions: it uses the Claude account this computer is signed in with, through Anthropic's official Claude Code, and counts against your plan's limits; `RELAY_CLAUDE_PLAN=0` turns it off. Relay's old Claude Pro/Max sign-in has been replaced by it. An Anthropic API key, Amazon Bedrock or OpenRouter also work. See [docs/providers.md](docs/providers.md#claude-plan).

**API keys:**
- Anthropic
- OpenAI
- Azure OpenAI
- DeepSeek
- Google Gemini
- Google Vertex
- Amazon Bedrock
- Mistral
- Groq
- Cerebras
- Cloudflare AI Gateway
- Cloudflare Workers AI
- xAI
- OpenRouter
- Vercel AI Gateway
- ZAI
- OpenCode Zen
- OpenCode Go
- Hugging Face
- Fireworks
- Kimi For Coding
- MiniMax
- Xiaomi MiMo
- Xiaomi MiMo Token Plan (China)
- Xiaomi MiMo Token Plan (Amsterdam)
- Xiaomi MiMo Token Plan (Singapore)

See [docs/providers.md](docs/providers.md) for detailed setup instructions.

**Custom providers & models:** Add providers via `~/.relay/agent/models.json` if they speak a supported API (OpenAI, Anthropic, Google). For custom APIs or OAuth, use extensions. See [docs/models.md](docs/models.md) and [docs/custom-provider.md](docs/custom-provider.md).

## Interactive Mode

<p align="center"><img src="docs/images/interactive-mode.png" alt="Interactive Mode" width="600"></p>

The interface from top to bottom:

- **Startup header** - Shows a compact brand and runtime summary; use `--verbose` to list loaded AGENTS.md files, prompt templates, skills, and extensions
- **Messages** - Your messages, assistant responses, tool calls and results, notifications, errors, and extension UI
- **Editor** - Where you type
- **Footer** - Empty by default; use `/usage` for token, cost, and context details

The editor can be temporarily replaced by other UI, like built-in `/settings` or custom UI from extensions (e.g., a Q&A tool that lets the user answer model questions in a structured format). [Extensions](#extensions) can also replace the editor, add widgets above/below it, a status line, custom footer, or overlays.

### Editor

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Tab to complete paths |
| Multi-line | Shift+Enter (or Ctrl+Enter on Windows Terminal) |
| Images | Ctrl+V to paste (Alt+V on Windows), or drag onto terminal |
| Bash commands | `!command` runs and sends output to LLM, `!!command` runs without sending |

Standard editing keybindings for delete word, undo, etc. See [docs/keybindings.md](docs/keybindings.md).

### Commands

Type `/` in the editor to trigger commands. [Extensions](#extensions) can register custom commands, [skills](#skills) are available as `/skill:name`, and [prompt templates](#prompt-templates) expand via `/templatename`.

Completion shows a short front page first:

| Command | Description |
|---------|-------------|
| `/new` | Start a new chat |
| `/rewind [clone\|tree]` | Go back to an earlier message and continue there |
| `/compact [instructions]` | Shorten this chat to free up room |
| `/usage [session]` | Tokens, cost, and how full this chat is |
| `/chats [open\|name\|export\|share\|import]` | Open a chat you had before |
| `/goal [objective]` | Give Relay something to keep working toward |
| `/unattended [status\|on\|off]` | Let Relay keep working while you are away |
| `/model [thinking\|priority\|shortlist\|search]` | Pick the model and how hard it thinks |
| `/connect [providers\|tools]` | Add providers, connect tools |
| `/account [status\|login\|logout\|reporting]` | Sign in to Relay with GitHub and report what chats cost |
| `/settings` | How Relay looks and behaves |
| `/help` | What every command does |
| `/quit` | Leave Relay |

The rest are off the front page but complete and run the same: `/copy`, `/btw`, `/name`, `/keys`, `/memory`, `/repeat`, `/system-prompt`, `/logs`, `/traces`, `/changelog`, `/update`, `/reload`, `/fullscreen`, `/rlm-max-depth`.

Older names all still work. `/clear` runs `/new`; `/fork`, `/clone` and `/tree` run `/rewind`; `/context` and `/session` run `/usage`; `/resume`, `/export`, `/import` and `/share` run `/chats`; `/effort`, `/thinking`, `/fast` and `/scoped-models` run `/model`; `/login`, `/logout` and `/mcp` run `/connect`; `/heartbeat` runs `/repeat`; `/hotkeys` runs `/keys`; `/side` runs `/btw`; `/refine` runs `/memory`. See the [usage guide](docs/usage.md#older-names-still-work) for the full mapping.

### Keyboard Shortcuts

See `/hotkeys` for the full list. Customize via `~/.relay/agent/keybindings.json`. See [docs/keybindings.md](docs/keybindings.md).

**Commonly used:**

| Key | Action |
|-----|--------|
| Ctrl+C | Interrupt active work, or show the exit hint when idle |
| Ctrl+C twice | Exit while the exit hint is visible |
| Escape | Clear the input without interrupting active work |
| Escape twice | Open `/tree` |
| Ctrl+L | Clear the screen, keep the scrollback |
| Ctrl+R | Search your prompt history |
| Ctrl+P / Shift+Ctrl+P | Cycle scoped models forward/backward |
| Ctrl+O | Collapse/expand tool output |
| Ctrl+T | Collapse/expand thinking blocks |

### Message Queue

Submit messages while the agent is working:

- **Enter** queues a *steering* message, delivered after the current assistant turn finishes executing its tool calls
- **Alt+Enter** queues a *follow-up* message, delivered only after the agent finishes all work
- **Ctrl+C** interrupts active work; queued messages are kept and resume after your next submit or edit
- **Escape** clears the input without interrupting active work
- **Alt+Up / Alt+Down** browse queued messages individually and return to the editor draft
- While browsing, **Enter** applies the edit as steering input and **Alt+Enter** applies it as a follow-up; submitting an empty edit deletes the item
- **Ctrl+Alt+Up / Ctrl+Alt+Down** move the selected item earlier or later within its queue

On Windows Terminal, `Alt+Enter` is fullscreen by default. Remap it in [docs/terminal-setup.md](docs/terminal-setup.md) so Relay can receive the follow-up shortcut.

Configure delivery in [settings](docs/settings.md): `steeringMode` and `followUpMode` can be `"one-at-a-time"` (default, waits for response) or `"all"` (delivers all queued at once). `transport` selects provider transport preference (`"sse"`, `"websocket"`, or `"auto"`) for providers that support multiple transports.

## Sessions

Sessions are stored as JSONL files with a tree structure. Each entry has an `id` and `parentId`, enabling in-place branching without creating new files. See [docs/session-format.md](docs/session-format.md) for file format.

### Management

Sessions auto-save as flat JSONL files under `~/.relay/agent/sessions/`. Each session header records its working directory, which the searchable session view uses to identify and open saved sessions.

```bash
relay -c                  # Continue most recent session
relay -r [path|id]        # Browse past sessions or resume one directly
relay --no-session        # Ephemeral mode (don't save)
relay --fork <path|id>    # Fork specific session file or ID into a new session
```

Use `/session` in interactive mode to see the current session ID before reusing it with `--resume <id>` or `--fork <id>`.

### Branching

**`/tree`** - Navigate the session tree in-place. Select any previous point, continue from there, and switch between branches. All history preserved in a single file.

<p align="center"><img src="docs/images/tree-view.png" alt="Tree View" width="600"></p>

- Search by typing, fold/unfold and jump between branches with Ctrl+←/Ctrl+→ or Alt+←/Alt+→, page with ←/→
- Filter modes (Ctrl+O): default → no-tools → user-only → labeled-only → all
- Press Shift+L to label entries as bookmarks and Shift+T to toggle label timestamps

**`/fork`** - Create a new session file from a previous user message on the active branch. Opens a selector, copies the active path up to that point, and places the selected prompt in the editor for modification.

**`/clone`** - Duplicate the current active branch into a new session file at the current position. The new session keeps the full active-path history and opens with an empty editor.

**`--fork <path|id>`** - Fork an existing session file or partial session UUID directly from the CLI. This copies the full source session into a new session file in the current project.

### Compaction

Long sessions can exhaust context windows. Compaction summarizes older messages while keeping recent ones.

**Manual:** `/compact` or `/compact <custom instructions>`

**Automatic:** Enabled by default. Triggers on context overflow (recovers and retries) or when approaching the limit (proactive). Configure via `/settings` or `settings.json`.

Compaction is lossy. The full history remains in the JSONL file; use `/tree` to revisit. Customize compaction behavior via [extensions](#extensions). See [docs/compaction.md](docs/compaction.md) for internals.

## Settings

Use `/settings` to modify common options, or edit JSON files directly:

| Location | Scope |
|----------|-------|
| `~/.relay/agent/settings.json` | Global (all projects) |
| `.relay/agent/settings.json` | Project (overrides global) |

See [docs/settings.md](docs/settings.md) for all options.

### Update checks

Relay stable builds fetch `latest.json` from the release channel they were published to, to check whether a newer version exists. Beta builds fetch `beta.json` and remain on the beta channel. The channel is stamped into the package when the release is built, so an installed Relay checks the location it came from; a source checkout was published nowhere and checks nothing. Override the base URL with `RELAY_DOWNLOAD_BASE_URL`. Disable version checks with `RELAY_SKIP_VERSION_CHECK=1`.

Use `--offline` or `RELAY_OFFLINE=1` to disable startup network operations, including update checks, package update checks and the model catalogue download.

## Context Files

Relay loads `AGENTS.md` (or `CLAUDE.md`) at startup from:
- `~/.relay/agent/AGENTS.md` (global)
- Parent directories (walking up from cwd)
- Current directory

Use for project instructions, conventions, common commands. All matching files are concatenated.

Disable context file loading with `--no-context-files` (or `-nc`).

### System Prompt

Replace the default system prompt with `.relay/agent/SYSTEM.md` (project) or `~/.relay/agent/SYSTEM.md` (global). Append without replacing via `APPEND_SYSTEM.md`.

## Customization

### Prompt Templates

Reusable prompts as Markdown files. Type `/name` to expand.

```markdown
<!-- ~/.relay/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: {{focus}}
```

Place in `~/.relay/agent/prompts/`, `.relay/agent/prompts/`, or a [Relay package](#relay-packages) to share with others. See [docs/prompt-templates.md](docs/prompt-templates.md).

### Skills

On-demand capability packages following the [Agent Skills standard](https://agentskills.io). At startup, Relay gives the model each visible skill's name, type, description, and location. The full `SKILL.md` stays out of context until the model inspects it with `ipython` or you explicitly invoke `/skill:name`.

```markdown
<!-- ~/.relay/agent/skills/my-skill/SKILL.md -->
---
name: my-skill
description: Use this skill when the user asks about X.
---

# My Skill

## Steps
1. Do this
2. Then that
```

Skills can also be Python-backed. A Python skill is a normal skill directory with `SKILL.md` plus a Python package at `src/<import_name>/`. Relay installs it into the persistent Python kernel and exposes it by import name, so the model can call it directly, inspect it with `help()`, or use any console scripts the skill declares.

Place in `~/.relay/agent/skills/`, `~/.agents/skills/`, `.relay/agent/skills/`, or `.agents/skills/` (from `cwd` up through parent directories) or a [Relay package](#relay-packages) to share with others. See [docs/skills.md](docs/skills.md).

Relay ships with a built-in `websearch` skill (Google search via the [Serper](https://serper.dev) API). It loads by default; run `/login`, switch to **MCP Connections**, and choose "Serper (web search)" to add your key. Disable it with `bundledSkills.websearch: false`, or override it with your own `websearch` skill in any location above. See [docs/skills.md#built-in-skills](docs/skills.md#built-in-skills).

### MCP Integrations

Connect external services (Linear, Notion, …) over the [Model Context Protocol](https://modelcontextprotocol.io). Consistent with the single-tool design, MCP is **not** exposed as new agent tools — each integration is a Python skill package the model imports and calls from the kernel:

```python
import linear
issues = await linear.list_issues(team="Engineering")   # tools auto-discovered from the server
help(linear.list_issues)                                 # description + argument schema
```

Built-in integrations for Linear and Notion ship disabled. **Logging in enables them**: open `/login`, switch to **MCP Connections**, pick the integration, and complete OAuth in the browser. The integration's skill then becomes visible and is auto-imported into the kernel. `/mcp` opens the same tab, while its subcommands support direct management:

```
/mcp                 list integrations and connection status
/mcp login <name>    connect via OAuth (browser)
/mcp logout <name>   disconnect
```

Credentials are stored once in `~/.relay/agent/auth.json` (under `mcp:<name>`); the kernel reads them directly and the host refreshes expired tokens. Enablement is derived from whether valid credentials exist, so there is no separate on/off switch.

**Add your own server.** Declare it under `mcpServers` in settings, then ship a tiny Python skill package that subclasses `McpIntegration`:

```jsonc
// ~/.relay/agent/settings.json
{
  "mcpServers": {
    "acme": { "type": "http", "url": "https://mcp.acme.com/mcp", "oauth": true }
  }
}
```

```python
# ~/.relay/agent/skills/acme/src/acme/__init__.py
from rlm import McpIntegration

class Acme(McpIntegration):
    server = "acme"
    url = "https://mcp.acme.com/mcp"

acme = Acme()

def __getattr__(name):     # so `import acme; await acme.<tool>(...)` works
    return getattr(acme, name)
```

The base class connects with the official `mcp` SDK, injects the bearer token from `auth.json`, and binds the server's tools as async methods. Use `await acme.call_tool("name", {...})` for tools whose names aren't valid Python identifiers, or a static `bearerTokenEnvVar` instead of OAuth.

See [docs/mcp-integrations.md](docs/mcp-integrations.md) for the full authoring guide (package layout, auth options, the `McpIntegration` API, and caveats).

### Extensions

<p align="center"><img src="docs/images/doom-extension.png" alt="Doom Extension" width="600"></p>

TypeScript modules that extend Relay with custom tools, commands, keyboard shortcuts, event handlers, and UI components.

```typescript
export default function (pi: ExtensionAPI) {
  pi.registerTool({ name: "deploy", ... });
  pi.registerCommand("stats", { ... });
  pi.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can also be `async`. Relay waits for async extension factories before startup continues, which is useful for one-time initialization such as fetching remote model lists before calling `pi.registerProvider()`.

**What's possible:**
- Custom tools (or replace built-in tools entirely)
- Additional orchestration workflows and plan modes
- Custom compaction and summarization
- Permission gates and path protection
- Custom editors and UI components
- Status lines, headers, footers
- Git checkpointing and auto-commit
- SSH and sandbox execution
- MCP server integration
- Your own look and feel for the TUI
- Games while waiting (yes, Doom runs)
- ...anything you can dream up

Place in `~/.relay/agent/extensions/`, `.relay/agent/extensions/`, or a [Relay package](#relay-packages) to share with others. See [docs/extensions.md](docs/extensions.md) and [examples/extensions/](examples/extensions/).

### Themes

Built-in: `dark`, `light`. Themes hot-reload: modify the active theme file and Relay immediately applies changes.

Place in `~/.relay/agent/themes/`, `.relay/agent/themes/`, or a [Relay package](#relay-packages) to share with others. See [docs/themes.md](docs/themes.md).

### Relay Packages

Bundle and share extensions, skills, prompts, and themes via npm or git.

> **Security:** Relay packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to perform any action including running executables. Review source code before installing third-party packages.

```bash
relay package install npm:@foo/relay-tools
relay package install npm:@foo/relay-tools@1.2.3  # pinned version
relay package install git:github.com/user/repo
relay package install git:github.com/user/repo@v1       # tag or commit
relay package install git:git@github.com:user/repo
relay package install https://github.com/user/repo
relay package install ssh://git@github.com/user/repo
relay package remove npm:@foo/relay-tools
relay package list
relay package update                                  # update packages, except pinned versions
relay package update npm:@foo/relay-tools       # update one package
relay update                                          # update Relay
relay update --force                                  # reinstall Relay even if current
relay config                                          # enable/disable package resources
```

Packages install to `~/.relay/agent/git/` (git) or global npm. Use `--local` for project-local installs (`.relay/agent/git/`, `.relay/agent/npm/`). Git packages install dependencies with `npm install --omit=dev` by default, so runtime deps must be listed under `dependencies`; when `npmCommand` is configured, git packages use plain `install` for compatibility with wrappers. If you use a Node version manager and want package installs to reuse a stable npm context, set `npmCommand` in `settings.json`, for example `["mise", "exec", "node@20", "--", "npm"]`.

Create a package by adding the inherited `pi` manifest key to `package.json`:

```json
{
  "name": "my-relay-package",
  "keywords": ["relay-package"],
  "pi": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

Without a `pi` manifest, Relay auto-discovers from conventional directories (`extensions/`, `skills/`, `prompts/`, `themes/`).

See [docs/packages.md](docs/packages.md).

## Programmatic Usage

### SDK

```typescript
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager } from "relay-worker";

const authStorage = AuthStorage.create();
const modelRegistry = ModelRegistry.create(authStorage);
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  authStorage,
  modelRegistry,
});

await session.prompt("What files are in the current directory?");
```

For advanced multi-session runtime replacement, use `createAgentSessionRuntime()` and `AgentSessionRuntime`.

See [docs/sdk.md](docs/sdk.md) and [examples/sdk/](examples/sdk/).

### RPC Mode

For non-Node.js integrations, use RPC mode over stdin/stdout:

```bash
relay --mode rpc
```

RPC mode uses strict LF-delimited JSONL framing. Clients must split records on `\n` only. Do not use generic line readers like Node `readline`, which also split on Unicode separators inside JSON payloads.

See [docs/rpc.md](docs/rpc.md) for the protocol.

## Who builds Relay

Relay is built and maintained by Relay, an independent company, and its source code is managed by the Relay founders: arnav@relayevals.com. THIRD_PARTY_NOTICES in this package carries the notices for the third-party code Relay includes.

## CLI Reference

```bash
relay [options] [@files...] [messages...]
```

Run `relay help` for the command list and `relay help <command>` for details.

### Agent Commands

```bash
relay agents                         # Search running, idle, and inactive sessions
relay list [--all]                   # List active or saved agents
relay attach <agent>                 # Attach the interactive UI
relay stop <agent>                   # Stop one agent
relay rename <agent> <name>          # Rename an agent
relay send <agent> <message>         # Send an agent-to-agent message
relay status                         # Show background service status
relay doctor [--fix]                 # Inspect or safely clean up background services
relay shutdown [--force]             # Stop every agent, worker, and background service
```

`shutdown` asks for confirmation. `shutdown --force` skips confirmation and kills unresponsive workers and their tracked child processes.

### Scheduled Prompts

```bash
relay schedule list [--all] [agent]
relay schedule add <agent> <schedule> -- <message>
relay schedule cancel <job-id>
```

Schedules run prompts later or repeatedly. A schedule can be a supported one-time expression such as `in 5m` or a cron expression.

### Package and Update Commands

Packages bundle capabilities such as extensions, skills, prompts, and themes.

```bash
relay package install <source> [--local]
relay package remove <source> [--local]
relay package list
relay package update [source]
relay update [--force]                   # Update Relay itself
relay config                             # Enable/disable package resources
```

### Modes

| Flag | Description |
|------|-------------|
| (default) | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines (see [docs/json.md](docs/json.md)) |
| `--mode rpc` | RPC mode for process integration (see [docs/rpc.md](docs/rpc.md)) |

In print mode, Relay also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | relay -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider (anthropic, openai, google, etc.) |
| `--model <pattern>` | Model pattern or ID (supports `provider/id` and optional `:<thinking>`) |
| `--api-key <key>` | API key (overrides env vars) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |

Use `relay model list [search]` to list available models.

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue most recent session |
| `-r`, `--resume [path\|id]` | Open the searchable session view, or resume a specific session file or partial UUID |
| `--fork <path\|id>` | Fork specific session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode (don't save) |

Use `relay session export <file> [output]` to export a saved session to HTML, and `relay export [path]` to save all your Relay data on this machine (sessions, drafts, settings, queues, schedules) to one `.tar.gz` with no sign-in or key in it.

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific tool names across built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools by default but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools by default |

Available built-in tools: `ipython`

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load extension from path, npm, or git (repeatable) |
| `--no-extensions` | Disable extension discovery |
| `--skill <path>` | Load skill (repeatable) |
| `--no-skills` | Disable skill discovery |
| `--prompt-template <path>` | Load prompt template (repeatable) |
| `--no-prompt-templates` | Disable prompt template discovery |
| `--theme <path>` | Load theme (repeatable) |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable AGENTS.md and CLAUDE.md context file discovery |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings.json (e.g., `--no-extensions -e ./my-ext.ts`).

### Autonomous Options

Autonomous mode is disabled by default. `--autonomous` or any of its sub-options enables host-managed continuations for unattended work.

| Option | Description |
|--------|-------------|
| `--autonomous` | Continue until gates pass or a limit prevents another continuation |
| `--autonomous-gate <command>` | Add a repeatable shell command that must pass before completion |
| `--autonomous-gate-retries <n>` | Positive per-gate retry limit; default `3` |
| `--autonomous-gate-timeout-ms <n>` | Positive per-gate timeout in milliseconds; default `300000` |
| `--autonomous-max-continuations <n>` | Positive host follow-up limit; default `3` |
| `--autonomous-max-turns <n>` | Positive assistant-turn limit; default `12` |
| `--autonomous-max-tokens <n>` | Positive token limit; default `80000` |
| `--autonomous-timeout-ms <n>` | Positive wall-clock limit in milliseconds; default `1800000` |

Gates run before the continuation, turn, token, and wall-clock limits are evaluated; every configured gate must pass for autonomous completion. See the [usage guide](docs/usage.md#autonomous-options) for validation rules, retry behavior, and detailed limit interactions.

### Other Options

| Option | Description |
|--------|-------------|
| `--system-prompt <text>` | Replace default prompt (context files and skills still appended) |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |

### File Arguments

Prefix files with `@` to include in the message:

```bash
relay @prompt.md "Answer this"
relay -p @screenshot.png "What's in this image?"
relay @code.ts @test.ts "Review these files"
```

### Examples

```bash
# Interactive with initial prompt
relay "List all .ts files in src/"

# Non-interactive
relay -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | relay -p "Summarize this text"

# Different model
relay --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix (no --provider needed)
relay --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
relay --model sonnet:high "Solve this complex problem"

# Limit model cycling
relay --models "claude-*,gpt-4o"

# Restrict to the built-in Python REPL tool
relay --tools ipython -p "Review the code"

# High thinking level
relay --thinking high "Solve this complex problem"
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `RELAY_CODING_AGENT_DIR` | Override config directory (default: `~/.relay/agent`) |
| `RELAY_SESSION_DIR` | Override session storage directory (overridden by `--session-dir`) |
| `RELAY_CODING_AGENT_SESSION_DIR` | Legacy alias for `RELAY_SESSION_DIR` |
| `RELAY_PACKAGE_DIR` | Override package directory (useful for Nix/Guix where store paths tokenize poorly) |
| `RELAY_OFFLINE` | Disable startup network operations, including update checks, package update checks and the model catalogue download |
| `RELAY_SKIP_VERSION_CHECK` | Skip the Relay version update check at startup. This prevents the release manifest request |
| `RELAY_TELEMETRY` | Override the anonymous usage counts and pseudonymous aggregate usage analytics with `1`/`true`/`yes` or `0`/`false`/`no` |
| `RELAY_TELEMETRY_ENDPOINT` | Override the aggregate analytics ingestion endpoint |
| `RELAY_COUNTS_URL` | Override where the anonymous usage counts go; empty sends nothing (see [docs/settings.md](docs/settings.md#anonymous-usage-counts)) |
| `RELAY_SIGN_IN_FIRST` | On by default: a machine that is not signed in to Relay signs in before any work, with no skip. `0` turns it off, which brings back the older order (connect AI first, a Relay account asked for after $20 of model spend) (see [docs/plans.md](docs/plans.md#sign-in-first)) |
| `DO_NOT_TRACK` | Send no anonymous usage counts and no aggregate usage analytics when set to `1`/`true`/`yes` |
| `RELAY_DOWNLOAD_BASE_URL` | Override the Relay release manifest and tarball base URL |
| `RELAY_MODEL_CATALOG_URL` | Read the model catalogue from another https address (see [docs/providers.md](docs/providers.md#where-models-come-from)) |
| `RELAY_CACHE_RETENTION` | Set to `long` for extended prompt cache (Anthropic: 1h, OpenAI: 24h) |
| `RELAY_TRACES_API_KEY` | API key used only for opt-in trace sharing (with `RELAY_TRACES_BASE_URL`) |
| `RELAY_TRACES_BASE_URL` | Override the Relay trace upload API base URL |
| `RELAY_KERNEL_PYTHON` | Use an existing Python environment with `relay-runtime` instead of auto-bootstrapping `~/.relay/agent/kernel-venv` |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

The remaining `PI_*` variables in this table are compatibility names still read by the current runtime. They do not change the application name, command, or default `~/.relay/agent` configuration path.

## Contributing & Development

See [docs/development.md](docs/development.md) for setup and debugging.

## License

Relay is closed source. Copyright 2026 Relay. All rights reserved. Use is subject to the [Relay Terms](https://relayevals.com/terms); see [LICENSE](LICENSE). The notices for third-party code it includes are in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## See Also

- [Relay AI](../ai): Core LLM toolkit
- [Relay Core](../agent): Agent framework
- [Relay TUI](../tui): Terminal UI components
