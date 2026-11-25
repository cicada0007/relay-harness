# Quickstart

This page gets you from install to a useful first Relay session.

## Install

Install the latest stable release on Linux or macOS:

```bash
curl -fsSL https://relayevals.com/install.sh | bash
```

To try the latest beta built from `main`:

```bash
curl -fsSL https://relayevals.com/install.sh | bash -s -- beta
```

Both commands fetch versioned Relay release artifacts and install the `relay` command. The inherited npm workspace identifiers in the source tree are not the public install path.

The installer draws inline, under the command, in at most 12 rows, and never clears your screen. It checks this machine (macOS 13 or later, or 64-bit Linux; Windows through WSL 2), downloads with a bar, %, MB/s and the seconds left, verifies the SHA-256 checksum (and the release signature once Relay's keys are pinned), installs Relay's native binary into `~/.relay/bin` (no Node.js, no npm, no sudo), and adds one PATH line to your shell profile. In a terminal it ends like this, then starts Relay right under it:

```text
✓ Relay 0.6.122 is installed and signed.
  ~/.relay/bin/relay · sha256 9f2c…e1a0 · 4.2s
  PATH added to ~/.zshrc (1 line)
  nothing was sent during install · Relay counts installs anonymously, and tells you before sending any · DO_NOT_TRACK=1 turns that off

→ Starting it now. Next time, type relay in a new terminal.
```

There is no question: in a terminal, `relay` starts right under the summary, reading keys from your terminal, so it works under `curl | bash`. It says "Next time, type relay in any terminal." when the shell that ran the installer already finds `relay`, and "in a new terminal" otherwise (the PATH line reaches new shells only, and the installer starts relay by its full path either way). `RELAY_INSTALL_SETUP=later` installs without starting it, and the last line says how to start it: "→ In this terminal, run exec $SHELL first, or open a new one. Then type relay.", or "→ Type relay to start." when this shell already finds it. While it installs, the window title says "1 working", and the header says "no sudo · nothing sent" (or "sudo for Node.js only · nothing sent" when Node.js is installed with sudo for the npm path). "and signed" appears only when the release signature verified. The logo is Relay's capsule on a band of dots with one arrow running through it; the arrow moves only while work runs and stops where it is when the work is done; `RELAY_MOTION=reduced` (or the Mac's Reduce motion) draws it once and keeps it still. When a step fails, the step is named by what it was about to do ("✗ Verify checksum and signature stopped"), then what happened and what to do next; the network steps try 3 times. Not in a terminal, or in CI, it prints plain `relay-install:` lines, asks nothing, leaves your PATH alone and prints the line to add (for GitHub Actions, `echo "$HOME/.relay/bin" >> "$GITHUB_PATH"`), and ends `done in 2.6s · exit 0` and `next: relay --version`.

Nothing is sent to Relay during install. The installer leaves its one anonymous count (installed, or the step that stopped it) for Relay, which sends it with its other counts only after it has shown you its notice; `relay telemetry show` prints exactly what is waiting, and `relay telemetry off` or `DO_NOT_TRACK=1` turns the counts off (with `DO_NOT_TRACK=1` set, the installer writes no count at all).

When Relay's release keys are pinned in the installer, or you ask for a signature with `RELAY_REQUIRE_SIGNATURE=1`, a release whose signature is missing or does not verify is never installed: the installer stops at the check, deletes the download, changes nothing else, and asks you to run the same command again in a few minutes.

The native binary covers macOS (Apple silicon and Intel) and glibc Linux on x86_64 and arm64. Each version unpacks into `~/.relay/versions/<version>` and `~/.relay/bin/relay` links to it; `relay update` puts the next version beside it, checks it starts, then moves the link, keeping the version it replaced. For one release npm stays as the fallback: a release with no native build for this machine (a musl Linux such as Alpine, or an older version named with `RELAY_VERSION`) installs with npm as before, and so does `RELAY_INSTALL_METHOD=npm`; `RELAY_INSTALL_METHOD=binary` refuses rather than fall back. Without Node.js, the release signature is checked with OpenSSH's `ssh-keygen`.

