#!/usr/bin/env python3
"""Bounded real-ping plan for Peter/Ethan/Tony — plan only.

This script NEVER sends, claims, wakes or enables anything. It
prints the exact bounded plan to run AFTER merge + deploy +
per-agent install (disabled) + separate owner approval to enable
one agent at a time. Refuses to run without --dry-run.

Success criteria per agent: exactly one confirmation ping is
journaled, completed as no-effect and ACKed immediately; queue
snapshot after == before (pending/claimed unchanged) and
dead-letter count does not increase. Any deviation: stop, disable
that agent's hook definition, report counts — do not retry blind.
"""
import argparse
import json
import sys
import uuid

AGENTS = ("muse-peter", "muse-ethan", "muse-tony")


def build_plan(run_id):
    steps = [
        {"step": "snapshot_before",
         "action": "admin queues read: record totalPending, "
                   "totalClaimed, totalDeadLetter per agent"},
    ]
    for agent in AGENTS:
        steps += [
            {"step": "enable_one", "agent": agent,
             "action": "owner-approved: set enabled=true for this "
                       "agent only; others stay disabled"},
            {"step": "send_one_ping", "agent": agent,
             "action": "Hanah sends ONE message via send_routed.py",
             "report_kind": "confirmation",
             "task_id": f"ping-{run_id}-{agent}",
             "idempotency_key": str(uuid.uuid5(
                 uuid.NAMESPACE_DNS,
                 f"kanso-relay.ping:{run_id}:{agent}")),
             "expected": "journaled, no-effect completed, ACKed "
                         "immediately, no chat woken, no reply"},
            {"step": "verify_one", "agent": agent,
             "action": "within 120 s: agent queue pending=0 "
                       "claimed=0 for the ping; metrics show "
                       "claim confirmations=1 acked_immediately=1"},
            {"step": "disable_one", "agent": agent,
             "action": "set enabled=false again before the next "
                       "agent; hook definition stays installed"},
        ]
    steps += [
        {"step": "snapshot_after",
         "action": "admin queues read again; require pending and "
                   "claimed back to snapshot_before values and "
                   "totalDeadLetter unchanged (delta 0)"},
        {"step": "abort_rule",
         "action": "any residue, dead-letter increase, duplicate "
                   "wake or unexpected reply: stop the whole "
                   "plan, leave all definitions disabled, report "
                   "counts/timings/bounded IDs only"},
    ]
    return {
        "mode": "dry_run_plan_only",
        "sends_nothing": True,
        "enables_nothing": True,
        "agents": list(AGENTS),
        "pings_total": len(AGENTS),
        "bounds": {"per_agent_pings": 1, "verify_timeout_secs": 120,
                   "deadletter_delta_allowed": 0,
                   "queue_residue_allowed": 0},
        "preconditions": [
            "PR merged and trial-deployed on owner approvals",
            "per-agent install applied, definition disabled, "
            "dry-run inspected, token mode 600 verified",
            "registry trusted_senders includes muse-hanah and "
            "trusted_origins has the ping origin chat",
            "owner approval to enable one agent at a time",
        ],
        "steps": steps,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--run-id", default="manual")
    args = parser.parse_args(argv)
    if not args.dry_run:
        parser.error("plan only: pass --dry-run (sends/enables nothing)")
    print(json.dumps(build_plan(args.run_id), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
