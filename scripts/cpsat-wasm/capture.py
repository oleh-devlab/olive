"""Build a made-up but realistic schedule, solve it with the vendored scheduler, and
keep the CpModelProto of each of its two stages, so that bench.py can hand exactly
the same models to native CP-SAT and to the wasm build.

    python scripts/cpsat-wasm/capture.py <out dir> <tasks> <step minutes> <days>

Writes stage0.model.pb (Packer), stage1.model.pb (Gravity, with the Packer's
choices locked in) and native.json. Needs the submodules and ortools.
"""

import json
import pathlib
import random
import sys
import time
from datetime import datetime, timedelta
from datetime import time as dtime
from zoneinfo import ZoneInfo

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2] / "src" / "modules"))

from automatic_timetable_py.src import Scheduler
from automatic_timetable_py.src.data_structs import Routine, Task, TimeBlock
from ortools.sat import cp_model_pb2
from ortools.sat.python import cp_model


def main():
    out = pathlib.Path(sys.argv[1])
    n_tasks, step, days = int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
    out.mkdir(parents=True, exist_ok=True)

    stages = []
    solve = cp_model.CpSolver.solve

    def keep_model(solver, model, *args, **kwargs):
        started = time.perf_counter()
        status = solve(solver, model, *args, **kwargs)
        wall = time.perf_counter() - started
        path = out / f"stage{len(stages)}.model.pb"
        model.export_to_file(str(path))
        proto = cp_model_pb2.CpModelProto.FromString(path.read_bytes())
        stages.append(
            {
                "status": solver.status_name(status),
                "objective": solver.objective_value,
                "wall": wall,
                "variables": len(proto.variables),
                "constraints": len(proto.constraints),
                "bytes": proto.ByteSize(),
            }
        )
        return status

    cp_model.CpSolver.solve = keep_model

    rnd = random.Random(42)
    now = datetime(2026, 12, 21, 8, 0, tzinfo=ZoneInfo("Europe/Kyiv"))
    scheduler = Scheduler(min_horizon_days=days, priority_threshold=5, step_minutes=step)
    for i in range(n_tasks):
        minutes = rnd.choice([30, 60, 90, 120, 180, 240, 300])
        chunked = minutes >= 90 and rnd.random() < 0.7
        deadline = now + timedelta(days=rnd.randint(1, days), hours=rnd.randint(0, 12)) if rnd.random() < 0.8 else None
        scheduler.add_task(
            Task(
                name=f"t{i}",
                id=i + 1,
                duration=timedelta(minutes=minutes),
                priority=rnd.randint(1, 10),
                deadline=deadline,
                min_chunk_duration=timedelta(minutes=25) if chunked else None,
                max_chunk_duration=timedelta(minutes=50) if chunked else None,
                break_duration=timedelta(minutes=5),
            )
        )
    midnight = now.replace(hour=0)
    for block in (
        TimeBlock(start=midnight.replace(hour=23), end=midnight + timedelta(days=1, hours=7), name="sleep", id=1),
        TimeBlock(start=midnight.replace(hour=13), end=midnight.replace(hour=14), name="lunch", id=2),
        TimeBlock(
            start=midnight.replace(hour=18),
            end=midnight.replace(hour=20),
            daily=False,
            name="gym",
            id=3,
            weekdays=[1, 3],
        ),
    ):
        scheduler.add_time_block(block)
    for routine in (
        Routine(
            name="walk", id=1, type="flexible", repeat="daily", duration=timedelta(minutes=30), deadline_time=dtime(18)
        ),
        Routine(name="read", id=2, type="fixed", repeat="daily", duration=timedelta(minutes=30), time=dtime(21)),
        Routine(
            name="clean",
            id=3,
            type="flexible",
            repeat="weekly",
            weekdays=[5],
            duration=timedelta(minutes=90),
            priority=3,
        ),
    ):
        scheduler.add_routine(routine)

    result = scheduler.solve(start_time=now, timeouts={"packer": 3.0, "gravity": 0.5}, num_search_workers=1)
    summary = {
        "tasks": n_tasks,
        "step_minutes": step,
        "days": days,
        "scheduled_tasks": len(result.scheduled_tasks),
        "skipped_tasks": len(result.skipped_tasks),
        "stages": stages,
    }
    (out / "native.json").write_text(json.dumps(summary, indent=1))
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
