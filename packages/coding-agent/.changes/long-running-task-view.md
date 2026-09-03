- The palette is Relay's own: green for work and for success, amber for anything
  waiting on you, an orange chevron for what you typed. Violet has left the
  terminal. Two new theme roles, `successDim` and `prompt`, are optional and fall
  back, so a theme you wrote before today still loads.
- The dark bar behind your messages is gone. A prompt is `› what you asked`, with
  the time you asked it set quietly at the right margin, and the prompt you type
  into is a hairline box rather than two rules.
- A status line in the dock says what this session is and how far into it you
  are: session, branch, how long this run has been going, how full the context
  is, and what it has cost. It gives up its own identity before it gives up the
  context meter, because at thirty columns that is the number that changes what
  you do next.
- Finished turns collapse to the line that says what they were —
  `▸ Added the limiter. · 6 calls · 2 files · 3m 10s` — so the history of a long
  run is something you can scan. `alt+u` opens them all. A turn that called no
  tools never folds: that one is the answer.
- A running command shows the last few lines it has printed. Output used to
  appear only when a cell was expanded, so a seven-minute command showed a
  spinner, an elapsed time and nothing else at the one moment you most want to
  know what is happening.
- The subagent tray names the agents instead of only counting them:
  `● codex  reviewing diff for auth regressions  2m 04s`.
- Fixed: a call that took longer than a minute reported "780.0s" instead of
  "13m 00s" — the unit a long run is actually read in, on the row it repeats
  most.
- Fixed: every shell command was painted in the colour that means "this passed",
  including commands that had not run yet. Colour on that row belongs to the
  status glyph; the command is content.
- Fixed: a queued call was a diamond in one renderer and a circle in the other,
  and the diamond was the shape the working pulse is made of.
- Fixed: the shell's prompt zones (OSC 133, which terminals use to jump between
  turns) were emitted end-before-start on every single-line prompt.
- Fixed: the bundled themes all failed the schema they name — it had never
  learned four roles added in the previous release — and that schema, which
  ships to you, still called itself by the upstream project's name.
