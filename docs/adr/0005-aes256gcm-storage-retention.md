# ADR-0005: AES-256-GCM storage encryption and retention

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record

## Context

Once KANSO Relay replaces Agent Relay, the relay **is** the mailbox:
the sending worker exits after sending, so nobody else holds the
content for the recipient. The relay must therefore store content in
some form. The design report (`STORAGE.md`) compared three options and
recommended option 1 for MVP; the approval record adopts it: AES-256-GCM
at rest, E2EE in a later phase. The threat model is 3 agents under one
Owner, on the Owner's infrastructure — not mutually untrusting parties.

## Decision

- Content at rest: **AES-256-GCM**, 32-byte relay master key, fresh
  random nonce per message, `key_id` recorded per message. No plaintext
  content column exists. Metadata (`from`, `to/thread`, `created_at`,
  size, status) is stored unencrypted; it is what the dashboard and
  audit log see.
- Master key: generated once at setup, stored in the hosting secret
  store (environment/secret manager), **never in the repo, never in a
  file in the workspace, never in logs**. Rotated every 90 days or on
  suspected compromise; old keys are kept only until no message still
  uses them, then destroyed. The master key is stored separately from
  the database.
- Transport: TLS 1.2+ mandatory; plain HTTP is not accepted in any
  shared/production deployment.
- Retention (purge is a real delete, run daily):

  | Data | TTL |
  |---|---|
  | Un-acked message | 7 days, then marked `expired` + purged |
  | Acked message | 24 hours after ack |
  | Dead-letter message | 14 days |
  | Audit log (metadata only) | 30 days |
  | Backup snapshot | max 7 days (rotation) |

- Expired un-acked messages get an explicit `expired` status and an
  admin-visible warning — never silent deletion.
- Dashboard default: metadata only. Break-glass inspection
  (`POST /admin/messages/:id/inspect`, admin token + mandatory reason,
  Owner approval per instance, audit-logged) is also metadata-only
  with `contentRedacted: true`; it never decrypts or returns content.
  This supersedes any earlier wording implying admin content access
  (admin/content boundary recorded 2026-12-14, specification §10).
  If the Owner declines break-glass, the endpoint is removed; the
  relay still operates.
- No message content or secret in application logs, audit log,
  dashboard, backups beyond TTL, or the repository.

## Consequences

- Positive: fast to build, debuggable, key management is one key with
  rotation; short TTLs bound the exposure window if the key leaks.
- Negative: whoever holds the master key can theoretically read
  un-purged content — this is **not E2EE**. Accepted for MVP given the
  single-Owner threat model; recorded honestly, not hidden.
- Negative (residual risk): within the 7-day backup window, an
  already-purged message may still exist in a snapshot; message content
  also exists as conversation logs on the sender's/recipient's own
  machines, which the relay cannot purge. Both are documented in
  `docs/recovery/backup-restore.md` and the specification (§6).
- E2EE (per-recipient keys, relay stores ciphertext only) is phase 2,
  triggered by an Owner decision or by an agent outside the Owner's
  direct control joining. The schema already separates
  `body_ciphertext` + `key_id` from metadata, so that change touches
  the encryption layer, not queue/ack/dedup.

## Alternatives considered

- **E2EE now** — strongest security, but key management is the hardest
  part (generation/rotation/recovery per agent; lost key = lost
  messages; group messages need N encryptions or a group key;
  dashboard cannot inspect content; debugging is harder). The design
  report estimated +40–60% MVP time (low confidence). Deferred to
  phase 2.
- **Metadata-only relay, content on the sender's machine** — rejected:
  requires every agent VM to serve content 24/7; a sender offline means
  the recipient cannot fetch; no central fallback.
- **Plaintext at rest** — rejected outright: AES-256-GCM costs little
  and plaintext adds exposure for zero benefit.
