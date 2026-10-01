# Claude-plan spike (S5): what the real Claude Code binary does

Date: 2026-10-01. Pinned versions: `@anthropic-ai/claude-agent-sdk@0.3.286`, which bundles Claude Code
CLI `2.1.286` (darwin-arm64 binary sha256 `75e3016e…f21433`, matching the SDK's `manifest.json`).

This records what the real binary did when the real SDK `query()` drove it against Relay's loopback mock
Messages API. Slices S6 to S9 build on these facts. Every claim below comes from a captured request, a
recorded stream-json frame, or a result the spike script printed. Anything not observed is listed under
[Not verified](#not-verified).

## How it was run (and how to rerun it)

- Script: `packages/coding-agent/test/claude-plan/spike/run-spike.ts` (helpers in `spike-lib.ts`). It is not
  a `*.test.ts` file, so CI never runs it.
- Mock: `packages/coding-agent/test/claude-plan/fakes/mock-messages-server.ts`, a `node:http` server on
  `127.0.0.1` with a random port.
- Isolation for every CLI run:
  - `ANTHROPIC_BASE_URL` points at the mock, with `ANTHROPIC_API_KEY=fake-key`.
  - `HOME` and `CLAUDE_CONFIG_DIR` are fresh scratch dirs for each experiment.
  - `settingSources: []` and `tools: []`.
  - On macOS the binary runs under `/usr/bin/sandbox-exec`, with a profile that denies all outbound
    network except loopback and unix sockets.
  - `HTTPS_PROXY`/`HTTP_PROXY` point at a loopback proxy that refuses and logs every request
    (`NO_PROXY=127.0.0.1,localhost`).
- No paid calls and no subscription use. The founder's `~/.claude` was never read.

Rerun it from `packages/coding-agent` with Node 22:

```bash
SDK=$SCRATCH/s5-sdk   # any directory outside the repo
mkdir -p $SDK && (cd $SDK && echo '{"private":true}' > package.json && \
  npm install --ignore-scripts @anthropic-ai/claude-agent-sdk@0.3.286 zod@^4 @anthropic-ai/sdk @modelcontextprotocol/sdk@^1.29.0)
CLAUDE_PLAN_SDK_DIR=$SDK SPIKE_OUT=$SCRATCH/spike-out \
  npx tsx test/claude-plan/spike/run-spike.ts [--record] [--only=tool_roundtrip,resume]
# the 11-minute park:
CLAUDE_PLAN_SDK_DIR=$SDK SPIKE_OUT=$SCRATCH/spike-long SPIKE_PARK_MS=660000 \
  npx tsx test/claude-plan/spike/run-spike.ts --only=long_park
```

Results go to `$SPIKE_OUT/results.json`. `--record` rewrites the fixtures in
`test/claude-plan/fixtures/`, with paths sanitized.

The full run takes about 50 s, plus the long park. The `fake_cli_replay` experiment also drives the
layer-b fake child process through the real SDK `query()`. That proves the fake satisfies the real SDK:
both turns completed and the parked handler got `toolUseId`.

**Disclosure.** One early probe ran before the sandbox and proxy existed, without
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. In that probe the CLI reached `api.anthropic.com` with the
fake key and got `401` on its bootstrap and org fast-mode fetches. No model call was billed. Every later
run was sandboxed.

## Verdicts on the plan's unverified facts

| # | Plan assumption | Verdict | Evidence |
|---|---|---|---|
| 1 | A parked in-process MCP handler holds for long periods | **Confirmed for 3 s and 11 min** (see [Long park](#long-park)); hours not tested | `long_park`, `tool_roundtrip` |
| 2 | Non-readOnly MCP calls run one at a time, in model order | **Confirmed.** Three parallel `tool_use` blocks reached the handlers strictly one after another, in model order (1.5 s each, no overlap). Two tools with `annotations.readOnlyHint: true` ran **concurrently** (started 2 ms apart). | `parallel_tools` |
| 3 | `_meta["claudecode/toolUseId"]` reaches SDK MCP handlers | **Confirmed.** `tools/call` params carry `_meta: {"claudecode/toolUseId": "toolu_…", "progressToken": N}`, and the id equals the model's `tool_use.id`. S8 can match by id; order plus input stays as the fallback. | `tool_roundtrip`, fixture line 22 |
| 4 | The CLI streams `message_stop` to the host before it invokes the MCP handler (D-18) | **Refuted.** The `tools/call` control request goes out right after the `assistant` frame for the `tool_use` block, **before** that block's `content_block_stop`, `message_delta` and `message_stop`. The handler ran 3 to 11 ms after the `tool_use` frame. `message_stop` then arrived 2 ms later, **while the handler was still parked**. | `tool-roundtrip.jsonl` frames 21-26; `timing.messageStopArrivedWhileParked: true` |
| 5 | `priority: 'next'` sent while handlers are parked lands in the very next request | **Confirmed, with a twist.** The steer reaches the next request (the one carrying the tool_result) as a `role: "system"` message: "The user sent a new message while you were working:\n<text>\n\nThis is how Claude Code surfaces messages the user sends mid-turn …". A message with **no** priority behaves identically. `priority: 'now'` behaves differently (see [Steering](#steering)). | `steer_priority_next`, `steer_no_priority`, `steer_priority_now` |
| 6 | PostToolBatch `{continue:false}` stops the loop before the next model call | **Confirmed.** No further request was made. Result: `subtype: "success"`, `is_error: false`, `terminal_reason: "hook_stopped"`. The next user message is sent in the **same** user message as the tool_result, followed by a system block "PostToolBatch hook stopped continuation: <stopReason>", so `stopReason` reaches the model. | `post_tool_batch_stop` |
| 7 | resumeSessionAt / resumeDropsTurn, and what is synthesized for a dangling tool_use | **Confirmed working offline against the mock** (see [Resume](#resume)) | `resume` |
| 8 | Identity line, billing text, no "You are Claude Code", env/cwd context section | **Partly refuted.** The identity line and billing block are sent even with a plain-string `systemPrompt`, and an environment block **is** added (see [Request shape](#request-shape)). "You are Claude Code" never appeared in any captured request. | every captured request |
| 9 | `CLAUDE_AGENT_SDK_MCP_NO_PREFIX=1` exposes the bare name `ipython` | **Confirmed** for the model-visible name (`tools[].name == "ipython"`). **But** `allowedTools: ["ipython"]` is ignored: under `permissionMode: "dontAsk"` the call is denied (`system/permission_denied`, an error tool_result "Permission to use ipython has been denied because Claude Code is running in don't ask mode…", and the handler is never called). `mcp__relay__ipython`, `mcp__relay` and `mcp__relay__*` all work. `port.ts` therefore uses `permissionRuleName()` = `mcp__<server>__<tool>`. | `allowed_tools_forms` |
| 10 | An McpServer instance passes raw JSON Schemas through with no zod | **Confirmed, without the MCP SDK at all.** The SDK only calls `instance.connect(transport)`. `createRawMcpServerInstance()` in `port.ts` answers JSON-RPC directly, and the request's `input_schema` was byte-identical to Relay's schema (including `additionalProperties: false`). The SDK queries the instance in-process before spawn and sends the result as `sdkMcpServerManifests` in the `initialize` control request. | fixture line 0, `toolSchemaAsSent` |
| 11 | prompt_too_long under `DISABLE_COMPACT=1` | **Observed.** API 400 "prompt is too long: …". No compaction and no retry. `assistant.error: "invalid_request"`, text "Prompt is too long". Result: `success`, `is_error: true`, `terminal_reason: "prompt_too_long"`, `api_error_status: 400`. The conversation is usable afterwards. | `errors.prompt_too_long` |
| 12 | Which `SDKAssistantMessageError` carries `claude_code_version_too_old` (probably invalid_request) | **Not verified** (no real response sample). Related evidence against the guess: a **generic** 400 maps to `error: "unknown"`, not `invalid_request`, with the API message verbatim ("API Error: 400 <message>") and `terminal_reason: "api_error"`. Map on the text, not the enum. | `errors.invalid_request_generic` |
| 13 | `claude auth status --json` shape when logged out | **Confirmed:** `{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty", "analyticsDisabled": false, "projectsDirectory": "<home>/.claude/projects", "configDirectory": "<home>/.claude"}`, exit code **1**. Plain `auth status` printed the same JSON. It writes `~/.claude.json`. | `auth_status_logged_out` |
| 14 | Whether the CLI writes to `~/.claude.json` | **Confirmed: yes, on every run**, rewritten atomically about 8 times per start, plus a `backups/.claude.json.backup.<ts>` file. The location is `$CLAUDE_CONFIG_DIR/.claude.json` when that variable is set, else `$HOME/.claude.json`. See [Files written](#files-written). | `minimal_env`, debug log |
| 15 | Per-process RSS about 230-260 MB, start 1-5 s | **About 200 MB** (207 MB after two turns, one sample on darwin-arm64; long-park samples below). A full one-shot (spawn, init, one request, result, exit) took **about 1.7 s** against the loopback mock. | `tool_roundtrip.childRssKiB`, `egress_*.elapsedMs` |

## Request shape

Every `POST /v1/messages?beta=true` request carried the following.

**Headers:**
- `user-agent: claude-cli/2.1.286 (external, sdk-ts, agent-sdk/0.3.286, client-app/<CLAUDE_AGENT_SDK_CLIENT_APP>)`.
  Without the variable the `client-app/…` part is absent.
- `x-app: cli`, `anthropic-version: 2023-06-01`, `anthropic-dangerous-direct-browser-access: true`,
  `x-claude-code-session-id: <session uuid>`, and the Stainless headers (`x-stainless-package-version: 0.127.0`).
- `anthropic-beta`: `claude-code-20250219, interleaved-thinking-2025-05-14, thinking-token-count-2026-05-13,
  context-management-2025-06-27, prompt-caching-scope-2026-01-05, mid-conversation-system-2026-04-07,
  per-turn-control-2026-07-01, effort-2025-11-24`. Without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` it
  also includes `advisor-tool-2026-03-01`.

**`system`:** three blocks.
1. `"x-anthropic-billing-header: cc_version=2.1.286.<3 hex chars, varies per run>; cc_entrypoint=sdk-ts;"`
2. `"You are a Claude agent, built on Anthropic's Claude Agent SDK."`, with `cache_control` ephemeral.
3. Relay's string, verbatim, with `cache_control` ephemeral.

No attribution block was seen.

**`messages`:** the first user message is followed by a **`role: "system"` mid-conversation message**
(beta `mid-conversation-system`). It contains:

```
# Environment
You have been invoked in the following environment:
 - Primary working directory: <cwd>
 - Is a git repository: false
 - Platform: darwin
 - Shell: unknown
 - OS Version: Darwin 25.5.0

You are powered by the model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5. Assistant knowledge cutoff is June 2026.

Today's date is 2026-10-01.
```

It carries `output_config: {effort}` on the message itself. This happens even with `verbatimPrompts: true`.

After tool results the CLI also appends a system block `<total_tokens>N tokens left</total_tokens>`.

**`tools`:** only the hosted MCP tools, so `tools: []` sends **no built-in tools**. A one-shot run with
no MCP server sends `tools: []`.

**`metadata.user_id`:** a JSON string with `device_id`, `account_uuid` (empty with an API key) and `session_id`.

**Thinking and effort:**
- `thinking: {type: "adaptive", display: "summarized"}` and `effort: "high"` reach the request as
  `thinking: {type: "adaptive", display: "summarized"}` and `output_config: {effort: "high"}`.
- With no options at all the request still sends `thinking: {type: "adaptive"}` and effort `medium`.
- `thinking: {type: "disabled"}` **omits** the `thinking` field.
- Every request also sends `context_management: {edits: [{type: "clear_thinking_20251015", keep: "all"}]}`.

**Other request settings:**
- `max_tokens` equals `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (32000 here; the default was 128000).
- Mid-conversation `setModel("claude-opus-5-5")` changes the next request's `model`.
- `applyFlagSettings({effortLevel: "low"})` changes the next request's effort.
- Thinking text and signature come back in `thinking_delta`/`signature_delta` stream events and in the
  `assistant` frame. Within a tool loop the signed thinking block is sent back unchanged. After a
  `setModel` switch it was not sent back.

## Network egress

- **Without `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`**, even with `ANTHROPIC_BASE_URL` set, the CLI
  made 4 `CONNECT api.anthropic.com:443` attempts per one-shot run: bootstrap, the org fast-mode status
  fetch, and the 1P event-logging export (107 events). All were refused by the proxy or sandbox. It then
  stored `telemetry/1p_failed_events.*.json` (about 200 KB) in the config dir for a later retry.
- **With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`**: zero non-loopback attempts, and the debug log
  reads `[Bootstrap] Skipped: Nonessential traffic disabled`.
- `HEAD /api/hello` (user-agent `Bun/1.4.3`, no auth headers) goes to `ANTHROPIC_BASE_URL` at startup,
  **even with nonessential traffic disabled**. It is skipped only when `HTTPS_PROXY` is set. In
  production it will hit `api.anthropic.com`. The mock answers it with 200.
- No other paths were requested: the mock's unknown-route list stayed empty.

## Stream shape (`includePartialMessages: true`)

- `stream_event.event` objects are the raw Messages API events, **deep-equal to the SSE the mock sent**.
  Feeding the recorded events (`fixtures/stream-events-tool-turn.json` and the one-shot fixture) to PR
  #134's `mapAnthropicStreamEvents(events, output, stream, model)` produced the right thinking (with
  `thinkingSignature`), text, toolCall, usage (input 100, output 20, cacheRead 7, cacheWrite 3) and
  `stopReason: "toolUse"`. Feed it `msg.event` from each `stream_event`, split per request at
  `message_start`/`message_stop`.
- Extra fields on `stream_event` messages: `ttft_ms`, `thinking_display`, `user_message_uuid(s)`.
- Frame order for one request:
  1. `stream_event message_start`
  2. `content_block_start`
  3. (`system/thinking_tokens`)
  4. deltas
  5. **`assistant` frame for that block**
  6. `content_block_stop`
  7. … repeated for each block …
  8. `message_delta`
  9. `message_stop`

  For tools, the CLI's `user` tool_result frame comes after the handler resolves. There is one
  `assistant` frame per content block, and the frames share `message.id`. Other frames seen:
  `system/init` (once per turn), `system/status`, `system/session_state_changed`, `command_lifecycle`.
- `result` frames:
  - `usage` sums **this turn's** requests (turn 1 with two requests: input 100 + 12 = 112).
  - `modelUsage` is **cumulative across the query** (124 after turn 2).
  - `num_turns` counts model requests in the turn.
  - Other fields: `terminal_reason`, `api_error_status`, `stop_reason`, `total_cost_usd`.
- `SDKAssistantMessage.uuid` and the client `uuid` on a sent user message are the transcript entry uuids,
  so they can be used for `resumeSessionAt` and `resumeDropsTurn`.
- With `verbatimPrompts: true` the SDK stamps `client_composed: true` on every stdin user message.

## Interrupt

- **Interrupt while parked:**
  - `interrupt()` resolves in about 2 ms.
  - The CLI ends the turn with `result` `subtype: "error_during_execution"`, `is_error: true`,
    `terminal_reason: "aborted_tools"`.
  - It synthesizes an error tool_result for the dangling call: "The user doesn't want to proceed with
    this tool use. The tool use was rejected …", followed by the text "[Request interrupted by user for tool use]".
  - **The parked handler is not resolved or cancelled.** Resolving it later is silently dropped.
  - The next user message starts a normal turn with that history.
- **Interrupt while streaming:**
  - Result: `success`, `terminal_reason: "aborted_streaming"`.
  - The partial text stays in history, followed by "[Request interrupted by user]".
- **Exit status:** `close()` with no parked handler exits 0. `close()` while a handler is parked exits 1.

## Steering

- `priority: 'next'` and no priority behave the same: delivered in the next request as the
  "The user sent a new message while you were working" system block, next to the tool_result.
  The SDK result's `user_message_uuid` is the **original** prompt's uuid.
- `priority: 'now'` aborts the parked tool at once:
  - A synthesized error tool_result: "The tool call was interrupted before a result was received. It may
    or may not have completed on the server — verify before assuming it succeeded, and retry if needed."
  - Result `terminal_reason: "aborted_tools"`.
  - A new turn whose user message is that tool_result plus the steer as plain user text.
- PostToolBatch `{continue: false}` then a fresh prompt: see row 6 of the verdicts table. This is the
  only path that delivers the steer as a real user text block without aborting a tool.

## Resume

Setup: `persistSession: true`, a fixed `sessionId` and a fixed `cwd`. The transcript is at
`$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<sessionId>.jsonl`.

- Plain `resume` works offline against the mock, keeps the same session id, and replays the full
  history. The environment system block is sent once, after the first user message.
- `resumeSessionAt: <assistant frame uuid of turn 1>` with `resumeDropsTurn: <client uuid of turn 2's
  user message>` dropped turn 2 losslessly: the next request had turn 1 plus the new question. A later
  plain resume followed the rewound branch.
- If the discarded range contains anything else, `resumeDropsTurn` refuses with **zero** requests. That
  happened when a turn 3 existed, and when the fork point was moved past the declared turn. The result
  is `error_during_execution`, with `errors[0]` starting "Resume rejected by --resume-drops-turn:".
- **Dangling tool_use** (closed while a handler was parked, then resumed): the CLI synthesizes an error
  tool_result "The tool call was interrupted before a result was received. It may or may not have
  completed on the server — verify before assuming it succeeded, and retry if needed." and sends it in
  the same user message as the new prompt.

### Resume facts S9 relies on (1 Oct 2026, same binary)

Observed against the mock with the real binary; `packages/coding-agent/test/claude-plan/resume.e2e.test.ts` keeps them
checked.

- `resumeSessionAt` accepts any transcript-entry uuid: the assistant frame uuids and the `user` tool_result frame uuids
  the CLI emits are all chain entries.
- **A resumed transcript whose leaf is a `tool_use` takes the results as a client user message of `tool_result`
  blocks.** The next request carried exactly Relay's result, with no synthesized "interrupted" result. That holds after
  a `kill -9` while the handler was parked and after a retry fork. The dangling-tool_use synthesis above applies only
  when the next message carries no result for the call.
- The CLI records API-error replies in the transcript (`isApiErrorMessage`) but leaves them out of later requests. A
  prompt sent after a failed turn is merged into the previous user message.
- A resumed process sends nothing until it gets a message on stdin, not even `system/init`.
  `CLAUDE_CODE_RESUME_INTERRUPTED_TURN=1` did not change that.
- `kill -9` while idle, then `resumeSessionAt` at the last assistant uuid: the next request held the history once, with
  no duplicate `tool_use`.
- The CLI writes the tool_use entry shortly after the `assistant` frame, not before Relay's turn ends. A kill in that
  window leaves the leaf missing, and lineage reseeds.
- **The system prompt is recorded in the transcript by default** (a `prompt_snapshot` attachment). On every resume the
  first launch's prompt is sent, and a new `systemPrompt` is ignored. `systemPrompt: {type: "custom", prompt,
  snapshot: false}` renders it fresh on every request, which is what port.ts now passes for conversations. The hosted
  MCP tool set is not frozen: a tool added on resume appeared in the next request.
- The SDK's in-process `deleteSession(id, {dir: <workspace>})` removed the transcript from `$CLAUDE_CONFIG_DIR/projects`.

## Errors (`CLAUDE_CODE_MAX_RETRIES=0`)

| API response | `assistant.error` | assistant text | `result.terminal_reason` / `api_error_status` |
|---|---|---|---|
| 400 "prompt is too long: …" | `invalid_request` | "Prompt is too long" | `prompt_too_long` / 400 |
| 400 other | `unknown` | "API Error: 400 <message>" | `api_error` / 400 |
| 401 | `authentication_failed` | "Invalid API key · Fix external API key" | `api_error` / 401 |
| 429 | `rate_limit` | "API Error: Request rejected (429) · rate limited" | `api_error` / 429 |
| 529 overloaded | `server_error` (not `overloaded`) | "API Error: 529 Overloaded. … check your inference gateway (<host:port>)." | `api_error` / 529 |
| no credential | `authentication_failed` | "Not logged in · Please run /login" (`apiKeySource: "none"`) | `api_error` |

- All of these are `result.subtype: "success"` with `is_error: true`.
- No `api_retry` frames appeared with retries at 0.
- The conversation stayed usable after each error.
- A 404 (`not_found_error`) made the CLI issue a second, non-streaming request, which consumed the next
  scripted reply. Treat the exact 404 path as unverified.

**Unknown tool:** when the model called `Bash`, which is not hosted, the CLI answered itself with
`<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in subagents as
well as here.</tool_use_error>`. It then made a second model request within the same turn
(`num_turns: 2`). S8 must fold this turn.

## Environment the child needs

- `HOME`, `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` alone were enough for a full
  turn. `PATH`, `TMPDIR`, `USER` and `SHELL` were not needed.
- Without `CLAUDE_CONFIG_DIR` the CLI uses `$HOME/.claude.json` and `$HOME/.claude/`.
- Unsetting `HOME` was deliberately not tested, because it could fall back to the real home directory.
- The plan's allowlist works end to end: `CLAUDE_AGENT_SDK_CLIENT_APP`, `MCP_NO_PREFIX`,
  `ENABLE_TOOL_SEARCH=false`, `DISABLE_COMPACT=1`, `CLAUDE_CODE_MAX_RETRIES`,
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_DISABLE_CLAUDE_MDS`,
  `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` (init `agents: []`), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
  and `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.
- The init frame still lists 16 built-in skills and 44 slash commands with `settingSources: []`. No
  skill listing appeared in any request.

## Files written

All of these appeared under the scratch `HOME`/`CLAUDE_CONFIG_DIR`:
- `.claude.json` and `backups/`.
- `projects/<cwd-slug>/<session>.jsonl`, only with `persistSession: true`.
- `telemetry/1p_failed_events.*.json`, only when nonessential traffic is enabled.

Outside them, the CLI creates a messaging socket `/tmp/cc-socks/<pid>.sock` regardless of `TMPDIR`
(init `messaging_socket_path`). Killed processes leave stale sockets there.

## Long park

A handler was parked for **660 s (11 min)** with the default MCP timeout. No per-server `timeout` was
set, and the run used the plan's env allowlist.

- The child stayed alive throughout. `message_stop` arrived right after the call.
- During the park the CLI emitted only `tool_progress` frames, 22 over the 11 minutes (about one every
  30 s). Relay must ignore these frames or use them as a heartbeat.
- After release, the result was `success`/`completed` with the model's follow-up reply.
- RSS sampled every 30 s stayed between 187 and 207 MB (darwin-arm64).

Parking for hours remains unverified. S8 should still set `ClaudePlanToolServer.timeoutMs` explicitly
rather than rely on the default.

## Plan assumptions that were wrong or need changing

1. **D-18 ordering (row 4).** The handler is invoked before `message_stop` reaches the host. The finish
   rule still works if S8 ends the turn when **both** have happened: a Relay handler has parked and
   `message_stop` has arrived (it arrives while the handler is parked). Relay must not run the cell
   inside the handler; it parks and lets the agent loop persist and execute.
2. **allowedTools under MCP_NO_PREFIX (row 9).** Use `mcp__relay__<tool>` rules, not bare names.
3. **The system prompt is not Relay-only (row 8).** Every request carries the Agent SDK identity line,
   the billing header block, a cwd/platform/date environment block and `<total_tokens>` reminders. Pick
   the fixed workspace cwd knowing it is shown to the model.
4. **Steering.** `priority: 'next'` gives no extra guarantee over a plain send. Both deliver the steer
   as a CLI-authored system block, not a user turn. If S8 needs the steer as a real user message without
   aborting the tool, it must use PostToolBatch `{continue:false}` then a fresh prompt (the stopReason
   text reaches the model, so keep it neutral). `priority: 'now'` aborts the parked tool.
5. **Error map.** A generic 400 is `unknown`, not `invalid_request`, and 529 is `server_error`. Classify
   on `api_error_status` and the verbatim text.
6. **Egress.** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` is required, not optional: without it the
   CLI phones home to `api.anthropic.com` even with a custom base URL. `HEAD /api/hello` still happens.
7. **`~/.claude.json` is written on every run.** The plan never sets `CLAUDE_CONFIG_DIR`, so Relay's
   child will rewrite the user's real `~/.claude.json`. This is the same file the user's own Claude Code
   uses, so the plan's refresh-race risk applies to config writes too.
8. **The MCP server needs no zod and no MCP SDK.** `createRawMcpServerInstance` replaces the
   McpServer-instance design. The SDK queries it in-process before spawn.
9. **The plan's S5 file list named `spike.e2e.test.ts` as a nightly test.** Per this slice's brief it is
   a script, not part of CI. Turning it into a nightly job needs the SDK installed in CI (S4's runtime).

## Not verified

- Parking longer than the 11 minutes measured.
- `claude_code_version_too_old`: the real response is unavailable offline.
- The `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` interaction.
- Images with `verbatimPrompts`.
- Two CLI processes sharing one `~/.claude`.
- Real claude.ai OAuth (`apiKeySource`/`tokenSource` values when logged in).
- The `seven_day_oauth_apps` window.
- Plan drain.
- `cleanupPeriodDays`.
- A user-supplied `claude` binary.
- Linux and Windows: the sandbox and RSS figures are macOS-only.
- The policy and legal questions (S0).
