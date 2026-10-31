# Audit · install and onboarding (O00–O10, T01, T02) against the written spec

Lane: install and onboarding. Spec: `design-spec/02-install-onboarding.md` (O00–O10), `09a` T01/T02, `01-foundations.md`.
Decisions applied: 9 (sign-in required, no skip), 11 (no phone yet), K23 (O01's install capsule is the master logo),
K24 (install ≤ 12 rows), K25 (setup by absolute path; tell the user to open a new shell), K26 (telemetry asked, Share
pre-selected), §11 (nothing sent before consent).

Build checked: origin/main 9e6996cbe (relay 0.6.124), run from source in a real tmux (139×42) with the match kit
(`tools/capture.sh --wt … O01 … T02`, stand-in claude/codex/npm and a local stand-in server), plus the code.
Kit scores before: O01 80 · O02 89 · O03 91 · O04 74 · O05 62 · O06 80 · O07 80 · O08 79 · O09 77 · O10 75 ·
T01 79 · T02 72. Most of the remaining kit gaps are sample data (versions, times, the stand-ins' plans, the
stand-in repo's scripts); they are not listed below.

## Verified, not a violation

- **The installer → relay handoff takes keys (0.6.123 bug).** In a real tmux pty: `curl … | bash`, Enter on
  "Set up now?", then Enter on the welcome reached "Sign in to Relay" and the device code. `exec
  ~/.relay/bin/relay </dev/tty` (install.sh `relay_start_setup`) works in 0.6.124 (I1, I2).
- Nothing is sent during install (I4): the installer only writes `install-counts.jsonl`; the counts sender holds
  everything until `markCountsNoticeShown()`, which first run calls only on the O08 answer
  (interactive-mode.ts `onTelemetry`). Share is pre-selected (K26).
- Install block is 11 rows + the blank row under the command (K24, `scripts/check-installer-inline.mjs`).
- O10 frames 1–3 copy, I3 plain lines, I6/I8 retry and checksum rules: as specified (existing checks).

## Violations, worst first

| # | Sev | Board | Spec line it breaks | What the build does instead | Where |
|---|---|---|---|---|---|
| 1 | blocking | O02, O03 | K25: "Run setup via the absolute path, and tell the user to open a new shell or `exec $SHELL`"; O02 `new terminals will find relay; this one is ready too` | When the running shell can't find `relay` it prints only `new terminals will find relay`. After first run (or "Later") typing `relay` in the same terminal fails with "command not found" and nothing said why | install.sh `relay_this_terminal_line` (1382) |
| 2 | confusing | O08 | Canonical copy: the rules block is contiguous, one blank row between groups only | Six stray blank rows inside the rules (after "Never", after "keep 20%", three after "Tell me"): the kit's golden sampled the board at the QR's 17 px line pitch and the build copied that artifact, though the QR is not drawn (decision 11) | onboarding-canvas.ts `rulesRows` (610–633) |
| 3 | confusing | O07 | Canonical: the answered question keeps both choices, `› 1. Run them now     2. Skip, check on the first task` | Once answered only `› 1. Run them now` is left | onboarding-canvas.ts `runOnMainRows` (528) |
| 4 | confusing | O07 | Layout: proof commands and baseline rows are columns (`pnpm test        vitest · 64 test files`) | A command longer than 14 cells breaks the column (`npm run typecheck   typecheck` against `npm run test     test`) | onboarding-canvas.ts `proofRows` (519), `baselineRow` (556) |
| 5 | confusing | O01, O02 | Window title: `1 working — ~ — zsh — 139×42` while installing, `1 needs you — …` while "Set up now?" waits (Foundations §5 static counts) | The installer never sets the title | install.sh (no title escape) |
| 6 | confusing | O09 | Canonical starter: `3. Finish the TODO in src/api/export.ts:88` + `"TODO: stream rows instead of buffering the whole file" · covered by 9 tests` | `Resolve the TODO in src/api/export.ts` + `1 TODO note in a 5-line file` | supervisor first-task.ts `todoCandidates` (626) |
| 7 | confusing | O07 | Done copy `exit 0 · 412 passed · 0 failed · 0 skipped · 38s` (real results) | `exit 0 · 412 passed · 0.5s`: a passing run's 0 failed and the runner's skipped count are dropped | onboarding-repo.ts `formatBaselineRow` (128), `readTestOutput` (164) |
| 8 | cosmetic | O01 | K23 master logo = O01's 25×5 capsule (`▄▄▀▀…▀▀▄▄`, `▄▄▄` in row 4) on its dot grid; arrow `→` with a 2-dot trail; header at column 60 beside capsule rows 2–4 | O03's 24-column capsule, arrows as `→` every 4th cell inside it, no grid, header at column 31 beside rows 1–3 | install.sh `relay_capsule_row` (734–764), `relay_compose_frame` |
| 9 | cosmetic | O03 | K23: same master capsule and arrow; `.lg-arw #6E56CF`, title `.bt #8B7CF6` (Foundations §4a: brand purple only for logo, install animation, brand title) | O03's capsule; batons `─→`; arrows in the theme accent (green #4ADE80, a check colour, K18) and "Welcome to Relay" in info blue #7AA2F7 | onboarding-canvas.ts `LOGO`, `welcomeBanner` (130–224), `welcomeRows` (228) |
| 10 | cosmetic | O01 | `.br #8B7CF6` for the word `Relay`; the done line's arrow is `.ar` (#6E56CF), the name `.br .b` | `Relay` and the done line's `→  Relay` both in #6E56CF bold | install.sh `relay_ui_colours` (670), `relay_block_draw` (1424) |
| 11 | cosmetic | O01 | Reduced motion: "arrows are drawn once at a fixed frame (14) and never move" | The capsule holds a ● instead of the arrows | install.sh `relay_capsule_middle` (746) |

## Missing data source or feature (row left out, not invented)

- O07 `~40s` estimate for the baseline: no source (spec: "Source: not specified").
- O09 starter "Add tests for src/lib/dates.ts · untested file · 6 exported functions, 0 tests · imported by 14 files":
  the suggester only offers "Add tests" from a coverage report; there is no untested-file detector (exported
  functions, importers). "covered by 9 tests" for the TODO starter: no source for tests covering a line.
- O05 `ANTHROPIC_API_KEY found in your keychain`: Relay checks the environment only, and says so ("not found in your
  environment"); a keychain presence check needs a keychain item name the spec does not give.
- O01 pending row `Download relay 0.6.122 · 18.4 MB` before the version and size are known: shown once known.
- O04 signed-in line's plan and trial come from the account server; the stand-in server returns neither.
- T02 step 6 (GitHub app) shows only when an app is available to install; T02 `· gemini` row (spec asks).
- O09 status line in the kit run shows usage 34%/52% while the quick check read 12%/30%: the status line's source
  (lane "foundations") does not use the same plan-usage reading as first run's check.

## Not specified: ask (left as they are)

- K23 says "the install-recording version is the reference"; this lane read that as O01 (the install board, 25×5
  capsule, as O00 "Better" row 2 says), not today's full-screen splash.
- `s` on the telemetry question answers Share (decision 6 opt-out); spec asks whether skip means "don't share".
- `esc`/`s` on O02 answer "Later"; spec asks what they do.
- O07 baseline row order (build: detection order test, lint, typecheck; board: lint, typecheck, test).
- O08 rule-line editing keys (`b` bell, `d` desktop, `m` motion) are not drawn on the board.
- Margins under 21 px between O08's blocks (Saved, the question, the box): the build draws none, as the kit golden.
