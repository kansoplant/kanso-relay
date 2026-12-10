#!/usr/bin/env bash
# KANSO Relay — Native Hook wrapper (installed as ~/hooks/scripts/kanso-relay-hook.sh).
#
# SOURCE OF TRUTH: this file in the kanso-relay repo
# (apps/hook/kanso-relay-hook.sh). Never edit the installed copy in
# ~/hooks/scripts/ directly — edit here, then reinstall (copy or
# symlink) so the repo stays the single source of truth.
#
# What it does: sets the environment the Hatch hook runtime cannot
# carry (a hook definition has no `env` field — see
# ~/hooks/definitions/poc-gateway-batch.json for the schema), then
# execs the repo hook (apps/hook/hook.sh --once). The harness invokes
# this wrapper every poll_interval_secs (10 s) with HATCH_HOOK_RUNTIME
# pointing at ~/hooks/runtime/hatch_hook_runtime.sh; the hook's
# `wake` prints HATCH_HOOK_RESULT and the harness spawns the worker.
# No token is embedded here: the token lives in a mode-600 file
# (KANSO_RELAY_TOKEN_FILE) and hook.sh reads it from there.
#
# Install:
#   cp apps/hook/kanso-relay-hook.sh ~/hooks/scripts/kanso-relay-hook.sh
#   chmod +x ~/hooks/scripts/kanso-relay-hook.sh
#   # or: ln -sf "$PWD/apps/hook/kanso-relay-hook.sh" ~/hooks/scripts/kanso-relay-hook.sh
#   # then register ~/hooks/definitions/kanso-relay-hook.json (starts DISABLED;
#   # dry-run first, enable only after the dry-run is inspected).
#
# Environment (all optional — defaults shown; the harness may preset
# HATCH_HOOK_RUNTIME and HATCH_HOOK_DRY_RUN, which are honoured):
#   KANSO_RELAY_URL          relay base URL (default http://localhost:3000)
#   KANSO_RELAY_TOKEN_FILE   file holding the agent Bearer token, mode 600
#                            (default ~/.config/kanso-relay/token)
#   HOOK_BASE_DIR            per-agent state dir (default ~/.kanso-relay/hook)
#   KANSO_RELAY_HOOK_SH      path to the repo hook.sh (default:
#                            ~/workspace/projects/kanso-relay/apps/hook/hook.sh,
#                            i.e. the main checkout; point it at a worktree
#                            path only while verifying an unmerged branch)
#   WAKE_COMMAND             forced to `hatch` (the runtime's wake)
#   HATCH_HOOK_RUNTIME       default ~/hooks/runtime/hatch_hook_runtime.sh
#                            when the harness has not set it
set -euo pipefail

export KANSO_RELAY_URL="${KANSO_RELAY_URL:-http://localhost:3000}"
export KANSO_RELAY_TOKEN_FILE="${KANSO_RELAY_TOKEN_FILE:-$HOME/.config/kanso-relay/token}"
export HOOK_BASE_DIR="${HOOK_BASE_DIR:-$HOME/.kanso-relay/hook}"
export WAKE_COMMAND=hatch
export HATCH_HOOK_RUNTIME="${HATCH_HOOK_RUNTIME:-$HOME/hooks/runtime/hatch_hook_runtime.sh}"

HOOK_SH="${KANSO_RELAY_HOOK_SH:-$HOME/workspace/projects/kanso-relay/apps/hook/hook.sh}"
if [ ! -x "$HOOK_SH" ]; then
  echo "kanso-relay-hook: repo hook not found or not executable: $HOOK_SH" >&2
  echo "kanso-relay-hook: set KANSO_RELAY_HOOK_SH to the hook.sh path" >&2
  exit 2
fi

exec "$HOOK_SH" --once
