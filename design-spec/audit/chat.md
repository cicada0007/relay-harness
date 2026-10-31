# Audit · lane "chat" (07-chat-ui.md C01–C12, and the same moments on T12, T13, T15, T21, T22)

Build audited: origin/main 9e6996cbe (relay 0.6.124), run from source in a real tmux by the match kit
(`tools/capture.sh --wt wt-spec-chat C01 … T22`, 1 Nov 2026). Captures: `match-before/screens/<id>/actual.txt`.
Spec: `design-spec/07-chat-ui.md`, `09a`/`09b` (T12, T13, T15, T21, T22), `01-foundations.md`, DECISIONS.md 9–14.

Match % before (kit): C01 72 · C02 30 · C03 65 · C04 42 · C05 28 · C06 40 · C07 65 · C08 71 · C09 26 · C10 53 · C11 84 ·
C12 36 · T12 66 · T13 65 · T15 54 · T21 53 · T22 47.

Each row: board · the spec line it breaks · what the build does instead · file:line (paths under
`packages/coding-agent/src/`). Ranked by how much it hurts a real user.

## S1 · blocking or confusing (the screen says something false, or a promised action is missing)

1. **C06, C04, T15, T21, T22 · a parked task is drawn as working.** Spec: Foundations §3 "needs your answer … no, static
   and loudest"; C06 rule "MUST show `?` + `needs your answer` … static, no spinner". Build: a task whose only agent has
   parked a question keeps a spinner and the word Working in the chat's live lines (`⠧ Working on export-timezones ·
   1 agent 34m 54s · esc to interrupt`) and in the T08 live region (`export-timezones ⠋ Working · a question waits …`,
   asker row `claude ⠹ Working`). `modes/interactive/components/arm-blocks.ts:207-215` (`workedTasks` keeps a task whose
   only unended agent is the asker), `:735-748` (`workingLine`), `:751-760` (`taskLine`), `:228-252` (`armState`).
2. **C08, T13 (and /why) · the race loser is called failed.** Spec: H5, C08 "MUST keep proven ✓, not verified and ✗ stopped
   visually distinct"; C08 `claude ✗ stopped when codex was proven · … · not verified`. Build: `claude ✗ failed when codex
   was proven` (C08) and `claude said done → proof failed ✗` (T13) for an agent whose checks were stopped, not failed.
   `core/tasks/from-records.ts:165` reads the outcome line's `verified: false` (which only means "not every check passed",
   including checks that never ran) as `proven: false`; `modes/interactive/components/proven-card.ts:318`, `:424-428`.
3. **T22 · "y allow" is missing.** Spec T22 question row `y allow   N stop, I'll fix main   t make fixing them a task
   first`; rule: allowing must be possible. Build: `? Allow these 3 for scriptonia and continue?   N stop, I'll fix main
   t make fixing them a task first` — the allow choice is dropped whenever the stop's `next` is not a plain command
   chain. `modes/interactive/components/red-main-card.ts:63-68`.
4. **C07, T12 · one task, two contradicting live lines.** Spec C07: one status line `⠹ Verifying upload-limits …`; C04 rule
   "one spinner per running item". Build: under the verifying card the chat also draws `⠧ Working on upload-limits ·
   2 agents 15m 30s` (C07); at 137 columns T08's live region repeats the task under T12's grid with a garbled word
   (`codex ◇ Verifying …said done · not verified yet`). `arm-blocks.ts:207-215`, `:475-490`, `:301-308` (`rowState` keeps
   armState's `Verifying 2/9`, cut to the 11-cell column).
5. **C06 · "or just type below" is not true.** Spec C06 States: "Typing in the composer = tell claude what to do instead
   (option 3 says 'or just type below')"; placeholder `type to tell claude what to do instead, or ask anything`. Build:
   text typed below is sent as a chat message and never reaches the agent; the composer keeps `describe a task, or / for
   commands`. `modes/interactive/components/question-card.ts:74-110`, `task-cards.ts`.

## S2 · wrong or missing facts on a result

6. **C07, T12 · requirement checks lose their words and their grid cells.** Spec C07 `✓ R1  429 on the 11th request`; T12
   codex row `✓ ✓ ✓ ✓ ✓ ⠼` under R1–R4. Build: `✓ R1` with no text (C07), and `·` (not started) under R1–R3 that passed
   (T12) when a requirement check names its requirement only in its name. `verify-card.ts:85-89` (`checkName`),
   `:316-318` (grid cells).
7. **C07 · a trailing candidate's remaining checks are hidden.** Spec C07 claude column: `○ lint · types`, `○ Test
   integrity`, `○ R1–R4`, `○ Cross-review by gpt-6.1-sol`, `○ One repair, if anything fails`; live line `claude 1 of 7`.
   Build: claude's column lists only the two checks already started, and the live line says `claude 1 of 2`.
   `verify-card.ts:128-160`, `:205-213`.
8. **C07, C08 · the "said done" claim lines are not in the chat.** Spec C07 rows `● codex said done at 07:02 · 4 files ·
   +74 −2 · not verified yet`; C08 `● codex said done at 07:02 · … · after Relay's check: proven ✓`, `● claude said done
   at 07:50 · … · not verified · its check stopped when codex was proven`, `● Relay ran the proof itself, on a clean copy
   (ctrl+o full transcript)`; H5. Build: no such lines; the cards open with no record of each agent's claim. Not built
   (`verify-card.ts`, `proven-card.ts`).
9. **C06 (K22) · the own-words choice is worded "Answer in your own words…".** Spec §12 K22: "the agent's options plus
   'Write my own…' on every surface". `question-card.ts:95`.
10. **C04, T21 · raw model ids.** Spec C03/C04 `claude opus-5.5 · your Claude plan`, T21 `claude stays on opus-5.5`.
    Build: `claude  claude-opus-5-5 · your Claude plan` (C04 lanes), `claude stays on claude-opus-5-5.` (T21) while the
    verifying and proven cards say `opus-5.5`. `race-block.ts:172`, `:217`; `cap-card.ts:191`; also `arm-transcript.ts:183`
    (C05) and `why-overlay.ts` (C11's /why, wireframes lane).
11. **C02, C03, C04, C12 · the person's message carries a clock time.** Spec `.um` row `› while that runs — what does the
    export worker retry on?` (no time; background `#202020`). Build: `› where do we check the upload size?  … 4:13 AM`.
    `user-row.ts:30-75`, `user-message.ts:58-80`.
