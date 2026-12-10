#!/usr/bin/env bash
# KANSO Relay — SIMULATED Hatch hook runtime (M5 verification fixture).
#
# This file is NOT the real Hatch runtime. It exists only so the hook's
# `WAKE_COMMAND=hatch` path can be exercised end-to-end in a test run:
# it defines the three functions hook.sh expects from a runtime
# (`silent`, `log`, `wake`), and its `wake` delegates synchronously to
# the simulated worker (apps/hook/sim-worker.sh), blocking until the
# worker finishes — unlike the real runtime, whose wake() exits at
# once (ADR-0014); the synchronous behaviour here is a deliberate
# test-fixture difference, not the real contract.
#
# What this proves: hook.sh correctly calls the runtime's `wake`
# function with the payload, holds the flock for the whole synchronous
# wake, and records seen IDs only on success.
#
# What this does NOT prove: that the REAL Hatch runtime exposes a
# `wake` function callable this way, or that it blocks until the worker
# finishes. The real runtime is the harness stdout protocol
# (~/hooks/runtime/hatch_hook_runtime.sh defines `wake()`, which prints
# HATCH_HOOK_RESULT and exits at once; the harness reads the line and
# spawns the worker) — see ADR-0014. A real native wake end-to-end
# has since been verified PASS (WAKE-REUSE-2026-12-08, M-1/M-2 PASS);
# the earlier claim in this header that no runtime file defines `wake`
# and that real wake was still FAIL was wrong and is corrected here.
# This file remains a TEST FIXTURE only: its wake is synchronous
# (delegates to sim-worker.sh and blocks), unlike the real runtime,
# whose wake() exits immediately.
#
# Usage (test only):
#   HATCH_HOOK_RUNTIME=apps/hook/sim-runtime.sh \
#   WAKE_COMMAND=hatch SIM_WORKER_LOG=... KANSO_RELAY_TOKEN_FILE=... \
#   bash apps/hook/hook.sh --once
# The sim worker is located via SIM_WORKER_SH (default: sim-worker.sh
# next to this file); its token/log come from its own environment.
wake() { # $1 = title, $2 = payload JSON
  local _title="$1" payload="$2"
  local worker="${SIM_WORKER_SH:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/sim-worker.sh}"
  "$worker" "$payload"
}

silent() { printf '[sim-runtime] silent: %s\n' "$1" >&2; }
log() { printf '[sim-runtime] %s %s\n' "$1" "$2" >&2; }
