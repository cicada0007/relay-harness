# Using Relay

This page collects day-to-day usage details that do not fit on the quickstart page.

Relay is built around one model-facing tool: a persistent Python REPL kernel. The kernel retains Python state across turns and acts as a control environment for file operations, project commands, installed Python skills, MCP-backed skills, and recursive subagents. The TypeScript host remains responsible for provider calls, session state, tool execution, scheduling, and child-agent lifecycles.

## Interactive Mode

<p align="center"><img src="images/interactive-mode.png" alt="Interactive Mode" width="600"></p>

The interface has six main areas:

- **The top** - one line: `relay 0.7 · claude ✓ Claude Max · codex ✓ ChatGPT Pro · ~/code/scriptonia · main`. On the first run and the first start after an update it is a short banner instead (the version, your agents and their plans, how much of a plan a task may use, and after an update three lines of what is new); the next start is one line again. `--verbose` also lists the keyboard shortcuts.
- **Home** - this repository's tasks, inline in the chat by what they need: **Needs you** (a question, a stop, a proven pull request to merge), **Running** (each agent on its own row from 100 columns), **Waiting** (at a plan limit) and **Queued**. Press ↓ on an empty prompt to move into it, ↑↓ to choose, and the row's keys: ↵ answer or see why, `o` open, `d` diff, `m` merge, `w` watch, `s` stop, `r` retry. Keys that change something put the command (`/answer 230 `, `/merge 231`) in the prompt for you to send; the others run at once. Esc goes back to the prompt. Home follows the tasks until you say something, then stays as it was in the scrollback; `/status` shows the board again.
- **Agents at work** - while a task of this repository runs, its agents show just above the prompt and the chat stays open: ask anything meanwhile and it is answered above them. From 100 columns each agent has a block (its model, whose plan, its sandbox, its last few edits and commands, and a live line with its plan step, time and tokens); narrower, one row each. An agent's own test count is its claim; Relay re-runs the proof itself. On an empty prompt, `s` asks to stop the task (`y` stops it, each agent at the end of its turn, branches kept) and `w` asks to watch it (↵); any other key after them is typed as written. `ctrl+o` opens one agent's transcript over the chat (tab for the next agent or Relay's proof, ↑↓ to scroll, Esc to close). `ctrl+d` leaves the chat as before, and the agents keep running.
- **Task cards** - when one of this repository's tasks reaches a moment while the chat is open, a card for it goes into the chat once: a question an agent parked (what it wants to run, the rule it ran into, its choices with the recommended one; nothing waits on your answer), a plan limit (which plan is full, when it resumes, the work kept; nothing is bought or swapped), main is red (the tests failing on main before any agent ran), Relay verifying (each candidate's checks as they run), proven (level L1–L3, how, tests, each requirement with its test, what was not verified, scope, review, the race and the pull request) and an honest stop (cause, whose side it is on, what each agent tried and its kept branch, the command that gets it proven). From 140 columns each card is a box (amber asks, green proven, red stopped) and its menu a box under it, "What now?" on a proven or stopped task: on an empty prompt ↑↓ or a digit chooses, Enter does it and Esc leaves it for later, and the keys are on the status line; typing still goes to the prompt. Below 140 columns the cards are flat rows and ask with one row of keys ("? Add WebKit and retry now?   Y yes   n no   b check out the closest branch"; a capital key is what Enter does). `/merge <task>` on a proven task shows the proof once more first (how it was proven, each requirement with its test, what was not verified, the line the review flagged) and merges when you choose "Fine as is". Each choice is a command the chat already has (`/answer`, `/diff`, `/why`, `/retry`, the stop's own `relay snapshot …`, opening the pull request); a merge is put in the prompt as `/merge 231` for you to send. `/retry` in the chat puts the task back and starts the queue's run attached to the chat, as a new task's card does, so the task is worked rather than left queued; `relay retry` in a shell only puts it back. A proven card's requirements say met or not met from the verifier's own verdicts, and `/diff` shows the agents' change without the task's run report (`.relay/reports/`), which is its own commit on the branch and the pull request's body.
- **While you were away** - come back after three minutes or more (the terminal lost focus, or no key for three minutes) and one block says what happened meanwhile: `While you were away · 42m   ✓ 1 proven · ? 1 needs you · ✗ 1 stopped · claude 5h +9%`, then the tasks that need an answer and those proven or stopped while you were gone, what each plan's 5-hour window gained, and whether any existing test was changed to pass. Numbered choices answer, merge, or show the proof or the stop through the same slash commands (1–9 or ↑↓ and ↵); Esc or any other key clears the choices and the summary stays in the chat. Nothing new means no block.
- **What Relay learned** - after you merge a task with lessons for every agent on (its pull request, or with no GitHub its branch on this machine), a boxed card shows its outcome (`merged after 1 edit you asked for`, recorded in `.relay/outcomes.jsonl`, on this machine), each agent's proven count on that kind of task here before and with it as a bar (`codex ██████████░ 5/6 → 6/7`) with its plan usage per proven task, the router's next pick when it has one, and beside it the lesson proposed from it. Below it `Keep this lesson?`: `1` keeps it (written to AGENTS.md, CLAUDE.md kept in sync), `2` lets you reword it first, `3` drops it, Esc leaves it waiting in `/lessons`; the status line says the keys while it asks. See [Lessons for every agent](queue.md#lessons-for-every-agent).
- **Messages** - user messages, assistant responses, tool calls, tool results, notifications, errors, and extension UI
- **The task card** - when a message reads as a task ("add rate limiting to @src/api/upload.ts, 10 req/min per user"), ↵ shows how Relay will test it instead of sending it to the chat: the kind and difficulty, the requirements R1..Rn (any Relay inferred from the code marked with the file and line), what it assumed, the lessons and similar tasks here, the proof Relay runs, and which agents would work it (codex and claude, each with its model, its likely share of your plan's 5-hour window and how it did on tasks like it here). It has three looks. After a conversation, on a terminal of 140 columns or more, it is a card with a numbered question: 1 starts both agents, 2 edits the requirements first, 3 starts just the first agent, 4 queues it; ↑↓ or a digit chooses and ↵ confirms, and anything you type goes to the prompt as a change to the requirements. As the first thing you say (139 columns or more) it is a hand-off: what "done" means, each plan's 5-hour and weekly bars with this task's share, and "1. Go — I'll be away" or "2. Change what "done" means". Narrower, it is the labelled fields with one question. The letter keys work on every look: `Y` adds it to the queue and starts it, `q` only queues it, `e` edits the requirements in place (type, ↑↓, ⌫ on an empty line removes it, ctrl+g opens them in your editor, ↵ saves and starts, Esc keeps your edits; a changed line is restated as the test Relay would run, when a model is signed in), `r` says how the agents are chosen, `n` sends your message to the chat as you typed it, and Esc puts it back in the prompt. Nothing starts until you answer, and Relay's own checks are held to exactly the list you said yes to. Every question in the chat, this one and each card's menu, answers to what you would type: `y`, `yes`, `sure` or `ok`, `n` or `no`, a digit, a letter shown or a choice's word (`queue`, `edit`), pressed as a key or typed into the prompt and sent with ↵; the rest of a word after a key that answered is not typed into the prompt. A message that points at something said before ("update it in github") goes to the chat after a conversation, or gets one question ("What should “it” be?") when it is the first thing said; a task whose requirements name nothing Relay could check asks what done looks like; in a folder that is not a repository, Relay says tasks need one. When a start fails (a repository with no commits, say), one sentence says why and what fixes it, and `y` tries again. Reopening Relay in a folder says its last chat under the header ("Last chat here: … · /resume picks it up"); the home folder is never taken for a repository, even when it is one, and the status line says `~ · not a repo` there. Under each answer of the chat itself, one quiet line says who answered, how many tool calls it made, its share of your plan's 5-hour window and whether anything changed. In the prompt, `@` lists matching files with their length and when each last changed.
- **Editor** - where you type
- **The / palette** - `/` on an empty prompt lists the commands the canvas draws. With no task in focus: two columns, ON TASKS and ON THIS REPO, just above the prompt (T18). Once the chat has turned to a task (a card about it, or `/why 231` run here): ON THIS TASK · <name>, TASKS and THIS REPO under the prompt, each with what it does now and its shell form (C11). Type to filter (the words are in the prompt), ↑↓ choose, enter runs (on the task, or puts a command that needs words in the prompt), tab completes, esc closes and keeps what you typed. Every other command still works when typed.
- **Keys** - `?` on an empty prompt (or `/keys`) lists the keys just above the prompt, from your own `~/.relay/keys.json`; `?` or esc closes it.
- **Status line** - under the editor, the same shape at every width: the repository, the branch, how many tasks are running and how many need you on the left (`scriptonia · main · 1 running ·  2  need you`, never cut), and on the right one number for each of your Claude and ChatGPT plans, the higher of its 5-hour and weekly use (`claude 6% · codex 0%`), then who is signed in (`@yourname`). Dollars show there only when the chat runs on an API key. `/usage` has token, cost and context details.

The editor can be replaced temporarily by built-in UI such as `/settings` or by custom extension UI.

### Screen and motion

Relay draws inline: on your terminal's normal screen, so everything it prints goes into your scrollback and stays there. A redraw never clears the screen or the scrollback, and only the last few rows (the working line, the input and the status line, 12 rows at most) are ever redrawn.

- **Fullscreen is opt-in.** `/screen fullscreen`, `--fullscreen` or `RELAY_SCREEN=fullscreen` (the older `/fullscreen on`, `RELAY_FULLSCREEN=1` and `terminal.fullscreen` are the same switch). `/screen inline` goes back. If fullscreen fails to start twice in a row, Relay goes back to inline by itself and says so in one line.
- **Motion.** One clock drives everything that moves: the spinner turns at up to 10 frames a second, elapsed timers tick once a second and counters twice a second. `/motion reduced` (or `--reduced-motion`, `RELAY_MOTION=reduced`, `terminal.motion`, or macOS Reduce motion) shows a still `●` instead of the spinner and keeps every timer counting. `/motion off` also drops the terminal progress bar. A flag beats `RELAY_MOTION`, which beats the setting, which beats the OS.
- **Stalled.** A working line that hears nothing for 90 seconds swaps its spinner for `◌` and says `no output for 1m30s`, still counting.
- **Screen readers.** `--screen-reader` (or `RELAY_SCREEN_READER=1`) prints the chat line by line and never moves the cursor up; only the input line is rewritten, in place. Motion is off.
- **Your terminal.** At start Relay asks the terminal what it supports (synchronized output, grapheme clusters, the kitty keyboard, the background colour) in one write, waits at most 200 ms, and remembers the answer per terminal and version. Inside tmux it prints, once ever, the `~/.tmux.conf` lines it needs (see [tmux](tmux.md)).
- **Copying.** `/copy` tries the system clipboard tool first, then tmux's buffer, then OSC 52, and the message names the one that worked: `copied 42 lines · system clipboard`.

### Editor Features

| Feature | How |
|---------|-----|
| File reference | Type `@` to fuzzy-search project files |
| Path completion | Press Tab to complete paths |
| Multi-line input | Shift+Enter, or Ctrl+Enter on Windows Terminal |
| Images | Paste with Ctrl+V, Alt+V on Windows, or drag into the terminal |
| Shell command | `!command` runs and sends output to the model |
| Hidden shell command | `!!command` runs without sending output to the model |
| External editor | Ctrl+G opens `$VISUAL` or `$EDITOR` |

See [Keybindings](keybindings.md) for all shortcuts and customization.

## Slash Commands

Type `/` on an empty prompt to open the command palette (below); type `/` after other text for command completion. Extensions can register custom commands, skills are available as `/skill:name`, and prompt templates expand via `/templatename`.

The palette, `/help` and completion show the same set: the commands a developer reaches for every week, in four groups, each with the shell command that does the same where there is one. Every other command still runs when typed; `/help all` lists them.

| Command | What it does | Shell |
|---------|--------------|-------|
| **Chat** | | |
| `/new` | Start a new chat | |
| `/clear` | Clear the screen and start a new chat | |
| `/resume [chat]` | Pick a past chat in this repo (when, how long, its first line) and continue it. `/resume all` is every repo's | |
| `/chat [question]` | Ask about the code; nothing is changed (read-only tools, D-110) | |
| `/rewind [clone\|tree]` | Go back to an earlier message | |
| `/compact [instructions]` | Shorten this chat to free up room | |
| `/copy` | Copy the last answer | |
| **Tasks** | | |
| `/status` | This repo's tasks, then this machine: the background service, the Relay account, claude and codex | `relay status` |
| `/watch [task]` | Follow a task as it works | `relay watch` |
| `/diff <task>` | Review a task's change | `relay diff` |
| `/merge <task>` | Merge a proven task's pull request | `relay merge` |
| `/stop <task>` | Stop a task; its branch is kept | `relay stop` |
| `/retry <task>` | Run a stopped task again | `relay retry` |
| `/answer <task> <answer>` | Answer a question an agent asked | `relay answer` |
| `/why <task>` | Why this agent, and what was proven | `relay why` |
| `/log <task>` | Every command a task ran, with exit codes | `relay log` |
| **Account and models** | | |
| `/login [relay\|claude\|codex\|api]` | One list: your Relay account, claude's and codex's own logins (installing one after asking), and the chat's AI (an API key, Copilot or another provider). Enter signs in or connects | `relay login` |
| `/logout` | What is signed in, in one list: the Relay account, claude or codex (their own logout), the chat's providers | `relay logout` |
| `/model [chat\|claude\|codex] [model]` | The chat's model and the model each agent runs tasks on, with the plan each pays with. An agent's model is saved for every repo on this machine (`meta.agentModels`) and used from its next task; `default` is what the agent itself is set to | |
| `/usage [session]` | How full this chat is | |
| **Relay** | | |
| `/settings` | One place: THIS MACHINE (the chat's model, the sign-ins, everything else), then this repo's `.relay/config.toml` (agents, budgets, tasks, terminal, learning), saved as you go. `/settings all` is every other setting. `/config` opens the same | |
| `/doctor` | `relay doctor`'s checks, printed in the chat | `relay doctor` |
| `/update` | Update Relay | `relay update` |
| `/help [all]` | This list; `all` adds every other command and older name | |
| `/quit` | Leave Relay | |

Completion offers what each command takes as soon as you type the space after its name: the tasks a verb can act on (with their state), the places and models of `/model`, the past chats of `/resume`, the places of `/login`.

The rest are off the list but complete and run exactly the same:

| Command | Description |
|---------|-------------|
| `/account [status\|login\|logout\|reporting]` | Your Relay account: who is signed in, and its reporting |
| `/mcp` | Connect and manage MCP tools |
| `/queue <what to do>` | Hand a task to Relay and keep going |
| `/open [task]` | Open a task's pull request |
| `/lessons` | Accept or drop what Relay learned |
| `/snapshot` | Build or check the snapshot |
| `/undo [turn\|files\|effects]` | Retract the last message, restore files, or say what can't be undone |
| `/btw <question>` | Ask a question on the side; the answer stays out of this chat |
| `/name [name]` | Set or show the name of this chat |
| `/goal [objective]` | Give Relay something to keep working toward |
| `/unattended [status\|on\|off]` | Let Relay keep working while you are away |
| `/memory` | Update what Relay remembers, and its notes, skills, and subagents |
| `/repeat [status\|list\|pause\|resume\|stop\|[every <duration>] [--steer\|--follow-up] <instruction>]` | Set or view a repeating instruction |
| `/keys` | Show every keyboard shortcut |
| `/config` | The same block as `/settings` |
| `/theme`, `/motion`, `/screen`, `/fullscreen` | How Relay looks and moves |
| `/logs` | Show where daemon and client logs are saved |
| `/traces [status\|on\|off\|preview\|upload\|upload-current\|upload-all\|login]` | Preview, upload, or configure Relay traces |
| `/system-prompt` | Show the exact system prompt sent to the model |
| `/changelog` | Show what changed in each release |
| `/reload` | Reload keybindings, extensions, skills, prompts, and themes |
| `/rlm-max-depth [<int> [--global]]` | Set or view this chat's RLM max depth |

### Overlays that close with Esc

Some commands open over the chat instead of printing into it. Each one closes with Esc and gives the prompt back; the chat and its scrollback are left as they were, and none of them is a full-screen mode. Nothing wraps: at 80 columns, what does not fit is cut from the right.

| Open with | What it shows | Keys |
|-----------|---------------|------|
| `/` on an empty prompt | The command palette: the command set above, in its groups, with the shell command for each where there is one. With a task in focus, ON THIS TASK comes first: the verbs that apply to it now, each run on it (`/why 231` is `relay why 231`). Type to filter, fuzzily. A command it does not list goes on to the prompt's own completion as you type it. | ↑↓ choose · enter run · ⇥ put it in the prompt, with its completion open · esc close, keeping what you typed |
| `?` on an empty prompt, `/keys` | Every key, grouped by when it applies, built from your own `~/.relay/keys.json` (with `~/.relay/agent/keybindings.json`), then every binding with the keys it has now. | ↑↓ scroll · esc close |
| `/watch [task]` | The task's log as it happens, one numbered line per thing an agent or Relay did, with exit codes. Only Relay's own checks are green; an agent's own test run says "its own run, not proof". Below it, a composer. | 1…n one agent, then Relay's lines, 0 all · ↑↓ move · end follow · enter send · esc back |
| `/diff [task]` | The task's change against its base, one file at a time, with what it proves, its scope, what was not verified and the review note beside it from 110 columns. | j k line · ] [ hunk · n p file · c comment · e ask the chat about it · m merge · o open the pull request · l log · esc back |
| `/why <task>` | `relay why`, printed into the chat under the command: why these agents (the router's group, each agent's proven count, usage per proven result and median time here, and why it was started), the budget, why this pick, and what it used. The numbers come from the task log and the repository's `arm-outcomes.jsonl`. | it stays in the chat; `/why <task> --json` prints the raw records |
| `/lessons` | What Relay proposes to learn, and what it uses, printed into the chat with its question in the prompt's place; the status line counts them (`3 active lessons · 2 proposed`). | ↑↓ choose · Y accept · n reject · e edit the wording · a accept both (all) · x remove an active one · esc later |
| `/settings`, `/config` | Printed into the chat with the keyboard on it, once read: THIS MACHINE (↵ runs `/model chat`, `/login`, `/settings all`), AGENTS (the CLIs on this machine, the model each last ran on here, its plan and how often it was proven here), BUDGETS, TASKS, GITHUB, TERMINAL and LEARNING. Changes go into `.relay/config.toml` as you make them, one line at a time; the file's comments stay. | ↑↓ move · space on/off · ↵ change · ←→ a share · m an agent's model (`/model <agent>`) · esc back, the block stays in the chat |

**What you type to a task goes through the verbs that already exist**, and the result is proven again before anything is handed over. In `/watch`, enter sends your words to a task being worked the way `relay queue message` does: Claude Code and Codex cannot be told anything mid-turn, so each reads it as one more round when its current turn ends. A comment in `/diff` on a proven task's pull request becomes a follow-up task on that pull request's branch, and the pull request only updates once Relay proves the follow-up; on a stopped task it is `relay retry`'s note; on a task being worked it is a message, as above.

`/watch`, `/diff` and `/why` with `--json`, or naming a task that is not here, print into the chat as before.

### Older names still work

Nothing was removed. Every earlier name still completes and still runs; the ones that moved under another command run that command's verb.

| Type this | Runs |
|-----------|------|
| `/fork` | `/rewind` |
| `/clone`, `/tree` | `/rewind clone`, `/rewind tree` |
| `/context` | `/usage` |
| `/session` | `/usage session` |
| `/chats` | `/resume` |
| `/export [file]` | `/resume export` |
| `/import` | `/resume import` |
| `/share` | `/resume share` |
| `/rename` | `/name` |
| `/effort`, `/thinking` | `/model thinking` |
| `/fast` | `/model priority` |
| `/scoped-models` | `/model shortlist` |
| `/connect` | `/login` (and `/connect providers`, `/connect signout`, `/connect tools` still run) |
| `/heartbeat` | `/repeat` |
| `/heartbeats` | `/repeat list` |
| `/autonomous` | `/unattended` |
| `/refine` | `/memory` |
| `/hotkeys` | `/keys` |
| `/side` | `/btw` |

## Message Queue

You can submit messages while the agent is still working:

- **Enter** queues a steering message, delivered after the current assistant turn finishes executing its tool calls.
- **Alt+Enter** queues a follow-up message, delivered after the agent finishes all work.
- **Ctrl+C** interrupts the current operation and briefly shows the exit hint; press it again while the hint is visible to exit. Queued messages are kept and resume after your next submit or edit.
- **Escape** clears the input bar without interrupting the agent.
- **Alt+Up / Alt+Down** browse queued messages one at a time and return to the untouched draft.
- While browsing, **Enter** applies the edit as steering input and **Alt+Enter** applies it as a follow-up; submitting an empty edit deletes the item.
- **Ctrl+Option+Up / Ctrl+Option+Down** move the selected item earlier or later within its queue.

On Windows Terminal, Alt+Enter is fullscreen by default. Remap it as described in [Terminal setup](terminal-setup.md) if you want Relay to receive the shortcut.

Configure delivery in [Settings](settings.md) with `steeringMode` and `followUpMode`.

## Sessions

Sessions are saved automatically as flat JSONL files under `~/.relay/agent/sessions/`. Each session header records its working directory, which the session picker uses for project-scoped views.

```bash
relay -c                  # Continue most recent session
relay -r [path|id]        # Browse sessions or resume one directly
relay --no-session        # Ephemeral mode; do not save
relay --fork <path|id>    # Fork a session into a new session file
```

Useful session commands:

- `/usage session` shows the current session file and ID (`/session` still works).
- `/usage` shows token, cost, and context usage (`/context` still works).
- `/rewind tree` navigates the in-file session tree and can summarize abandoned branches (`/tree` still works).
- `/rewind` creates a new session from an earlier user message (`/fork` still works).
- `/rewind clone` duplicates the current active branch into a new session file (`/clone` still works).
- `/compact` summarizes older messages to free context.

See [Sessions](sessions.md) and [Compaction](compaction.md) for details.

## Agents and Recursive Subagents

Normal interactive sessions are persistent agents backed by isolated worker processes. Closing the TUI detaches the client; use `relay agents`, `relay list`, or `relay attach <agent>` to find and reattach to running work. `relay stop <agent>` stops one root agent, while `relay shutdown` stops all workers and the local supervisor.

Within a session, the model can delegate through the `rlm` callable already available in the Python REPL:

```python
# Spawn independent children. Each call returns at admission with a child handle,
# never the child's answer.
review = await rlm(
    "Review authentication and reply to the parent with findings.",
    name="auth-reviewer",
)
tests = await rlm("Find missing regression tests and reply to the parent.", name="test-reviewer")
docs = await rlm("Find stale public documentation and reply to the parent.", name="docs-reviewer")

# Children reply from their own sessions with:
# await agent_message.send(message, receiver_role="parent")
# Their replies arrive here as ordinary agent messages.

# Recover handles and follow up with a retained child.
children = await rlm.list_subagents()
await agent_message.send(
    "Also check authorization boundaries.",
    receiver_role="child",
    receiver_name=review.name,
)
```

Children inherit the parent model unless the user requests another model. They run as TypeScript `AgentSession` instances under the same root worker and can use the same provider, tools, skills, session storage, and scheduling system. See [RLM Runtime Architecture](rlm-runtime.md).

## Context Files

Relay loads `AGENTS.md` or `CLAUDE.md` at startup from:

- `~/.relay/agent/AGENTS.md` for global instructions
- parent directories, walking up from the current working directory
- the current directory

Use context files for project conventions, commands, safety rules, and preferences. Disable loading with `--no-context-files` or `-nc`.

### System Prompt Files

Replace the default system prompt with:

- `.relay/agent/SYSTEM.md` for a project
- `~/.relay/agent/SYSTEM.md` globally

Append to the default prompt without replacing it with `APPEND_SYSTEM.md` in either location.

## Exporting and Sharing Sessions

Use `/chats export [file]` to write a session to HTML (`/export` still works).

Use `/chats share` to upload the session as a secret GitHub gist (`/share` still works). It prints the gist URL. Relay hosts no viewer for it, so the gist is what other people read. Set `RELAY_SHARE_VIEWER_URL` to point at your own viewer instead.

## CLI Reference

```bash
relay [options] [@files...] [messages...]
```

### Shell Commands

```bash
relay agents
relay list [--all]
relay attach <agent>
relay stop <task|agent>
relay resume <agent>
relay rename <agent> <name>
relay send <agent> <message>
relay schedule <list|add|edit|cancel>
relay status
relay service status
relay doctor [--fix] [--all] [--json] [--verbose]
relay shutdown [--all] [--force]
relay login
relay logout
relay export [path]
relay uninstall [--yes] [--export|--no-export] [--keep-data|--remove-data]

relay package install <source> [--local]
relay package remove <source> [--local]
relay package list
relay package update [source]
relay update [--force]
relay config
```

See [Relay Packages](packages.md) for package sources and security notes.

`relay help` shows the eight commands of a task's whole life: `init`, `queue`, `status`, `watch`, `answer`, `why`, `merge` and `retry`. `relay help --all` shows every command and option.

### When something is wrong: `relay doctor`

`relay doctor` shows how Relay is set up on this machine: the copies of Relay installed (the native one in `~/.relay/bin`, an npm one), the background service (running, stopped, starting, or stuck holding its lock), who holds its lock, its socket, both versions, your sign-ins and where the logs are. Each problem is one line with the command that fixes it; it exits 1 while something is left to fix.

`relay doctor --fix` does what loses no work: it ends a service that holds its lock but no longer answers, removes a dead socket, restarts an older idle service with this version, removes a second npm copy of Relay (`npm uninstall -g`; when npm cannot run it prints that command), and cleans up leftover services. `--json` prints the report for a script; `--verbose` adds every background-service socket on the machine.

Starting a task checks the folder first. Not a git repository, no commits yet, a detached HEAD or uncommitted changes is said in one sentence with a one-key fix where one is safe (`g` runs `git init`, `c` makes the first commit or commits your changes); nothing is committed without the key. Esc goes back to the task.

### Tasks from the shell

One small command for each thing you do with a task. Each prints what it did in plain words, exits 0 when it did it and 1 when it did not, and takes `--json` for the records instead, so the same commands work in a terminal, a script or CI. A task is named by its id, its name, its issue number or its pull request's number, as `relay status` shows it.

```bash
relay status                 # The tasks here: what needs you, then what runs, waits and is queued
relay watch [task]           # Follow a task's log until it needs you or is done (every running task without one)
relay log <task>             # Everything it did, with every command Relay ran and its exit code
relay answer <task> <text>   # Answer the question an agent asked; a number picks that choice
relay why <task>             # Why these agents, why this pick, what was proven and what was not
relay diff <task>            # Its change against the base branch (a stopped task: the closest work kept)
relay open <task>            # Open its pull request
relay merge <task>           # Squash-merge a proven task's pull request, with your GitHub sign-in;
                             # with no pull request, its branch into the base branch checked out here;
                             # one waiting on a reviewer merges only once they approve (GitHub auto-merge)
relay retry <task>           # Run a stopped task again
relay stop <task>            # Stop it at the end of its agents' turns; its branch is kept
relay snapshot [--rebuild]   # The clean machine its checks run in (relay queue runnable)
relay snapshot --add webkit  # Put a package in it (apt-get, or webkit/chromium/firefox), in .relay/blueprint.yaml
relay snapshot --allow-failing [test ...]  # Let the tests that fail on main fail (or the ones named)
relay lessons [accept|remove <n>]  # What Relay learned: proposed lessons first, then the active ones
```

Inside the chat, `/status`, `/watch`, `/log`, `/answer`, `/why`, `/diff`, `/merge`, `/retry`, `/stop` and `/lessons` print the same lines: `/why 231` is `relay why 231`. `/watch` shows what is there; following a task as it happens is `relay watch` in a shell. `relay stop` and `relay resume` still take an agent: a word that names no task here is an agent, as before. Answers are kept beside the queue, in `answers.jsonl`, on this machine.

The background service's state moved from `relay status` to `relay service status`; `relay status` ends with one line saying so.

### Modes

| Flag | Description |
|------|-------------|
| default | Interactive mode |
| `-p`, `--print` | Print response and exit |
| `--mode json` | Output all events as JSON lines; see [JSON mode](json.md) |
| `--mode rpc` | RPC mode over stdin/stdout; see [RPC mode](rpc.md) |

In print mode, Relay also reads piped stdin and merges it into the initial prompt:

```bash
cat README.md | relay -p "Summarize this text"
```

### Model Options

| Option | Description |
|--------|-------------|
| `--provider <name>` | Provider, such as `anthropic`, `openai`, or `google` |
| `--model <pattern>` | Model pattern or ID; supports `provider/id` and optional `:<thinking>` |
| `--api-key <key>` | API key, overriding environment variables |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |
| `--models <patterns>` | Comma-separated patterns for Ctrl+P cycling |

Use `relay model list [search]` to list available models.

### Session Options

| Option | Description |
|--------|-------------|
| `-c`, `--continue` | Continue the most recent session |
| `-r`, `--resume [path\|id]` | Browse and select a session, or resume a specific session file or partial UUID |
| `--fork <path\|id>` | Fork a session file or partial UUID into a new session |
| `--session-dir <dir>` | Custom session storage directory |
| `--no-session` | Ephemeral mode; do not save |

Use `relay session export <file> [output]` to export a session to HTML. Use `relay export [path]` to save everything of yours Relay keeps on this machine in one archive; see [Exporting all your data](sessions.md#exporting-all-your-data).

### Tool Options

| Option | Description |
|--------|-------------|
| `--tools <list>`, `-t <list>` | Allowlist specific built-in, extension, and custom tools |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools but keep extension/custom tools enabled |
| `--no-tools`, `-nt` | Disable all tools |

Built-in tools: `ipython`.

### Resource Options

| Option | Description |
|--------|-------------|
| `-e`, `--extension <source>` | Load an extension from path, npm, or git; repeatable |
| `--no-extensions`, `-ne` | Disable extension discovery |
| `--skill <path>` | Load a skill; repeatable |
| `--no-skills`, `-ns` | Disable skill discovery |
| `--prompt-template <path>` | Load a prompt template; repeatable |
| `--no-prompt-templates`, `-np` | Disable prompt template discovery |
| `--theme <path>` | Load a theme; repeatable |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable `AGENTS.md` and `CLAUDE.md` discovery |

Combine `--no-*` with explicit flags to load exactly what you need, ignoring settings. Example:

```bash
relay --no-extensions -e ./my-extension.ts
```

### Autonomous Options

Autonomous mode is a host policy for unattended work. It starts disabled. `--autonomous` enables it, and supplying any `--autonomous-*` sub-option also enables it. The host starts each enabled run with fresh continuation, turn, token, and elapsed-time counters.

| Option | Behavior, units, and default |
|--------|------------------------------|
| `--autonomous` | Enable autonomous continuations. With no gates, the host keeps requesting work until a limit prevents another continuation. |
| `--autonomous-gate <command>` | Add a shell command that must pass before the run can finish. Repeatable commands run in CLI order; the default is no gates. |
| `--autonomous-gate-retries <n>` | Set the per-gate retry limit. Default: `3`. A failed gate can continue while its recorded attempt is at most this value; the next failed attempt exhausts the gate. |
| `--autonomous-gate-timeout-ms <n>` | Set the timeout for each gate process in milliseconds. Default: `300000` (5 minutes). A timed-out gate is failed and its process tree is stopped. |
| `--autonomous-max-continuations <n>` | Set the maximum host-injected follow-up messages. Default: `3`. |
| `--autonomous-max-turns <n>` | Set the maximum assistant responses counted while autonomous mode is enabled. Default: `12`. |
| `--autonomous-max-tokens <n>` | Set the maximum accumulated tokens. Default: `80000`; accounting includes input, output, and cache-write tokens, but excludes cache-read tokens. |
| `--autonomous-timeout-ms <n>` | Set the maximum elapsed autonomous time in milliseconds. Default: `1800000` (30 minutes). |

All `<n>` values must be positive integers: zero, negative, fractional, and non-numeric values are rejected. Value-taking autonomous flags require a separate argument, not `--flag=value`. A missing value is rejected, and a following long option is not consumed as a value. Repeating a numeric flag uses its last value; repeating `--autonomous-gate` appends another gate.

After each assistant response, configured gates run before the ordinary continuation limits are evaluated. All gates must pass for the run to finish. A failed gate supplies bounded command output to the next continuation so the agent can repair it; Relay avoids rerunning an unchanged failed gate and advances its attempt count instead. A passing gate permits completion even if a continuation, turn, token, or time limit has otherwise been reached. If a gate does not pass, or if there are no gates, the host can inject another continuation only while all four limits remain below their configured values. Limits are checked in this order: continuations, turns, tokens, then elapsed time. Reaching one prevents another automatic continuation; it does not imply task success.

For example, this noninteractive run uses a locally available model configuration, skips startup network operations, and bounds every autonomous budget while requiring the project check to pass:

```bash
relay -p \
  --autonomous \
  --autonomous-gate "npm run check" \
  --autonomous-gate-retries 2 \
  --autonomous-gate-timeout-ms 300000 \
  --autonomous-max-continuations 3 \
  --autonomous-max-turns 12 \
  --autonomous-max-tokens 80000 \
  --autonomous-timeout-ms 1800000 \
  --model openai/gpt-5.1-codex \
  --offline \
  --thinking high \
  "Fix the failing check and report the verified result."
```

`--offline` disables startup network operations; it does not supply model credentials or make provider inference offline. Choose a model already configured for the local environment.

Goals are separate from autonomous mode: `--goal <objective>` starts a persistent goal only for a new root session with no existing goal state, while autonomous mode decides whether the host should inject another continuation. `--goal-token-budget <n>` is a positive-integer token budget for that initial goal and requires `--goal`.

### Other Options

| Option | Description |
|--------|-------------|
| `--cwd <dir>` | Use a specific working directory for the session |
| `--system-prompt <text>` | Replace default prompt; context files and skills are still appended |
| `--append-system-prompt <text>` | Append to system prompt |
| `--verbose` | Force verbose startup |
| `--offline` | Disable startup network operations |
| `--fullscreen` | Draw on the whole terminal for this run (inline is the default) |
| `--motion <full\|reduced\|off>` | How much moves; reduced freezes the spinner, never timers |
| `--reduced-motion` | The same as `--motion reduced` |
| `--screen-reader` | Append-only output for screen readers, with no motion |
| `-h`, `--help` | Show help |
| `-v`, `--version` | Show version |
| `--` | End option parsing and treat all following arguments as messages |

### File Arguments

Prefix files with `@` to include them in the message:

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

# Model with provider prefix
relay --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand
relay --model sonnet:high "Solve this complex problem"

# Limit model cycling
relay --models "claude-*,gpt-4o"

# Restrict to the built-in Python REPL tool
relay --tools ipython -p "Review the code"
```

### Environment Variables

| Variable | Description |
|----------|-------------|
| `RELAY_CODING_AGENT_DIR` | Override config directory; default is `~/.relay/agent` |
| `RELAY_SESSION_DIR` | Override session storage directory; overridden by `--session-dir` |
| `RELAY_CODING_AGENT_SESSION_DIR` | Legacy alias for `RELAY_SESSION_DIR` |
| `RELAY_PACKAGE_DIR` | Override package directory, useful for Nix/Guix store paths |
| `RELAY_OFFLINE` | Disable startup network operations, including update checks, package update checks and the model catalogue download |
| `RELAY_SKIP_VERSION_CHECK` | Skip the Relay version update check at startup. This prevents the release manifest request |
| `RELAY_DOWNLOAD_BASE_URL` | Override the Relay release manifest and tarball base URL |
| `RELAY_MODEL_CATALOG_URL` | Read the model catalogue from another https address (see [providers.md](providers.md#where-models-come-from)) |
| `RELAY_CACHE_RETENTION` | Set to `long` for extended prompt cache where supported |
| `RELAY_SHARE_VIEWER_URL` | Point `/chats share` at a session viewer you run; without it it prints the gist URL |
| `RELAY_TRACES_API_KEY` | API key used only for opt-in trace sharing |
| `RELAY_TRACES_BASE_URL` | Override the Relay trace upload API base URL |
| `RELAY_KERNEL_PYTHON` | Use an existing Python environment with `relay-runtime` instead of bootstrapping `~/.relay/agent/kernel-venv` |
| `RELAY_SCREEN` | `inline` or `fullscreen`; outranks `RELAY_FULLSCREEN` and `terminal.fullscreen`, and `--fullscreen` outranks it |
| `RELAY_MOTION` | `full`, `reduced` or `off`; outranks `terminal.motion` and macOS Reduce motion, and `--motion` outranks it |
| `RELAY_SCREEN_READER` | `1` is the same as `--screen-reader` |
| `VISUAL`, `EDITOR` | External editor for Ctrl+G |

The remaining `PI_*` variables are compatibility names still read by the current runtime. They do not change the application name, command, or default `~/.relay/agent` configuration path.

## Design Principles

Relay keeps the model-facing tool surface small while making the Python REPL runtime powerful and composable. The built-in `ipython` tool provides durable state, project command execution, Python skills, MCP-backed integrations, and the native `rlm` delegation API without presenting each capability as a separate model tool.

Recursive subagents are a core capability, not an optional extension. The TypeScript host owns every parent and child agent loop so recursion uses the same provider, session, tool, skill, scheduling, usage-accounting, and recovery infrastructure. The Python `rlm` package is a thin host bridge rather than a separate agent implementation.

Extensions, skills, prompt templates, themes, and Relay packages remain the primary customization surfaces. They can add project-specific workflows, custom tools and UI, permission policies, provider integrations, and orchestration patterns around the built-in runtime.