12. **C08 · the race row of the proven agent drops its change and usage when they are known**, and C08/T13 headers drop
    `used codex 11% · claude 9% of a 5h window` — checked: both come from `ArmView.change`/`usage5hPct`, which the kit's
    records do not carry for this stage (data, not code). Listed under "data" below.

## S3 · cosmetic

13. **C12 · the merge receipt repeats the card's line.** `Recorded in .relay/outcomes.jsonl · one line per agent · stays on
    this machine` prints under the merge and again inside "Relay learned"; the board's receipt is `● Merge(PR #231 → main,
    squash)` / `└  Merged as 4e8b0c1 · proven ✓ L3 of 3, your approval · …`. `cli/task-ports.ts:300`.
14. **C10, T15 · `relay retry t214` next to `relay log login-loops-safari`.** The stop's `next` is the record's own
    sentence (the kit's fixture writes `t214`); not a build defect.

## Owned by other lanes (reported, not fixed here)

- **C01 banner** (home-render.ts, wireframes): Needs-you ids are cut (`login-l… Login loops on Safari`); the running row
  lacks `Verifying codex's final commit` and `Claude 6% · codex 4%`.
- **C05** (watch view, wireframes): header lacks `7% of 5h (pauses at 25%)`; tool form and diffs per §8 (foundations).
- **C09** (diff view, wireframes): footer keys `q done`, composer `enter comment`, the comment thread and per-hunk keys
  are not drawn as on the board.
- **C11** (palette, wireframes): matches; `/why` overlay shows raw `claude-opus-5-5`.
- **Status line** (foundations): decision 13's T-form everywhere; `claude 34%·52` compact form at 140 columns on C08/C10.
- **Composer placeholders** per board (C01 `Ask anything, or describe a task`, C04 `Ask anything, or queue another task`,
  C09 `Comment on the selected line…`): the prompt is foundations'.

## Data the kit's records do not carry (rows correctly left out)

Stand-in chat model: no tool calls, so C02's `Read … · Search … · Bash …` rows and `4 tool calls · under 1% …` cannot
appear; requirement text from a real Understand step (C03 shows the stand-in's split of the request). Per-agent usage
while verifying (C07 live line, T12 head), `verifyingSince` (C07 shows the task's time), snapshot id (T12 `snap_9f2c`),
proof test counts on the proven card (C08 Tests, T13 tests), scope "all in the plan · no new packages", PR title and
draft flag, C10's How/Tests/Not verified/Scope (no proof record for #214), T15 `Used`, T21 `Why it ran out`, T22 snapshot
sub-steps and error column, C12's return recap and lesson proposed, C07's `You answered: …` (no answer history record).

## Not specified: ask (not invented)

- C07/C08/T13 `said done at 07:02`: elapsed or clock time (07-chat-ui Q16). The build uses the clock time, as T13 does.
- C06: once a question card is answered by typing, should typed text that is clearly a question to the chat ("or ask
  anything") stay a chat message? The board says typing answers; the build follows the board while the card asks.
- C08/C12 colour of a race loss (`✗ stopped`, quiet on the board vs red in §3): kept quiet as drawn.
- Page Q1: what "need you" counts (stopped and proven-ready rows vs questions only).

## Result (fix pass, 1 Nov 2026)

Fixed: S1 1–5, S2 6–11 (each with a test: `test/arm-blocks.test.ts`, `test/chat-cards.test.ts`, `test/task-view.test.ts`,
`test/user-message.test.ts`, goldens `C07`, `C08`, `T12`). Also: a stalled agent's word is no longer cut in the racing
rows (`◌ no output …` → `◌ no output for 14m20s`). Not fixed: 13 (the merge verb's own line, shared with the shell) and
the other lanes' items above; C06's placeholder `type to tell claude what to do instead, or ask anything` needs the
prompt's placeholder hook in interactive-mode (foundations).

Kit, before → after (same fixtures): C01 72→72 · C02 30→30 · C03 65→65 · C04 42→42 · C05 28→28 · C06 40→41 · C07 65→74 ·
C08 71→71 · C09 26→26 · C10 53→53 · C11 84→85 · C12 36→37 · T12 66→69 · T13 65→64 · T15 54→57 · T21 53→52 · T22 47→47.
T13 and T21 drop a point because the build now tells the truth the fixtures hold (claude was stopped by the race, not
failed; a parked agent has no spinner) where the board's sample says otherwise. Most remaining distance is data the
kit's records do not carry (listed above) and other lanes' parts (status line, home, views).