On the npm path, it installs Node.js only when it is missing or too old, and asks once, in a terminal, only if that needs your sudo password. Relay's Python runtime is set up the first time a task needs it; `RELAY_BOOTSTRAP_KERNEL_ON_INSTALL=1` sets it up during the install instead. `RELAY_INSTALL_INTERACTIVE=1` brings back the full-screen installer and its questions.

To remove Relay, run `relay uninstall`. It lists what it will remove (the app, which for the native binary is `~/.relay/bin/relay` and `~/.relay/versions`, its background service, the Python runtime Relay set up and the PATH lines Relay added), asks once whether to export your local history first and once whether to keep `~/.relay`, then says what it removed. It never touches your repositories, their `relay/*` branches, or a uv or Python you installed yourself.

The first time you run `relay`, it sets itself up. The one thing it asks of you is approving the sign-in in your browser, which opens by itself; everything else is decided for you (see [First Run](#first-run)).

Then start Relay in the project directory you want it to work on:

```bash
cd /path/to/project
relay
```

To run a source checkout instead, use Node.js 22.8.0 or newer:

```bash
git clone <this repository>
cd relay
npm ci
./relay.sh
```

The source runner preserves the directory from which it is invoked, so you can also call `/path/to/relay/relay.sh` from another project.

Prefer a browser? `relay panel` opens a local page that walks through signing in, choosing a model, adding a repository and starting a first run. See [the local panel](panel.md).

## First Run

The first time you type `relay`, it sets itself up, usually in well under a minute:

```
  Sign in to Relay · free
  Approve it in your browser: one click with GitHub, Google or Agent ID. Relay sets up the rest.

  Opening relayevals.com/device in your browser…
  ╭───────────────────────────────────────────────────────────────────╮
  │ code          RLAY-7Q2K   check it matches the page, then approve │
  ╰───────────────────────────────────────────────────────────────────╯
  ⠼ Waiting for approval in the browser 6s · code good for 14 more min · esc cancel

✓ You have $10 in credits, for 30 days. Auto picks the model for each task.
  Change any of this later: relay agents, /login, /model, /settings.
```

1. **Sign in.** Relay needs a free Relay account ([Plans](plans.md#sign-in-first)). The sign-in starts by itself: your browser opens relayevals.com/device with the code filled in, and one click there (GitHub, Google or Agent ID) approves it. On a machine with no browser (over SSH), open relayevals.com/device on any device and type the short code. There is no skip: Esc stops the wait and lists the ways in (Enter or 1–3 starts again), and Ctrl+C quits Relay. `relay login` signs in from the shell.
2. **The AI, decided for you.** If Claude Code is signed in with your Claude Pro or Max plan, the chat uses it. Otherwise, when Relay's own models are on for your account (a new account gets $10 of credits for 30 days), the chat uses them and Auto picks the model for each task. Otherwise Relay uses ChatGPT signed in through Codex, or a provider's API key in your environment. Only when none of these is there does it ask, once, with **Connect AI**: **Claude Pro/Max**, **ChatGPT**, **API key — bills your platform account**, then **Other…** for every provider. Tasks use claude and codex whenever they are signed in.
3. **The repository** is the folder you started `relay` in, when it is one; Relay never jumps to another one. Anywhere else, the chat opens all the same. Nothing slow runs before the chat: the test commands are found when a task needs them.

Then one line says what was set up (the credits are the ones your account has), and one line says where to change it: `relay agents` for claude and codex, `/login`, `/model` and `/settings`. In a repository, the chat then suggests up to three first tasks (tests that fail, small open issues, TODO notes); type a number to run one, or just type what you want.

There is no spend-cap question: where a dollar cap applies, Relay sets $25 a task and $100 a day, unless you already set one. Change it under **/settings → Spending limit**, or with `relay policy --usd --day-usd`.

Esc ("not now") on Connect AI opens the chat with no AI yet: `/connect` connects one whenever you are ready. Ctrl+C, or closing the terminal, leaves setup part-way; the next `relay` opens it again.

One word for one thing: **Connect AI** is a model provider (`/connect` inside `relay`, or `relay login claude` for a Claude plan); your **Relay account** is `relay login`. `/login` still works as another name for `/connect`.

## First Task

`relay` started outside a git repository lists the repositories Relay already works in, each with where its tasks are: ↵ opens the chat in one, `i` makes the folder you are in a repository. The first `relay` in a repository you have not set up shows how Relay will work there (agents, proof, scope, budget, a snapshot run of its install, test and build) and saves those defaults to `.relay/config.toml`; Esc goes on with them. `relay init` shows the same summary and saves only when you say so.

No repository on this machine yet? `relay init --repo owner/name` clones a public GitHub repository into `~/.relay/agent/repos/<owner>/<name>` and offers to set it up ([Connect a repository](queue.md#connect-a-repository-relay-init)); `relay queue run` outside any repository offers the same clone.

In a git repository, `relay queue run` works out how to install, test, lint and build it, trying each command once, then offers three things Relay could do first: tests setup found failing, small open issues, coverage gaps and TODO notes. You can type your own task instead. Before the task runs, you see its contract:

```
Task:       Fix the failing test in test/cart.test.js
Done when:  `npm run lint` passes; `npm test` passes (this is what the task fixes); no changes to .git/**, .relay/blueprint.yaml, **/.env, **/.env.*, **/*.pem or **/*.key
Budget:     80 turns, which bind first; 12 h per attempt; $25.00 per task and $100.00 per day on your provider account
Branch:     relay/fix-the-failing-test-in-test-cart-test
Result:     a pull request on acme/api-gateway

On Free, this run works while this terminal is open. Closing the terminal stops it and puts the task back in the queue.

[Enter] run   [e] edit   [q] not now:
```

- Only commands that passed on this machine are checks. A task chosen to fix a failing command is checked by that command too.
- The result is a pull request when origin is on GitHub and your token can push there; otherwise it is a branch.
- `e` adds to the brief or changes the budgets. `q` leaves the task queued, and nothing runs.
- On Free, keep the terminal open while the task runs.

When the run ends, one summary gives the pull request or branch, what it spent, which budget bound, and how to queue more. See [Working a backlog](queue.md#the-contract-before-the-first-task).

## Authenticate

Relay connects AI through `/connect` (also called `/login`), or uses API keys from environment variables or its auth file.

### Option 1: Subscription Login

Start Relay and run:

```text
/connect
```

Then select a provider. The subscription sign-ins are Claude Pro/Max (through Claude's own sign-in on this computer, or `relay login claude` in a terminal; [providers.md](providers.md#claude-plan)), ChatGPT Plus/Pro (Codex) and GitHub Copilot. An Anthropic API key, Amazon Bedrock or OpenRouter also work for Claude models.

Once you are signed in, Relay sends the provider one short request and shows the result, such as `Testing… ok (claude-haiku-4-5 responded in 1.2 s)`. If the provider refuses it, the dialog stays open with the provider's error. See [Testing a connection](providers.md#testing-a-connection).

### Option 2: API Key

Set an API key before launching Relay:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
relay
```

You can also run `/connect` and select an API-key provider to store the key in `~/.relay/agent/auth.json`.

See [Providers](providers.md) for all supported providers, environment variables, and cloud-provider setup.

## First Session

Once Relay starts, type a request and press Enter:

```text
Summarize this repository and tell me how to run its checks.
```

A request that reads as a change to the repository ("add rate limiting to the upload route") becomes a task. Relay writes the requirements it will test, shows them, and starts the task right away; there is nothing to confirm. It picks each agent's model for the task (Claude Code: Sonnet for easy tasks, Opus otherwise; Codex: its own model, thinking harder on harder tasks) unless you set one with `/model`. To be asked before a task starts, set `/settings › ask to start` to `hard` or `every`.

Relay gives the model one built-in tool, `ipython`. The long-lived kernel is a control environment for reading and editing files, running project commands, inspecting data, retaining Python state, and invoking installed skills. The kernel runtime is bootstrapped automatically on first use; set `RELAY_KERNEL_PYTHON` to use an existing Python environment with `relay-runtime`.

Relay runs in your current working directory and can modify files there. Use git or another checkpointing workflow if you want easy rollback.

## Recursive Subagents

Recursive subagents are a built-in Relay capability. The model spawns independent work from the Python REPL with `await rlm("subtask")`; each call returns at admission with a child handle and never returns the answer. Children send requested results as explicit `agent_message` replies to the parent or write them to files. Child agents use the same TypeScript agent runtime, providers, tools, skills, and session machinery as the parent.

You can prompt the model to use that capability directly:

```text
Review authentication and test coverage as independent subtasks. Run them in parallel, then synthesize the findings.
```

See [RLM Runtime Architecture](rlm-runtime.md) for the API and execution model.

## Give Relay Project Instructions

Relay loads context files at startup. Add an `AGENTS.md` file to tell it how to work in a project:

```markdown
# Project Instructions

- Run `npm run check` after code changes.
- Do not run production migrations locally.
- Keep responses concise.
```

Relay loads:

- `~/.relay/agent/AGENTS.md` for global instructions
- `AGENTS.md` or `CLAUDE.md` from parent directories and the current directory

Restart Relay, or run `/reload`, after changing context files.

## Common Things to Try

### Reference Files

Type `@` in the editor to fuzzy-search files, or pass files on the command line:

```bash
relay @README.md "Summarize this"
relay @src/app.ts @src/app.test.ts "Review these together"
```

Images can be pasted with Ctrl+V (Alt+V on Windows) or dragged into supported terminals.

### Run Shell Commands

In interactive mode:

```text
!npm run lint
```

The command output is sent to the model. Use `!!command` to run a command without adding its output to model context. During agent work, the model normally runs project commands from the Python REPL with `bash()`.

### Switch Models

Use `/model` to choose a model. Use `/effort` to set the reasoning level. Use Ctrl+P / Shift+Ctrl+P to cycle through scoped models.

### Continue Later

Sessions are saved automatically under `~/.relay/agent/sessions/`:

```bash
relay -c                  # Continue the most recent session
relay -r [path|id]        # Browse sessions or open a specific session
```

Inside Relay, use `/resume`, `/new`, `/tree`, `/fork`, and `/clone` to manage sessions. Persistent sessions run in worker processes, so closing the TUI detaches from the agent rather than necessarily stopping it. Use `relay agents` to inspect or reattach to active work.

### Non-Interactive Mode

For one-shot prompts:

```bash
relay -p "Summarize this codebase"
cat README.md | relay -p "Summarize this text"
relay -p @screenshot.png "What's in this image?"
```

Use `--mode json` for JSON event output or `--mode rpc` for process integration.

## Next Steps

- [Using Relay](usage.md) - interactive mode, slash commands, sessions, context files, and CLI reference.
- [Providers](providers.md) - authentication and model setup.
- [Settings](settings.md) - global and project configuration.
- [Keybindings](keybindings.md) - shortcuts and customization.
- [Relay Packages](packages.md) - install shared extensions, skills, prompts, and themes.

Platform notes: [Windows](windows.md), [Termux](termux.md), [tmux](tmux.md), [Terminal setup](terminal-setup.md), [Shell aliases](shell-aliases.md).

## The chat's front door

`relay` opens the chat with one quiet line on top (`relay 0.6 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/acme-app · main`) and Home under it: Needs you, Running, Waiting, Queued, Since yesterday and This week. ↓ on an empty prompt moves into Home; each row's keys act on it. With nothing going on, Home lists up to three things Relay found in the repository; 1–3 put one in the prompt. On the first run and after an update, a banner shows Home inside a box with what's new. The status line under the prompt counts what is running and what needs you, and shows each plan's use of its 5-hour window and week; `? keys` lists the keys. Coming back after three minutes away, one line says what happened; opening relay again after a while shows "While you were away" with choices where the prompt is.
