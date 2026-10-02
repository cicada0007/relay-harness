"""Relay's Python helpers accept the calls models naturally write, or say what the right call is."""

from __future__ import annotations

import asyncio
import importlib
import importlib.util
import pickle
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from rlm import RLMSubagent

SKILLS = Path(__file__).parents[2] / "packages/coding-agent/skills"


def _load(skill_dir: str, import_name: str) -> types.ModuleType:
    src = str(SKILLS / skill_dir / "src")
    if src not in sys.path:
        sys.path.insert(0, src)
    return importlib.import_module(import_name)


def _wrap_like_kernel(module: types.ModuleType) -> types.ModuleType:
    """Mirror the kernel bootstrap, which copies a skill module's namespace into a callable module."""

    class CallableSkillModule(types.ModuleType):
        async def __call__(self, *args, **kwargs):
            return await self.run(*args, **kwargs)

    wrapped = CallableSkillModule(module.__name__)
    wrapped.__dict__.update(module.__dict__)
    return wrapped


class WebsearchHintsTest(unittest.TestCase):
    # websearch imports httpx at load; the kernel venv has it, this test venv (project + dev group) does not. These
    # tests never make a request, so an empty stand-in is enough, and it is removed again afterwards.
    _httpx_stub: types.ModuleType | None = None

    @classmethod
    def setUpClass(cls) -> None:
        if importlib.util.find_spec("httpx") is None:
            cls._httpx_stub = types.ModuleType("httpx")
            sys.modules["httpx"] = cls._httpx_stub

    @classmethod
    def tearDownClass(cls) -> None:
        if cls._httpx_stub is not None and sys.modules.get("httpx") is cls._httpx_stub:
            del sys.modules["httpx"]

    def test_search_is_run(self) -> None:
        websearch = _load("websearch", "websearch")
        self.assertIs(websearch.search, websearch.run)
        from websearch import search

        self.assertIs(search, websearch.run)
        self.assertIs(_wrap_like_kernel(websearch).search, websearch.run)

    def test_unknown_attribute_names_the_real_call(self) -> None:
        websearch = _wrap_like_kernel(_load("websearch", "websearch"))
        with self.assertRaisesRegex(AttributeError, r"has no attribute 'query'; call `await websearch\(\"your query\"\)`"):
            websearch.query("x")
        with self.assertRaises(AttributeError) as raised:
            websearch._private
        self.assertNotIn("call", str(raised.exception))


class EditHintsTest(unittest.TestCase):
    def test_from_edit_import_edit_runs_the_edit(self) -> None:
        edit_module = _load("edit", "edit")
        from edit import edit

        self.assertIs(edit, edit_module.run)
        self.assertIs(_wrap_like_kernel(edit_module).edit, edit_module.run)
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "a.txt"
            target.write_text("hello world\n", encoding="utf-8")
            asyncio.run(edit_module.edit(path=str(target), old_str="world", new_str="relay"))
            self.assertEqual(target.read_text(encoding="utf-8"), "hello relay\n")

    def test_unknown_attribute_names_the_real_call(self) -> None:
        edit_module = _load("edit", "edit")
        with self.assertRaisesRegex(AttributeError, r"call `await edit\(path=\.\.\., old_str=\.\.\., new_str=\.\.\.\)`"):
            edit_module.replace


class GoalHintsTest(unittest.TestCase):
    def test_create_accepts_prompt_for_objective(self) -> None:
        goal = _load("goal", "goal")
        host = AsyncMock(return_value={"goal": None})
        with patch.object(goal, "host_request", host):
            asyncio.run(goal.create(prompt="ship it", token_budget=10))
            asyncio.run(goal.create("ship it"))
        self.assertEqual(host.await_args_list[0].args, ("goal.create", {"objective": "ship it", "token_budget": 10}))
        self.assertEqual(host.await_args_list[1].args, ("goal.create", {"objective": "ship it"}))

    def test_create_rejects_missing_or_double_objective(self) -> None:
        goal = _load("goal", "goal")
        with self.assertRaisesRegex(TypeError, "objective or prompt, not both"):
            asyncio.run(goal.create("a", prompt="b"))
        with self.assertRaisesRegex(TypeError, "missing required argument"):
            asyncio.run(goal.create())

    def test_unknown_attribute_lists_the_helpers(self) -> None:
        goal = _load("goal", "goal")
        with self.assertRaisesRegex(AttributeError, r"`await goal\.get\(\)`.*`await goal\.complete\(\)`"):
            goal.update


