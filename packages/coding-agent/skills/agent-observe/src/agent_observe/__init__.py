"""Read-only Relay session observation skill.

All session lookup and data access live in the TypeScript daemon. These
functions only call the host bridge exposed inside the Relay Python
kernel.
"""

from __future__ import annotations

from typing import Any

from rlm import host_request


async def list_agents() -> dict[str, Any]:
    """List active daemon sessions visible to this agent."""
    return await host_request("agent_observe.list")


async def get_agent(target: str) -> dict[str, Any]:
    """Read one active session summary by active id, session id/name, or suffix."""
    if not isinstance(target, str):
        raise TypeError(f"target must be str, got {type(target).__name__}")
    return await host_request("agent_observe.get", {"target": target})


_MAX_RECENT_LIMIT = 50
_ROLE_ALIASES = {"tool": "toolResult", "tool_result": "toolResult"}


def _normalize_roles(role: str | list[str] | tuple[str, ...] | None) -> set[str] | None:
    if role is None:
        return None
    roles = [role] if isinstance(role, str) else role
    if not isinstance(roles, (list, tuple)) or not roles or not all(isinstance(item, str) for item in roles):
        raise TypeError('role must be a str like "user" or "assistant", or a list of them')
    return {_ROLE_ALIASES.get(item, item) for item in roles}


async def recent_messages(
    target: str,
    limit: int = 8,
    max_chars: int = 800,
    *,
    role: str | list[str] | tuple[str, ...] | None = None,
) -> dict[str, Any]:
    """Read bounded recent message previews from an active session.

    Args:
        target: Active session id, session id/name, or unambiguous suffix.
        limit: Number of recent messages to return. Host validates 1-50.
        max_chars: Per-message preview size. Host validates 80-2000.
        role: Keep only messages with this role ("user", "assistant",
            "toolResult", ...) or any of a list of roles. The newest `limit`
            matches among the last 50 messages are returned.
    """
    if not isinstance(target, str):
        raise TypeError(f"target must be str, got {type(target).__name__}")
    if not isinstance(limit, int):
        raise TypeError(f"limit must be int, got {type(limit).__name__}")
    if not isinstance(max_chars, int):
        raise TypeError(f"max_chars must be int, got {type(max_chars).__name__}")
    roles = _normalize_roles(role)
    result = await host_request(
        "agent_observe.recent",
        {
            "target": target,
            # Filtering happens here, so read the widest window the host allows; out-of-range
            # limits still go through unchanged so the host reports them.
            "limit": _MAX_RECENT_LIMIT if roles is not None and 1 <= limit <= _MAX_RECENT_LIMIT else limit,
            "max_chars": max_chars,
        },
    )
    if roles is None:
        return result
    messages = result.get("messages") if isinstance(result, dict) else None
    if not isinstance(messages, list):
        return result
    matching = [item for item in messages if isinstance(item, dict) and item.get("role") in roles]
    return {**result, "messages": matching[-limit:], "limit": limit}


def __getattr__(name: str) -> Any:
    message = f"module {__name__!r} has no attribute {name!r}"
    if not name.startswith("_"):
        message += (
            "; the agent_observe helpers are `await agent_observe.list_agents()`, "
            "`await agent_observe.get_agent(target)`, and "
            '`await agent_observe.recent_messages(target, limit=8, role="assistant")`'
        )
    raise AttributeError(message)
