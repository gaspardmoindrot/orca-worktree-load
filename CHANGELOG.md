# Changelog

## Unreleased

- Linux: processes are read from `ps` and `/proc` (working directory, memory, pressure); Orca's own processes are recognised there too.
- Other hosts: worktrees on paired Orca servers, including ones Orca runs over SSH, each measured by its server through Orca's CLI, with a Stop that ends the worktree's terminals there. New setting **Read other hosts every (seconds)**, default 60, 0 turns it off.
- Worktrees of other hosts no longer show up as idle local worktrees.

Same access as before. 15 tests.

## 0.6.0

- No more notifications. Memory pressure still shows in the status bar, orange or red.
- Removed the "Notify on memory pressure" setting.

Asks for `workspace:read`, `workspace:write` and `settings:own`: no longer `notifications:show`.

## 0.5.0

First public release.

- Right-sidebar panel: the Mac's memory split between worktrees, Docker, Orca and other apps; one row per worktree with what runs there; open a row to see where its memory goes.
- Every process goes to a worktree by its working directory, else its parent's. Docker containers go to the worktree of their compose folder.
- Docker stacks left running by deleted worktrees get their own warning.
- Stop a worktree, a section, or the leftover Docker stacks in one click. Shells, apps and shared tools (tmux, build daemons) are never stopped.
- Status bar item, and one notification per episode of memory pressure.

Asks for `workspace:read`, `workspace:write`, `notifications:show` and `settings:own`. 14 tests.
