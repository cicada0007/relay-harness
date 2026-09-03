# Changelog

Relay's history starts at 0.6.71. The releases before the fork belong to a
different product; they are recorded in the repository and are not part of this
changelog. The released 0.6.71 note below is preserved verbatim and still
describes them as sections of this file.

## [Unreleased]

## [0.6.78] - 2026-09-03

The conversation itself is redesigned. Relay's palette, its own diff colours,
one grammar for every tool, and one shape for every menu.

- Tool rows lead with their state and say how long they took: `✓ bash · 3.1s`.
  The words "queued", "running", "done" and "error" are gone — the glyph said it
  already. Rows that are still working pulse in violet, whatever tool is running.
- Bash used to report every command faster than a second as "0.0s". It can say
  milliseconds now, like the Python cells always could.
- Edits no longer paint a full-width box that flips green on success and red on
  failure. The diff behind Ctrl+J is the rich one, in Relay's own sage and rose
  rather than the greens and reds of another product.
- Your own `!` commands are no longer fenced between two coloured rules, and
  there is one spinner in the product instead of two.
- A Python traceback used to render in the quietest colour on the screen. It is
  in the error colour now, and stderr is no longer dimmer than stdout.
- The dark bar behind a message means you typed it, and now only means that:
  command output, compaction notices and unreadable records used to wear it too,
  which put Relay's words and Relay's failures in your mouth.
- Every menu — settings, models, themes, thinking level, skills, the session
  tree — is the same menu, with a title that says what you are choosing. Several
  had no title at all.
- Warnings and links stopped shouting; the accent is spent on what you have
  selected, not on headings and borders.
- Fixed: a single mistyped colour name in a theme file used to swap the whole
  palette for another theme with no explanation. It now says which theme failed
  and why.

## [0.6.77] - 2026-09-03

- Typing `/` now shows thirteen commands with names you already know — /new,
  /resume, /rewind, /compact, /usage, /login, /account, /logout, /model, /mcp,
  /settings, /help, /quit — in one flat list. /login connects a provider the way
  it does everywhere else; /account is your Relay sign-in. Older names run
  silently: typing /chats simply offers /resume, with no row telling you where
  to go. Nothing you could type before has stopped working.
- /help fits on one screen: three groups, the less-used commands by name, and a
  single line noting that older names still work. /help all keeps the full table.
- The start screen draws the Relay mark with two quiet lines beside it, and the
  "Try …" hint appears once instead of twice.
- Thinking traces rest as a single dim line; Ctrl+T expands them, as before.
- The provider list shows one row per provider. It no longer showed Anthropic
  twice with an orange "subscription configured" on the row you did not use.
- Fixed a startup crash and a "built-in skills directory not found" warning that
  appeared only in released layouts: a package.json inside dist made the agent
  look for its own files in dist/dist. Four resolvers shared the flaw; the walk
  that caused it is fixed at the source.

## [0.6.76] - 2026-09-03

- Typing `/` now answers with twelve rows in four groups instead of about fifty.
  Typing a space after one offers its verbs, so the short list carries the whole
  product without a menu to drill through. Nothing you could type was removed:
  every older name still runs, and now shows as a row when you search for it.
- `/help` lists every command, including the ones off the front page, and says
  what each older name runs today.
- Relay says what it is. Asked "who are you", the agent used to answer that it
  was another company's CLI, because that was the only sentence in the prompt
  that named a product. It still tells you truthfully which model is running.
- Removed three things inherited from the project Relay was forked from: two
  easter eggs, and one that needed no command at all — it fired when you selected
  a particular model and painted someone's photo into your terminal.
- The published packages named someone else as author and pointed at another
  repository. Both now name Relay. The licence keeps its original copyrights,
  which is where attribution belongs.
- The compiled binary was named after the upstream project. It is now named after
  the command you actually type.
- Fixed a startup crash that only appeared in the layout a release builds: with a
  package.json inside `dist`, the theme loader looked in `dist/dist` and the agent
  died with a stack trace before it could draw anything.
- The release now runs the test suite before publishing. It previously gated on
  lint and types alone while the test job raced it in another workflow, which is
  how a suite that had been failing since 0.6.72 shipped three times. Those tests
  are fixed and the gate now waits for them.
- The npm tarball no longer carries 30 compiled Python files stamped with a
  developer's home directory.

## [0.6.75] - 2026-09-03

- Fixed advice that named the wrong program. When a daemon from an older version
  could not be stopped, the error said to run `relay shutdown` — but this command
  has been `relay-worker` since 0.6.72, and `relay` is a different product on the
  same machine. Following the instruction ran relayevals, which answered `unknown
  command 'shutdown'`, and the agent stayed unstartable. Fourteen strings named
  the old command; all of them now derive it from the one place that declares it.
  `relay-worker shutdown --force` is what stops a stuck daemon.
