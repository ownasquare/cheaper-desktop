#!/usr/bin/env python3
"""Tests for alignment_board_gate.py. Runs the real script over stdin, as Claude Code does.

Run: python3 .claude/hooks/test_alignment_board_gate.py
The board is read from ALIGNMENT_BOARD_REPO (default: the cheaper-app checkout) at origin/dev.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "alignment_board_gate.py")
BOARD_REPO = os.path.expanduser(os.environ.get(
    "ALIGNMENT_BOARD_REPO", "/Users/fortunevieyra/Documents/Github/ownasquare.com/cheaper-app"))
BOARD = "docs/alignment/2026-12-20-thread-alignment-board.md"


def live_sha():
    r = subprocess.run(["git", "log", "-1", "--format=%H", "origin/dev", "--", BOARD],
                       cwd=BOARD_REPO, capture_output=True, text=True)
    return r.stdout.strip()


class GateTests(unittest.TestCase):
    def setUp(self):
        self.state = tempfile.mkdtemp()
        self.env = dict(os.environ, ALIGNMENT_BOARD_STATE=self.state,
                        ALIGNMENT_BOARD_REPO=BOARD_REPO)

    def run_hook(self, mode, payload):
        # A camelCase-only sessionId must not be overwritten by a default session_id.
        if "session_id" not in payload and "sessionId" not in payload:
            payload["session_id"] = "sess-1"
        payload.setdefault("cwd", HERE)
        return subprocess.run([sys.executable, SCRIPT, mode], input=json.dumps(payload),
                              capture_output=True, text=True, env=self.env)

    def read_board(self, sid="sess-1"):
        return self.run_hook("post", {"session_id": sid, "tool_name": "Read",
                                      "tool_input": {"file_path": os.path.join(BOARD_REPO, BOARD)}})

    def test_blocks_edit_before_any_read(self):
        r = self.run_hook("pre", {"tool_name": "Edit", "tool_input": {"file_path": "x"}})
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("has not read the board", r.stderr)

    def test_allows_edit_after_reading_current_board(self):
        self.assertTrue(live_sha(), "board must exist on origin/dev of the board repo")
        self.read_board()
        r = self.run_hook("pre", {"tool_name": "Edit", "tool_input": {"file_path": "x"}})
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_blocks_after_board_moves_on(self):
        self.read_board()
        with open(os.path.join(self.state, "sess-1.sha"), "w") as fh:
            fh.write("0" * 40 + "\n")  # a read of an older board commit
        r = self.run_hook("pre", {"tool_name": "Bash", "tool_input": {"command": "npm test"}})
        self.assertEqual(r.returncode, 2, r.stderr)

    def test_read_only_tools_always_allowed(self):
        for tool in ("Read", "Grep", "Glob"):
            r = self.run_hook("pre", {"tool_name": tool, "tool_input": {}})
            self.assertEqual(r.returncode, 0, f"{tool}: {r.stderr}")

    def test_read_only_git_allowed_and_git_commit_blocked(self):
        ok = self.run_hook("pre", {"tool_name": "Bash", "tool_input": {"command": "git status -sb"}})
        self.assertEqual(ok.returncode, 0, ok.stderr)
        blocked = self.run_hook("pre", {"tool_name": "Bash",
                                        "tool_input": {"command": "git commit -m x"}})
        self.assertEqual(blocked.returncode, 2, blocked.stderr)

    def test_other_session_read_does_not_unblock_this_one(self):
        self.read_board(sid="sess-other")
        r = self.run_hook("pre", {"session_id": "sess-1", "tool_name": "Edit",
                                  "tool_input": {"file_path": "x"}})
        self.assertEqual(r.returncode, 2, r.stderr)

    def test_post_ignores_reads_of_other_files(self):
        r = self.run_hook("post", {"tool_name": "Read", "tool_input": {"file_path": "/tmp/other.md"}})
        self.assertEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.state, "sess-1.sha")))

    def test_grok_read_file_on_pre_records_and_unlocks_that_session(self):
        self.assertTrue(live_sha(), "board must exist on origin/dev of the board repo")
        board = os.path.join(BOARD_REPO, BOARD)
        recorded = self.run_hook("pre", {
            "sessionId": "grok-1", "toolName": "read_file",
            "toolInput": {"target_file": board}})
        self.assertEqual(recorded.returncode, 0, recorded.stderr)
        with open(os.path.join(self.state, "grok-1.sha")) as fh:
            self.assertEqual(fh.read().strip(), live_sha())
        ok = self.run_hook("pre", {
            "sessionId": "grok-1", "toolName": "search_replace",
            "toolInput": {"file_path": "x"}})
        self.assertEqual(ok.returncode, 0, ok.stderr)
        other = self.run_hook("pre", {
            "sessionId": "grok-2", "toolName": "search_replace",
            "toolInput": {"file_path": "x"}})
        self.assertEqual(other.returncode, 2, other.stderr)

    def test_grok_search_replace_blocked_before_read(self):
        r = self.run_hook("pre", {
            "sessionId": "grok-blocked", "toolName": "search_replace",
            "toolInput": {"file_path": "x"}})
        self.assertEqual(r.returncode, 2, r.stderr)
        self.assertIn("has not read the board", r.stderr)

    def test_grok_read_only_git_allowed_and_commit_blocked(self):
        ok = self.run_hook("pre", {
            "sessionId": "grok-git", "toolName": "run_terminal_command",
            "toolInput": {"command": "git status -sb"}})
        self.assertEqual(ok.returncode, 0, ok.stderr)
        blocked = self.run_hook("pre", {
            "sessionId": "grok-git", "toolName": "run_terminal_cmd",
            "toolInput": {"command": "git commit -m x"}})
        self.assertEqual(blocked.returncode, 2, blocked.stderr)


if __name__ == "__main__":
    unittest.main()
