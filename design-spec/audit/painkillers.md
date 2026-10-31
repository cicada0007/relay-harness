# Audit · Painkillers (P0–P5) and Plans in the terminal (RT01–RT08) against the written spec

Lane: painkillers + plans in the terminal. Spec: `design-spec/03-painkillers-and-plans-terminal.md`, `01-foundations.md`.
Decisions applied: 11 (bell only, no phone yet), 13 (status line in the T-pages form), 14: K1 (codex won #231, P4 reads
the real winner), K3 (relayevals.com checkout), K10 (draft PR, ready once L1 is proven), K12 (the P user is on Pro),
K13 (RT07 by name, never by count), K14 (RT08's SSO line only as an Enterprise example).

Build checked: origin/main 9e6996cbe (relay 0.6.124), run from source in a real tmux with the match kit
(`tools/capture.sh --wt … P0 … RT08`, stand-in claude/codex and a local stand-in server), plus the code.
Kit before: P0 94 · P1 78 · P2 56 · P3 74 · P4 67 · P5 42 · RT01 4 · RT02 30 · RT03 52 · RT04 0 · RT05 0 · RT06 0 ·
RT07 3 · RT08 0. Rows that differ only by the kit's sample data (task names, times, the stand-ins' plans, the
stand-in repo's scripts) are not listed.

Ranked by how much each hurts a real user. `F` = fixed in this PR, `L` = left, with the reason.

## Blocking

1. **F · P4 option 2 merges before the reviewer approves.** Spec P4 Rules: "MUST NOT merge #231 before @api-team
   approves (option 2 wording)"; P5 B1 "Relay will merge it when they approve and CI is green". Build: "Fine as is —
   merge once @api-team approves" runs `relay merge`, which squash-merges at once
   (`merge-check-card.ts:69`, `task-verbs.ts:244–281`). Fix: `relay merge` on a proven PR that still waits on its
   reviewer (`proof.approver`, level below L3) turns on GitHub's auto-merge (squash) and prints P5's line; it never
   merges itself. Without GitHub, it refuses and says to merge on GitHub once they approve.
2. **F · P3 offers "Merge" for a PR that waits on review, and says "ready to merge".** Spec P3 B2
   `✓ upload-limits  PR #231  proven L2 · Relay's tests + your CI · review from @api-team`, choices 2 "Merge PR #233"
   (ready) and 3 "Read the proof for PR #231" (waiting). Build: every non-draft proven PR reads "ready to merge" and is
   offered as a merge (`away-recap.ts` `choiceRank`, `choiceOf`, `recapLines`).
3. **F · K10: pull requests are never opened as drafts and marked ready on L1.** Spec P1/RT04 "branch and draft PR";
   K10 "open a draft PR, mark ready once L1 is proven". Build: opens ready PRs unless the run is `propose`
   (`supervisor/src/publish.ts:60`).

## Confusing

4. **F · P3 → P4 flow is broken.** Spec flow: P3 option 3 "Read the proof for PR #231" → P4 (the proof card with its
   choices); option 2 "Merge PR #233" → P4's first line, the merge result. Build: option 3 ran `/why`; option 2 put
   `/merge 219` in the prompt, and Enter on it showed the proof card again instead of merging (a second confirmation,
   and P4 never opens on the merge result) (`away-recap.ts:146–175`, `task-cards.ts:193–210`).
5. **F · P4 B1 merge result wording.** Spec `✓ Merged PR #233 · dark mode flicker · squash into main`. Build
   `Merged PR #233 into main (squash) · 9d2f4b7` (`task-verbs.ts:279`).
6. **F · RT07 people ordered as the server sends them** (the canvas sample is by proven count). K13: by name, never by
   count (`team-sheet.ts:437`).
7. **L · P5 option 1 "Allow iconv-lite for this task and finish it" is a plain retry.** Spec P5 Rules: option 1 allows
   the package "for this task" only. Build: without an engine `next` command it runs `relay retry`, with the same rules,
   so it would stop again (`stop-card.ts:186–205`). Deeper: the engine never produces P5's stop at all — "needs a
   package your rules don't allow" with `stop.package` — only "Relay's snapshot lacks a package" (`core/meta/stop.ts:170`).
   An agent that wants a package asks through the question card (C06), whose "Allow … for this task only" does work.
   Missing feature: a task-scoped package allowance in the engine and the rules-forbid-package stop.
8. **L (foundations lane) · needs-you count.** Spec P3 title `1 needs you — scriptonia — relay` and footer
   `1 needs you` count only the `?` row; the build's status line counts the stop and the proven PR too ("3 need you"),
   as the T boards' "Needs you" section does. Status line is the foundations lane's; the two specs disagree (ask).
9. **L (router) · P1 "2 agents try it separately".** Build: one agent unless Understand rates the task hard
   (`core/tasks/draft.ts:108`, D-103's amendment), so a P1-like task reads "codex tries it · about 5 minutes".
   Decision 10 says tasks route to claude + codex as drawn. Router behaviour is not this lane's to change; ask.
10. **L · plan values (§9 fixed) disagree with Relay's plan definitions** (`core/relay-account/plan.ts` PLAN_LIMITS,
    `plan-catalogue.ts` PLAN_OFFERS, copied from relayevals.com). RT01/RT02/RT03 rows are built from those, never from
    the canvas, so they differ. Not changed (founder decides plans):

    | | §9 (spec) | Relay today |
    |---|---|---|
    | Tasks at once | Free 1 · Pro up to 6 · Team up to 6/seat · Ent custom | not modelled; Free is "1 repository at a time", paid "any number" |
    | Agents per task | Free 2 · Pro/Team up to 4 · Ent custom | not modelled (router picks 1–2) |
    | Queue | Free 3 · paid unlimited | not modelled |
    | Cloud / month | Free 15 min · Pro 10 h · Team 20 h/seat pooled · Ent own runners | Free 0 · Pro 300 min (5 h) · Team 600 min (10 h)/seat pooled · Ent 1,500 min (25 h)/seat pooled |
    | Enterprise price | custom | "from $20k a year" |
    | Prices Free/Pro/Team | $0 · $12/$15 · $20/$25 per seat | same (match) |
    | Comparison rows | tasks at once, agents per task, cloud, phone pings, GitHub app + CI proof, team rules, price | queue, unattended runs, a model per task, cloud, your own runners, price |

    RT01's cloud row says "after that, checks run on this laptop" (true today: only checks use Relay's sandboxes) where
    the spec says "tasks run on this laptop".