class HeartbeatHintsTest(unittest.TestCase):
    def test_create_accepts_prompt_for_instruction(self) -> None:
        heartbeat = _load("rlm-heartbeat", "rlm_heartbeat")
        host = AsyncMock(return_value={})
        with patch.object(heartbeat, "host_request", host):
            asyncio.run(heartbeat.create(prompt="check tests", interval="5m"))
        self.assertEqual(
            host.await_args.args,
            ("rlm_heartbeat.create", {"instruction": "check tests", "interval": "5m"}),
        )
        with self.assertRaisesRegex(TypeError, "instruction or prompt, not both"):
            asyncio.run(heartbeat.create("a", prompt="b"))
        with self.assertRaisesRegex(TypeError, "missing required argument"):
            asyncio.run(heartbeat.create())


class RunNoteTest(unittest.TestCase):
    def test_compact_and_refine_accept_note_for_instructions(self) -> None:
        for skill_dir, import_name in (("compact", "compact"), ("refine", "refine")):
            module = _load(skill_dir, import_name)
            host = AsyncMock(return_value={"scheduled": True})
            with patch.object(module, "host_request", host):
                asyncio.run(module.run(note="keep the API notes"))
            self.assertEqual(host.await_args.args[1], {"instructions": "keep the API notes"})
            with self.assertRaisesRegex(TypeError, "instructions or note, not both"):
                asyncio.run(module.run("a", note="b"))


class AgentObserveRoleTest(unittest.TestCase):
    def _reply(self) -> dict:
        return {
            "agent": {"activeSessionId": "child"},
            "messages": [
                {"index": 1, "role": "user", "text": "u1"},
                {"index": 2, "role": "assistant", "text": "a1"},
                {"index": 3, "role": "toolResult", "text": "t1"},
                {"index": 4, "role": "user", "text": "u2"},
                {"index": 5, "role": "assistant", "text": "a2"},
                {"index": 6, "role": "assistant", "text": "a3"},
            ],
            "limit": 50,
            "maxChars": 800,
            "truncated": False,
        }

    def test_role_filters_to_the_newest_matches(self) -> None:
        observe = _load("agent-observe", "agent_observe")
        host = AsyncMock(return_value=self._reply())
        with patch.object(observe, "host_request", host):
            result = asyncio.run(observe.recent_messages("child", limit=2, role="assistant"))
        self.assertEqual(host.await_args.args[1], {"target": "child", "limit": 50, "max_chars": 800})
        self.assertEqual([m["text"] for m in result["messages"]], ["a2", "a3"])
        self.assertEqual(result["limit"], 2)

    def test_role_list_and_tool_alias(self) -> None:
        observe = _load("agent-observe", "agent_observe")
        with patch.object(observe, "host_request", AsyncMock(return_value=self._reply())):
            result = asyncio.run(observe.recent_messages("child", role=["user", "tool"]))
        self.assertEqual([m["text"] for m in result["messages"]], ["u1", "t1", "u2"])

    def test_without_role_the_request_is_unchanged(self) -> None:
        observe = _load("agent-observe", "agent_observe")
        host = AsyncMock(return_value=self._reply())
        with patch.object(observe, "host_request", host):
            result = asyncio.run(observe.recent_messages("child", limit=3))
        self.assertEqual(host.await_args.args[1], {"target": "child", "limit": 3, "max_chars": 800})
        self.assertEqual(len(result["messages"]), 6)

    def test_out_of_range_limit_still_reaches_the_host(self) -> None:
        observe = _load("agent-observe", "agent_observe")
        host = AsyncMock(return_value=self._reply())
        with patch.object(observe, "host_request", host):
            asyncio.run(observe.recent_messages("child", limit=99, role="user"))
        self.assertEqual(host.await_args.args[1]["limit"], 99)

    def test_rejects_a_non_string_role(self) -> None:
        observe = _load("agent-observe", "agent_observe")
        with self.assertRaisesRegex(TypeError, "role must be a str"):
            asyncio.run(observe.recent_messages("child", role=3))


class RlmSubagentNameTest(unittest.TestCase):
    def _subagent(self) -> RLMSubagent:
        return RLMSubagent(
            rlm_child_id="sub-1",
            active_session_id="active-1",
            session_id="session-1",
            session_name="worker",
            session_dir=Path("/tmp/worker"),
            status="running",
        )

    def test_name_is_the_session_name(self) -> None:
        subagent = self._subagent()
        self.assertEqual(subagent.name, "worker")
        self.assertEqual(pickle.loads(pickle.dumps(subagent)), subagent)

    def test_unknown_attribute_lists_the_fields(self) -> None:
        with self.assertRaisesRegex(AttributeError, r"has no attribute 'id'; its fields are rlm_child_id, .*session_name"):
            self._subagent().id


if __name__ == "__main__":
    unittest.main()
