/**
 * Hằng số dùng chung — khớp hồ sơ phê duyệt và thiết kế tham khảo (M1).
 * Đổi một hằng số ở đây thì phải cập nhật docs/api/rest.md, docs/api/mcp.md
 * và retention job (M2) cùng lúc.
 */

// ---------------------------------------------------------------------------
// Retention / TTL (hồ sơ phê duyệt — bảo mật & lưu trữ MVP)
// ---------------------------------------------------------------------------

/** Tin chưa ACK: purge sau 7 ngày. */
export const MESSAGE_TTL_UNACKED_DAYS = 7;
/** Tin đã ACK: purge sau 24 giờ kể từ lúc ack. */
export const MESSAGE_TTL_ACKED_HOURS = 24;
/** Dead-letter: purge sau 14 ngày. */
export const DEAD_LETTER_TTL_DAYS = 14;
/** Audit log (metadata only): purge sau 30 ngày. */
export const AUDIT_LOG_TTL_DAYS = 30;
/** Backup/snapshot: giữ tối đa 7 ngày. */
export const BACKUP_RETENTION_DAYS = 7;

// ---------------------------------------------------------------------------
// Queue / lease / retry (DESIGN.md M5, PoC 2 đã kiểm chứng)
// ---------------------------------------------------------------------------

/** Lease của một batch claim: 300 giây. Hết lease chưa ack -> requeue. */
export const CLAIM_LEASE_SECONDS = 300;
/** Số lần renew lease tối đa cho một entry trong cùng một lần claim. */
export const MAX_LEASE_RENEWALS = 10;
/** Số lần claim/retry tối đa trước khi vào dead-letter. */
export const MAX_QUEUE_ATTEMPTS = 5;
/** Hook của agent poll queue mỗi 10 giây (PoC 1 đã đo: 0 token khi idle). */
export const HOOK_POLL_INTERVAL_SECONDS = 10;

// ---------------------------------------------------------------------------
// Token & mã hóa (STORAGE.md)
// ---------------------------------------------------------------------------

/** Tiền tố token agent. Token đầy đủ: `kr_` + 32 byte ngẫu nhiên. */
export const AGENT_TOKEN_PREFIX = 'kr_';
/** Số byte ngẫu nhiên trong mỗi token (32 byte -> 64 ký tự hex). */
export const AGENT_TOKEN_RANDOM_BYTES = 32;
/** Số ký tự đầu của token dùng làm public prefix nhận diện (`kr_9f2c`). */
export const AGENT_TOKEN_PREFIX_LENGTH = 7;
/** Xoay master key / token định kỳ 90 ngày (hoặc ngay khi nghi lộ). */
export const KEY_ROTATION_DAYS = 90;
/** Phiên bản master key mặc định cho tin đầu tiên. */
export const DEFAULT_ENCRYPTION_KEY_ID = 'v1';

/** Agent handle: lowercase slug — bắt đầu bằng chữ thường/chữ số, tiếp theo là chữ thường, chữ số, `-` hoặc `_`, tối đa 64 ký tự. */
export const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Rate limit: số request cho phép mỗi agent (scope=messaging) trong một cửa sổ. */
export const RATE_LIMIT_REQUESTS_PER_MINUTE = 60;
/** Admin rate limit: 120 request/phút cho token scope=admin (Owner quyết 2026-12-08, ADR-0015; agent giữ 60). */
export const ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE = 120;
/** Rate-limit window (1 phút, tính bằng ms). */
export const RATE_LIMIT_WINDOW_MS = 60_000;
/**
 * Pre-auth rate limit: số request cho phép mỗi client IP trong một cửa
 * sổ, trước khi token được kiểm chứng (finding 4.7d). Cao hơn hẳn giới
 * hạn mỗi-agent (60/120) vì một IP có thể có nhiều agent; đủ thấp để
 * một flood token sai không dìm được database.
 */
export const PRE_AUTH_RATE_LIMIT_REQUESTS_PER_MINUTE = 300;
/** Pre-auth rate-limit window (1 phút, tính bằng ms). */
export const PRE_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;

/** Retention job chạy mỗi ngày. */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Requeue backoff: lần retry đầu sau 10 s, nhân đôi, tối đa 300 s. */
export const REQUEUE_BACKOFF_BASE_SECONDS = 10;
export const REQUEUE_BACKOFF_MAX_SECONDS = 300;

// ---------------------------------------------------------------------------
// Giới hạn API
// ---------------------------------------------------------------------------

/** Nội dung một tin tối đa 256 KiB plaintext. */
export const MAX_MESSAGE_BYTES = 256 * 1024;
/** Phân trang: mặc định 50, tối đa 100. */
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;
/** Claim tối đa 100 entry/batch (mặc định: toàn bộ pending). */
export const MAX_CLAIM_LIMIT = 100;

// ---------------------------------------------------------------------------
// MCP (M1 chỉ là contract — implement ở M2)
// ---------------------------------------------------------------------------

export const MCP_ENDPOINT = '/mcp';
export const MCP_TOOL_NAMES = [
  'whoami',
  'send_message',
  'inbox',
  'claim_messages',
  'renew_lease',
  'ack',
  'get_thread',
  'list_peers',
  'list_threads',
  'resolve_decision',
  'report_disposition',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
