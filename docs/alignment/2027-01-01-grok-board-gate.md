# Grok sessions use the same alignment-board gate as Claude

Date: 2027-01-01. Repo: cheaper-desktop.

## What changed

`.claude/hooks/alignment_board_gate.py` accepts Claude's hook payload and Grok's. The board is still read from cheaper-app (`ALIGNMENT_BOARD_REPO`), not from this repo.

Claude sends `tool_name`, `tool_input`, and `session_id`. Grok sends `toolName`, `toolInput`, and `sessionId`. When both session fields are present, `session_id` wins. A `read_file` whose path ends in `docs/alignment/2026-12-20-thread-alignment-board.md` is recorded on pre and on post. `.claude/settings.json` runs the post hook for `Read|read_file`.

Read-only git commands stay limited to the same prefixes. A block is still exit 2.

## Why

The cheaper-app gate learned Grok's names in `0db32d40`. This repo runs its own copy. A Grok session opened here was still blocked after reading the board, because this copy only understood Claude's `Read` and `file_path`.

## Procedures

This is the alignment-board gate for cheaper-desktop. The source change ships with `.claude/hooks/test_alignment_board_gate.py` and this doc.

## Proof

`python3 .claude/hooks/test_alignment_board_gate.py` runs the real script. It needs cheaper-app's `origin/dev` to contain the board.
