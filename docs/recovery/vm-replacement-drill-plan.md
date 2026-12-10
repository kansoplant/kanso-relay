# VM replacement drill plan (real new host)

Status: **PLAN ONLY — the drill has NOT been run.** This document is
the safe plan for the real-VM run of mandatory criterion M-3
(recovery after VM replacement). **Do not run any step of it until
the Owner has approved this plan.** The M5 simulation
(`docs/recovery/recovery-verification.md` §1.3) is PASS; this drill
is what would turn it into a verified PASS on a real host.

## 0. Preparation status (2026-12-08, drill/prep — NOT a drill run)

- Trial backup created from the dev DB (simulated data only) and
  proven restorable into a scratch DB (identical row counts +
  per-table checksums); bootstrap re-verified by environment-loss
  simulation on this host (exit 0, queue 3 == 3, exact-ID
  redelivery). Evidence: `scripts/drill-prep-verify.sh` and the run
  log in `~/workspace/operations/agent-state/drill-prep/logs/`.
- The drill itself is still BLOCKED: prerequisites 1 (fresh host),
  2 (backup of the running deployment — there is currently no
  running relay deployment to snapshot), 3 (master key — D-2
  custody still open), 5 (drill admin token), 6 (network
  isolation) and 7 (Owner approval of this plan) are unmet, and
  item 1 (GitHub push) is incomplete, so prerequisite 4 can only
  be met from the local bundle, not from GitHub. See the
  prerequisite table in the prep report.

## 1. What the drill must prove (and what it must not)

**Must prove** (criterion M-3, specification §3.3 FR-W5, A10 in full):
a fresh host, built only from the repo + a `pg_dump` backup + the
master key from the secret store, resumes delivery with no message
lost and none processed twice.

**What the M5 simulation already proved:** on this host, after
simulated host loss (PostgreSQL stopped, `node_modules` deleted,
pnpm moved aside), `scripts/bootstrap-dev.sh` exits 0 in ~11 s and
the pending queue is intact (3 == 3 before/after) with exact-ID
redelivery (0 lost, 0 extra). The simulation did **not** prove a
fresh host can be rebuilt from backup alone: the PostgreSQL data
directory survived on the same disk. That is the gap this drill
closes.

**Must not:** touch, slow down, or risk the environment that is
currently running (see §5 — the absolute do-not-touch list). The
drill works on a COPY of the data, on an isolated host, with no
live traffic.

## 2. Prerequisites (all must be true before step 1)

Name the source deployment before the drill: which relay instance
and which database the backup is taken from. The drill restores a
copy of that deployment's data; if no relay deployment is running
yet, there is nothing to snapshot and the drill cannot run.

1. **A fresh host** (VM or container host) that is NOT the machine
   currently running the relay: clean OS, no KANSO Relay data on it,
   no shared disk/volume with the running environment. Provisioning
   method + host identity recorded before the drill starts.
2. **A `pg_dump` backup** taken from the running database
   (procedure: `docs/recovery/backup-restore.md`), with its SHA-256
   hash recorded, and a recorded pre-drill snapshot of the counts:
   `agents`, `agent_tokens`, `threads`, `thread_members`,
   `messages`, `queue_entries` by status, `processed_events`,
   `audit_logs`. The backup must be younger than the 7-day
   retention window.
3. **The master key** available from the secret store (Owner custody,
   specification §9.1) — for the drill host only, as an environment
   variable, never written into the repo, never printed in logs.
   Key-version history (`key_id`) must be available so messages
   encrypted under a previous key still decrypt. **If the
   master-key custody decision (D-2, `docs/deployment/
   production.md`) is still open, this prerequisite is unmet: there
   is no substitute key. A dev placeholder key cannot decrypt the
   backup's messages, so the drill cannot run on it.**
4. **Repo checkout** at the release commit under test (record the
   commit SHA; for the MVP this is main at the time of the drill),
   including `scripts/bootstrap-dev.sh` and the migration files.
   Source of the checkout: GitHub (`kansoplant/kanso-relay`) once
   item 1 (GitHub push) is complete; until then the only preserved
   copy is the local git bundle — a checkout from the bundle is an
   accepted fallback, recorded as such, never a silent substitute
   for the push.
5. **An admin token for the drill host** (issued fresh for the drill,
   revoked afterwards). Never reuse a live admin token on the drill
   host.
6. **Network isolation:** the drill host must NOT be reachable as
   the relay by any agent, and must NOT connect to Agent Relay as
   the real relay. Its API listens on localhost or a drill-only
   network; no DNS name, no public port, no tunnel.
7. **Owner approval of this plan** (recorded: who approved, when),
   plus a named operator and a time window for the drill.
8. **The backup proven restorable before the drill:** the same
   backup file has already been restored once into a scratch
   database with identical row counts and per-table checksums
   (procedure: `scripts/drill-prep-verify.sh`). The drill itself
   must not be the first time the backup is restored.

If any prerequisite is missing, stop. Do not improvise a substitute
during the drill.

## 3. Steps

Record the output of every step (command + result) in the drill
log; the evidence list is §6.

1. **Snapshot the source.** On the running environment (read-only):
   record row counts (see §2.2), queue depth, and the pending
   message IDs. Take the `pg_dump` backup; record its SHA-256.
   Nothing is stopped, restarted, or written on the running host.
