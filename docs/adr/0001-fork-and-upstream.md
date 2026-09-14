# ADR-0001: The fork and upstream (pointer)

- **Status:** decided 2026-09-13. Execution is deferred to Step 1.
- **Canonical record:** `docs/adr/0001-fork-and-upstream.md` in Relay's private site repository.
  Context, options, findings and the scratch-clone graft proof are recorded there, not here.

## Decision

Relay rebases onto upstream [prime-agent](https://github.com/PrimeIntellect-ai/prime-agent) (option B)
instead of staying a hard fork. Relay's own changes (branding, installer and release packaging, and the TUI)
will be carried as additive modules plus a scripted rename. The Relay account and CI auth were removed on
2026-09-14, so they are no longer among them. Step 0 makes no edits under `packages/`, and upstream is a
fetch-only remote until Step 1 carries out the rebase.
