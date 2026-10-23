# Development Rules

## Conversational Style

- No fluff or cheerful filler text
- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- Technical prose only, be kind but direct (e.g., "Thanks @user" not "Thanks so much @user!")

## Code Quality

- Read files in full before making wide-ranging changes, before editing files you have not already fully inspected, and when the user asks you to investigate or audit something. Do not rely only on search snippets for broad changes.
- Don't be too verbose with comments in the code. Only write comments when there is serious ambiguity
- No `any` types unless absolutely necessary
- Check node_modules for external API type definitions instead of guessing
- **NEVER use inline imports** - no `await import("./foo.js")`, no `import("pkg").Type` in type positions, no dynamic imports for types. Always use standard top-level imports.
- NEVER remove or downgrade code to fix type errors from outdated dependencies; upgrade the dependency instead
- Always ask before removing functionality or code that appears to be intentional
- Do not preserve backward compatibility unless the user explicitly asks for it
- Never hardcode key checks with, eg. `matchesKey(keyData, "ctrl+x")`. All keybindings must be configurable. Add default to matching object (`DEFAULT_EDITOR_KEYBINDINGS` or `DEFAULT_APP_KEYBINDINGS`)
- NEVER modify `packages/ai/src/models.generated.ts` directly. Run `npm run sync-models -w @relay/ai` instead (section 4 below).

## Commands

- After code changes (not documentation changes): `npm run check` (get full output, no tail). Fix all errors, warnings, and infos before committing.
- Note: `npm run check` does not run tests.
- Relay's architecture is `relay.arch.json` (D-91). After changing a prompt, a shipped skill, or a value relay.arch reads from the code, run `npm run arch`, which records a new version; `npm run check` fails until relay.arch matches the code. A value the schema marks "Set here" (model tiers, the suitability table, the request check's limits, sub-agent defaults) is changed in `relay.arch.json`, then `npm run arch`, never in the code.
- NEVER run: `npm run dev`, `npm run build`, `npm test`
- Only run specific tests if user instructs: `npx tsx ../../node_modules/vitest/dist/cli.js --run test/specific.test.ts`
- Run tests from the package root, not the repo root.
- If you create or modify a test file, you MUST run that test file and iterate until it passes.
- When writing tests, run them, identify issues in either the test or implementation, and iterate until fixed.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` plus the faux provider. Do not use real provider APIs, real API keys, or paid tokens.
- Put issue-specific regressions under `packages/coding-agent/test/suite/regressions/` and name them `<issue-number>-<short-slug>.test.ts`.

## Daemon Protocol Changes

- Classify every daemon command, event, and response-shape change as backward-compatible, capability-gated, or incompatible.
- Add optional features behind a negotiated server capability. Clients must check the capability before sending the command or depending on the event.
- Bump `DAEMON_PROTOCOL_VERSION` for incompatible changes or when startup begins requiring behavior an older daemon cannot provide.
- Update `DAEMON_SCHEMA_REVISION`, the command/event compatibility maps, and both new-client/old-daemon and old-client/new-daemon tests for every wire change.
- Optional daemon metadata and UI features must degrade locally. They must not prevent the agent, session attachment, or interactive startup from working.
- Never make a new daemon command part of startup without a protocol or capability gate.

## Dependencies

- A 7-day minimum release age applies to all dependency updates: `.npmrc` sets `min-release-age=7` and `.github/dependabot.yml` uses a matching `cooldown`. Never bypass it for routine updates.
- Enforcement requires npm >= 11.10; older npm silently ignores the setting, so use a current npm when updating dependencies.
- For an urgent security patch younger than 7 days, override explicitly: `npm install --min-release-age=0 <pkg>`.

## GitHub Workflow

When creating issues:

- Add `pkg:*` labels to indicate which package(s) the issue affects
  - Available labels: `pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`
- If an issue spans multiple packages, add all relevant labels

When posting issue/PR comments:

- Write the full comment to a temp file and use `gh issue comment --body-file` or `gh pr comment --body-file`
- Never pass multi-line markdown directly via `--body` in shell commands
- Preview the exact comment text before posting
- Post exactly one final comment unless the user explicitly asks for multiple comments
- If a comment is malformed, delete it immediately, then post one corrected comment
- Keep comments concise, technical, and in the user's tone

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the commit message
- This automatically closes the issue when the commit is merged

## PR Workflow

- Analyze PRs without pulling locally first
- If the user approves: create a feature branch, pull PR, rebase on main, apply adjustments, commit, merge into main, push, close PR, and leave a comment in the user's tone
- We work in feature branches until everything is according to the user's requirements. Never merge PRs by yourself.

## Testing Relay Interactive Mode with tmux

To test Relay's TUI in a controlled terminal environment:

```bash
# Create tmux session with specific dimensions
tmux new-session -d -s relay-test -x 80 -y 24

