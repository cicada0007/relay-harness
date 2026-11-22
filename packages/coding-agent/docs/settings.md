# Settings

Relay uses JSON settings files with project settings overriding global settings.

| Location | Scope |
|----------|-------|
| `~/.relay/agent/settings.json` | Global (all projects) |
| `.relay/agent/settings.json` | Project (current directory) |

Edit directly or use `/settings` for common options.

`/settings` also holds the **Spending limit**: the most one task may spend on your AI account, $25 a task unless you chose otherwise (first run sets it without asking). It is the per-task limit in `~/.relay/agent/policies.json`, the one `relay policy --usd` sets, and every queue on this computer is held to it; the status line shows it as `cap $25 a task`.

## All Settings

### Model & Thinking

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProvider` | string | - | Default provider (e.g., `"anthropic"`, `"openai"`) |
| `defaultModel` | string | - | Default model ID |
| `defaultThinkingLevel` | string | `"xhigh"` | `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in output |
| `thinkingBudgets` | object | - | Custom token budgets per thinking level |

#### thinkingBudgets

```json
{
  "thinkingBudgets": {
    "minimal": 1024,
    "low": 4096,
    "medium": 10240,
    "high": 32768
  }
}
```

### UI & Display

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `theme` | string | `"dark"` | Theme name (`"relay"`, `"dark"`, `"light"`, `"high-contrast"`, or custom) |
| `diffColors` | string | `"default"` | Diff palette: `"default"` (green added, red removed) or `"colour-blind"` (blue added, orange removed). `RELAY_DIFF_COLORS` overrides it |
| `quietStartup` | boolean | `false` | Hide startup header |
| `collapseChangelog` | boolean | `false` | Show condensed changelog after updates |
| `treeFilterMode` | string | `"user-only"` | Default filter for `/tree`: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `editorPaddingX` | number | `0` | Horizontal padding for input editor (0-3) |
| `autocompleteMaxVisible` | number | `5` | Max visible items in autocomplete dropdown (3-20) |
| `showHardwareCursor` | boolean | `false` | Show terminal cursor |

### Update Checks

Stable builds fetch `latest.json` from the release channel they were published to; beta builds fetch `beta.json` and stay on the beta channel. The channel is recorded in the package at release time, so a build checks the location it was actually published to. A source checkout was published nowhere, so it checks nothing. Override the base URL with `RELAY_DOWNLOAD_BASE_URL`.

Set `RELAY_SKIP_VERSION_CHECK=1` to disable the Relay version update check. Use `--offline` or `RELAY_OFFLINE=1` to disable startup network operations, including update checks, package update checks and the model catalogue download.

The stable `latest.json` and beta `beta.json` manifests use the same JSON shape:

```json
{
  "version": "v0.73.1",
  "package": "relay-worker",
  "tarball": "releases/v0.73.1/relay-worker-0.73.1.tgz",
  "tarballs": [
    { "package": "relay-worker", "file": "relay-worker-0.73.1.tgz", "sha256": "<64 hex digits>" }
  ]
}
```

`version` is required. `package` is optional and may also be named `packageName`; it defaults to the current package name, and when it differs, `relay update` removes the old package after installing the new one. `tarball` is resolved against the channel and must stay under it.

`relay update` installs only a tarball it has verified. It does what `install.sh` does: it downloads `releases/v<version>/SHA256SUMS` and the tarball, checks the tarball's SHA-256 against both `SHA256SUMS` and the manifest's `tarballs` entry, and runs `npm install -g` on the downloaded file. npm 12 refuses to install a remote tarball URL, but installs a local file. If the manifest cannot be read, names no tarball, or publishes no checksum for it, or if the download fails verification, `relay update` stops with an error and exits non-zero. It never falls back to installing a package by name from a registry. `RELAY_OFFLINE` and `RELAY_SKIP_VERSION_CHECK` also stop `relay update`, because it cannot check the channel. To recover, reinstall with `curl -fsSL https://relayevals.com/install.sh | bash`.

### Anonymous usage counts

