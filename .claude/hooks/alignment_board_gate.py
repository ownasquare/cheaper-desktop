#!/usr/bin/env python3
"""Alignment board gate for cheaper-desktop sessions.

The board is owned by cheaper-app. This gate reads its latest commit from that repo's
origin/dev (ALIGNMENT_BOARD_REPO, default: the cheaper-app checkout on this Mac), so every
Cheaper repo gates against one board.

Claude and Grok both hit this hook. Claude sends tool_name, tool_input, and session_id.
Grok sends toolName, toolInput, and sessionId. GROK_SESSION_ID and CLAUDE_SESSION_ID are
fallbacks when the payload has neither id. When both id fields are present, session_id wins.
A read of the board is recorded on pre and on post.

Keyed to the board's latest commit, not to elapsed time. A session may use a tool only
after it has read the board file at the commit that is current on origin/dev.

  pre   PreToolUse: exit 2 (block, reason on stderr) unless the session's recorded read
        matches the board's current commit. Read-only tools and read-only git commands
        always pass, so a blocked session can still read the board and inspect state.
        A read of the board file itself records the current commit before the tool runs.
  post  PostToolUse on Read or read_file: record the current board commit for this session.

State lives outside the repo: $ALIGNMENT_BOARD_STATE or ~/.local/state/alignment-board,
one file per session id, holding the commit SHA the session last read.

Fail-open on internal errors (warning on stderr, exit 0) so a broken gate cannot lock every
session out of git. Every block is an explicit exit 2 with the reason shown to the model.
"""
import json
import os
import subprocess
import sys

BOARD = "docs/alignment/2026-12-20-thread-alignment-board.md"
BOARD_REPO = os.path.expanduser(os.environ.get(
    "ALIGNMENT_BOARD_REPO", "/Users/fortunevieyra/Documents/Github/ownasquare.com/cheaper-app"))
STATE_DIR = os.path.expanduser(
    os.environ.get("ALIGNMENT_BOARD_STATE", "~/.local/state/alignment-board"))
READ_TOOLS = {"Read", "read_file"}
GREP_TOOLS = {"Grep", "grep"}
GLOB_TOOLS = {"Glob", "list_dir"}
TODO_TOOLS = {"TodoWrite", "todo_write", "todowrite"}
BASH_TOOLS = {"Bash", "bash", "run_terminal_command", "run_terminal_cmd"}
ALWAYS_ALLOWED_TOOLS = READ_TOOLS | GREP_TOOLS | GLOB_TOOLS | TODO_TOOLS
READ_ONLY_GIT = ("git status", "git log", "git show", "git diff", "git fetch",
                 "git rev-parse", "git branch", "git worktree list", "git ls-tree")


def git(args, cwd):
    return subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)


def board_sha():
    """Latest commit touching the board on origin/dev of the board repo; HEAD as fallback."""
    for ref in ("origin/dev", "HEAD"):
        r = git(["log", "-1", "--format=%H", ref, "--", BOARD], BOARD_REPO)
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    return None


def state_path(session_id):
    safe = "".join(c for c in session_id if c.isalnum() or c in "-_") or "unknown"
    return os.path.join(STATE_DIR, safe + ".sha")


def read_state(session_id):
    try:
        with open(state_path(session_id)) as fh:
            return fh.read().strip()
    except OSError:
        return ""


def write_state(session_id, sha):
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(state_path(session_id), "w") as fh:
        fh.write(sha + "\n")


def event_fields(data):
    """Claude snake_case and Grok camelCase describe the same hook event."""
    tool = data.get("tool_name") or data.get("toolName") or ""
    tin = data.get("tool_input")
    if tin is None:
        tin = data.get("toolInput") or {}
    if not isinstance(tin, dict):
        tin = {}
    sid = (data.get("session_id") or data.get("sessionId")
           or os.environ.get("GROK_SESSION_ID") or os.environ.get("CLAUDE_SESSION_ID")
           or "unknown")
    return tool, tin, sid


def input_path(tin):
    return tin.get("file_path") or tin.get("target_file") or tin.get("path") or ""


def record_board_read(session_id, path):
    if not str(path).endswith(BOARD):
        return
    sha = board_sha()
    if sha:
        write_state(session_id, sha)


def is_read_only_bash(command):
    c = (command or "").strip()
    return any(c == g or c.startswith(g + " ") for g in READ_ONLY_GIT)


def handle_post(data):
    tool, tin, sid = event_fields(data)
    if tool not in READ_TOOLS:
        return 0
    record_board_read(sid, input_path(tin))
    return 0


def handle_pre(data):
    tool, tin, sid = event_fields(data)
    if tool in READ_TOOLS:
        record_board_read(sid, input_path(tin))
        return 0
    if tool in ALWAYS_ALLOWED_TOOLS:
        return 0
    if tool in BASH_TOOLS and is_read_only_bash(tin.get("command")):
        return 0
    sha = board_sha()
    if not sha:
        return 0  # board not present: nothing to align against
    recorded = read_state(sid)
    if recorded == sha:
        return 0
    sys.stderr.write(
        "Alignment board gate: this session has not read the board at its current commit "
        f"{sha[:12]}.\n"
        f"Read the board ({BOARD_REPO}/{BOARD}) with the Read or read_file tool first, then retry. "
        f"(Last read: {recorded[:12] or 'never'}.)\n")
    return 2


def main(argv):
    mode = argv[1] if len(argv) > 1 else ""
    try:
        data = json.load(sys.stdin)
        if mode == "pre":
            return handle_pre(data)
        if mode == "post":
            return handle_post(data)
        return 0
    except Exception as exc:  # fail open, loudly
        sys.stderr.write(f"alignment_board_gate: internal error, allowing: {exc}\n")
        return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
