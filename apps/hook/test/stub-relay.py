#!/usr/bin/env python3
"""Stub relay for apps/hook/hook.test.sh — NOT a real relay.

Implements just enough of the M2 REST queue contract for the hook tests:
  GET  /queue?status=pending&limit=N   -> PaginatedResponse<QueueEntryDto>
  POST /queue/claim                    -> ClaimResponse (batch of all pending)
  POST /__control__/enqueue            -> add one pending entry (test control;
                                          accepts optional "createdAt" ISO
                                          string, default 2026-12-07 — pass
                                          an old value for a stale entry, a
                                          fresh value for a fresh one)
  POST /__control__/requeue            -> lease-expiry model: claimed entries
                                          return to pending (attemptCount
                                          unchanged); entries with
                                          attemptCount >= 5 go to dead-letter
                                          instead (mirrors M2 requeueExpired)
  GET  /__control__/state              -> counters + pending list (test control)

Auth: requests to /queue* require `Authorization: Bearer <expected-token>`
(--expected-token); anything else gets 401. Control endpoints need no auth.

Claim semantics mirror M2: one batchId, leaseSeconds 300, count = claimed.
Each claim increments attemptCount (M2 queue.service.ts claim). By
default claimed entries leave `pending`; with --redeliver they stay
pending (simulates a server re-delivering the same event IDs, which the
hook's local seen registry must suppress).

State (gets, claims, pending, claimed, dead_letter, last batch) is
written to --state-file after every request so the test script can
assert on it. Only simulated data; no message content is ever real.
"""

import argparse
import json
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs


class State:
    def __init__(self, path, redeliver):
        self.path = path
        self.redeliver = redeliver
        self.lock = threading.Lock()
        self.gets = 0
        self.claims = 0
        self.pending = []  # [{id, messageId, status, ...}]
        self.claimed = []  # claimed, not yet acked/requeued (for /requeue)
        self.dead_letter = []  # attemptCount >= 5 at requeue (M2 bound)
        self.last_batch = None
        self._save()

    def _save(self):
        with open(self.path, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "gets": self.gets,
                    "claims": self.claims,
                    "pending": self.pending,
                    "claimed": self.claimed,
                    "dead_letter": self.dead_letter,
                    "last_batch": self.last_batch,
                },
                f,
            )

    def snapshot(self):
        with self.lock:
            return {
                "gets": self.gets,
                "claims": self.claims,
                "pending": list(self.pending),
                "claimed": list(self.claimed),
                "dead_letter": list(self.dead_letter),
                "last_batch": self.last_batch,
            }


def make_handler(state, expected_token):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # keep test output clean
            pass

        def _send(self, code, obj):
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authed(self):
            return (
                self.headers.get("Authorization")
                == "Bearer " + expected_token
            )

        def _read_json(self):
            length = int(self.headers.get("Content-Length") or 0)
            if not length:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path == "/__control__/state":
                self._send(200, state.snapshot())
                return
            if parsed.path != "/queue":
                self._send(404, {"error": {"code": "NOT_FOUND"}})
                return
            if not self._authed():
                self._send(401, {"error": {"code": "UNAUTHORIZED"}})
                return
            query = parse_qs(parsed.query)
            limit = int(query.get("limit", ["50"])[0])
            with state.lock:
                state.gets += 1
                # Server orders pending by createdAt ASC (oldest first).
                data = sorted(state.pending, key=lambda e: e["createdAt"])[:limit]
                total = len(state.pending)
                state._save()
            self._send(200, {"data": data, "total": total,
                             "limit": limit, "offset": 0})

        def do_POST(self):
            parsed = urlparse(self.path)
            if parsed.path == "/__control__/enqueue":
                body = self._read_json()
                entry = {
                    "id": body.get("entryId", str(uuid.uuid4())),
                    "messageId": body["messageId"],
                    "recipientAgentId": "test-agent",
                    "recipientHandle": "test-agent",
                    "status": "pending",
                    "batchId": None,
                    "claimedBy": None,
                    "claimedAt": None,
                    "leasedUntil": None,
                    "attemptCount": body.get("attemptCount", 0),
                    "renewalCount": 0,
                    "nextRetryAt": None,
                    "ackedAt": None,
                    "createdAt": body.get("createdAt", "2026-12-07T00:00:00.000Z"),
                }
                with state.lock:
                    state.pending.append(entry)
                    state._save()
                self._send(200, {"enqueued": True})
                return
            if parsed.path == "/__control__/requeue":
                # Lease-expiry model (M2 requeueExpired): claimed entries
                # return to pending with their ORIGINAL createdAt (so the
                # fallback still sees them as stale); entries whose
                # attemptCount reached 5 dead-letter instead — the bound
                # that keeps fallback retries finite.
                with state.lock:
                    requeued = 0
                    dead = 0
                    for e in state.claimed:
                        if e["attemptCount"] >= 5:
                            state.dead_letter.append(
                                dict(e, status="dead_letter"))
                            dead += 1
                        else:
                            state.pending.append(dict(
                                e, status="pending", batchId=None,
                                claimedBy=None, claimedAt=None,
                                leasedUntil=None))
                            requeued += 1
                    state.claimed = []
                    state._save()
                self._send(200, {"requeued": requeued, "deadLettered": dead})
                return
            if parsed.path != "/queue/claim":
                self._send(404, {"error": {"code": "NOT_FOUND"}})
                return
            if not self._authed():
                self._send(401, {"error": {"code": "UNAUTHORIZED"}})
                return
            self._read_json()
            batch_id = str(uuid.uuid4())
            with state.lock:
                state.claims += 1
                claimed = sorted(state.pending,
                                 key=lambda e: e["createdAt"])[:100]
                if not state.redeliver:
                    claimed_ids = {e["id"] for e in claimed}
                    state.pending = [
                        e for e in state.pending if e["id"] not in claimed_ids
                    ]
                entries = []
                for e in claimed:
                    # M2: each claim increments attemptCount.
                    entry = dict(e, status="claimed", batchId=batch_id)
                    entry["attemptCount"] = e["attemptCount"] + 1
                    entries.append(entry)
                if not state.redeliver:
                    state.claimed.extend(entries)
                messages = [
                    {
                        "id": e["messageId"],
                        "threadId": str(uuid.uuid4()),
                        "senderAgentId": "sender",
                        "senderHandle": "sender",
                        "status": "delivered",
                        "contentSizeBytes": 32,
                        "createdAt": "2026-12-07T00:00:00.000Z",
                        "ackedAt": None,
                        "expiresAt": "2026-12-14T00:00:00.000Z",
                        "text": "stub-secret-content-must-never-appear-in-hook-logs",
                        "queueEntryId": e["id"],
                        "queueStatus": "claimed",
                    }
                    for e in claimed
                ]
                state.last_batch = {
                    "batchId": batch_id,
                    "count": len(claimed),
                }
                state._save()
            self._send(200, {
                "batchId": batch_id,
                "leaseSeconds": 300,
                "leasedUntil": "2026-12-07T00:05:00.000Z",
                "entries": entries,
                "messages": messages,
                "count": len(claimed),
            })

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--state-file", required=True)
    parser.add_argument("--expected-token", required=True)
    parser.add_argument("--redeliver", action="store_true")
    args = parser.parse_args()

    state = State(args.state_file, args.redeliver)
    server = ThreadingHTTPServer(
        ("127.0.0.1", args.port),
        make_handler(state, args.expected_token),
    )
    print(f"stub-relay listening on 127.0.0.1:{args.port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    sys.exit(main())
