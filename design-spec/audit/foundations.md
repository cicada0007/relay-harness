# Audit · Foundations (01) and Motion & craft (M01–M07) against the written spec

Lane: foundations + motion, the cross-cutting pieces every screen uses: task states, glyphs, words, colours and sort
order (§3); the status line, window title and header (§5); motion (§6, M01, M02); keys (§7, M04, M06); tool calls,
diffs and the verification landmark (§8); H1 (never dollars for AI usage) and H13 (no tips, nags or surveys; the
upgrade hint once, one line). Spec: `design-spec/01-foundations.md`, `design-spec/08-motion-craft.md` (M01–M07).
Decisions applied: 11 (bell only), 13 (T-pages status line everywhere), 14: K4 (said done = ◇), K15 (static title
counts stay with motion off), K17 (hide needs-you at 0), K18 (green only for Relay's checks, quiet ● for other steps).

Build checked: origin/main 9e6996cbe (relay 0.6.124), run from source in a real tmux with the match kit
(`tools/capture.sh --ref origin/main … T03 T04 T08 T09 T10 T11 T14 T18 T21 T23 C01 C02 C04 C05 C09 C11 C12 P3`, which
captured every screen of those journeys), then `compare.mjs M01…M07` (explanation boards, scored against the captures
of the screens they explain), plus the code. Kit before: M01 50 · M02 49 · M03 48 · M04 19 · M05 13 · M06 14 · M07 n/a.

The M boards are explanation boards: their terminal frames are scored against the T and C captures, whose own layouts
are canonical (decision 1). Most of their missing lines (M02's board with `#230 export-tz claude` columns, M03's
notification cards, M04's ladder frames, M05's NO_COLOR column, M06's child screen and key table) are not meant to
appear in those screens, so the M percentages move little; the rules on them are checked here one by one.

Ranked by how much each hurts a real user. `F` = fixed in this PR, `L` = left, with the reason.

## Blocking / confusing

1. **F · The window title goes stale with motion off.** §6 "off: … The title keeps its static counts", M01 rail, K15.
   Build: `TitleWriter.update` returns without writing while `RELAY_MOTION=off`, so the tab keeps whatever it said
   last. `src/core/notify/title.ts:44`, `src/core/notify/index.ts:48`, `src/modes/interactive/interactive-mode.ts:1553`.
2. **F · "0 need you" is drawn.** K17 "Hide it at 0; otherwise `N need you`". Build: the status line says "0 need you"
   while anything runs, waits or is queued, or a segment follows (`status-line.ts:300` `needYouWords(zero)`); the watch
   view always says it (`watch-overlay.ts:636`), the agent transcript always says it (`arm-transcript.ts:320`), and
   `relay status` heads with "scriptonia · 1 running · 0 need you" (`cli/task-words.ts:211`).
3. **F · Reads lose their targets.** §8 "Reads, searches and lists collapse to one line that names the targets:
   `Read src/api/upload.ts, src/lib/redis.ts +3`". Build: T08/T10's tool column prints the first two paths and drops the
   rest silently ("Read a, b" for five files, `arm-blocks.ts:326`); the chat's own read of three or more files lists
   every path on one row until it is cut (`tool-row.ts:121`).
4. **F · Dollars for AI usage on a plan.** H1 "Plan limits, never dollars, for AI usage"; decision 4. Build: the first
   task's receipt ends "in 6m 10s · $0.84" whether the task ran on a Claude/ChatGPT plan or an API key
   (`first-task.ts:308`).
5. **F · Green ticks for steps that are not Relay's checks.** K18. Build: T10/T12's setup steps (Understood, Snapshot,
   Route, Started) turn into green ✓ once an agent says done (`race-block.ts:140`); `relay queue "…"` says "✓ Queued"
   in green (`cli/queued-row.ts:54`); `/new` and `/debug` say "✓ New session started", "✓ Debug log written" in green
   (`interactive-mode.ts:12600`, `:12647`).
6. **F · No plain lines without a terminal.** §6 "No TTY / CI: no animation, plain log lines"; M01 non-TTY block.
   Build: `PlainStatusLog` (`packages/tui/src/plain-log.ts`) exists but nothing uses it; `relay watch` piped to a file
   or run in CI prints only the log, never M01's "17:52:04 upload-limits codex running 4m12s" state lines or the 60 s
   heartbeat (`cli/task-verbs.ts:420`).

## Wrong words / missing information

7. **F · Title says "1 need you".** M01, M02, M05 title "1 needs you · 2 working — scriptonia — relay". Build:
   `formatWindowTitle` always says "need you" (`title.ts:23`). Same in the recap line: "? 2 needs you"
   (`away-recap.ts:228`).
8. **F · No cloud segment.** §5 "Add `  │  cloud 9h 12m` when the user has cloud time"; R03 "Status line: cloud
   segment last, as Xh Ym (under an hour: 42m). Amber at 80% used, red at 95%." Build: the plan meter has no cloud
   segment at all (`core/plan-usage/status.ts`), though the plan cache carries `sandbox.availableMinutes`.
9. **F · Folded diff context says only "...".** §8 "folded context `⋯ 15 unchanged lines`". Build: an Edit's diff in
   the chat folds unchanged lines to a bare "..." (`core/tools/edit-diff.ts:321`, `:344`, `:351`).
10. **F · The update hint nags.** H13 "Upgrade hints appear once, quietly, as one line". Build: "Update available:"
    in bold accent at every chat start while a newer version exists (`startup-notices.ts:140`,
    `interactive-mode.ts:2195`).

## Found by the other lanes (coordinator, 1 Nov 2026)

16. **F · "0 need you" from 100 columns while a task runs** (wireframes lane, `status-line.ts:239`): the same K17
    finding as item 2; `needYouWords` no longer draws a zero anywhere.
17. **F · After ^D^D the shell got three blocks.** §7 "^D: detach; agents keep running", T11's two lines ("Detached.
    Both agents keep running …", "You'll hear only when …"), M04 rung 4 ("relay closed · 2 agents running"). Build:
    `Resume this session with: relay --resume <id>` (on no board), then M04's ladder lines, then T11's note
    (`interactive-mode.ts:8953`). Now: T11's note alone after ^D^D; M04's lines alone after the ctrl+c ladder; the
    resume line is gone (`/resume` and `relay --resume` still work).
18. **F · `Continue "…" (←)` under the header at rest** — a tip (H13); C01 and T03 draw nothing there
    (`interactive-mode.ts:2430`). Removed; ← still selects that session in the agents view.
19. **F · Two sources for plan usage** (onboarding lane, O09: the status line said 34%/52% while first run's check said
    12%/30%). The status line read the meter's store only; first run and `relay plans` let the capture stand-in win.
    One source now (`core/plan-usage/readings.ts`), used by all three.
20. **F (rule written down) · What the needs-you count counts** (painkillers lane: P3 "1 needs you" vs the status line
    "3 need you"). The boards disagree: T04, T05, T13, T15, T16, T23, C01, C05, C06 count the Needs you section's rows
    (needs your answer + stopped + proven); M01, M02, P3 and M03's Data table count only the open question. Rule used:
    **the Needs you section's rows** (`NEEDS_YOU_STATES`), because Foundations §3 makes those the three states that
    notify, decision 13 puts the T-pages status line on every screen, and nine canonical boards draw it. It is what the
    status line, window title, `relay status`, the watch view and the agent transcript already count, so no code
    changed; P3's, M01's and M02's "1 needs you" are the exceptions (the recap's "? 1 needs you · ✗ 1 stopped" is a
    breakdown by state, not this count). Tried the other rule: it broke 17 golden rows across nine boards. **Ask** the
    founder to confirm.

## Behaviour gaps left (with the reason)

11. **L · The selected row can move on a re-sort.** M02/M07 "the selected row never moves under the cursor". Build:
    Home pins the selection to its task and re-sorts at most once a second (`home-block.ts:387`), so the selected task
    keeps its selection but its row can move when another row changes section. Home is drawn in sections (T04), and a
    new needs-you row must reach the top within 1 s; both rules and a fixed cursor row cannot hold at once in an
    inline (non-scrolling) block. **Not specified: ask** which gives way.
12. **L · Elapsed and token counters are not in fixed slots.** M01 "elapsed time right-aligned in a 7-cell slot and
    counters in a fixed 6-cell slot". Build: "Working 4m 12s · 79.4k tok" with single spaces (`arm-blocks.ts:767`,
    `watch-overlay.ts:531`, `walk-away.ts:143`), exactly as T08, T09, C04 and T04 draw them. The boards conflict
    (M01 draws "Working  4m 12s ·  31.2k tok"). **Not specified: ask.**
