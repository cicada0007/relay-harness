# @earendil-works/pi-relay

The Relay harness: the terminal surface between you and your agents.

Loaded as a Prime Agent extension. Nothing here patches interactive mode; every
surface is registered through the extension API.

```bash
./prime-agent.sh -e packages/relay
```

## What is in it

| Path | What it is |
|---|---|
| `src/index.ts` | Extension entry. Registers the footer, the store wiring, and `--relay-debug`. |
| `src/ui/theme/relay.json` | The `relay` theme. Contributed by the `pi` manifest in package.json, not by code. |
| `src/ui/footer.ts` | Status line: model, context percent, tokens, cost, branch, cwd. |
| `src/ui/primitives/` | `card` (framed box), `hex` (status bullet), `eyebrow` (section label). |
| `src/ui/debug-widget.ts` | The `--relay-debug` state dump. |
| `src/state/` | `harness-state.ts` (shape + store), `reducers.ts` (pure), `selectors.ts` (view models). |

## What the store can and cannot know

Half of `HarnessState` has no source in the extension API. Those fields are
typed as the plan specifies and stay `null` or empty rather than being
invented, and `--relay-debug` prints `no source yet` for each so the gap is
visible instead of looking like a panel that simply has not filled in.

| Field | Source |
|---|---|
| `activity[]` | `tool_execution_start` / `_end` |
| `session` | `session_start` / `_shutdown`, `turn_*`, `agent_*`, `refine_complete` |
| `telemetry` | sampled from `ctx.model`, `ctx.sessionManager`, `ctx.getContextUsage()` |
| `contract` | **none** — `sessionManager.getSessionId()` can supply `taskId`, but goal, success criteria, budget and scope lock have no source |
| `schedule[]`, `plan[]`, `gate[]`, `evidence[]`, `recommendation` | **none** |
| `approval` | **none** yet; `tool_call` can block and `ui.confirm` can prompt |
| `sandbox` | **none** until the E2B milestone |

**`agents` cannot come from `agent_start` / `agent_end`.** The plan says it
does. Those events carry no payload at all — `AgentStartEvent` is
`{ type: "agent_start" }` — and they are emitted once per main agent run by
`agent-session.ts`, not per sub-agent. Sub-agents are spawned by `rlm` inside
the Python kernel; the roster lives in `AgentsViewRosterStore`, fed by a
`DaemonClient`, and `modes/agents-view` is not reachable through this package's
exports (`"."` and `"./hooks"` only). A roster needs a daemon client or a
kernel-side bridge, not an event subscription.

## Notes that are easy to get wrong

**The theme is contributed, not registered.** `ctx.ui.theme` is a readonly
property; there is no theme-registration call on the extension API. The loader
reads `pi.themes` from package.json (`core/extensions/loader.ts`), so the JSON
file is picked up without any code. Select it with `/theme relay`.

**The footer's data comes from two places, not one.** `ReadonlyFooterDataProvider`
exposes only `getGitBranch`, `getExtensionStatuses`, `getAvailableProviderCount`
and `onBranchChange`. Model, tokens, cost, context percent and cwd come from
`ctx` — `ctx.model`, `ctx.sessionManager`, `ctx.getContextUsage()`, `ctx.cwd`.

**Replacing the footer inherits a duty.** Other extensions' `ctx.ui.setStatus()`
text surfaces through the footer. This footer renders
`getExtensionStatuses()` on a second line; deleting that would silently break
every other extension's status output.

**The package is `private`.** The root `publish` script is `npm publish -ws`,
which would otherwise try to publish this package into a scope we do not own.

## Tests

Run from this directory, per AGENTS.md:

```bash
npx tsx ../../node_modules/vitest/dist/cli.js --run test/primitives.test.ts
```
