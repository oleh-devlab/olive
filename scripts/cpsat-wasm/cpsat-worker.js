// A Web Worker that solves one model off the page thread. The page posts
// { model, params } as Uint8Arrays (CpModelProto, SatParameters) and gets the
// CpSolverResponse bytes back. This is what ran in Chromium for the report.
import createModule from "./cpsat.mjs";
onmessage = async ({ data: { model, params } }) => {
  try {
    const t0 = performance.now();
    const M = await createModule();
    const load = performance.now() - t0;
    const put = (b) => { const p = M._malloc(b.length); M.HEAPU8.set(b, p); return p; };
    const t1 = performance.now();
    const len = M._cpsat_solve(put(model), model.length, put(params), params.length);
    const solve = performance.now() - t1;
    const ptr = M._cpsat_result();
    postMessage({ ok: true, load, solve, response: M.HEAPU8.slice(ptr, ptr + len) });
  } catch (e) { postMessage({ ok: false, error: String(e) }); }
};