13. **L · `$N of $20 before sign-in`.** H1 vs the founder's 13 Oct "sign in after $20" rule (`spend-gate.ts:112`).
    With sign-in required right after install (decision 9) the footer is rarely reachable, but it still says dollars
    of AI usage. **Ask** whether it goes.
14. **L · Finished tool calls are green ●.** K18 "green only for Relay's checks" vs C02, which draws the finished
    call's ● green (`tool-row.ts:213`, `race-block.ts:255`). K18 names T10–T12 only. **Ask.** Other green ✓ on
    non-check events in other lanes' screens: `learned-card.ts:537` (C12 "Kept"), `first-task.ts:695` ("Python
    ready"), `onboarding-canvas.ts` (O-boards' "signed in", "installed": drawn green on the O boards).
15. **L · Attached hint wording.** M06 "ctrl+] d detach · ctrl+] b board" (used by `relay attach`); the watch view and
    the agent transcript say "ctrl+] then d back/detach" as T09 and C05 draw it. M06 open question 6. **Ask.**

## Checked and right (no change)

- §3 glyphs and words: ○ queued · ⠋… running · ◌ stalled · ◷ waiting · ? needs your answer · ◇ said done (K4) · ✓
  proven · ✗ stopped; ASCII forms for `--ascii` (`theme/glyphs.ts`); sort order needs-answer → stopped → proven →
  running → waiting → queued (`core/tasks/view.ts` `TASK_STATE_ORDER`, `cli/task-words.ts` `boardOrder`).