# Start Relay from source
tmux send-keys -t relay-test "cd \"$REPO\" && ./relay.sh" Enter

# Wait for startup, then capture output
sleep 3 && tmux capture-pane -t relay-test -p

# Send input
tmux send-keys -t relay-test "your prompt here" Enter

# Send special keys
tmux send-keys -t relay-test Escape
tmux send-keys -t relay-test C-o  # ctrl+o

# Cleanup
tmux kill-session -t relay-test
```

You, yourself, are often running into a tmux session, so be careful when killing tmux sessions. Lots of other processes can be running on different tmux sessions/

## Changelog

Location: `packages/<pkg>/.changes/<slug>.md` (one fragment file per PR per touched package)

### Format

Do NOT edit `packages/*/CHANGELOG.md` directly. Instead, add a fragment file `packages/<pkg>/.changes/<slug>.md` (slug = kebab-case, branch- or ticket-derived, e.g. `eng-1234-fix-resize.md`) containing exactly the bullet line(s) for the change. Bullets are plain `- ...` lines with no `### Added` / `### Changed` / `### Fixed` / `### Removed` subsections — one bullet per change, written as a short sentence starting with a past-tense verb (Added, Changed, Fixed, Removed). Keep each bullet to one line; describe the user-visible change, not the implementation. The release script folds fragments into the release section of CHANGELOG.md and deletes them.

Example fragment (`packages/coding-agent/.changes/eng-1234-effort-command.md`):

```markdown
- Added `/effort` to set the reasoning level, with autocomplete for the levels the current model supports.
```

### Rules

- One fragment file per PR per touched package; a fragment may contain multiple bullets
- NEVER modify already-released version sections in CHANGELOG.md (e.g., `## [0.2.1]`) — each is immutable once released
- Purely internal changes may opt out via the `no-changelog` PR label

### Attribution

- **Internal changes (from issues)**: `Fixed foo bar ([#123](https://github.com/cicada0007/relay-harness/issues/123))`
- **External contributions**: `Added feature X ([#456](https://github.com/cicada0007/relay-harness/pull/456) by [@username](https://github.com/username))`

## Adding a New LLM Provider (packages/ai)

Adding a new provider requires changes across multiple files:

### 1. Core Types (`packages/ai/src/types.ts`)

- Add API identifier to `Api` type union (e.g., `"bedrock-converse-stream"`)
- Create options interface extending `StreamOptions`
- Add mapping to `ApiOptionsMap`
- Add provider name to `KnownProvider` type union

### 2. Provider Implementation (`packages/ai/src/providers/`)

Create provider file exporting:

- `stream<Provider>()` function returning `AssistantMessageEventStream`
- `streamSimple<Provider>()` for `SimpleStreamOptions` mapping
- Provider-specific options interface
- Message/tool conversion functions
- Response parsing emitting standardized events (`text`, `tool_call`, `thinking`, `usage`, `stop`)

### 3. Provider Exports and Lazy Registration

- Add a package subpath export in `packages/ai/package.json` pointing at `./dist/providers/<provider>.js`
- Add `export type` re-exports in `packages/ai/src/index.ts` for provider option types that should remain available from the root entry
- Register the provider in `packages/ai/src/providers/register-builtins.ts` via lazy loader wrappers, do not statically import provider implementation modules there
- Add credential detection in `packages/ai/src/env-api-keys.ts`

### 4. Models (`packages/ai/scripts/sync-models.ts`)

- Models come from upstream's curated catalogue,
  `PrimeIntellect-ai/prime-agent-catalog`'s `models/catalog.v1.json`. Relay
  downloads it at runtime through the relayevals.com mirror, and the sync
  script compiles it into `src/models.generated.ts` for fresh installs and
  offline use. A new provider's models arrive once its name is in
  `KnownProvider` and its api in `KnownApi`; there is no per-provider scraper
  to write.
- **Regeneration is a deliberate step, never part of a build.** Run
  `npm run sync-models -w @relay/ai` (or pass a local `catalog.v1.json`),
  review the diff, and commit it like any other change. Read the script's
  "NEW TRANSPORTS" lines first: bundled transports decide where a downloaded
  catalogue may send a key. The build compiles the committed
  `src/models.generated.ts`; it does not refresh it.

  It used to. `build` was `npm run generate-models && tsgo`, so every build
  fetched the live catalogue from openrouter.ai and ai-gateway.vercel.sh. Two
  builds of the same commit produced different artifacts, every build left
  `git status` dirty, and tests naming a model went red on upstream's schedule
  rather than ours. `packages/ai/test/build-is-reproducible.test.ts` fails if a
  generator is wired back into compilation.

### 5. Tests (`packages/ai/test/`)

- Always add the provider to `stream.test.ts` with at least one representative model, even if it reuses an existing API implementation such as `openai-completions`.
- Add the provider to the broader provider matrix where applicable: `tokens.test.ts`, `abort.test.ts`, `empty.test.ts`, `context-overflow.test.ts`, `image-limits.test.ts`, `unicode-surrogate.test.ts`, `tool-call-without-result.test.ts`, `image-tool-result.test.ts`, `total-tokens.test.ts`, `cross-provider-handoff.test.ts`.
- For `cross-provider-handoff.test.ts`, add at least one provider/model pair. If the provider exposes multiple model families (for example GPT and Claude), add at least one pair per family.
- For non-standard auth, create utility (e.g., `bedrock-utils.ts`) with credential detection.

### 6. Coding Agent (`packages/coding-agent/`)

- `src/core/model-resolver.ts`: Add default model ID to `defaultModelPerProvider`
- `src/core/provider-display-names.ts`: Add API-key login display name so `/login` and related UI show the provider for built-in API-key auth.
- `src/cli/args.ts`: Add env var documentation
- `README.md`: Add provider setup instructions
- `docs/providers.md`: Add setup instructions, env var, and `auth.json` key

### 7. Documentation

- `packages/ai/README.md`: Add to providers table, document options/auth, add env vars
- `packages/ai/.changes/<slug>.md`: Add a changelog fragment (see Changelog above)

## Releasing

**Lockstep versioning**: All packages always share the same version number. Every release updates all packages together.

**Version semantics** (no major releases):

- `patch`: Bug fixes and new features
- `minor`: API breaking changes

### Steps

1. **Check fragments**: Ensure all changes since last release have fragment files in `packages/<pkg>/.changes/`

2. **Run release script**:
   ```bash
   npm run release:patch    # Fixes and additions
   npm run release:minor    # API breaking changes
   ```

The script handles: version bump, folding `.changes/` fragments into the release section, commit, tag, and publish.

### Publishing without GitHub Actions

Merging a version bump to `main` normally publishes through `.github/workflows/build-binaries.yml`. When Actions cannot run (the account's spending limit blocks every job), publish the merged release from a Mac with `scripts/publish-release-local.mjs`. It runs the workflow's production path step for step (npm ci, build, `npm run check:release`, the stable and beta packs, every R2 object with the workflow's Content-Type and Cache-Control, the GitHub release, the beta tag and release), uploading with your `wrangler login` and `gh` login instead of repository secrets.

Prerequisites: Node 22 first on `PATH`, `uv`, `wrangler login` (account `84e47b16ab0c4d834474dfcadf74e6a3`), and `gh` logged in with push access. From a checkout of `origin/main` with no changes to tracked files (old build output in `dist/` does not matter):

```bash
git fetch origin && git checkout --detach origin/main && git status --short --untracked-files=no   # must print nothing
export PATH="$HOME/.nvm/versions/node/v22.23.1/bin:$PATH"

node scripts/publish-release-local.mjs             # dry run: builds, checks, packs, prints the plan, uploads nothing
node scripts/publish-release-local.mjs --publish   # the same, then uploads and creates the GitHub release
```

- It builds, checks and packs in a fresh temporary `git worktree` of `HEAD` (removed at the end, also on failure), never in your checkout: `npm run build` only adds to `dist/`, so building in a long-lived checkout packs whatever older builds left there. That is how 0.6.104 shipped about 200 leftover files, including an old copy of the Claude provider example and the deleted Claude sign-in module.
- Before anything is uploaded, every file of every tarball is checked against `HEAD` (`scripts/lib/package-guard.mjs`): compiled `dist/` files need their `src/` file, copied files must equal theirs, `dist/bundle/` may only hold chunks reachable from its entry, and no file may contain the strings `test/no-impersonation.test.ts` forbids. Any failure lists the files and stops the run. To check tarballs by hand, e.g. a published release: `node scripts/check-release-packages.mjs --ref v0.6.104 <dir-or-tgz>...`.
- It refuses unless tracked files are unchanged, `HEAD` is `origin/main`, the root `package.json` version is newer than the live `https://relayevals.com/harness/stable`, the version's tag (if any) points at `HEAD`, and `wrangler` and `gh` work.
- Both modes compare the planned objects with the release the workflow last published (object names modulo version, `latest.json` and `beta.json` shape, served content types, installer rendering, GitHub release assets); `--publish` stops on any difference.
- Upload order: the release's tarballs and `SHA256SUMS` (each fetched back from relayevals.com and its sha256 checked), then `latest.json`, `beta.json`, `beta`, `install.sh`, `install-beta.sh`, and `stable` last.
- Signing (D-78, [docs/signing-releases.md](docs/signing-releases.md)): once release keys are pinned in `scripts/release-trust.json`, pass `--sign-key <key>` for each key at this Mac. Each signs both releases' `SHA256SUMS` (one touch each), `SHA256SUMS.sig` goes up beside it with the immutable files, and `--publish` refuses to publish an unsigned release, waiting at the terminal for a co-founder's signature when one is still missing. With no key pinned it signs nothing and refuses `--sign-key`.
- Releasing in two steps (D-79), off unless `RELAY_RELEASE_SOAK_DAYS` is set (or `RELEASE_SOAK_DAYS_DEFAULT` in `scripts/lib/local-release.mjs`, which is 0). With it set to 7:
  1. `node scripts/publish-release-local.mjs --beta --publish` puts `HEAD` on the beta channel only (its tarballs, `beta.json`, `beta`, `install-beta.sh` and the GitHub beta release; `stable`, `latest.json` and `install.sh` stay as they are) and records the commit as a GitHub deployment to the `beta` environment. GitHub's timestamp starts the clock. A beta is published once: a second `--beta` of the same run is refused.
  2. Seven days later, `node scripts/publish-release-local.mjs --publish` from that same commit releases it to stable. It is refused until that commit's first beta deployment is 7 days old, and says on which day it can go. Main may have moved on in the meantime: the publish builds the soaked commit (check it out with `git checkout --detach <commit>`), which must be in `origin/main`'s history. Nothing else that is not `origin/main` is accepted.
  3. `--skip-soak "<reason>"` releases now anyway (a hotfix), and the release notes start with "Released to stable without its 7-day beta: <reason>". A soaked release's notes end with the day it went to beta.
- Before step 2, run the gate on the beta against the current stable, in relay-bench: `node runner/gate.mjs --run --test gate-<version> --champion <stable version> --candidate <beta version> ...` (relay-bench `runner/gate.mjs` and GATE.md; it spends money, so it always has `--stage-cap-usd` and `--e2b-cap-usd`, and `--dry-run` lists the runs first). Then read it with `node runner/gate.mjs --test gate-<version> --champion <stable> --candidate <beta>`: release on PASS (exit 0), not on BLOCK (10), and look closer on UNRESOLVED (20).
- Relay's highest limits (D-80) are in `scripts/release-ceilings.json`: spend and minutes per attempt, sub-agent depth, and `egress`, reserved for phase 3. `node scripts/sync-release-trust.mjs` compiles them into the package, where they are the top layer of the ceilings (a team's, the organization's or a repository's can only lower them), and the packer copies them into `latest.json` and `beta.json` as `ceilings`. As shipped they change nothing: no spend or depth ceiling, and 720 minutes, the 12 hours a queue attempt always had.
- The switch-off list (D-80, [docs/signing-releases.md](docs/signing-releases.md)): `node scripts/publish-release-local.mjs [--publish] --withdraw <version> --reason "<plain words>" [--update-to <version>] --sign-key <key>`, or `--restore <version>`, changes `withdrawn.json` beside the release files and nothing else: nothing is built. It is signed for `withdrawn@relayevals.com` by the release keys, and the live list must verify before it is changed. Relay reads it hourly, with the model catalogue, once `RELAY_WITHDRAWN_CHECK` (default `checkWithdrawnByDefault` in `scripts/release-trust.json`, false) is on.
- `--allow-unmerged-for-dry-run` rehearses a `HEAD` that is not `origin/main` yet (a release branch before merge; pass `--beta-run` too). It is refused together with `--publish`.
- The beta version uses the run number and attempt of the workflow run GitHub created for `HEAD` (it exists even when its jobs never started). If there is none, pass `--beta-run <number>.<attempt>`.
- Builds and tests run with a throwaway `HOME`, a short `TMPDIR`, `CI=true` and no credentials in the environment, as on a CI runner.

## **CRITICAL** Git Rules for Parallel Agents **CRITICAL**

Multiple agents may work on different files in the same worktree simultaneously. You MUST follow these rules:

### Committing

- **ONLY commit files YOU changed in THIS session**
- ALWAYS include `fixes #<number>` or `closes #<number>` in the commit message when there is a related issue or PR
- NEVER use `git add -A` or `git add .` - these sweep up changes from other agents
- ALWAYS use `git add <specific-file-paths>` listing only files you modified
- Before committing, run `git status` and verify you are only staging YOUR files
- Track which files you created/modified/deleted during the session
- It is always fine to include `packages/ai/src/models.generated.ts` in a commit alongside the actual files you want to commit

### Forbidden Git Operations

These commands can destroy other agents' work:

- `git reset --hard` - destroys uncommitted changes
- `git checkout .` - destroys uncommitted changes
- `git clean -fd` - deletes untracked files
- `git stash` - stashes ALL changes including other agents' work
- `git add -A` / `git add .` - stages other agents' uncommitted work
- `git commit --no-verify` - bypasses required checks and is never allowed

### Safe Workflow

```bash
# 1. Check status first
git status

# 2. Add ONLY your specific files
git add packages/ai/src/providers/transform-messages.ts
git add packages/ai/.changes/eng-1234-fix-resize.md

# 3. Commit
git commit -m "fix(ai): description"

# 4. Push (pull --rebase if needed, but NEVER reset/checkout)
git pull --rebase && git push
```

### If Rebase Conflicts Occur

- Resolve conflicts in YOUR files only
- If conflict is in a file you didn't modify, abort and ask the user
- NEVER force push

### User override

If the user instructions conflict with rules set out here, ask for confirmation that they want to override the rules. Only then execute their instructions.
