# Upstream defects, prime-agent 0.8.1

Every claim here was reproduced with a probe extension of ten to twenty lines,
and where noted with prime-agent's own shipped examples. None of it depends on
Relay code.

## 1. Extension-supplied Components never paint

`setWidget`'s component-factory overload, `setFooter`, and
`registerMessageRenderer` all hand a `Component` across the extension boundary.
None of them renders. The `string[]` overload of `setWidget` renders fine, which
is the only reason this package has a visible UI at all.

| API | Shape | Daemon mode | In-process (`--no-session`) |
|---|---|---|---|
| `setWidget(key, string[])` | lines | renders | renders |
| `setWidget(key, factory)` | `Component` | dropped | **does not paint** |
| `setFooter(factory)` | `Component` | no-op stub | **does not paint** |
| `registerMessageRenderer` | `Component` | — | **default rendering used instead** |

Reproduced with upstream examples, not just ours:

- `examples/extensions/widget-placement.ts` registers two widgets on
  `session_start`. Neither appears.
- `examples/extensions/custom-footer.ts` reports "Custom footer enabled" via
  its own `notify`, and the footer row stays blank. In BOTH modes.

For the footer, `setExtensionFooter` (interactive-mode.ts:3648) does the right
thing on inspection — disposes the old component, swaps children on
`footerSlot`, calls `requestRender` — and the factory is invoked without
throwing. The component ends up in the tree and still does not paint. The cause
is somewhere in the footer slot's rendering, which is why this is reported
rather than patched.

## 2. In daemon mode, several documented UI methods are silent no-ops

`modes/daemon/daemon-extension-binding.ts:208-224`:

```ts
setWidget: (key, content, widgetOptions) => {
    if (content === undefined || Array.isArray(content)) {  // a factory is dropped
        emitUiRequest("setWidget", { widgetLines: content, ... });
    }
},
setFooter: () => {},
setHeader: () => {},
async custom<T>() { return undefined as T; },
addAutocompleteProvider: () => {},
onTerminalInput: () => () => {},
getEditorText: () => "",
```

This is understandable — the extension host is a separate process and a
function cannot be marshalled as JSON — but `ExtensionUIContext` advertises all
of these unconditionally, and daemon mode is the default. An extension author
gets a type-checked call that does nothing, with no warning and no error.

The honest fix is not necessarily to implement them. Making the no-op visible
would be enough: a one-time warning, or a capability flag on the context so an
extension can choose a different strategy deliberately instead of discovering
it in a terminal.

## 3. UI registered during `session_start` is discarded

`session_start` fires, and UI registered on that tick is thrown away. Probed:

| Registered at | Survives? |
|---|---|
| inside the handler | no |
| `setTimeout(…, 0)` | no |
| `setTimeout(…, 250)` | yes |
| `setTimeout(…, 1500)` | yes |

`widget-placement.ts` registers inside the handler, which is why the shipped
example does not work. Any extension following it hits this immediately.

## 4. `ctx.ui.theme` throws during `session_start`

> Error: Theme not initialized. Call initTheme() first.

`ctx.ui.theme` is a Proxy that throws until the core initialises it. An
extension painting at `session_start` — as `examples/extensions/status-line.ts`
does — crashes its own handler. Worse, the throw takes down whatever else the
handler had not reached yet.

## What this cost, concretely

Three of the four are hit by prime-agent's own examples. Together they mean the
documented way to build an extension UI does not work, and the working path —
render to `string[]` yourself and pass that — is the one the docs do not show.