- §5 meter: escalation <80 quiet, 80–94 amber, ≥95 red, ↻HH:MM from 50%, M03's tiers and truncation order
  (`core/plan-usage/status.ts`); repo, branch and the needs-you count are never cut (`status-line.ts`); the header line
  and its narrow form (`chat-header.ts`).
- §6 motion: one 100 ms clock, timers every 10th tick, counters every 5th, stalled after 90 s, reduced/off = static ●,
  no OSC 9;4 when off, precedence flag → env → config → OS, `--screen-reader` implies off (`packages/tui/src/motion.ts`,
  `core/screen/motion-setup.ts`, `terminal.ts:686`); recap after 3 min away (`core/notify/away.ts`); re-sort ≤1/s
  (`home-block.ts`).
- §7 keys: the Ctrl+C ladder with 1 s arm and 1 s absorption, esc keeps the draft, ctrl+j/ctrl+g/ctrl+r/ctrl+o, enter
  = steer / tab = queue with "claude: enter queues to the end of this turn", leader ctrl+] d b n s l with a 1 s wait,
  keys.json (`control-keys.test.ts`, `interactive-mode-ctrl-c.test.ts`, `control/leader.ts`, `cli/attach-agent.ts`).

## Not specified: ask (for the founder)

- Where the cloud segment sits in the truncation order (M03 asks); built as the first thing to go. And whether it shows
  for every Pro user (P0–P5 and T boards, a Pro user, draw none) — built as "cloud time on the plan and some used this
  month".
- The selected row vs. a new needs-you row (item 11); fixed slots vs. T08's single spaces (item 12); the $20 footer
  (item 13); green ● on finished tool calls (item 14); `ctrl+] d` vs `ctrl+] then d` (item 15).
- M01: what `auto` on the status line's left means (M01, M03); never built.
- M02: board header counts (`1 needs you · 1 stopped · 1 proven · 1 working`) — which counts, in what order.
- M05: the `--ascii` map for `? ◷ ◌ ◇ ● ❯ › ↻ ·` (built in `glyphs.ts`: ? → ?, ◷ → @, ◌ → o, ◇ → ~, ● → *, › → >; ❯ ↻ · unmapped; unchanged).
- M07: bell on a tool running longer than 5 s — screen-reader mode only?
