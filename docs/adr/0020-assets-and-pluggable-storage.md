# ADR-0020: Asset references with pluggable binary storage

- Status: Accepted (Owner direction 2026-12-15; implementation defaults recorded below)
- Deciders: Owner (anh Trần)
- Related: ADR-0005 (encryption and retention), ADR-0019 (multipart messages), post-MVP roadmap M7

## Context

Images and files require binary storage, but the physical destination may be a
local volume during trial and S3, MinIO, NAS-backed storage or another provider
later. Relay must exchange attachments without becoming a Google Drive-like
document-management system.

Chat systems commonly separate message/attachment metadata from binary
storage. A known failure mode is publishing a message before its remote object
is readable, producing a valid-looking attachment that returns 404.

## Decision

- An `assets` module owns asset metadata and lifecycle. Messages refer to an
  opaque KANSO `assetId`; they never use a physical path, bucket key, temporary
  signed URL or provider file ID as identity.
- Binary access is behind a storage adapter with put, read/stat and delete
  operations plus an optional short-lived download URL. Local/volume storage
  is implemented first; production provider selection is deferred.
- Managed assets follow an upload, validation and readiness lifecycle. A
  message may reference an asset only after size, checksum and declared type
  verification succeeds and the asset is readable in `ready` state.
- Relay authorises asset access through message/thread membership. Storage
  adapters do not implement application access policy.
- Managed attachment bytes are encrypted at rest; only the crypto/asset path
  handles encryption material. Storage adapters receive no master key.
- Asset retention, orphan cleanup and deletion are explicit. Operational
  backup/recovery covers both database metadata and blob bytes from a
  compatible recovery point.
- External document references (for example Google Drive) are a separate
  content/reference type. Relay does not automatically copy, organise or make
  those resources public.
- Folders, document versions, collaborative editing, content classification,
  approval workflows and long-term records management remain out of scope.

## Accepted M7 defaults

- Maximum 50 MiB per file and 10 asset parts per message.
- Images, video, audio, PDF, Office documents, text formats and ZIP are
  accepted only when content sniffing matches the declared MIME type.
- Uploads are chunked/resumable; incomplete or unverified assets cannot attach.
  Upload, completion verification and download are bounded streams: exact
  chunk-size enforcement before/during body consumption, one chunk in memory
  at a time, and a configurable concurrent-stream cap.
- Unattached assets expire after 24 hours. Attached assets follow message
  retention; when the last linked message is purged, retention expires the
  asset and deletes its chunks in the same run (bounded, retryable cleanup).
- Asset bytes use a separate AES-256-GCM key ring (`ASSET_MASTER_KEY`,
  `ASSET_KEY_ID`, optional `ASSET_PREVIOUS_KEYS`) so keys can rotate without
  reusing the message master key. Each chunk is encrypted before storage,
  with asset id and chunk index as authenticated additional data; there is
  no plaintext staging area on the asset volume.
- A complete backup is a paired set: PostgreSQL dump, encrypted asset
  archive and SHA-256 manifest, taken at one quiesced point in time and
  restored/drill-tested together. Keys remain outside the backup.
- Download streams through Relay after owner/thread-membership authorisation.
  Signed URLs are optional future adapter capability, not message identity.

## Consequences

- Storage can move from a local volume to S3-compatible infrastructure without
  changing canonical messages.
- Upload is a multi-step operation and requires cleanup for failed or abandoned
  assets.
- Database-only backup is no longer sufficient after M7; recovery tests must
  include blob data and integrity hashes.
- File access stays consistent with Relay membership even when the storage
  provider can generate direct download URLs.

## Alternatives considered

- **Store binary/base64 in message JSON or PostgreSQL message rows.** Rejected:
  inflates queue/API payloads and couples delivery to large-object handling.
- **Store permanent public URLs in messages.** Rejected: URLs leak access,
  expire or change provider, and bypass Relay authorisation.
- **Require one storage provider now.** Rejected: trial and production have
  different operational needs; the adapter boundary is enough for M7 design.
- **Build folders and document lifecycle into Relay.** Rejected: duplicates
  Drive/SharePoint/Nextcloud responsibilities and violates Relay's scope.