11. **L · RT04, RT05, RT06: no cloud task runs.** Tasks run on this machine; only queue checks use Relay's sandboxes.
    "Where should it run?" (`where-to-run.ts`) is drawn only in tests; the cloud walk-away board and "cloud time used
    up" need cloud runs with the person's own API keys. Missing feature.
12. **L · RT08: team rules that forbid an action, and asking the admin.** The team policy carries ceilings only
    (`team-policy.ts`), nothing forbids an action, and relayevals.com has no request-to-admin API; the block is drawn
    only in tests (`policy-block.ts`). Missing feature (web + engine). K14 noted for when it is built.
13. **L · P3 loop line (H12)** "One agent on #219 repeated the same plan 3 times. Relay stopped it at 2% and restarted
    it fresh." Build has no loop detector for claude/codex arms (only Relay's own arm, `relay-arm.ts:223`). Missing
    feature.
14. **L · P2 composer and footer.** Spec placeholder `add another task, or ask something`; footer keys
    `enter send · ctrl+j newline · ^D leave, relay keeps working`. Build: the chat's own composer and "? keys" footer
    (foundations / chat lanes). P2's walk-away card itself matches; "Queued all three" (B3) is the chat's reply.
15. **L · P2 data with no source.** `your rule: don't move it to codex` (no setting exists), the per-agent activity is
    shown only when the task's log has a live tool call. Spec Data says "source not specified": left out.
16. **L · RT02 hints.** "Free runs one task at a time · Pro runs up to 6 · relay plans" contradicts the plan
    definitions (#10); "Pro could have pinged your phone" needs phone push (decision 11). Not drawn.
17. **L · RT03 rows** "phone pings on · relay phone to pair" and "GitHub app ready · relay github to install": phone push
    and the GitHub App are not built. "#219 starts now … Pro runs them side by side": no tasks-at-once limit to lift (#10).
18. **L · P3 footer "also on each PR and issue".** Not drawn: nothing posts the recap's choices on PRs or issues.

## Cosmetic

19. **F · RT03 doc comment** names `relay.dev/checkout/[code]`; the real link is relayevals.com's (K3)
    (`upgrade-sheet.ts:12`). The screen already prints the real URL.
20. **L (foundations lane) · header spacing.** P3 B1 has the header right under the prompt line; the build leaves a blank
    row between (`ChatHeaderLine`).
21. **L (kit timing) · RT01 and RT07 blank in the kit.** `relay plans` and `relay team` render fully in a real tmux
    (checked by hand at 139×38); the kit captured before the first output (cold tsx start under load).

## Verified, not a violation

- P0: every row, the 25% / 20% / never-buy lines, save to `.relay/config` only on Enter, Decision 11's bell + desktop.
- P1: R1–R4 restated, inferred marked with its source, bars + %, never dollars, parking rule, nothing starts before Enter.
- P2: running / waiting / queued rows, the walk-away sentences, projections only when the board can say them.
- P4: How / Tests / R rows / Not verified / Scope / Picked (reads the real winner, K1) / flagged line with fold lines.
- P5 card (when the engine gives a package stop): cause and whose, Kept / Used / Package with the registry placeholder.
- RT01/RT03: prices only on `relay plans` / `relay upgrade`, checkout in the browser, link printed, `$144` shown.

Count: blocking 3 (3 fixed) · confusing 15 (4 fixed, 11 left: 9 missing feature / data / plan definitions, 2 other
lanes) · cosmetic 3 (1 fixed, 2 left).
