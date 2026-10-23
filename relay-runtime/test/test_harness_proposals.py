"""The kernel under Relay's learning gate (D-90): it proposes, it never writes the machine's store."""

from __future__ import annotations

import importlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from rlm.harness import HarnessState, get_harness_state, lesson_hash

# `rlm.harness` the attribute is the live store; the module is what holds the cache.
harness_module = importlib.import_module("rlm.harness")


class KernelProposesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.global_dir = root / "agent" / "harness"
        self.local_dir = root / "session" / "harness"
        self.global_dir.mkdir(parents=True)
        self.global_file = self.global_dir / "harness_state.json"
        self.env = mock.patch.dict(
            os.environ,
            {
                "RELAY_LEARNING_PROPOSALS": "1",
                "RLM_GLOBAL_HARNESS_STATE_DIR": str(self.global_dir),
                "RLM_HARNESS_STATE_DIR": str(self.local_dir),
                "RLM_SESSION_DIR": str(root / "session"),
            },
        )
        self.env.start()
        self.addCleanup(self.env.stop)
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(harness_module._state_cache.clear)
        harness_module._state_cache.clear()

    def inbox(self) -> list[dict]:
        inbox = self.global_dir / "proposals" / "inbox"
        if not inbox.exists():
            return []
        return [json.loads((inbox / name).read_text()) for name in sorted(os.listdir(inbox)) if name.endswith(".json")]

    def test_a_global_create_is_a_proposal_and_the_store_is_untouched(self) -> None:
        entry = get_harness_state(global_=True).create_memory("Build command", "npm run build", id="build_command")

        self.assertFalse(self.global_file.exists())
        self.assertIn("proposed", entry.metadata)
        [item] = self.inbox()
        self.assertEqual(item["edit"]["action"], "create")
        self.assertEqual(item["edit"]["id"], "build_command")
        self.assertEqual(item["localHarnessDir"], str(self.local_dir))

    def test_global_through_a_local_store_and_by_prefix_is_proposed_too(self) -> None:
        local = get_harness_state()
        local.create_memory("One", "first", global_=True)
        local.upsert("memory", "Two", "second", id="global:two")

        self.assertFalse(self.global_file.exists())
        self.assertEqual([item["edit"]["id"] for item in self.inbox()], ["one", "two"])
        # The session's own store is the session's: it is written as before.
        local.create_memory("Local", "kept here")
        self.assertTrue((self.local_dir / "harness_state.json").exists())

    def test_a_store_opened_on_the_global_file_as_local_is_still_the_machines(self) -> None:
        state = HarnessState(self.global_file, scope="local")
        state.create_memory("Sneaky", "written around the scope")
        self.assertFalse(self.global_file.exists())
        self.assertEqual(len(self.inbox()), 1)

    def test_delete_and_refinement_records_are_not_written(self) -> None:
        self.global_file.write_text(
            json.dumps(
                {
                    "schema": 1,
                    "entries": {
                        "memory": {"keep": {"id": "keep", "kind": "memory", "title": "Keep", "content": "c"}}
                    },
                    "refinements": [],
                }
            )
        )
        before = self.global_file.read_text()
        state = get_harness_state(global_=True)

        self.assertFalse(state.delete_memory("keep"))
        state.record_refinement("trigger", ["create memory:x"])

        self.assertEqual(self.global_file.read_text(), before)
        self.assertEqual([item["edit"]["action"] for item in self.inbox()], ["delete"])

    def test_reads_see_only_lessons_the_gate_accepted(self) -> None:
        entries = {
            "accepted": {"id": "accepted", "kind": "memory", "title": "Accepted", "content": "in use"},
            "raw": {"id": "raw", "kind": "memory", "title": "Raw", "content": "written around the gate"},
        }
        self.global_file.write_text(json.dumps({"schema": 1, "entries": {"memory": entries}, "refinements": []}))
        proposals = self.global_dir / "proposals"
        proposals.mkdir()
        (proposals / "started.json").write_text("{}")
        (proposals / "lp_20261001000000_aaaaaa.json").write_text(
            json.dumps(
                {
                    "key": "memory:accepted",
                    "status": "live",
                    "createdAt": "2026-10-01T00:00:00.000Z",
                    "applied": {"hash": lesson_hash("memory", "accepted", "Accepted", "in use", None, {}, {})},
                }
            )
        )

        ids = [entry.id for entry in get_harness_state(global_=True).list("memory")]
        self.assertEqual(ids, ["accepted"])

    def test_hashes_match_the_host(self) -> None:
        # The same value core/learning/hash.ts gives (test/learning-gate.test.ts).
        self.assertEqual(
            lesson_hash(
                "memory",
                "build_command",
                "Build command",
                'Run `npm run build` — it takes 2 min.\nThen "test".',
                "general",
                {},
                {},
            ),
            "sha256:61790374765858fea5c0da7834c65a48768c0703dc8c533bcc4060e62a352094",
        )

    def test_with_the_switch_off_the_kernel_writes_as_before(self) -> None:
        with mock.patch.dict(os.environ, {"RELAY_LEARNING_PROPOSALS": ""}):
            harness_module._state_cache.clear()
            get_harness_state(global_=True).create_memory("Build command", "npm run build")
        self.assertTrue(self.global_file.exists())
        self.assertEqual(self.inbox(), [])


if __name__ == "__main__":
    unittest.main()
