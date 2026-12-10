#!/usr/bin/env bash
# slow-wake.sh — blocking WAKE_COMMAND for the M5 busy-worker run.
#
# Simulates a synchronous worker run: sleeps M5_SLOW_WAKE_SECONDS, then
# records the wake payload exactly the way the hook's test mode does
# (append to results/wakes.jsonl), and logs wake start/end epoch-ms to
# state/wake-timings.jsonl so the spec can prove serialisation
# (wake 2 starts only after wake 1 ends). All data is simulated.
#
# The hook invokes it as: slow-wake.sh '<payload-json>' with
# HOOK_BASE_DIR set (see apps/hook/hook.sh dispatch_wake + ADR-0011:
# the hook holds the worker flock for the whole cycle, wake included).
set -u

payload="${1:-}"
dir="${HOOK_BASE_DIR:?HOOK_BASE_DIR is not set}"
seconds="${M5_SLOW_WAKE_SECONDS:-20}"

mkdir -p "$dir/results" "$dir/state"
start_ms="$(date +%s%3N)"
printf '{"event":"wake_start","at_ms":%s}\n' "$start_ms" >> "$dir/state/wake-timings.jsonl"
sleep "$seconds"
end_ms="$(date +%s%3N)"
printf '%s\n' "$payload" >> "$dir/results/wakes.jsonl"
printf '{"event":"wake_end","at_ms":%s}\n' "$end_ms" >> "$dir/state/wake-timings.jsonl"
