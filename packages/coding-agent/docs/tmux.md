# tmux Setup

Relay works inside tmux, but tmux strips modifier information from certain keys by default. Without configuration, `Shift+Enter` and `Ctrl+Enter` are usually indistinguishable from plain `Enter`.

## What Relay Checks

Inside tmux, Relay checks three options once and, if any is off, prints the lines to add, once ever:

```tmux
set -g allow-passthrough on
set -g extended-keys on
set -g focus-events on
```

`allow-passthrough` lets notifications and OSC 52 copies reach your terminal (Relay wraps them in tmux's passthrough), `extended-keys` lets modified keys such as `Shift+Enter` through, and `focus-events` lets Relay know when you look away. `/copy` inside tmux also fills tmux's own buffer when no system clipboard tool answers.

## Recommended Configuration

Add to `~/.tmux.conf`:

```tmux
set -g extended-keys on
set -g extended-keys-format csi-u
```

Then restart tmux fully:

```bash
tmux kill-server
tmux
```

Relay requests extended key reporting automatically when Kitty keyboard protocol is not available. With `extended-keys-format csi-u`, tmux forwards modified keys in CSI-u format, which is the most reliable configuration.

## Notifications and focus

Relay rings the bell when a task needs your answer, is proven, stops or reaches a plan limit, and sends a desktop notification (OSC 9 or OSC 777) while the terminal is unfocused. Inside tmux the notification is wrapped for passthrough, and the "While you were away" line needs focus reports. Add:

```tmux
set -g allow-passthrough on
set -g focus-events on
```

Without `focus-events`, Relay counts three idle minutes as away instead. `RELAY_NOTIFY=osc9|osc777|bell|off` overrides the choice of notification.

## Why `csi-u` Is Recommended

With only:

```tmux
set -g extended-keys on
```

tmux defaults to `extended-keys-format xterm`. When an application requests extended key reporting, modified keys are forwarded in xterm `modifyOtherKeys` format such as:

- `Ctrl+C` → `\x1b[27;5;99~`
- `Ctrl+D` → `\x1b[27;5;100~`
- `Ctrl+Enter` → `\x1b[27;5;13~`

With `extended-keys-format csi-u`, the same keys are forwarded as:

- `Ctrl+C` → `\x1b[99;5u`
- `Ctrl+D` → `\x1b[100;5u`
- `Ctrl+Enter` → `\x1b[13;5u`

Relay supports both formats, but `csi-u` is the recommended tmux setup.

## What This Fixes

Without tmux extended keys, modified Enter keys collapse to legacy sequences:

| Key | Without extkeys | With `csi-u` |
|-----|-----------------|--------------|
| Enter | `\r` | `\r` |
| Shift+Enter | `\r` | `\x1b[13;2u` |
| Ctrl+Enter | `\r` | `\x1b[13;5u` |
| Alt/Option+Enter | `\x1b\r` | `\x1b[13;3u` |

This affects the default keybindings (`Enter` to submit, `Shift+Enter` for newline) and any custom keybindings using modified Enter.

## Requirements

- tmux 3.2 or later (run `tmux -V` to check)
- A terminal emulator that supports extended keys (Ghostty, Kitty, iTerm2, WezTerm, Windows Terminal)
