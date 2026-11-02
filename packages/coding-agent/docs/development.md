# Development

See the repository [AGENTS.md](../../../AGENTS.md) for the current contribution rules and required validation.

## Setup

Relay requires Node.js 22.8.0 or newer.

Relay is developed in a private repository. These steps assume you already have a checkout; ask a maintainer for access if you do not. To install Relay rather than build it, use the installer instead: `curl -fsSL https://relayevals.com/install.sh | bash`.

```bash
# From the root of your Relay checkout
npm ci
```

Run from source:

```bash
/path/to/relay/relay.sh
```

The script can be called from any directory and preserves the caller's working directory. Use that behavior to run a source checkout against a separate test project.

## Product and Source Names

Relay is the product, public CLI, release artifact, and repository name, and the workspace packages are `@relay/*`. Two inherited spellings survive on purpose: the `piConfig` key in each `package.json`, which declares the command name, config directory and environment prefix, and the `PI_CODING_AGENT` environment variable, which extensions written before the rename still test for. Both are source and compatibility details.

Public releases are currently versioned tarball artifacts installed by the stable and beta installer scripts. `scripts/pack-relay-release.mjs` rewrites the coding-agent package name, executable, config metadata, and internal dependency URLs for that distribution. Do not document the inherited npm workspace package as the public Relay install path.

## Local Configuration

User configuration lives under `~/.relay/agent/`. Project-local settings, prompts, themes, extensions, skills, and system-prompt files live under `.relay/agent/` in the project root. Override the user config directory with `RELAY_CODING_AGENT_DIR` and the session directory with `RELAY_SESSION_DIR`.

Use an isolated config directory when manually exercising daemon behavior so development sessions do not collide with normal sessions:

```bash
RELAY_CODING_AGENT_DIR=/tmp/relay-dev /path/to/relay/relay.sh
```

## Daemon Protocol Changes

Classify every daemon command, event, or response-shape change as backward-compatible, capability-gated, or incompatible. Optional behavior must be negotiated and degrade locally. Follow the protocol-version, schema-revision, compatibility-map, and cross-version test requirements in the root `AGENTS.md` before changing the wire contract.

## Package Asset Resolution

Relay runs from source, Node.js package output, and standalone release artifacts. Always use `src/config.ts` helpers for package assets:

```typescript
import { getPackageDir, getThemeDir } from "./config.js";
```

Do not resolve packaged assets directly from `__dirname`.

## Starting Relay as a Child Process

When Relay starts itself as a child (the queue's run, the background service and its workers, the remote agent, workflow fires, the panel's jobs, `/update` and its relaunch), build the command with `createCliSubprocessLaunchSpec` from `src/cli/subprocess-launch.ts`, never `spawn(process.execPath, [entrypoint, …])` by hand. In the native build `process.argv[1]` is the bundle's virtual path (`/$bunfs/root/relay`), and a child given it reads it as its first argument (0.6.126: the task card's run refused `--attached-to`). Tests run from source cannot see this, so `npm run check:binary-launch` compiles a probe with bun and checks each launcher's child arguments; the release runs it after building the native binaries.

## Debugging

The hidden `/debug` command writes `~/.relay/agent/relay-debug.log` with rendered TUI lines, their visible widths, and the current agent messages. Daemon, worker, client, and provider diagnostic logs live under `~/.relay/agent/logs/`.

Useful service commands:

```bash
relay service status
relay doctor
relay doctor --fix
relay shutdown
```

## Validation

After code changes, run the repository check from the root:

```bash
npm run check
```

This performs formatting, linting, type checking, installer rendering checks, and the browser smoke check. It does not run the test suite.

Run focused tests from the package root. For example:

```bash
cd packages/coding-agent
npx tsx ../../node_modules/vitest/dist/cli.js --run test/specific.test.ts
```

If you create or modify a test file, run that file and iterate until it passes. Coding-agent suite regressions belong under `test/suite/regressions/` and use the suite harness and faux provider rather than live provider credentials.
