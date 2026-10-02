"""Relay's environment store, applied to this kernel's environment.

The variables a person keeps for their own product (DATABASE_URL, STRIPE_SECRET_KEY...) live in
``<agentDir>/environment.json``, for every repository or for one. The host starts this kernel with
``RELAY_ENVIRONMENT_FILE`` (the store) and ``RELAY_ENVIRONMENT_REPO`` (the session's GitHub ``owner/name``,
when it has one), and this module puts the store into ``os.environ``: the repository's value over the global
one, either over what the kernel inherited.

It is read again (one ``stat``, and a parse only when the file changed) before each cell, before each bash
command and before an MCP server is started or asked, so a variable saved from relayevals.com or with
``relay env set`` reaches a running session's next command without a restart. A variable removed from the
store goes back to what the kernel inherited, or away.

Names Relay or the shell depend on are never replaced, whatever the file says. Values are never printed.
"""

from __future__ import annotations

import json
import os
import re
import threading

_NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_MCP_TOKEN = re.compile(r"^RELAY_MCP_[A-Z0-9_]+_TOKEN$")
_RESERVED = frozenset({"PATH", "HOME", "SHELL", "USER", "LOGNAME", "PWD", "OLDPWD", "TMPDIR", "SHLVL", "IFS"})
# Names that change how a program starts (preloads, startup files, interpreter options), never applied whatever the
# file says: a value saved from relayevals.com would otherwise run inside every command this kernel starts.
_STARTUP = frozenset(
    {"NODE_OPTIONS", "BASH_ENV", "ENV", "ZDOTDIR", "PROMPT_COMMAND", "PYTHONSTARTUP", "PYTHONHOME", "PERL5OPT", "RUBYOPT"}
)
_STARTUP_PREFIXES = ("DYLD_", "LD_")
_MAX_VALUE = 32 * 1024

_lock = threading.Lock()
# Each name the store set, with the value the process had before it (None: it had none).
_applied: dict[str, str | None] = {}
_stamp: tuple[int, int, int] | None = None
_read_once = False


def _allowed(name: object) -> bool:
    if not isinstance(name, str) or len(name) > 64 or not _NAME.match(name) or name in _RESERVED:
        return False
    if name in _STARTUP or name.startswith(_STARTUP_PREFIXES):
        return False
    if (name.startswith("RELAY_") or name.startswith("PI_")) and not _MCP_TOKEN.match(name):
        return False
    return True


def _values(section: object) -> dict[str, str]:
    if not isinstance(section, dict):
        return {}
    return {
        name: value
        for name, value in section.items()
        if _allowed(name) and isinstance(value, str) and value and "\0" not in value and len(value) <= _MAX_VALUE
    }


def _wanted(path: str, repo: str | None) -> dict[str, str] | None:
    """The variables for this kernel, or None when the file cannot be read (what is applied stays)."""
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    wanted = _values(data.get("global"))
    repos = data.get("repos")
    if repo and isinstance(repos, dict):
        scoped = repos.get(repo)
        if scoped is None:
            lowered = repo.lower()
            scoped = next((value for key, value in repos.items() if isinstance(key, str) and key.lower() == lowered), None)
        wanted.update(_values(scoped))
    return wanted


def refresh() -> None:
    """Brings ``os.environ`` in line with the store. Never raises."""
    global _stamp, _read_once
    path = os.environ.get("RELAY_ENVIRONMENT_FILE")
    if not path:
        return
    repo = os.environ.get("RELAY_ENVIRONMENT_REPO") or None
    try:
        with _lock:
            try:
                info = os.stat(path)
                stamp: tuple[int, int, int] | None = (info.st_mtime_ns, info.st_size, info.st_ino)
            except FileNotFoundError:
                stamp = None
            except OSError:
                return
            if _read_once and stamp == _stamp:
                return
            wanted = {} if stamp is None else _wanted(path, repo)
            if wanted is None:
                return
            for name in list(_applied):
                if name not in wanted:
                    before = _applied.pop(name)
                    if before is None:
                        os.environ.pop(name, None)
                    else:
                        os.environ[name] = before
            for name, value in wanted.items():
                if name not in _applied:
                    _applied[name] = os.environ.get(name)
                os.environ[name] = value
            _stamp = stamp
            _read_once = True
    except Exception:  # noqa: BLE001 - the store is never worth failing a cell
        return


def applied_names() -> list[str]:
    """The names the store set in this kernel, for tests and diagnostics. Never the values."""
    with _lock:
        return sorted(_applied)
