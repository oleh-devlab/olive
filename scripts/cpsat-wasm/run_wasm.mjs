// node run_wasm.mjs <glue.mjs> <model.pb> <params.pb> <out.pb>   (glue = our own em++ build)
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [glue, modelPath, paramsPath, outPath] = process.argv.slice(2);
const t0 = performance.now();
const M = await (await import(pathToFileURL(glue).href)).default();
const tLoad = performance.now() - t0;
const put = (bytes) => { const p = M._malloc(bytes.length); M.HEAPU8.set(bytes, p); return [p, bytes.length]; };
const [mp, ml] = put(readFileSync(modelPath));
const [pp, pl] = put(readFileSync(paramsPath));
const t1 = performance.now();
const len = M._cpsat_solve(mp, ml, pp, pl);
const tSolve = performance.now() - t1;
const ptr = M._cpsat_result();
writeFileSync(outPath, M.HEAPU8.slice(ptr, ptr + len));
console.log(JSON.stringify({ load_ms: Math.round(tLoad), solve_ms: Math.round(tSolve), heap_mb: Math.round(M.HEAPU8.length / 2 ** 20) }));