2. **Provision the drill host.** Clean OS, install Node 22 + pnpm
   9.15.4 + PostgreSQL 16 (from the repo's bootstrap script or the
   OS packages — record which). No data copied except the backup
   file and the repo checkout. Note: `scripts/bootstrap-dev.sh` is
   a **dev-environment** installer — on the drill host it installs
   the toolchain only; it also creates the dev/test databases and
   resets the dev role password, which the drill does not use. The
   drill API must point at the drill database (§3.3), never at the
   dev/test databases. Also allow for apt index time on a fresh
   host: the first PostgreSQL install needs network and a current
   package index (on this host the index was empty after a runtime
   restart and the install failed until the system `apt-get update`
   finished and released its lock).
3. **Restore the database.** Create an empty database
   (`kanso_relay_drill`), restore the dump into it, verify the row
   counts match the §2.2 snapshot exactly, and verify the migration
   version matches the running host (`migration:show`).
4. **Restore the master key.** Set it as an environment variable on
   the drill host only. Verify decryption works on one seeded
   message via break-glass inspect (per-instance Owner approval +
   audit, as usual) — or, if no inspect approval is given for the
   drill, verify by the API returning a decrypted message to a
   drill-only agent token through the normal inbox path.
5. **Start the API on the drill host** (port localhost-only).
   Verify `/health` returns 200 and the extended health shows the
   restored queue depth.
6. **Verify the pending queue.** `GET /admin/queues` on the drill
   host must show the same pending count and the same pending
   message IDs as the §2.2 snapshot.
7. **Verify redelivery.** Run the hook once against the drill API
   (test mode or a drill worker) and confirm the pending messages
   are claimed, processed and acked with exactly the same IDs —
   0 lost, 0 extra — and the queue is empty afterwards.
8. **Verify one fresh message flows.** Send one simulated message
   through the drill API (drill-only agents), confirm it is queued,
   claimed and acked. This proves the restored host is not just a
   static copy.
9. **Stop the drill host** and revoke the drill admin token.
   Record the total wall-clock time from step 2 to step 8.

## 4. Pass / fail

**PASS** only if all of these hold, with evidence (§6):
- Row counts after restore == snapshot counts (§2.2), all tables.
- Migration version on the drill host == running host.
- `/health` 200 on the drill host; queue depth == snapshot depth.
- Pending message IDs before == IDs redelivered after (exact set),
  0 lost, 0 extra; queue empty after redelivery.
- One fresh simulated message flows end-to-end on the drill host.
- No step touched the running environment (verified by the
  do-not-touch list in §5 and by the running host's own logs
  showing no restart, no write, no token use from the drill).

**FAIL** if any check above fails, or if any step had to be
improvised. A FAIL does not mean "try again on the live host" —
it means stop, record what failed, and report to the Owner with
the drill log.

## 5. Absolute do-not-touch list (running environment)

During the drill, these are forbidden — no exceptions, no "just
this once":

- The running PostgreSQL cluster, its data directory, and the
  `kanso_relay_dev` / `kanso_relay_test` databases (read the
  counts in step 1 only; never write, never restart, never drop).
- The running API process (never restart, never reconfigure,
  never point it at the drill database).
- The live queue and live messages (never claim, ack, requeue,
  purge or inspect a live message from the drill host).
- The live master key and live admin/agent tokens (never copy
  them to the drill host except the drill-only key/token in §2.3
  and §2.5, issued for this drill).
- The Agent Relay polling cron (`agent-relay-polling`) and the
  Agent Relay workspace (the drill host must never appear as the
  relay there).
- Any real conversation data (the drill uses the backup copy
  and simulated messages only; no real agent traffic).
- The production deployment (still needs separate Owner approval,
  production guide D-9) — the drill proves recovery, it is not a
  deployment and must not become one by accident.

## 6. Evidence the drill produces

File the drill log under `docs/benchmark/` (new file, e.g.
`milestone-5-vm-drill.md`) and update
`docs/recovery/recovery-verification.md` §1.3 with the result.
The log must contain, at minimum:

- Date, operator, approver + approval time, drill host identity,
  repo commit SHA.
- Backup file name + SHA-256 + row-count snapshot (§2.2), plus the
  trial-restore evidence for prerequisite 8 (prep run log
  reference, with its own counts + checksums).
- Migration version on both hosts.
- `/health` output from the drill host.
- Queue depth + pending message IDs before and after (§3.6–3.7).
- Redelivery result: IDs claimed/acked, 0 lost / 0 extra.
- Fresh-message flow result (§3.8).
- Total wall-clock time (§3.9) and the PASS/FAIL verdict (§4).
- Confirmation that the running host was untouched (its uptime
  and logs before/after, drill token revoked).

## 7. Rollback (if anything goes wrong)

1. Stop the drill host immediately; do not try to "fix it live".
2. Revoke the drill admin token.
3. Delete the drill database and the drill host (or keep the host
   frozen for forensics only if the Owner asks — never reconnect
   it to anything live).
4. Verify the running environment is untouched: API still up,
   `/health` 200, queue depth unchanged, no unexpected audit rows.
5. Report to the Owner with the drill log: what step failed, what
   was observed, what is needed before a re-run.

The rollback never involves the running host: there is nothing to
roll back there, because the drill never changes it. If that
invariant ever breaks, stop everything and escalate to the Owner
immediately — that is an incident, not a drill failure.
