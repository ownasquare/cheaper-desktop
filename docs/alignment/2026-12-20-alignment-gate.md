# Alignment board gate (this repo's sessions)

Purpose: sessions in this repo may not use tools until they have read the shared thread
alignment board at its latest commit on `origin/dev` of cheaper-app. The board is
`docs/alignment/2026-12-20-thread-alignment-board.md` in cheaper-app.

Files:
- `.claude/settings.json`: PreToolUse (all tools) runs the gate in `pre` mode; PostToolUse on
  Read runs it in `post` mode.
- `.claude/hooks/alignment_board_gate.py`: the gate. Read-only tools and read-only git pass.
  Board source: `ALIGNMENT_BOARD_REPO` (default: the cheaper-app checkout on this Mac).
- `.claude/hooks/test_alignment_board_gate.py`: 7 tests, run with
  `python3 .claude/hooks/test_alignment_board_gate.py`.

Scope and limits: this repo's sessions only. The gate reads the board from a local checkout,
so it works only on a machine that has cheaper-app checked out. A session with no board
access is allowed through (fail-open on internal errors, with a warning).

Proof: `python3 .claude/hooks/test_alignment_board_gate.py` passes 7 of 7 in the worktree
before commit.
