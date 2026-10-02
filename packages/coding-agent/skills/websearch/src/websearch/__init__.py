"""Web search skill."""

from typing import Any

from .websearch import run

# Models often write `websearch.search(query)`; it is the same call.
search = run

__all__ = ["run", "search"]


def __getattr__(name: str) -> Any:
    message = f"module {__name__!r} has no attribute {name!r}"
    if not name.startswith("_"):
        message += '; call `await websearch("your query")` (or `await websearch.run("your query")`)'
    raise AttributeError(message)
