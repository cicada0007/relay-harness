# @earendil-works/pi-relay

The Relay harness: the terminal surface between you and your agents.

Loaded as a Prime Agent extension. Nothing here patches interactive mode; every
surface is registered through the extension API.

```bash
./prime-agent.sh -e packages/relay
```

## What is in it

| Path | What it is |
|---|---|
| `src/index.ts` | Extension entry. Registers the footer. |
| `src/ui/theme/relay.json` | The `relay` theme. Contributed by the `pi` manifest in package.json, not by code. |
| `src/ui/footer.ts` | Status line: model, context percent, tokens, cost, branch, cwd. |
| `src/ui/primitives/` | `card` (framed box), `hex` (status bullet), `eyebrow` (section label). |

## Notes that are easy to get wrong

**The theme is contributed, not registered.** `ctx.ui.theme` is a readonly
property; there is no theme-registration call on the extension API. The loader
reads `pi.themes` from package.json (`core/extensions/loader.ts`), so the JSON
file is picked up without any code. Select it with `/theme relay`.

**The footer's data comes from two places, not one.** `ReadonlyFooterDataProvider`
exposes only `getGitBranch`, `getExtensionStatuses`, `getAvailableProviderCount`
and `onBranchChange`. Model, tokens, cost, context percent and cwd come from
`ctx` — `ctx.model`, `ctx.sessionManager`, `ctx.getContextUsage()`, `ctx.cwd`.

**Replacing the footer inherits a duty.** Other extensions' `ctx.ui.setStatus()`
text surfaces through the footer. This footer renders
`getExtensionStatuses()` on a second line; deleting that would silently break
every other extension's status output.

**The package is `private`.** The root `publish` script is `npm publish -ws`,
which would otherwise try to publish this package into a scope we do not own.

## Tests

Run from this directory, per AGENTS.md:

```bash
npx tsx ../../node_modules/vitest/dist/cli.js --run test/primitives.test.ts
```
