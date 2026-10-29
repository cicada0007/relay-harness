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

The installer asks nothing. It prints one line per step with its time and ends with what to type, for example:

```text
Installing Relay
✓ Node.js 22.23.1 is ready · 0 s
✓ Downloaded Relay 0.6.122 · 1 s
✓ Checked the download (SHA-256) · 0 s
✓ Installed the app · 44 s
✓ Added Relay to your PATH in ~/.zshrc · 0 s
✓ Relay 0.6.122 installed · 48 s · open a new terminal, then run: relay
```

It installs Node.js only when it is missing or too old, and asks once, in a terminal, only if that needs your sudo password. It adds one PATH line to your shell profile and names the file. Relay's Python runtime is set up the first time a task needs it; `RELAY_BOOTSTRAP_KERNEL_ON_INSTALL=1` sets it up during the install instead, and the installer then names the shell profiles uv changed. `RELAY_INSTALL_INTERACTIVE=1` brings back the full-screen installer and its questions.

To remove Relay, run `relay uninstall`. It lists what it will remove (the app, its background service, the Python runtime Relay set up and the PATH lines Relay added), asks once whether to export your local history first and once whether to keep `~/.relay`, then says what it removed. It never touches your repositories, their `relay/*` branches, or a uv or Python you installed yourself.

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

The first time Relay starts on a machine with no model it can use, it opens a short setup. It starts with Relay's version and one promise: "Relay never bills for models; this uses your own account."

1. **Model provider.** The list opens on **Claude Pro/Max — sign in with your Claude account** (when the Claude plan route is on, the default). The subscription sign-ins follow: ChatGPT and GitHub Copilot. After them come **API key — bills your platform account**, then **Skip**. The list never opens with the API-key row selected. Tab shows every provider.
   - Claude: if you pay for Claude Pro or Max, press Enter on the first row (or run `relay login claude`). It is one step with no question: Relay gets Claude ready the first time (about 95 MB), uses the Claude account this computer is signed in with or opens the browser sign-in, picks Claude Sonnet 5.5 and says "Signed in with your Claude Max plan. Using Claude Sonnet 5.5." The model step is then done for you. Usage counts against your plan's limits. An Anthropic API key, Amazon Bedrock or OpenRouter also work ([providers.md](providers.md#claude-plan)).
   - If a sign-in fails, the dialog stays open with the provider's error. It offers **Use an API key instead** there, beside trying again or choosing another provider.
2. **Model.** A short list, picked for what you signed in to.
3. **Spend cap.** One line: `Spend cap: $25 per task, $100 per day on your provider account.`
   - Enter accepts it. To change it, type two amounts, such as `10 50`, or type `none` for no cap.
   - The answer is saved as the organization's per-task and daily ceilings in `~/.relay/agent/policies.json`, the same ones `relay policy --usd --day-usd` sets. Every queue on the machine is held to them.
   - A task still stops at 80 turns when that comes first. Ceilings already in the file are what Enter keeps.
4. **Your Relay account.** Shown only when this machine is not signed in to Relay. You don't need one to start: Relay is free, and asks you to sign in with GitHub once this machine has done $20 of work ([Plans](plans.md#sign-in-after-20-of-work)). **Sign in with GitHub now** links it to your Relay account, so your plan and machines show up at relayevals.com: counts and money, never your code. **Later** or Esc goes on to the last step; a sign-in that fails says why and offers **Try again**. `relay login` in the terminal, or `/account login` inside `relay`, signs in later.
5. **Ready.** What was set up, including the connection test's timed result and the Relay account.

Esc ("not now") or **Skip** puts setup off, and it does not open again: `/login` signs in whenever you are ready. Ctrl+C, or closing the terminal, leaves setup part-way. The next `relay` opens it on the same step.

Two different sign-ins: `/login` connects a model provider, and Relay needs one; `relay login` (or `/account login` inside `relay`) signs this machine in to your Relay account: free, and asked for once this machine has done $20 of work.

## First Task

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

Relay can use subscription providers through `/login`, or API-key providers through environment variables or its auth file.

### Option 1: Subscription Login

Start Relay and run:

```text
/login
```

Then select a provider. Built-in subscription logins include ChatGPT Plus/Pro (Codex) and GitHub Copilot. For Claude, use an Anthropic API key, Amazon Bedrock or OpenRouter: Relay's Claude Pro/Max sign-in has been removed ([providers.md](providers.md#claude)).

Once you are signed in, Relay sends the provider one short request and shows the result, such as `Testing… ok (claude-haiku-4-5 responded in 1.2 s)`. If the provider refuses it, the dialog stays open with the provider's error. See [Testing a connection](providers.md#testing-a-connection).

### Option 2: API Key

Set an API key before launching Relay:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
relay
```

You can also run `/login` and select an API-key provider to store the key in `~/.relay/agent/auth.json`.

See [Providers](providers.md) for all supported providers, environment variables, and cloud-provider setup.

## First Session

Once Relay starts, type a request and press Enter:

```text
Summarize this repository and tell me how to run its checks.
```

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

Use `/model` or Ctrl+L to choose a model. Use `/effort` to set the reasoning level. Use Ctrl+P / Shift+Ctrl+P to cycle through scoped models.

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
