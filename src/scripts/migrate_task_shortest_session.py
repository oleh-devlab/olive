"""One-off rewrite of the shortest session the bot used to work out and store.

A task's shortest session (`min_chunk_duration`) is what the user said, and
none means the bot chooses: it is worked out each time the schedule is solved
(`schedule_provider.solver_task`), so it follows the task's length. Before
that, the bot worked it out once, when the task was written -- the shorter of
15 minutes and the longest session -- and stored it beside what users typed,
where nothing tells the two apart. Such a task keeps a shortest session it
never asked for: lengthened, shortened or given a shorter longest session, it
is held to that number, and an edit lowering its longest session below it is
refused.

This reads a stored shortest session equal to what the bot used to work out as
the bot's, and leaves it to the bot again. One a user did type as that very
number is read the same way, and loses nothing a task longer than one session
would notice: the bot chooses the same. Run it once, with the bot stopped (the
bot rewrites these files whole on every change), from the repo root:

    python src/scripts/migrate_task_shortest_session.py

It walks every `*_schedule.json` under `data/`, writes each it changes whole,
the way the bot does, and is safe to run twice.
"""

import json
import sys
from pathlib import Path

src_root = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(src_root))

from core.json_file import write_json  # noqa: E402

# What the bot gave a task that said nothing, in minutes.
WORKED_OUT_CAP = 15


def migrate_task(task: dict) -> bool:
    """Leave a worked-out shortest session to the bot again. True when it changed."""
    shortest, longest = task.get("min_chunk_duration"), task.get("max_chunk_duration")
    if shortest is None or not longest or shortest != min(WORKED_OUT_CAP, longest):
        return False
    task["min_chunk_duration"] = None
    return True


def migrate_file(path: Path) -> int:
    """Rewrite the open tasks of one user's schedule. Returns how many changed."""
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)

    changed = sum(migrate_task(t) for t in data.get("tasks", []) if isinstance(t, dict))
    if changed:
        write_json(path, data, indent=4, ensure_ascii=False)
    return changed


def migrate_data_dir(data_dir: Path) -> tuple[int, int]:
    """Rewrite every schedule file in a data directory. Returns (files, tasks)."""
    files = 0
    tasks = 0

    for path in sorted(data_dir.glob("*_schedule.json")):
        try:
            changed = migrate_file(path)
        # One unreadable file should not stop the rest from being migrated.
        except Exception as e:
            print(f"  {path.name}: skipped ({e})")
            continue

        if changed:
            files += 1
            tasks += changed
            print(f"  {path.name}: {changed} task(s) left to the bot")

    return files, tasks


if __name__ == "__main__":
    # The same directory the providers write to: repo-root `data/`.
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else src_root.parent / "data"

    if not target.is_dir():
        print(f"Data directory not found: {target}")
    else:
        print(f"Migrating shortest sessions in {target}")
        migrated_files, migrated_tasks = migrate_data_dir(target)
        print(f"Migration completed: {migrated_tasks} task(s) across {migrated_files} file(s).")
