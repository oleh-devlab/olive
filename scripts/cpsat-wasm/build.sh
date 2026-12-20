#!/usr/bin/env bash
# Build CP-SAT to WebAssembly from upstream OR-Tools: one cpsat.mjs + cpsat.wasm
# exposing cpsat_solve(model bytes, params bytes) -> CpSolverResponse bytes.
# A research build, not part of the bot: see docs/cp-sat-wasm.md.
#
#   scripts/cpsat-wasm/build.sh [work dir]      # ~30 min on 4 cores, ~10 GB of disk
#
# Needs git, cmake >= 3.24, make, python3 and network access to github.com.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mkdir -p "${1:-$HERE/.work}" && cd "${1:-$HERE/.work}" && pwd)"
ORTOOLS_COMMIT=513dbd6655b8d14205aad5ebe36455102367128a   # main, 2026-12-19 (10.0-rc)
EMSDK_VERSION=7.0.5
JOBS="${JOBS:-$(nproc)}"

cd "$WORK"
[ -d emsdk ] || git clone --depth 1 https://github.com/emscripten-core/emsdk.git
emsdk/emsdk install "$EMSDK_VERSION" >/dev/null
emsdk/emsdk activate "$EMSDK_VERSION" >/dev/null
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh >/dev/null 2>&1

if [ ! -d or-tools ]; then
  git init -q or-tools
  git -C or-tools fetch -q --depth 1 https://github.com/google/or-tools.git "$ORTOOLS_COMMIT"
  git -C or-tools checkout -q FETCH_HEAD
  # Upstream forces abseil and protobuf to shared libraries, which Emscripten
  # cannot link into an executable: make them static under Emscripten.
  git -C or-tools apply "$HERE/or-tools-emscripten-static-deps.patch"
fi

# The Ninja generator fails on upstream's host_tools target; Makefiles work.
emcmake cmake -S or-tools -B build -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_SHARED_LIBS=OFF -DBUILD_DEPS=ON -DBUILD_TESTING=OFF -DBUILD_EXAMPLES=OFF -DBUILD_SAMPLES=OFF \
  -DUSE_COINOR=OFF -DUSE_GLPK=OFF -DUSE_HIGHS=OFF -DUSE_PDLP=OFF -DUSE_SCIP=OFF
# Everything CP-SAT needs gets compiled; the build then fails linking the
# packing sample against libortools_*.so, which upstream declares SHARED
# whatever BUILD_SHARED_LIBS says. Its objects are what is used below.
cmake --build build -j "$JOBS" || echo "(the final link of upstream's own targets fails under Emscripten; continuing)"

# Archive the objects instead of linking them loose, so that only what
# cpsat_solve reaches is pulled in (xpress/gurobi glue is not).
mkdir -p out
rm -f out/libortools_all.a out/libz.a
find build/ortools \( -path '*/ortools_sat.dir/*' -o -path '*/ortools_sat_presolve.dir/*' -o -path '*/ortools_util.dir/*' \
  -o -path '*/ortools_base.dir/*' -o -path '*/ortools_port.dir/*' -o -path '*/ortools_init.dir/*' \
  -o -path '*/ortools_algorithms.dir/*' -o -path '*/ortools_graph.dir/*' -o -path '*/ortools_lp_data.dir/*' \
  -o -path '*/ortools_glop.dir/*' -o -path '*/ortools_bop.dir/*' -o -path '*/ortools_linear_solver.dir/*' \
  -o -path '*/ortools_set_cover.dir/*' -o -path '*/ortools_third_party_solvers.dir/*' -o -path '*/ortools_gurobi.dir/*' \) \
  -name '*.o' -print0 | xargs -0 emar rcs out/libortools_all.a
find build/CMakeFiles/ortools_proto.dir build/CMakeFiles/ortools_core.dir -name '*.o' -print0 | xargs -0 emar rcs out/libortools_all.a
find build/_deps/zlib-build -name '*.o' ! -iname '*example*' ! -iname '*minigzip*' ! -iname '*test*' -print0 \
  | xargs -0 emar rcs out/libz.a

em++ -O3 -std=c++20 -DNDEBUG -DOR_PROTO_DLL= -ffp-contract=off \
  -I or-tools -I build -isystem build/_deps/absl-src -isystem build/_deps/protobuf-src/src \
  -isystem build/_deps/protobuf-src/third_party/utf8_range \
  "$HERE/cpsat_entry.cc" \
  -Wl,--start-group out/libortools_all.a out/libz.a build/lib/libprotobuf.a build/lib/libre2.a \
  build/lib/libutf8_validity.a build/lib/libutf8_range.a build/lib/libabsl_*.a -Wl,--end-group \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
  -sEXPORTED_FUNCTIONS=_malloc,_free,_cpsat_solve,_cpsat_result -sEXPORTED_RUNTIME_METHODS=HEAPU8 \
  -o out/cpsat.mjs

ls -l out/cpsat.mjs out/cpsat.wasm
