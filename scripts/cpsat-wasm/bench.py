"""Solve the same CpModelProto with native CP-SAT and with the wasm build, one worker each.

    python scripts/cpsat-wasm/bench.py limit <model.pb> <glue.mjs> <seconds>
        what each finds within the same wall-clock limit
    python scripts/cpsat-wasm/bench.py optimum <model.pb> <glue.mjs> <seeds>
        how long each takes to prove the optimum, for random seeds 1..N

Native must be the same OR-Tools version the wasm was built from (10.0 for the
pinned commit): versions search differently enough to drown the comparison.
"""

import json
import pathlib
import statistics
import subprocess
import sys
import tempfile
import time

from google.protobuf import text_format
from ortools.sat import cp_model_pb2, sat_parameters_pb2
from ortools.sat.python import cp_model

RUNNER = pathlib.Path(__file__).with_name("run_wasm.mjs")


def solve_native(proto: cp_model_pb2.CpModelProto, params: sat_parameters_pb2.SatParameters):
    model = cp_model.CpModel()
    model.proto.parse_text_format(text_format.MessageToString(proto))
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = params.max_time_in_seconds
    solver.parameters.num_workers = params.num_workers
    solver.parameters.random_seed = params.random_seed
    started = time.perf_counter()
    status = solver.solve(model)
    return solver.status_name(status), solver.objective_value, time.perf_counter() - started


def solve_wasm(model_path: pathlib.Path, glue: str, params: sat_parameters_pb2.SatParameters):
    with tempfile.TemporaryDirectory() as tmp:
        params_path = pathlib.Path(tmp, "params.pb")
        params_path.write_bytes(params.SerializeToString())
        response_path = pathlib.Path(tmp, "response.pb")
        report = json.loads(
            subprocess.check_output(["node", str(RUNNER), glue, str(model_path), str(params_path), str(response_path)])
        )
        response = cp_model_pb2.CpSolverResponse.FromString(response_path.read_bytes())
    status = cp_model_pb2.CpSolverStatus.Name(response.status)
    return status, response.objective_value, report["solve_ms"] / 1000


def main():
    mode, model_arg, glue, amount = sys.argv[1:5]
    model_path = pathlib.Path(model_arg)
    proto = cp_model_pb2.CpModelProto.FromString(model_path.read_bytes())

    if mode == "limit":
        params = sat_parameters_pb2.SatParameters(max_time_in_seconds=float(amount), num_workers=1)
        n_status, n_obj, n_wall = solve_native(proto, params)
        w_status, w_obj, w_wall = solve_wasm(model_path, glue, params)
        print(
            f"{model_path} limit {amount}s | native {n_status} {n_obj:.0f} in {n_wall:.2f}s"
            f" | wasm {w_status} {w_obj:.0f} in {w_wall:.2f}s"
        )
        return

    native, wasm = [], []
    for seed in range(1, int(amount) + 1):
        params = sat_parameters_pb2.SatParameters(max_time_in_seconds=600, num_workers=1, random_seed=seed)
        n_status, _, n_wall = solve_native(proto, params)
        w_status, _, w_wall = solve_wasm(model_path, glue, params)
        native.append(n_wall)
        wasm.append(w_wall)
        print(f"  seed {seed}: native {n_status} {n_wall:.2f}s, wasm {w_status} {w_wall:.2f}s", flush=True)
    ratios = [w / n for w, n in zip(wasm, native, strict=True)]
    print(
        f"{model_path}: native median {statistics.median(native):.2f}s, wasm median {statistics.median(wasm):.2f}s,"
        f" wasm/native median x{statistics.median(ratios):.2f} (x{min(ratios):.2f}..x{max(ratios):.2f})"
    )


if __name__ == "__main__":
    main()
