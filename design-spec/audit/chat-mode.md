# Audit · lane "chat-mode" (09b T20, and T18's /chat row)

Build audited: origin/main fc13df249 (0.6.124 + the spec round), in a real tmux run
(`tools/capture.sh --wt wt-spec-chat-mode --out chat-mode-before T20`, 1 Nov 2026): **T20 20%** (design elements 52%,
rows 3%). Spec: `design-spec/09b-terminal-wireframes-2.md` T20 and T18, `01-foundations.md` §5 and §8, DECISIONS.md
14–18 (15: /chat = the chat's own model with read-only tools).

## Violations, worst first

### Blocking (the board's promise is not kept)
1. **T20 · there is no /chat mode.** Spec Purpose "Ask questions about the code without changing anything"; Rules
   "MUST NOT write to the repo in chat". Build: `/chat` is listed in the / palette (`command-palette.ts:81`) but marked
   `needsWords`, so Enter puts `/chat ` in the prompt and the line goes to the main agent as plain text; the main agent
   has the `ipython` kernel (full shell and file writes), so "change nothing" is not true anywhere.
2. **Decision 15 · nothing enforces read-only.** No tool set without writes exists (`core/tools` has bash, edit,
   ipython only); a "read-only" instruction in a prompt would not be enforcement.

### Confusing
3. **T20 rows 1–2 · no `› /chat` and no chat header** ("chat · scriptonia · codex (…) · reads the repo, never writes
   to it"). Build: nothing.
4. **T20 rows 4–13 · speaker column.** Spec Layout 2: `you` inverse + 4 spaces, `relay` quiet + 2, words at column 8,
   continuation indented 7. Build: C02's `› question` / `● answer` form.
5. **T20 row 9 · Foundations §8: reads collapse to one line naming the targets, with `ctrl+o full transcript`.** Build:
   C02's "answered by … · nothing was changed" line; no target names.
6. **T20 rows 17–23 · a task said in chat.** Spec: "That's a task, not a question. From this conversation:", R1…Rn
   indented 9, the proof + scope line and the size + agents + usage line, then the question row "? Start it as a
   task?   Y start   e edit requirements   n keep chatting". Build: the task card opens in C03/T06 form
   (`task-card.ts:chooseLayout`) with a different question.
7. **T20 row 40 · status line.** Spec: `scriptonia main · chat · 1 running · …` and `esc leave chat   ? keys`.
   Build: `scriptonia main · idle … ? keys`; no mode word, no way out named.

### Missing behaviour
8. **T20 States · `esc` leaves chat.** Build: no mode to leave.
9. **T20 States · `ctrl+o` opens the full transcript** of the chat's tool calls. Build: none for a chat answer.
10. **T20 States · `n keep chatting`** must keep the conversation in chat; build's `n` sends the words to the main
    agent.

### Cosmetic
11. T18 · selecting `/chat` in the palette should open /chat, not wait for words (`needsWords`).

## Not specified: ask (left for the founder; DECISIONS 15–18 answer only the first)
- Which agent /chat uses: **answered by decision 15** (the chat's own model). How the person picks another model for
  /chat is not answered; /chat uses whatever model the chat runs on.
- Whether /chat uses plan usage and whether it is counted anywhere (it runs on the chat's model, so it uses that
  model's plan like any chat message; no separate count is shown).
- How Relay decides "That's a task, not a question", and whether the person can force either way: the build uses the
  task card's existing test (`looksLikeTask`); no override is built.
- `you` in inverse while T00 reserves inverse for "waiting for you": built as drawn; the exception is not confirmed.
- Chat history persistence (the /chat turns are not written to the session) and what `esc` does with an unanswered
  task proposal (the card's own Esc: the words go back to the prompt as a draft).
- T20 at widths other than 137 (Page Q11) and "agent unavailable" (Page Q13).

## Results (1 Nov 2026)

Counts: 2 blocking · 5 confusing · 3 missing behaviour · 1 cosmetic. All 11 fixed:

- 1, 2: `/chat` mode (`components/chat-mode.ts`), the turn on its own agent with exactly `read`, `grep`, `ls`, `git`
  (`core/chat-mode/`); D-110. Test: every write tool and writing git form is refused, the repository unchanged
  (`test/chat-mode-read-only.test.ts`).
- 3–7: T20's rows (`chat-mode-views.ts`; the task card's `chat` layout). Golden: `test/golden/canvas/T20.test.ts`, rows
  0–22 and 37 word for word and colour for colour, row 39's words.
- 8–11: Esc, ctrl+o, `n keep chatting`, the palette row. `test/golden/canvas/T20.behaviour.test.ts`.

Kit (`tools/capture.sh --wt … --out chat-mode T20`, journey now types `/chat`, asks, then says the task):
**T20 20% → 54%** (design elements 52% → 73%, rows 3% → 43%). What still differs is the stand-in's data: its model is
"Stand-in model" (not codex on ChatGPT), it makes no tool calls (so no "Read … ctrl+o" row), it drafts requirements
without a model (the request's clauses), and the quiet journey has no running task. Decision 14 hides "0 need you";
the plan meter stays on the right of the status line (Page Q1, Foundations §5).
