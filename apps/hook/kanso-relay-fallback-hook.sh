#!/usr/bin/env bash
# KANSO Relay — Fallback hook wrapper (installed as
# ~/hooks/scripts/kanso-relay-fallback-hook.sh).
#
# SOURCE OF TRUTH: this file in the kanso-relay repo
# (apps/hook/kanso-relay-fallback-hook.sh). Never edit the installed copy
# in ~/hooks/scripts/ directly — edit here, then reinstall (copy or
# symlink) so the repo stays the single source of truth.
#
# What it does: the same as the primary wrapper
# (apps/hook/kanso-relay-hook.sh) — sets the environment the Hatch hook
# runtime cannot carry (a hook definition has no `env` field) and execs
# the repo hook (apps/hook/hook.sh --once) — but forces FALLBACK mode
# (HOOK_FALLBACK_MODE=1, ADR-0016): the hook claims + wakes ONLY when
# the oldest pending entry is older than HOOK_STALE_AFTER_SECONDS
# (default 60 s). While the primary hook is healthy it claims every
# batch within ~10 s, so the fallback stays silent and costs zero quota;
# it only spends a worker turn when the primary has missed >= 6 polls.
#
# The fallback MUST share the primary's HOOK_BASE_DIR (same lock and
# seen file) and the same token file: sharing the lock/seen is what
# keeps the fallback from racing the primary, and the claim on the
# server is atomic either way. Never point the fallback at a separate
# state dir.
#
# Install (starts DISABLED — see docs/deployment/native-hook.md §6):
#   cp apps/hook/kanso-relay-fallback-hook.sh ~/hooks/scripts/kanso-relay-fallback-hook.sh
#   chmod +x ~/hooks/scripts/kanso-relay-fallback-hook.sh
#   # or: ln -sf "$PWD/apps/hook/kanso-relay-fallback-hook.sh" ~/hooks/scripts/kanso-relay-fallback-hook.sh
#   # then register ~/hooks/definitions/kanso-relay-fallback-hook.json
#   # (starts DISABLED; dry-run first, enable only after the dry-run
#   # is inspected — same procedure as the primary hook).
#
# Environment (all optional — defaults shown; the harness may preset
# HATCH_HOOK_RUNTIME and HATCH_HOOK_DRY_RUN, which are honoured):
#   KANSO_RELAY_URL          relay base URL (default http://localhost:3000)
#   KANSO_RELAY_TOKEN_FILE   file holding the agent Bearer token, mode 600
#                            (default ~/.config/kanso-relay/token)
#   HOOK_BASE_DIR            per-agent state dir — SAME as the primary hook
#                            (default ~/.kanso-relay/hook)
#   KANSO_RELAY_FALLBACK_HOOK_SH
#                            path to the repo hook.sh (default:
#                            ~/workspace/projects/kanso-relay/apps/hook/hook.sh,
#                            i.e. the main checkout; point it at a worktree
#                            path only while verifying an unmerged branch)
#   HOOK_STALE_AFTER_SECONDS staleness threshold (default 60)
#   WAKE_COMMAND             forced to `hatch` (the runtime's wake)
#   HATCH_HOOK_RUNTIME       default ~/hooks/runtime/hatch_hook_runtime.sh
#                            when the harness has not set it
set -euo pipefail

export KANSO_RELAY_URL="${KANSO_RELAY_URL:-http://localhost:3000}"
export KANSO_RELAY_TOKEN_FILE="${KANSO_RELAY_TOKEN_FILE:-$HOME/.config/kanso-relay/token}"
export HOOK_BASE_DIR="${HOOK_BASE_DIR:-$HOME/.kanso-relay/hook}"
export HOOK_FALLBACK_MODE=1
export HOOK_STALE_AFTER_SECONDS="${HOOK_STALE_AFTER_SECONDS:-60}"
export WAKE_COMMAND=hatch
export HATCH_HOOK_RUNTIME="${HATCH_HOOK_RUNTIME:-$HOME/hooks/runtime/hatch_hook_runtime.sh}"

HOOK_SH="${KANSO_RELAY_FALLBACK_HOOK_SH:-$HOME/workspace/projects/kanso-relay/apps/hook/hook.sh}"
if [ ! -x "$HOOK_SH" ]; then
  echo "kanso-relay-fallback-hook: repo hook not found or not executable: $HOOK_SH" >&2
  echo "kanso-relay-fallback-hook: set KANSO_RELAY_FALLBACK_HOOK_SH to the hook.sh path" >&2
  exit 2
fi

exec "$HOOK_SH" --once
