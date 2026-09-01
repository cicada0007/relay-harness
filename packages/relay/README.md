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

## Binding a contract

Drop a `relay.contract.json` in the directory you run from. It populates the
contract card, the schedule and the plan. `/contract` re-reads it without
restarting the session.

```json
{
  "goal": "Add offline queue + retry to the sync engine.",
  "successCriteria": ["all 214 tests green", "no new deps"],
  "budgetMinutes": 60,
  "scopeLocked": true,
  "schedule": [{ "name": "Build", "minutes": 26, "state": "active" }],
  "plan": [{ "text": "Implement OfflineQueue", "state": "active" }]
}
```

`goal` is the only required field. See `relay.contract.example.json`.

**Why a file, and not a tool the agent calls.** A contract states what would
count as success. If the agent wrote it, the thing being judged would define
the criteria it is judged against. A file is human-authored, reviewable in a
diff, and versioned with the code it describes.

**Elapsed time is never read from the file.** It is measured from the start of
the session, because a hand-written elapsed figure is wrong the moment it is
saved. That is also what makes the schedule's over-budget state real rather
than declared.

**A missing file is not an error.** Most sessions have no contract, and the
panels are designed to say so. A file that exists and cannot be parsed *is*
reported, naming the field — somebody tried, and silence would leave them
guessing at JSON while the panel stayed empty.

## Turn outcome cards

At the end of each turn the harness emits a small card saying what the turn did
and how it ended: reads grouped into a count, other tools a line each, and the
output tail for failures only. Disable with `--relay-cards=false`.

It is ADDITIVE. The plan wanted these cards to replace the default per-tool
output -- "four cards, not forty lines" -- and that is not possible here: the
API for replacing transcript rendering is `registerMessageRenderer`, which
returns a `Component`, and Components from extensions are never painted. What
the card adds is the layer the plan says is missing, that tool-execution
renders mechanics while nothing renders outcome.

## The verification gate, and evidence

Declare in `relay.contract.json` what the run must pass. Each check names the
command whose exit status decides it:

```json
"gate": [
  { "name": "typecheck and lint", "command": "npm run check" },
  { "name": "unit tests", "command": "vitest --run" }
]
```

A check is `WAIT` until that command has actually run. Nothing the model says
moves it — not a summary, not a tool argument, not a turn ending. The verdict
comes from an exit status, which is the one part of a run that cannot be
claimed. A check without a command is rejected at parse time, because a check
whose result is not decided by something running is not a check.

Matching ignores quoting, so a command that reaches the tool through a kernel
cell -- inside a Python string literal, quotes escaped -- still settles its
check. Measured live: exact matching left a check on `WAIT` after it had passed,
which is the worst failure this panel can have.

**Evidence is observed, never authored.** Each row cites something that
happened: a file an edit tool actually wrote, a check a command actually
settled. Evidence the agent writes about itself is testimony, not evidence.

## The approval gate

Irreversible and remote actions stop for a human before they run. `git push`,
`npm publish`, `gh pr create`, and the operations AGENTS.md lists as forbidden
-- `git reset --hard`, `git clean -fd`, `git checkout .`, `git stash`,
`git commit --no-verify` -- plus `rm -rf`. Disable with `--relay-approve=false`.

Rejecting returns `{ block: true, reason }` from the `tool_call` event, so the
command never executes and the agent is told why rather than retrying blindly.

Two decisions worth knowing:

**It fails closed.** With no UI to ask through -- print and RPC mode -- a gated
action is blocked rather than allowed. A gate that fails open is not a gate.

**It errs toward asking.** `grep -rn 'git push' docs/` is gated even though it
pushes nothing, because deciding otherwise means parsing shell quoting, and the
same quoted form in a kernel cell (`bash('git push')`) IS an invocation. A
needless question costs a keystroke; a missed push cannot be taken back.
Comments are the one thing stripped, since a comment is definitively not
executed.

**Kernel code is inspected too.** The IPython kernel exposes a `bash` helper,
so gating the bash tool alone would be a gate with a door beside it.

## Known limits on prime-agent 0.8.1

Measured by running the harness, not inferred.

**Nothing that returns a `Component` renders.** This is one bug with three
faces, probed individually on 0.8.1:

| API | Shape | Renders? |
|---|---|---|
| `setWidget(key, string[])` | pre-rendered lines | **yes** |
| `setWidget(key, factory)` | returns `Component` | no |
| `setFooter(factory)` | returns `Component` | no |
| `registerMessageRenderer` | returns `Component` | no |

A custom message still displays, using the host's default rendering, so a card
can be PRE-RENDERED and sent as message content. That is how the turn outcome
card works and why it exists as text rather than as a message renderer.

**The footer does not render.** `setFooter` accepts only a component factory,
and the factory path never paints. Upstream's own `custom-footer.ts` example
reproduces it: the command reports "Custom footer enabled" and the footer row
stays blank. `footer.ts` is written and unit-tested but cannot reach the screen
until this is fixed upstream.

**Widgets cannot know the terminal width.** They use `setWidget`'s `string[]`
overload, because the component-factory overload has the same defect as
`setFooter`. That overload takes rendered lines, so width cannot come from the
render call -- and the extension runs in a daemon worker with no TTY, where
`process.stdout.columns`, `process.stdout.isTTY` and `$COLUMNS` are all
`undefined` (probed on 0.8.1). Every widget therefore renders at a fixed 80
columns minus the region's indent, at any terminal size.

The widgets themselves are width-correct -- unit-tested at 60, 80, 120 and 200,
including content long enough to force truncation -- but on this version the
TUI can only ever hand them one width. This resolves the moment the factory
overload renders, and nothing in the widgets needs to change for it.

**UI registered on the `session_start` tick is discarded.** Probed on 0.8.1:
inside the handler, lost; at `setTimeout` 0, lost; at 250ms, survives. The
install is repeated after a short delay for that reason.

**`ctx.ui.theme` throws during `session_start`** — "Theme not initialized. Call
initTheme() first." Anything painting at that moment must use `PLAIN_PAINT`.
