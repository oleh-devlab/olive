"""Tests for `core.json_file.write_json`: a file is either the old one or the new one, whole."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

src_root = Path(__file__).resolve().parent.parent / "src"
sys.path.insert(0, str(src_root))

from core.json_file import write_json  # noqa: E402


class TestWriteJson(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.path = self.dir / "state.json"

    def test_it_writes_a_new_file_and_replaces_an_old_one(self):
        write_json(self.path, {"a": 1})
        self.assertEqual(json.loads(self.path.read_text()), {"a": 1})

        write_json(self.path, {"b": "ї"}, ensure_ascii=False, indent=4)
        self.assertEqual(self.path.read_text(encoding="utf-8"), '{\n    "b": "ї"\n}')
        self.assertEqual(os.listdir(self.dir), ["state.json"])

    def test_a_write_that_fails_leaves_the_old_file_whole_and_nothing_beside_it(self):
        write_json(self.path, {"kept": True})

        # Fails half way: what could be written of the list was, then not the object.
        with self.assertRaises(TypeError):
            write_json(self.path, {"items": [1, 2, 3], "then": object()})
        self.assertEqual(json.loads(self.path.read_text()), {"kept": True})
        self.assertEqual(os.listdir(self.dir), ["state.json"])

    def test_a_write_stopped_from_outside_leaves_the_old_file_too(self):
        # The way a stopped process or a full disk would end it: in the middle.
        write_json(self.path, {"kept": True})
        with mock.patch("core.json_file.os.fsync", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            write_json(self.path, {"kept": False})
        self.assertEqual(json.loads(self.path.read_text()), {"kept": True})
        self.assertEqual(os.listdir(self.dir), ["state.json"])


if __name__ == "__main__":
    unittest.main()
