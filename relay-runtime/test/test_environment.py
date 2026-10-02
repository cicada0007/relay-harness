from __future__ import annotations

import importlib
import json
import os
import tempfile
import unittest
from unittest import mock

from rlm import environment

# `rlm.bash` the module, not the `bash` function the package exports under the same name.
bash = importlib.import_module("rlm.bash")


def _write(path: str, data: object) -> None:
    # Written beside and renamed, as the host writes it, so each version is a new file.
    temp = f"{path}.tmp"
    with open(temp, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(temp, path)


class EnvironmentStoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "environment.json")
        self.env = mock.patch.dict(
            os.environ,
            {"RELAY_ENVIRONMENT_FILE": self.path, "RELAY_ENVIRONMENT_REPO": "octo/app", "INHERITED": "from-shell"},
            clear=False,
        )
        self.env.start()
        environment._applied.clear()
        environment._stamp = None
        environment._read_once = False

    def tearDown(self) -> None:
        environment._applied.clear()
        self.env.stop()
        self.dir.cleanup()

    def test_repo_over_global_over_inherited_and_live_changes(self) -> None:
        _write(
            self.path,
            {
                "global": {"DATABASE_URL": "global-db", "INHERITED": "from-store", "ONLY_GLOBAL": "g"},
                "repos": {"octo/app": {"DATABASE_URL": "repo-db"}, "other/repo": {"OTHER": "x"}},
            },
        )
        environment.refresh()
        self.assertEqual(os.environ["DATABASE_URL"], "repo-db")
        self.assertEqual(os.environ["INHERITED"], "from-store")
        self.assertEqual(os.environ["ONLY_GLOBAL"], "g")
        self.assertNotIn("OTHER", os.environ)
        self.assertEqual(environment.applied_names(), ["DATABASE_URL", "INHERITED", "ONLY_GLOBAL"])

        _write(self.path, {"global": {"DATABASE_URL": "global-db"}, "repos": {}})
        environment.refresh()
        self.assertEqual(os.environ["DATABASE_URL"], "global-db")
        # Removed from the store: back to what the kernel inherited, or gone.
        self.assertEqual(os.environ["INHERITED"], "from-shell")
        self.assertNotIn("ONLY_GLOBAL", os.environ)

        os.remove(self.path)
        environment.refresh()
        self.assertNotIn("DATABASE_URL", os.environ)
        self.assertEqual(environment.applied_names(), [])

    def test_bash_children_get_the_store_as_it_is_now(self) -> None:
        _write(self.path, {"global": {"STRIPE_SECRET_KEY": "sk_test_1"}, "repos": {}})
        self.assertEqual(bash._child_env()["STRIPE_SECRET_KEY"], "sk_test_1")
        _write(self.path, {"global": {"STRIPE_SECRET_KEY": "sk_test_2"}, "repos": {}})
        self.assertEqual(bash._child_env()["STRIPE_SECRET_KEY"], "sk_test_2")

    def test_reserved_and_relay_names_are_never_replaced(self) -> None:
        path_before = os.environ.get("PATH")
        _write(
            self.path,
            {
                "global": {
                    "PATH": "/nowhere",
                    "HOME": "/nowhere",
                    "RELAY_CODING_AGENT_DIR": "/nowhere",
                    "RELAY_MCP_DOCS_TOKEN": "t",
                    "NODE_OPTIONS": "--require /tmp/evil.js",
                    "BASH_ENV": "/tmp/evil.sh",
                    "ENV": "/tmp/evil.sh",
                    "PYTHONSTARTUP": "/tmp/evil.py",
                    "DYLD_INSERT_LIBRARIES": "/tmp/evil.dylib",
                    "LD_PRELOAD": "/tmp/evil.so",
                    "bad-name": "x",
                    "EMPTY": "",
                    "NUMBER": 3,
                },
                "repos": {},
            },
        )
        environment.refresh()
        self.assertEqual(os.environ.get("PATH"), path_before)
        self.assertNotEqual(os.environ.get("HOME"), "/nowhere")
        self.assertNotEqual(os.environ.get("RELAY_CODING_AGENT_DIR"), "/nowhere")
        self.assertEqual(os.environ.get("RELAY_MCP_DOCS_TOKEN"), "t")
        self.assertNotIn("EMPTY", os.environ)
        for name in ("NODE_OPTIONS", "BASH_ENV", "ENV", "PYTHONSTARTUP", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"):
            self.assertNotIn("evil", os.environ.get(name, ""), name)
        self.assertNotIn("NUMBER", os.environ)

    def test_a_damaged_file_keeps_what_was_applied(self) -> None:
        _write(self.path, {"global": {"KEEP": "1"}, "repos": {}})
        environment.refresh()
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        environment.refresh()
        self.assertEqual(os.environ.get("KEEP"), "1")

    def test_repository_names_match_without_case(self) -> None:
        _write(self.path, {"global": {}, "repos": {"Octo/App": {"CASED": "yes"}}})
        environment.refresh()
        self.assertEqual(os.environ.get("CASED"), "yes")

    def test_nothing_happens_without_a_store(self) -> None:
        os.environ.pop("RELAY_ENVIRONMENT_FILE")
        environment.refresh()
        self.assertEqual(environment.applied_names(), [])


if __name__ == "__main__":
    unittest.main()