- The installer splash draws a relay instead of a particle field. Six lanes carry
  packets across the frame and two of them thread the carabiner — a thing handed
  along and clipped in. What it replaces was generic telemetry inherited from the
  project this was forked from, and it looked it.

## [0.6.74] - 2026-09-03

- First run now opens on signing in with GitHub, before connecting a provider.
  The machine mints an Ed25519 keypair, signs a claim over the server origin and
  a single-use nonce, and polls until the browser approves it — the same shape as
  GitHub's own device flow, so nothing is typed into the terminal that a phisher
  could ask for. The step is optional and says so; nothing in the agent needs an
  account, and skipping it leaves everything working.
- A signed-in machine now shows which team and plan it belongs to, in the setup
  summary, in `/session`, and in a new `/relay` command. It is display only. No
  behaviour anywhere branches on the plan, the feature list or the entitlement:
  the agent runs identically on every plan, offline, and with no account at all.
  Relay's pricing promises that the CLI never phones home to check a licence, and
  a feature that quietly made that untrue would be worth less than the promise.
- `/relay login` and `/relay logout` exist because the first-run flow marks
  onboarding as shown before it opens the screen. A single "Skip for now" was
  permanent, and so was a revoked token — there was no second chance at either.
- Signing out clears the cached team as well as the account, and a machine can no
  longer show one person's team above another person's name after a re-login on
  a shared laptop.

## [0.6.73] - 2026-09-02

- The installer splash draws the Relay carabiner. It had still been showing the
  stylised M inherited from prime-agent — another product's logo, on the first
  screen anyone sees when they install. The art is generated from the brand asset
  by scripts/render-relay-mark.py rather than drawn by hand.


## [0.6.72] - 2026-09-02

- Renamed the command from `relay` to `relay-worker`. Relay is the harness that
  drives coding agents; this is a coding agent, so it is one of the things Relay
  drives and could not keep the same name — the word was naming both sides of the
  relationship. 0.6.71 remains published as `relay`.
- Everything else stays where it is on purpose. Configuration and credentials are
  still `~/.relay/agent`, and the 54 `RELAY_*` environment variables keep their
  names: a rename should move the thing it names, not silently break every shell
  profile and CI job that sets one. The env namespace is now declared in
  `piConfig.envPrefix` rather than derived from the command.
- The installer now requires Node 22.8, the version the agent itself requires. It
  previously accepted 20.6, so a machine between the two installed cleanly and
  then could not start.


## [0.6.71] - 2026-09-02

Relay's first release as an independent fork. The version line restarts at
0.6.71 to match the relayevals CLI it ships alongside. Every section below this
one — 0.8.1 and earlier — belongs to the upstream project this was forked from
and describes a different product; the numbers there are higher because that
line kept counting. Nothing was downgraded.

- Rebranded the harness to Relay: command, config directory (`~/.relay/agent`),
  environment prefix, theme, wordmark and OAuth pages.
- Removed every Prime Intellect endpoint. Telemetry, update checks and trace
  uploads now send nothing unless explicitly configured, and the release channel
  is stamped into the package at pack time rather than hardcoded in source.
- Fixed the kernel test suites, which had been silently skipping on CI while
  reporting success — the only coverage that boots a real kernel.
- Fixed the config-dir, theme, provider and cron fixtures that the rename left
  pointing at names and offsets that no longer existed.