Every machine, signed in or not, sends relayevals.com a few anonymous counts, so the places people get stuck can be found and fixed. This is all of it:

| Count | When | What it carries |
|-------|------|-----------------|
| First run | Each first-run step reached, and how first run ended | The step, and finished, not now, left or an error |
| First reply | A model answers on this machine for the first time | Nothing else |
| A day of use | Once on each local day you use Relay: a prompt you send (in the chat, `relay -p`, an editor, an RPC client or an SDK program) or a queue run you start. Opening Relay, a chat coming back, scheduled check-ins, goal continuations and a queue's own turns are not | The `spend.json` total rounded down to whole dollars, and how the model in use is paid for: Claude plan, ChatGPT plan, API key, other, or none |
| Spend milestone | The total crosses $1, $5, $10, $15, $20, $50 or $100 | The milestone |
| Blocked | An error stops what you were doing, at most once a day for each | A code from Relay's own list (for example `PROVIDER_AUTH` or `NO_MODEL`) |
| The $20 sign-in | Heads-up shown, asked to sign in, not now, a sign-in started, finished or stopped | A code |
| First start of a release that counts | Once per install | New, or already used before |

Each one also carries the Relay version, the OS family (macOS, Linux, Windows) and the sha256 of the random installation ID in `telemetry.json`; the ID itself never leaves the machine. The installer sends one count of its own when it ends: installed, or the step that failed (Ctrl+C sends it in the background and exits at once). Nothing else is sent: never your code, prompts, the model's replies, file, folder, repository or branch names, your name, email or machine name, and nothing that joins these counts to your Relay account, even after you sign in. See relayevals.com/privacy.

Counts wait in `counts.json` in the agent directory (at most 200, none older than 7 days) and are sent in small batches in the background; a run that ends first leaves them for the next. Sending never slows anything down or prints anything, and a count that cannot be sent is dropped. The first interactive start says so once.

They use the same switches as telemetry below: `DO_NOT_TRACK=1`, `RELAY_TELEMETRY=0`, `telemetry.enabled: false`, or offline mode each send nothing, from Relay or its installer. `RELAY_COUNTS_URL` replaces the address they go to (empty sends nothing), for development. Relay's background service keeps the environment and settings it started with, so after turning counts off run `relay shutdown` once (it stops your running agents); Relay starts the service again, with the new setting, the next time you run it.

### Shared lessons (off)

Relay sends no lesson anywhere unless teaching is switched on (`RELAY_TEACHING=1`, off by default) **and** you turn on "Share what Relay learned" on the panel's Learning page (off until you do) **and** you press Share now (D-94). Even then a lesson goes only when the learning gate let it in, no untrusted input reached it, it was used in at least 3 tasks that then passed their checks, and redaction leaves no file path, name, code or anything like a key in it. A send carries, for each lesson, its words, its kind, the model tag, its pass count, and a random id for this machine kept in `teaching.json` in the agent directory, with this machine's Relay sign-in so relayevals.com can limit and delete on request. Never your code, files, sessions, prompts, tasks or repository names. `RELAY_LESSONS_URL` replaces the address (empty sends nothing); offline mode sends nothing.

### Pseudonymous usage analytics

Relay can send pseudonymous, aggregate usage and performance events to a collector you configure with `RELAY_TELEMETRY_ENDPOINT`. Nothing is sent when no endpoint is configured, which is the default. These events include version and operating-system category, onboarding outcome and duration, execution mode (`interactive`, `print`, `json`, `rpc`, or `acp`), run outcomes, TTFT and latency, prompt and turn counts, token usage, tool success counts, retries, and compactions.

Relay does not send prompts, responses, thinking, tool arguments or results, command text, filenames, paths, repository information, environment variables, credentials, raw error messages, hostnames, usernames, emails, or hardware identifiers. A random installation ID is stored as `telemetry.json` in the configured agent directory (normally `~/.relay/agent/`).

