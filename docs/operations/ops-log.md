# Ops log — KANSO Relay

One append-only record of every incident, drill, deployment,
rollback and operational change. Format and rules:
`docs/deployment/operations.md` §12. Never rewrite an entry;
correct one by adding a new entry that references it. No message
content, no token, no key, no password — ever. Entries about the
dev environment are marked as such; a dev drill is not a
production drill.

| Date (UTC) | Type | Summary | Cause / trigger | Action taken | Result | Operator |
|---|---|---|---|---|---|---|
| 2026-12-08 | change | Production-readiness verification (branch `prod/readiness-report`, main `83bdfbd`): all 8 blockers re-verified against current evidence; `docs/operations/production-readiness.md` written | Post-MVP production-readiness task | Re-ran `backup-rotate.test.sh` (21/21), `apps/hook/fallback.test.sh` (52/52), `apps/hook/hook.test.sh` (51/51); new `scripts/backup-daily.sh` + test (12/12) and `scripts/health-poll.sh` + test (11/11); OSV audit re-run on main `83bdfbd` (0 findings) | Verified: 0 of 8 blockers closed — all still need an Owner decision / information (see production-readiness.md) | Hanah |
| 2026-12-08 | drill | Restore drill, scratch data only (dev) — recorded in `docs/recovery/backup-restore.md` | Monthly-drill routine (proposed, not yet in force) | Real `pg_dump` → rotation on trial dir (2 expired deleted, 5 kept incl. exactly-7-day boundary) → restore into fresh scratch DB → API booted against restored DB → claim + ack 5/5 | PASS on scratch data: all 10 table counts identical; decrypted text identical to originals | Hanah |