- Fixed background (unattributed) kernel output missing from the expanded IPython cell view: it is now surfaced in the tool details and rendered under a "background output (unattributed)" label after stdout/stderr/result.
- Fixed a protocol interrupt during a REPL state restore leaving a mixed old/new namespace: names are now staged first and applied atomically with SIGINT parked across the apply, and an interrupt landing anywhere between a committed snapshot or restore and its request finishing is recovered instead of misreporting the completed operation as failed.
- Fixed the REPL snapshot writer leaving a new payload beside a truncated manifest on mid-write failures: payload and manifest now commit via unique same-directory temp files and atomic renames with guaranteed cleanup, and an interrupt during cleanup can no longer misreport a completed destructive snapshot as failed.
- Fixed the REPL runtime `list_names` request crashing the serve loop when the namespace held a non-string key; non-string keys are now skipped and every runtime request fails individually through the shared backstop instead of killing the loop.
- Addressed REPL host-swap review findings: reworded stale IPython-specific busy/restart messages for the default kernel and stopped `restart()` from resurrecting a concurrently killed REPL kernel.
- Fixed graceful REPL kernel `shutdown()` losing teardown ownership to its own child's exit handler, which made `restart()` misread the shutdown as superseded and never start the kernel again.
- Fixed REPL kernel `start()` waiting out the full 30s ready timeout when the kernel process fails to spawn; the spawn error now rejects startup immediately.
- Fixed a cell that rebound or ignored SIGINT (or a restored prior handler) permanently breaking protocol interrupts: the REPL runtime now re-asserts its SIGINT handler between cells.
- Fixed the Python REPL runtime surviving its owning process's death while a non-yielding cell runs: an owner-watchdog thread now hard-exits the runtime (killing live bash children first) when the owner process dies.
- Fixed an interrupt parked during a snapshot's prune window misreporting the completed destructive snapshot as failed; it is now consumed once the manifest is committed, and an interrupt landing just after a completed snapshot/restore request is consumed too instead of failing its done.
- Fixed a REPL runtime interrupt gap where an interrupt landing during a cell's trailing-expression repr or output drain was dropped; the request now stays interruptible until its done event is emitted, so a slow user __repr__ can be cancelled.
- Fixed two REPL runtime request-lifecycle bugs: a cell closing sys.stdout/sys.stderr no longer kills the serve loop (done still arrives and later cells run), and an untargeted interrupt parked for a request that fails to compile is consumed with that request instead of spuriously cancelling the next cell.
- Fixed the REPL runtime leaking a finished cell's id onto late background-thread output: the current cell is now cleared right after the post-cell drain, so `done` stays the last event with that id and between-cell output carries a null id.
- Fixed bash() cells failing under strict-POSIX shells (dash) when the status pipe landed on a multi-digit fd.
- Fixed rlm.run outside a live kernel hanging forever instead of failing fast, which stalled CI shard 3 until timeout.
- Fixed two bash() spawn races: status-channel fds no longer leak when pipe creation fails mid-setup, and a status-socket gate keeps the command from starting until its pid is journaled (a kernel kill in that window now stops the child instead of orphaning it past the reaper).
- Fixed a compile-phase crash (e.g. RecursionError from a pathologically deep attribute chain) killing the REPL runtime instead of failing the one cell: any per-request failure now becomes error+done and the serve loop keeps running; rebinding sys.stdout/sys.stderr to flush-less objects no longer kills it either.
- Fixed the REPL runtime hanging before done when a cell closes fd 1/2 and a later open() reclaims the number: drain sync tokens now go through a private dup of the capture pipe, with a pump-liveness backstop so a dead pump can no longer wedge the serve loop.
- Fixed the Windows orphan reaper killing only the journaled bash() shell pid; it now uses taskkill /T so descendants die with the tree, matching the in-kernel bash() kill paths, and resolves taskkill via an absolute System32 path (with NoDefaultCurrentDirectoryInExePath) so a planted CWD taskkill.exe cannot hijack cleanup.
- Fixed a snapshot request with identical `path` and `manifest_path` silently clobbering the just-written state payload; the runtime now rejects it as a failed request.
- Fixed a snapshot request with a negative `max_bytes`/`max_variable_bytes` and `prune_oversized` writing an empty payload and then deleting every user variable; size caps must now be non-negative integers.
- Fixed an interrupt landing mid-snapshot leaving prune deletions half-applied: once the snapshot manifest is committed, SIGINT is deferred until every oversized name is removed, so the namespace always matches the on-disk snapshot.
- Hardened bash(): cancelling `await bash(cmd)` now kills the command's process group (background handles are unaffected), Windows helper binaries resolve via absolute System32 paths, kill() retries taskkill for already-reaped Windows trees, and orphan-journal enrollment fails closed when configured.
- Fixed cross-cell output misattribution in the REPL runtime: stream events are attributed at write time via context, and raw fd or user-thread output is emitted with a null id instead of being credited to whichever cell is running.
- REPL kernel: output from user threads, other cells' leftovers, and raw fd writes is no longer merged into the running cell's stdout; it is surfaced separately as unattributed background output.
- Hardened bash() further: the host now injects an absolute default shell into the kernel (no PATH lookup; /bin/bash else /bin/sh on POSIX), macOS start-id lookup uses /bin/ps, and Windows worker-teardown orphan kills go through hardened taskkill /T.
- Hardened Windows bash execution: the kernel shell is resolved only from trusted absolute paths (never PATH), and bash children are contained by kill-on-close job objects so a crashed kernel cannot leak process trees (taskkill remains only as a fallback when job creation fails).
- Hardened Windows bash() containment: children are now created directly inside the kill-on-close job (PROC_THREAD_ATTRIBUTE_JOB_LIST at CreateProcessW time), so no window exists in which a kernel kill can leak a suspended, never-run process; handle inheritance is restricted to exactly the child's stdio handles (PROC_THREAD_ATTRIBUTE_HANDLE_LIST), so concurrent spawns cannot leak each other's handles; the journal start-id query still runs only while the job-contained child is suspended, and bash() still raises instead of falling back to jobless taskkill when containment fails.
- Fixed a Windows bash() PID-reuse hazard: the child process handle is now retained through job cleanup and every taskkill-by-pid fallback (watch reap, kill(), cancel escalation, shutdown cleanup) and closed exactly once only after the handle is marked reaped, so a recycled pid can never be killed by the fallback.