Telemetry can be disabled globally or for an individual project. Project settings can only further restrict telemetry: they cannot re-enable a global opt-out or suppress the global one-time disclosure.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `telemetry.enabled` | boolean | `true` | Send the anonymous usage counts, and pseudonymous aggregate usage and performance events when a collector is configured |

Turn both off with any of:

```json
{
  "telemetry": {
    "enabled": false
  }
}
```

```bash
RELAY_TELEMETRY=0 relay
DO_NOT_TRACK=1 relay
relay --offline
```

`RELAY_TELEMETRY_ENDPOINT` overrides the ingestion endpoint for development and self-hosted deployments.

### Session cost reporting

Separate from the counts and analytics above, and on a different switch. When this machine is **signed in to a Relay account** with `relay login` or `/account login`, the end of a session reports what that session cost to the account server. A signed-out machine reports nothing, and this happens whether or not telemetry is on: they are unrelated channels, so turning telemetry off does not turn this off.

What is sent: how long the session ran, how many prompts, runs, tool calls and model calls it made, tokens in each direction, the cost in whole micro-dollars, and, for a `relay queue` task, the whole minutes of cloud time its checks used. Every field is a number apart from an opaque session id and, for a session on the [Claude plan](providers.md#claude-plan) route, `via: "claude-plan"`, which says its cost is an estimate at API list price. There is no field a prompt, a path, a branch, a repository name, a model or an email could travel in. The server's schema refuses anything else rather than trusting the client.

It never blocks, never retries and never delays a turn: if the report cannot be sent it is dropped. Signing in changes nothing else about how Relay runs.

Signed in or not, Relay adds up the list-price cost of its model work in `~/.relay/agent/spend.json`. The total stays on the machine; only the [anonymous counts](#anonymous-usage-counts) carry it, rounded down to whole dollars. It counts the same with telemetry off.

Signing in also sends this machine's name — its hostname, without unprintable characters and cut to 64 — so relayevals.com can list the machine by name. Only your own account is shown it, on relayevals.com/control/machines: not a teammate, not your team's owner and not Relay's staff, because a hostname so often carries a person's name.

Signing out with `relay logout`, `/account logout` or the panel asks relayevals.com to revoke this machine's token first, so a copy of the account file elsewhere stops working. It waits a few seconds at most, and the machine is signed out whatever the answer; if the token could not be revoked, you are told so.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `relayUsageReporting` | boolean | `true` | Report what each session costs to the signed-in Relay account |
| `sandboxChecks` | boolean | `true` | Run `relay queue` checks in Relay's E2B sandboxes when signed in and the plan includes them; `false` keeps them on this machine. See [queue.md](queue.md#sandbox-checks) and [plans.md](plans.md) |
| `e2bTasks` | boolean | `false` | Run each `relay queue` task attempt, and its checks, in E2B sandboxes in your own E2B account, with `E2B_API_KEY`. Read from the global settings only; `RELAY_E2B_TASKS` (`1` or `0`) wins. See [queue.md](queue.md#tasks-in-e2b) |
| `meta.attempts` | number | unset | While the meta-harness is on (the default; `RELAY_META=0` turns it off) and its router is off (`RELAY_META_ROUTER=0`), how many Relay attempts work each `relay queue` task at once, from 1 to 5, each with an equal share of its budget. Unset means 1. With the router on, it chooses the attempts instead. See [queue.md](queue.md#several-attempts-at-once) |
| `credits.taskLimitUsd` | number or `"off"` | plan's | Pricing v5 (D-118). The spend limit on one task on Relay's models, in dollars, on Pro, Team and Enterprise: $5, $10 and $10 unless set, between $0.50 and $100, or `"off"` for no limit (your credits still stop a task at zero; relayevals.com is told its most, $10,000). Free's is $0.50 and does not change. At the limit the task stops with its work kept. From the global settings only |
| `credits.askOverUsd` | number | `1` | Pricing v5 (D-118). A task on Relay's models whose estimate is over this many dollars asks before it starts; under it, it starts on its own. From the global settings only |
| `meta.race` | boolean | `false` | While the meta-harness is on (the default), whether a hard task's attempts work at the same time, as the router plans them (two, by its starting table). Off, every task starts one attempt, and the next one in its plan only after the one before it failed Relay's own checks. A task that is not hard starts one attempt either way. See [queue.md](queue.md#several-attempts-at-once) |
| `meta.machines` | number | unset | While the meta-harness is on (the default), the most E2B machines it runs at once on this machine, for every task and every repository together: one that finds none free waits. From the global settings only. Unset means relay.arch's `limits.e2bMachines` (20, E2B's Hobby plan). See [queue.md](queue.md#several-attempts-at-once) |
| `meta.providerCalls` | object | unset | While the meta-harness is on, the most model calls Claude Code and Codex attempts in E2B make at once to each provider (`anthropic`, `openai`, whole numbers), for every task together: a call that finds none free waits. From the global settings only. Unset means relay.arch's `limits.providerCalls` (8 each) |
| `meta.harnesses` | array | unset | Coding agents of your own with a command line, each a declaration (its name, command, how it takes the prompt, how its output and cost are read, how to ask whether you are signed in, its time limit), which the meta-harness's router may start once you allow them (`relay router allow <name>`). Read from the global settings only, never a repository's, since each is a command this machine runs; `~/.relay/agent/meta/harnesses.json` holds more. See [queue.md](queue.md#several-attempts-at-once) |
| `meta.armEnv` | array | unset | More names a Claude Code, Codex or declared attempt may take from this machine's environment, beside the allow-list every attempt gets: a variable's name, or a prefix ending in `*` (`["NPM_TOKEN", "MYAPP_*"]`). From the global settings only. See [queue.md](queue.md#several-attempts-at-once) |
| `meta.armNetwork` | boolean | `false` | Lets Codex attempts reach the network and search the web (installs, fetches, a dev server on their own port). Off, their sandbox reaches no network. From the global settings only, so a repository cannot turn it on. See [queue.md](queue.md#several-attempts-at-once) |

The meta-harness is not a setting: it is on for `relay queue run` unless one environment variable, `RELAY_META=0`, turns it off (on by default since 30 Oct 2026), and with it every part (Understand, the router, the verifier) unless that part's own variable says off (`RELAY_META_UNDERSTAND=0`, `RELAY_META_ROUTER=0`, `RELAY_META_VERIFY=0`). With `RELAY_META=0`, no queue task is worked by it, whatever the parts' variables say. See [queue.md](queue.md#several-attempts-at-once).

Turn it off from inside Relay:

```
/account reporting off
```

or in settings:

```json
{
  "relayUsageReporting": false
}
```

### Warnings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `warnings.anthropicExtraUsage` | boolean | `true` | No effect since 0.6.103: it warned about extra usage on Relay's Claude Pro/Max sign-in, which was removed |

```json
{
  "warnings": {
    "anthropicExtraUsage": false
  }
}
```

### Compaction

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `compaction.enabled` | boolean | `true` | Enable auto-compaction |
| `compaction.reserveTokens` | number | `16384` | Tokens reserved for LLM response |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens to keep (not summarized) |

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

### Safe local learning

Off by default (D-90). With `learning.proposals` on, a lesson refine wants to save for every session on this machine is
a proposal first: it goes live at once when its session read nothing untrusted and it passes the checks (no secret, no
instruction to skip checks, lift limits or send data away, not too long, not a change to a lesson you kept), and
otherwise waits as one line with Keep and Forget on the panel's Learning page. Learning's model calls spend from their
own ceilings, and in a queue task they count as the task's spend. Read from the global settings file only.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `learning.proposals` | boolean | `false` | Lessons become proposals that pass the local gate before any session uses them. `RELAY_LEARNING_PROPOSALS=1` turns it on for one process |
| `learning.sessionUsd` | number | `0.25` | Learning's ceiling per session, in dollars |
| `learning.dayUsd` | number | `1` | Learning's ceiling per UTC day on this machine, in dollars |
| `learning.replay.capUsd` | number | `0` | Replay a lesson against recent verified tasks before it passes, spending at most this. `0` means no replay, and the gate says "not replayed" |
| `learning.replay.tasks` | number | `5` | How many recent verified tasks a lesson is replayed against |

```json
{
  "learning": {
    "proposals": true,
    "sessionUsd": 0.25,
    "dayUsd": 1,
    "replay": { "capUsd": 0.2, "tasks": 5 }
  }
}
```

### Branch Summary

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved for branch summarization |
| `branchSummary.skipPrompt` | boolean | `false` | Skip "Summarize branch?" prompt on `/tree` navigation (defaults to no summary) |

### Retry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry on transient errors |
| `retry.maxRetries` | number | `10` | Maximum agent-level retry attempts |
| `retry.baseDelayMs` | number | `8000` | Base delay for agent-level exponential backoff (8s, 16s, then `retry.maxDelayMs`) |
| `retry.maxDelayMs` | number | `30000` | Longest wait between retries (30 s) |
| `retry.unattendedBudgetMs` | number | `7200000` | How long an autonomous run or an active goal keeps retrying transient failures (2 h). `0` stops at `retry.maxRetries`, as an attended session does |
| `retry.provider.timeoutMs` | number | SDK default | Provider/SDK request timeout in milliseconds |
| `retry.provider.maxRetries` | number | SDK default | Provider/SDK retry attempts |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Max server-requested delay before failing (60s) |
| `retry.provider.idleTimeoutMs` | number | `300000` | Stop a model response that sends nothing for this long, and retry it (5 min). `0` disables it |

When a provider requests a retry delay longer than `retry.provider.maxRetryDelayMs` (e.g., Google's "quota will reset after 5h"), the request fails immediately with an informative error instead of waiting silently. Set to `0` to disable the cap.

`retry.provider.idleTimeoutMs` measures silence, not length. The clock starts when the request is sent and restarts on every streamed event, so a long response that keeps streaming is never cut, while a provider that never answers, or a stream that goes quiet partway, is stopped and retried like any other transient error.

An attended session stops retrying after `retry.maxRetries`. A session nobody is watching, in autonomous mode or with an active goal, keeps retrying transient failures for `retry.unattendedBudgetMs` instead, waiting at most `retry.maxDelayMs` between attempts, and stops sooner when an autonomous limit is reached. A provider outage of a few minutes no longer ends an unattended run.

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 10,
    "baseDelayMs": 8000,
    "provider": {
      "timeoutMs": 3600000,
      "maxRetries": 0,
      "maxRetryDelayMs": 60000,
      "idleTimeoutMs": 300000
    }
  }
}
```

### Message Delivery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `steeringMode` | string | `"one-at-a-time"` | How steering messages are sent: `"all"` or `"one-at-a-time"` |
| `followUpMode` | string | `"one-at-a-time"` | How follow-up messages are sent: `"all"` or `"one-at-a-time"` |
| `transport` | string | `"sse"` | Preferred transport for providers that support multiple transports: `"sse"`, `"websocket"`, or `"auto"` |

### Terminal & Images

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `terminal.showImages` | boolean | `true` | Show image type and dimensions in terminal |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when content shrinks (can cause flicker) |
| `terminal.fullscreen` | boolean | `false` | Draw on the alternate screen with a scrollable transcript. Off means inline, the default; `RELAY_SCREEN` and `RELAY_FULLSCREEN` override it |
| `terminal.motion` | string | unset | `"full"`, `"reduced"` or `"off"`. Unset follows `RELAY_MOTION`, then macOS Reduce motion, then full |
| `images.autoResize` | boolean | `true` | Resize images to 2000x2000 max |
| `images.blockImages` | boolean | `false` | Block all images from being sent to LLM |

### Shell

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `shellPath` | string | - | Custom shell path (e.g., for Cygwin on Windows) |
| `shellCommandPrefix` | string | - | Prefix for every bash command (e.g., `"shopt -s expand_aliases"`) |
| `npmCommand` | string[] | - | Command argv used for npm package lookup/install operations (e.g., `["mise", "exec", "node@20", "--", "npm"]`) |

```json
{
  "npmCommand": ["mise", "exec", "node@20", "--", "npm"]
}
```

`npmCommand` is used for all npm package-manager operations, including installs, uninstalls, and dependency installs inside git packages. Use argv-style entries exactly as the process should be launched. When `npmCommand` is configured, git package dependency installs use plain `install` to avoid npm-specific flags in wrappers or alternate package managers.

Normally the package manager's global modules location is queried using `root -g`. As a special case, if the first element of `npmCommand` is `"bun"`, the modules location will instead be queried with `pm bin -g`.

### Claude plan

For the [Claude plan](providers.md#claude-plan) route, which is on unless `RELAY_CLAUDE_PLAN=0` is set. Read only from `~/.relay/agent/settings.json`: a project's settings cannot name a program to run or opt you in to unattended use.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `claude.executable` | string | - | Absolute path to a Claude Code binary to run instead of the one Relay's Claude Agent SDK runtime ships. Relay never searches `PATH`; a version other than the tested one gets a warning |
| `claude.allowUnattended` | boolean | `false` | Lets autonomous mode, `/unattended` and `relay queue` run on Claude plan models, which count against your plan's limits. Without it they are refused with a one-line explanation; interactive use never asks |

```json
{
  "claude": {
    "executable": "/opt/homebrew/bin/claude",
    "allowUnattended": true
  }
}
```

### Daemon

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `idleEvictionMinutes` | number or `"off"` | `90` | Idle threshold in minutes for whole-tree worker eviction and individual idle-child passivation; `"off"` disables both. |
| `rlmChildIdleTimeoutMs` | number | `1800000` | A subagent that sends nothing for this many milliseconds is stopped, and its parent gets a failure notice and stops waiting on it. `0` disables the limit. |

`idleEvictionMinutes` is a global daemon policy and is read only from `~/.relay/agent/settings.json`. Set it to a positive number to configure the idle threshold.

### Sessions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `sessionDir` | string | - | Directory where session files are stored. Accepts absolute or relative paths, plus `~`. |

```json
{ "sessionDir": ".relay/agent/sessions" }
```

When multiple sources specify a session directory, precedence is `--session-dir`, `RELAY_SESSION_DIR`, the legacy `RELAY_CODING_AGENT_SESSION_DIR`, then `sessionDir` in `settings.json`.

### Model Cycling

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabledModels` | string[] | - | Model patterns for Ctrl+P cycling (same format as `--models` CLI flag) |

```json
{
  "enabledModels": ["claude-*", "gpt-4o", "gemini-2*"]
}
```

### Queue routing

How `relay queue` picks a model for each task (see [queue.md](queue.md#routing)). A tier holds the `provider/model-id` of a model you connected with `/connect`.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `models.tiers.decider` | string | the team's planner | Plans new sessions and requests, and sizes up tasks added as text or from an issue |
| `models.tiers.strong` | string | the team's worker | Child agents, and large, cross-file, risky and test-writing tasks |
| `models.tiers.fast` | string | the team's light worker | Small child tasks, and small, low-risk tasks that have tests, and research |
| `models.autoPlanner` | boolean | `true` | A new session plans on the decider tier unless you choose its model |
| `models.suitability` | object[] | the table in queue.md | Rows that replace the default table; the first match wins |
| `models.deciderShare` | number | `0.15` | The Decider's share of `relay queue run --spend-cap`, for routing, consults and reviews |

```json
{
  "models": {
    "tiers": {
      "decider": "<provider>/<model-id>",
      "strong": "<provider>/<model-id>",
      "fast": "<provider>/<model-id>"
    },
    "suitability": [
      { "id": "risky", "when": { "risk": ["medium", "high"] }, "tier": "strong", "reviewAtDone": true },
      { "id": "small", "when": [{ "size": "S" }, { "kind": "research" }], "tier": "fast" }
    ]
  }
}
```

- **Row conditions:** `size` (S, M, L), `risk` (low, medium, high) and `kind` (code, tests, research) each take one value or a list. `crossFile`, `singleLanguage` and `testsExist` take true or false. A row with a list of conditions matches when any of them holds.
- **Unset tiers:** each takes the first model on its [model team](model-team.md) list that your sign-ins can run, and the default model when none can.
- **Project settings:** a project's `models.tiers` replace the global ones one tier at a time.
- **Checked at start:** the settings are checked when `relay queue run` or `relay queue plan` starts, and a bad value stops it with the setting's name. So does a tier whose model your account cannot run (a ChatGPT account runs only some Codex models); the message lists the models it can run.

### Queue setup

How `relay queue` and `relay panel` set a repository up the first time (see [queue.md](queue.md#the-blueprint)).

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `setupProposals` | boolean | `true` | When a repository's files name no `initialize`, `test`, `lint` or `build` command, ask your fast-tier model for one, and for one fix to a command that fails. Every proposal is guarded and tried once before it is kept; `false` sets repositories up from their files alone |
| `dependencyCache` | boolean | `true` | Give a new task worktree a kept install, instead of running `initialize`, when its lockfile matches and skipping `initialize` loses nothing. See [queue.md](queue.md#the-dependency-cache) |
| `dependencyCacheMaxGb` | number | `10` | How much the dependency cache under `~/.relay/agent/cache` may hold, in GB; the least recently used entries go first |

- **When it is skipped:** with the setting off, with no model signed in, or in offline mode (`--offline`, `RELAY_OFFLINE=1`), setup says once, in its log, that it did not ask the model and why, and goes on with the commands the repository's files name.
- **Project settings:** a project's `setupProposals` replaces the global one.
### Markdown

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |

### Resources

These settings define where to load extensions, skills, prompts, and themes from.

Paths in `~/.relay/agent/settings.json` resolve relative to `~/.relay/agent`. Paths in `.relay/agent/settings.json` resolve relative to `.relay/agent`. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `packages` | array | `[]` | npm/git packages to load resources from |
| `extensions` | string[] | `[]` | Local extension file paths or directories |
| `skills` | string[] | `[]` | Local skill file paths or directories |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme file paths or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands |
| `enableBuiltinSkills` | boolean | `true` | Load built-in skills shipped with relay |
| `bundledSkills.websearch` | boolean | `true` | Load the built-in `websearch` skill |

Arrays support glob patterns and exclusions. Use `!pattern` to exclude. Use `+path` to force-include an exact path and `-path` to force-exclude an exact path.

Disable the built-in `websearch` skill while keeping normal skill discovery enabled:

```json
{
  "bundledSkills": {
    "websearch": false
  }
}
```

#### packages

String form loads all resources from a package:

```json
{
  "packages": ["@org/my-skills", "@org/my-extension"]
}
```

Object form filters which resources to load:

```json
{
  "packages": [
    {
      "source": "@org/my-skills",
      "skills": ["web-search", "transcribe"],
      "extensions": []
    }
  ]
}
```

See [packages.md](packages.md) for package management details.

## Example

```json
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-20250514",
  "defaultThinkingLevel": "xhigh",
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3
  },
  "enabledModels": ["claude-*", "gpt-4o"],
  "warnings": {
    "anthropicExtraUsage": true
  },
  "packages": ["@org/my-skills"]
}
```

## Project Overrides

Project settings (`.relay/agent/settings.json`) override global settings. Nested objects are merged:

```json
// ~/.relay/agent/settings.json (global)
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 16384 }
}

// .relay/agent/settings.json (project)
{
  "compaction": { "reserveTokens": 8192 }
}

// Result
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 8192 }
}
```

A project's `npmCommand`, `shellPath` and `shellCommandPrefix` name programs Relay runs, and its `extensions` and `packages` are code. They apply only once the folder is trusted; until then the global values are used and the project's extensions and packages are left out. An interactive start asks, and `relay trust` trusts the current folder. See [extensions.md](extensions.md#project-extensions-run-only-in-a-trusted-folder).
