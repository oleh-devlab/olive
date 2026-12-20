# CP-SAT in WebAssembly: can the schedule be solved in the browser?

A research note, not a feature. Nothing in the bot or in Shedry uses this yet. The scripts that produced every number below are in `scripts/cpsat-wasm/`.

## Short answer

**Yes, it compiles and it works.** Upstream OR-Tools, built with Emscripten, gives a single-threaded `cpsat.wasm` that takes the scheduler's own `CpModelProto` and returns the same optimum as native CP-SAT. In Chromium it runs in a Web Worker without freezing the page. The cost:

- **Speed.** Time to a proven optimum is **about 1.6–2.4× native**, with one worker on both sides and the same OR-Tools version. A slow seed reached 3×.
- **Size.** About **2.7 MB gzipped** (7.5 MB raw) to download once.
- **Page security policy.** Shedry's CSP has to allow `'wasm-unsafe-eval'`. With today's `script-src 'self'`, the browser refuses to compile the module at all.
- **Model building stays in Python.** The wasm build only solves the model. Building it is ~1,500 lines in the vendored `automatic_timetable_py`. The browser therefore either gets a ready model from the bot, or the model builder is written a second time in TypeScript.

What it cannot do is take the solver off the bot. The eternal message and the per-user recalculation timer solve with no browser open, so the bot keeps `ortools` whatever the page does.

## What was built

| | |
| --- | --- |
| OR-Tools | `main` at `513dbd6` (2026-12-19, 10.0-rc), CP-SAT only: Coin-OR, GLPK, HiGHS, PDLP and SCIP off |
| Toolchain | emsdk 7.0.5, `-O3`, no pthreads, memory growth up to 2 GB |
| Interface | `cpsat_solve(model bytes, params bytes)` → `CpSolverResponse` bytes (`scripts/cpsat-wasm/cpsat_entry.cc`, 25 lines) |
| Output | `cpsat.wasm` 7,493,977 bytes (2,714,487 gzipped), `cpsat.mjs` 62 KB of Emscripten glue |
| Build time | ~25 min on 4 cores, first time |

The interface is bytes in, bytes out, on purpose. `CpModelProto` is the format every CP-SAT front end already writes: Python's `cp_model` writes it today. So the solver needs no API of its own, and no model-building code is ported to get a first result.

### Upstream's Emscripten build does not link as it stands

OR-Tools has an Emscripten workflow (`.github/workflows/amd64_web.yml`), but it is marked "still experimental". At this commit it fails in three places, each worked around in `build.sh`:

1. **The Ninja generator fails** with `multiple rules generate host_tools`. Unix Makefiles work, as upstream's own Dockerfile uses.
2. **`cmake/dependencies/CMakeLists.txt` forces `BUILD_SHARED_LIBS ON` and `protobuf_BUILD_SHARED_LIBS ON`.** Abseil and protobuf then come out as `.so`, which Emscripten cannot link into an executable (`shared library dependency not found`). `or-tools-emscripten-static-deps.patch` makes both static under Emscripten.
3. **`libortools_*` are declared `SHARED` whatever `BUILD_SHARED_LIBS` says**, so upstream's own samples still fail at their final link. Every CP-SAT object file is compiled by then. `build.sh` puts them in a static archive and links that against the entry point. Linking them loose would also pull in the Xpress/Gurobi glue, which fails on undefined symbols.

## Measurements

### Test models

`capture.py` builds a realistic schedule: tasks with deadlines, priorities and sessions, sleep and lunch blocks, a weekly block, and fixed and flexible routines. It solves the schedule with the vendored scheduler as the bot does, and keeps each stage's `CpModelProto`. Building the model takes 0.04–0.11 s. All the rest is solving.

| Model | Tasks | Step | Horizon | Variables | Constraints | Proto |
| --- | --: | --: | --: | --: | --: | --: |
| small | 15 | 5 min | 14 days | 658 | 1,292 | 58 KB |
| medium | 40 | 5 min | 14 days | 1,737 | 3,404 | 155 KB |
| large | 100 | 1 min | 30 days | 3,848 | 7,497 | 346 KB |

### Time to a proven optimum (the Packer stage)

Both sides used OR-Tools 10.0 (native: the `ortools==10.0.0rc1` wheel), one worker, and no time limit that mattered. Each model ran with five random seeds. Numbers are wall-clock time on the same 4-core machine, wasm under Node 22.

| Model | Native, median | Wasm, median | Wasm ÷ native, median (range) |
| --- | --: | --: | --: |
| small | 0.64 s | 1.51 s | ×2.38 (×2.15–×2.62) |
| medium | 10.95 s | 18.27 s | ×1.61 (×1.58–×3.02) |

The large model proves no optimum in 60 s on either side. At 5 s and 15 s both reached the same objective. At 60 s native was ahead (1,622,790,277 against 1,502,621,929).

In **Chromium, in a Web Worker**, the medium model reached the same optimum (objective 2,283,762,780, the native one) in 17.0 s and 19.5 s in two runs. That matches Node. A 50 ms timer on the page ticked on throughout, so the page never froze. The module compiles and starts in 50–60 ms once downloaded. The wasm heap grew to 16–89 MB depending on the model.

