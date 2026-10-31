# Audit: terminal wireframes (T01–T11, T14, T16–T20, T23, T24) against the written design spec

Lane "wireframes", 1 Nov 2026. Spec: `design-spec/09a-terminal-wireframes-1.md`, `09b-terminal-wireframes-2.md`,
`01-foundations.md` (rules H1–H15, §3–§8, conflicts §12 as resolved by decision 14: K17 hide needs-you at 0, K18 green
only for Relay's checks, K19 the safe choice is the default).

Build audited: origin/main 9e6996cbe (0.6.124), run in tmux by the match kit
(`tools/capture.sh --wt … T01 … T24`, captures in `match-wf-before/`). The result cards T12, T13, T15, T21, T22 are lane
"chat"'s; the status line, glyphs, motion, keys and tool-call/diff rendering are lane "foundations"'s; they are listed
only where a board of this lane shows the problem.

Most rows the kit marks missing differ only because the stand-in records lack a fact (a review quote, per-phase usage,
a GitHub event). Those are listed under "No data source", not as violations.

## Violations, worst first

| # | Sev | Board | Spec line it breaks | What 0.6.124 does | Where |
|---|---|---|---|---|---|
| 1 | blocking | T11 | T11 Rules: "`relay queue` output MUST be one line per task …" | `relay queue "remove the 4 dependencies…"` adds the task, then prints `Error: Theme not initialized. Call initTheme() first.` The person sees an error for a task that was queued, and may queue it again | `src/cli/queued-row.ts:54` |
| 2 | blocking | T18, T20 | T18 Data "command list: fixed product list"; T20 Purpose/States (read-only chat, "That's a task, not a question", `? Start it as a task?   Y start   e edit requirements   n keep chatting`, footer `chat`, `esc leave chat`) | The palette offers `/chat  talk about the code, change nothing`, but there is no `/chat` command: `/chat …` is sent to the model as plain text, nothing is read-only, no chat footer, no Esc to leave | `src/core/slash-commands.ts` (no entry), `command-palette.ts:81` |
| 3 | confusing | T08, T10, T16, T17 (live rows) | T04/T08 Rules: stalled MUST show `◌ no output for 1m30s`; T10 `⠧ Verifying  said done · …` | The state word is cut to its column and glued to the next one: `◇ Verifying …said done`, `◌ no output …3/7 · writing the test` — how long the agent has been silent is lost | `arm-blocks.ts:808`, `:816` |
| 4 | confusing | T04, T08, T10 | T04 `codex    ⠹ Verifying  said done · not verified yet · Relay running pnpm test on a clean copy`; T00 "⠹ running (moves)" | An agent that said done while Relay's checks run is drawn with a static `◇` though Relay is working on it | `arm-blocks.ts:306` (`rowState`) |
| 5 | confusing | T23 | T00 Rules: "a needs-your-answer row MUST carry the question text in quotes" | Narrow (under 100 columns) the row is `? export-t… Export timezones     needs your answer`, the question dropped | `home-render.ts:352` |
| 6 | confusing | T24 | T24 Layout "Bottom group: key-hint row" (between the rules, in the prompt's place) | The key row is drawn above the rules and the prompt still says `describe a task, or / for commands`, though keys go to /config | `config-overlay.ts:747` |
| 7 | wrong rule | T10, T12 (steps) | K18: green only for Relay's checks; quiet `●` for other finished steps | `✓ Understood / ✓ Snapshot / ✓ Route / ✓ Started` in green once an agent said done | `race-block.ts:141` |
| 8 | wrong rule | T11 | K18 (09a T11 "Not specified": green `✓ Queued`) | `✓ Queued  knip-cleanup …` in green | `queued-row.ts:54` |
| 9 | wrong rule | T19 | K19: the safe choice is the default (N when destructive) | `Y    the default, always`, while T10 (`N keep running`) and T22 (`N stop`) default to N | `keys-overlay.ts:134` |
| 10 | wrong rule | T16 | K17: hide the needs-you count at 0 | The lessons segment asks for `0 need you` | `lessons-overlay.ts:93` |
| 11 | wrong rule | T09 | K17; Foundations §5 / T00: the needs-you count is an inverse chip, `1 needs you` / `3 need you` | `watching claude · 3 need you` in plain quiet text, `0 need you` never hidden | `watch-overlay.ts:636` |
| 12 | wrong rule | T14 | K17; T00 "inverse … appears nowhere else" | ` 0 ` drawn inverse at 0, and `2  needs you` (plural wrong) | `diff-review-overlay.ts:401` |
| 13 | copy | T09 → T10 | T10 prompt row `? Stop claude?   y stop   N keep running   esc cancel` | In watch, `/stop` asks `? Stop claude?   y stop   N keep running`, no `esc cancel` | `watch-overlay.ts:628` |
| 14 | copy | T05 | T05 Layout 9: `Nothing running. Nothing queued.` (quiet) | With something in Needs you and nothing else going on, the empty sections are not said | `home-render.ts:540` (`boardLines`) |
| 15 | cosmetic | T08, T10 | T08 `… on this machine · 09:14 · gpt-6.1-sol and opus-5.5, as configured` | The models tail is padded to a column: `· 04:05  · gpt-6.1-sol …` (two spaces) | `race-block.ts:144` |
| 16 | cosmetic | T11 | T11 `relay status`: header `relay 0.7 · … · 3 agents running here`, rows ending `relay attach <task>`, the `Re-attach` block | `relay status` prints the task verbs' board (`scriptonia · 1 running · 3 need you`, `relay watch` hints), no Re-attach block | `src/cli/task-verbs.ts` (status) |

Counts: blocking 2 · confusing 4 · wrong rule 7 · copy 2 · cosmetic 2 (16).

## No data source (rows left out, as the spec's rule 3 asks)

| Board | Row | Missing source |
|---|---|---|
| T01 | `snapshot out of date` | nothing keeps a per-repo snapshot to compare with HEAD (`not-a-repo.ts:58`) |
| T02 | step 6 `? Install the Relay app on scriptonia so @relay works on issues?` | no GitHub App yet |
| T02 | `· gemini     not installed · relay agents add gemini` | no third-CLI detection (and §1 names only claude and codex) |
| T03 | `hard / 2 agents / ~15% of a 5h window` on suggestions | no estimate source before Understand runs |
| T04 | Since yesterday `merged without edits · codex +1 on fixes here`, `reverted by you · 1 lesson proposed` | only merges (L3) are recorded; no revert event, no routing delta |
| T04 | This week `Relay used 31% of your Claude week, 12% of ChatGPT` | no per-week Relay share of the weekly window |
| T06 | `Lesson`, `History`, route `5 of 6 proven on features here` | shown only when Understand / arm-outcomes have them (stand-in has none) |
| T09 | header `Claude 11% of 5h`, `think` rows | shown when the CLI reports them |
| T14 | `proves … via upload.limit.test.ts`, `scope … all in the plan · no new packages` | shown when the proof records them |
| T17 | `What it used` per-phase usage | no per-phase usage record |
| T24 | `6 of 7 proven here` | shown when arm-outcomes has records |

## Not specified: ask (not invented)

- T09: the key that leaves watch (`ctrl+] then d` works; the board prints none).
- T19: `#  pick agents` (no picker exists), `⇥  queue · after the turn` (the follow-up is bound to `alt+enter`).
- T20: which agent `/chat` uses, whether it uses plan usage, how "That's a task" is decided.
- T05: the board puts `↵ see why` at column 93; T04 puts the same hint at column 104 (the build follows T04).
- T16: `x remove an active one` flow; empty state.

## Other lanes' (seen on these boards, not changed here)

- Status line (foundations): `0 need you` still shown from 100 columns while a task runs (`status-line.ts:239`), K17.
- Exit (foundations?): `Resume this session with: relay --resume …` and `relay closed · 4 agents running` after ^D^D (T11 shows only `^D` / `Detached. …`).
- Header (foundations/chat): `Continue "…" (←)` under the header line at rest (T00 rule 6: nothing that isn't news).
