// Smallest possible bridge: CpModelProto bytes + SatParameters bytes in,
// CpSolverResponse bytes out. Everything else stays on the JS side.
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <string>

#include "ortools/sat/cp_model.pb.h"
#include "ortools/sat/cp_model_solver.h"
#include "ortools/sat/sat_parameters.pb.h"
#include "emscripten/emscripten.h"

static std::string g_result;

extern "C" {
EMSCRIPTEN_KEEPALIVE int cpsat_solve(const uint8_t* model, int model_len, const uint8_t* params, int params_len) {
  operations_research::sat::CpModelProto m;
  operations_research::sat::SatParameters p;
  if (!m.ParseFromArray(model, model_len) || !p.ParseFromArray(params, params_len)) return -1;
  const auto response = operations_research::sat::SolveWithParameters(m, p);
  g_result = response.SerializeAsString();
  return static_cast<int>(g_result.size());
}
EMSCRIPTEN_KEEPALIVE const char* cpsat_result() { return g_result.data(); }
}