### What not to read into these numbers

- **One run at a fixed time limit says little.** CP-SAT's single-worker search is path-dependent. Native at 5 s once did *worse* on the medium model than wasm at 5 s. That is why the table above times the proof of the optimum over several seeds, rather than comparing objectives at a limit. Defaults like the 3-second Packer limit are not the yardstick here: they are optimistic even natively.
- **Native and wasm must be the same OR-Tools version.** The bot's pinned 9.15 against this 10.0 build gave ×3.6 on the small model, mostly version difference.
- **Deterministic time cannot be compared across the two.** For the same `max_deterministic_time`, wasm finished in a fraction of native's wall time and a much worse solution. Its work counter does not measure the same work.
- **Threads were not built.** The bot solves with one worker by default (`schedule_compute_workers = 1`), so single-threaded wasm is the like-for-like comparison. A pthreads build needs `SharedArrayBuffer`, so the page would have to be cross-origin isolated (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`). That was not tried here.

## What putting it in Shedry would take

### The page's security policy

`modules/schedule_web.py` sends `script-src 'self'`. This was checked in Chromium. Under it, both `WebAssembly.instantiateStreaming` and the fallback are refused ("violates the following Content Security Policy directive … 'unsafe-eval' is not an allowed source"). Adding **`'wasm-unsafe-eval'`** to `script-src` is enough. It allows compiling WebAssembly and nothing else: no `eval`, no inline script. The `.wasm` file itself is served as `application/wasm` by aiohttp's static route already: Python's `mimetypes` knows it.

### Where the model comes from

Three ways, in order of cost:

1. **The bot builds the model and the page solves it.** The bot writes `CpModelProto` bytes, as `capture.py` does, and the page solves them in a worker. The page then sends back the solution values, or the solution as times. Nothing is ported. It helps only while a page is open, e.g. for a "what if" preview before saving, or for taking a long solve off the bot for the user who is watching. A solution sent back is the user's own claim about the user's own schedule. If it has to be trusted, the bot can check it cheaply: fix the variables to those values (hint plus `fix_variables_to_their_hinted_value`) and let CP-SAT confirm it is feasible.
2. **Port the model builder to TypeScript.** The page then solves on its own from the tables it already holds. That means writing a second implementation of `create_model`, of routine and block expansion and of chunking, beside the vendored Python one, which this repository does not own. The two would drift.
3. **Run the Python scheduler itself in the browser through Pyodide.** There is no `ortools` wheel for it. PyPI has none for any version up to 10.0.0rc1, and Pyodide's recipes have none (they carry `highspy`, `scipy`, `osqp`, `cvxpy-base`). The `cp_model` Python package is a pybind11 extension over the C++ library. It would have to be built for Pyodide on top of a build like this one, and then the Python runtime comes on top of the 2.7 MB. Not tried.

### Stopping a solve

The scheduler stops a stage from another thread (`_solve_stage`'s watcher calls `stop_search()`). In a single-threaded build, `cpsat_solve` holds its worker until the solve ends. The page can only stop a solve with a time limit set beforehand, or with `worker.terminate()`, which also loses whatever had been found. A cooperative stop that keeps the best solution so far needs a flag shared with the solver while it runs, which means `SharedArrayBuffer` and cross-origin isolation again. An improving-solution callback has the same limit: a single-threaded solve cannot post anything until it returns.

## Ready-made ports

Two npm packages already ship CP-SAT as WebAssembly, both Apache-2.0 and both updated in December 2026. They were downloaded and read, **not run**:

- **`cpsat-js`** 1.6.0: CP-SAT only, about 6.1 MB wasm, in a portable and a pthreads variant. Its core is the same bytes-in, bytes-out `_solve(model, params)`, so it would take the bot's `CpModelProto` as is. It also has a TypeScript model builder.
- **`or-tools-wasm`** 2.2.1: more of OR-Tools (CP-SAT, routing, MathOpt, …). Its CP-SAT runtime alone is 7.3 MB, or 11.5 MB in the asyncify variant.

Building from upstream, as here, keeps the solver at a version chosen together with the bot's `ortools` pin, at the price of the workarounds above. A package saves the 25-minute build but brings its own OR-Tools version and its own release cycle.

## Reproducing

```bash
scripts/cpsat-wasm/build.sh /some/work/dir        # → /some/work/dir/out/cpsat.{mjs,wasm}
python scripts/cpsat-wasm/capture.py /tmp/m/medium 40 5 14
pip install ortools==10.0.0rc1                    # same version as the wasm, in a venv
python scripts/cpsat-wasm/bench.py optimum /tmp/m/medium/stage0.model.pb /some/work/dir/out/cpsat.mjs 5
python scripts/cpsat-wasm/bench.py limit   /tmp/m/medium/stage0.model.pb /some/work/dir/out/cpsat.mjs 15
```

`run_wasm.mjs` is the Node side of `bench.py`. `cpsat-worker.js` is the Web Worker that ran in Chromium.
