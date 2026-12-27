# Endpoint matrix — mức xác thực theo route (ADR-0028)

Nguồn sự thật là `apps/api/src/identity/endpoint-matrix.ts`; bảng này
sinh từ file đó và test quét `endpoint-matrix.spec.ts` fail-closed khi
có route chưa phân loại, trùng, hoặc action nhạy cảm lệch decorator.

- `public`: không cần phiên (chỉ các route liệt kê).
- `auth-flow`: luồng xác thực (đăng nhập, step-up Gate A, mở khóa mềm,
  xác nhận mã đăng nhập) — vẫn qua allowlist/CSRF/rate-limit của lớp bọc.
- `session`: cần phiên hợp lệ + Gate A (assurance theo phiên với vai
  đặc quyền) + không bị khóa mềm 60 phút. Chat/Monitor thuộc nhóm này:
  không cần proof tươi 5 phút.
- `sensitive`: session + Gate B — xác nhận một lần gắn đúng action +
  payload, tối đa 2 phút, chống replay (kể cả xem Nhật ký kiểm toán).
- `token`: bề mặt Bearer agent/admin/viewer — loại credential riêng,
  không dùng phiên người; dual credential bị từ chối.

| Method | Path | Level | Action |
|---|---|---|---|
| GET | `/health` | public | — |
| POST | `/identity/invites/accept/google/complete` | public | — |
| POST | `/identity/invites/accept/google/start` | public | — |
| POST | `/identity/invites/accept/password` | public | — |
| POST | `/identity/invites/accept/preview` | public | — |
| GET | `/identity/sign-in-capabilities` | public | — |
| ALL | `/api/auth/*path` | auth-flow | — |
| POST | `/identity/session/unlock` | auth-flow | — |
| POST | `/identity/sign-in/verify-code` | auth-flow | — |
| POST | `/identity/step-up` | auth-flow | — |
| GET | `/human/:mode/:threadId/activity` | session | — |
| GET | `/human/:mode/:threadId/messages` | session | — |
| GET | `/human/assets/:assetId/download` | session | — |
| GET | `/human/messages` | session | — |
| GET | `/human/monitor` | session | — |
| POST | `/human/threads` | session | — |
| POST | `/human/threads/:threadId/messages` | session | — |
| POST | `/human/assets/uploads` | session | — |
| PUT | `/human/assets/:id/chunks/:index` | session | — |
| POST | `/human/assets/:id/complete` | session | — |
| GET | `/human/assets/:id` | session | — |
| POST | `/identity/active-organization` | session | — |
| GET | `/identity/capabilities` | session | — |
| GET | `/identity/invites` | session | — |
| GET | `/identity/invites/:inviteId` | session | — |
| GET | `/identity/mail-health` | session | — |
| GET | `/identity/me` | session | — |
| GET | `/identity/members` | session | — |
| GET | `/identity/members/:userId/grants` | session | — |
| GET | `/identity/routing` | session | — |
| POST | `/identity/session/activity` | session | — |
| GET | `/identity/sessions` | session | — |
| GET | `/identity/settings/agents` | session | — |
| GET | `/identity/settings/agents/:agentId` | session | — |
| GET | `/identity/settings/agents/:agentId/tokens` | session | — |
| GET | `/identity/settings/allowlist` | session | — |
| GET | `/identity/settings/profile` | session | — |
| PATCH | `/identity/settings/profile` | session | — |
| GET | `/identity/settings/system-security` | session | — |
| GET | `/identity/threads` | session | — |
| GET | `/identity/threads/:threadId/viewers` | session | — |
| POST | `/identity/invites` | sensitive | invite.create |
| DELETE | `/identity/invites/:inviteId` | sensitive | invite.revoke |
| POST | `/identity/invites/:inviteId/resend` | sensitive | invite.resend |
| POST | `/identity/members/:userId/grants` | sensitive | member.grant.create |
| DELETE | `/identity/members/:userId/grants/:grantId` | sensitive | member.grant.revoke |
| POST | `/identity/members/:userId/lock` | sensitive | member.lock |
| POST | `/identity/members/:userId/role` | sensitive | member.role.change |
| POST | `/identity/members/:userId/sessions/revoke` | sensitive | member.sessions.revoke |
| POST | `/identity/members/:userId/unlock` | sensitive | member.unlock |
| POST | `/identity/sensitive-confirmations` | sensitive | sensitive-confirmation.create |
| POST | `/identity/sessions/:sessionId/revoke` | sensitive | session.revoke |
| POST | `/identity/sessions/revoke-others` | sensitive | session.revoke-others |
| POST | `/identity/settings/agents` | sensitive | agent.create |
| POST | `/identity/settings/agents/:agentId/reactivate` | sensitive | agent.reactivate |
| POST | `/identity/settings/agents/:agentId/suspend` | sensitive | agent.suspend |
| POST | `/identity/settings/agents/:agentId/tokens` | sensitive | agent-token.issue |
| POST | `/identity/settings/allowlist` | sensitive | allowlist.add |
| DELETE | `/identity/settings/allowlist/:senderId/:recipientId` | sensitive | allowlist.remove |
| GET | `/identity/settings/audit-logs` | sensitive | audit-logs.view |
| POST | `/identity/settings/profile/change-password` | sensitive | profile.password.change |
| POST | `/identity/settings/profile/totp/backup-codes` | sensitive | profile.backup-codes.regenerate |
| POST | `/identity/settings/profile/totp/disable` | sensitive | profile.totp.disable |
| POST | `/identity/settings/tokens/:tokenId/revoke` | sensitive | agent-token.revoke |
| POST | `/identity/settings/tokens/:tokenId/rotate` | sensitive | agent-token.rotate |
| GET | `/admin/agents` | token | — |
| POST | `/admin/agents` | token | — |
| GET | `/admin/agents/:agentId/tokens` | token | — |
| POST | `/admin/agents/:agentId/tokens` | token | — |
| GET | `/admin/agents/:id` | token | — |
| PATCH | `/admin/agents/:id` | token | — |
| GET | `/admin/allowlist` | token | — |
| POST | `/admin/allowlist` | token | — |
| DELETE | `/admin/allowlist/:senderId/:recipientId` | token | — |
| GET | `/admin/audit-logs` | token | — |
| GET | `/admin/health` | token | — |
| POST | `/admin/messages/:id/inspect` | token | — |
| POST | `/admin/messages/:id/purge` | token | — |
| GET | `/admin/queues` | token | — |
| GET | `/admin/queues/dead-letter` | token | — |
| POST | `/admin/retention/run` | token | — |
| GET | `/admin/threads` | token | — |
| GET | `/admin/threads/:id` | token | — |
| GET | `/admin/threads/:id/messages` | token | — |
| POST | `/admin/tokens/:tokenId/revoke` | token | — |
| POST | `/admin/tokens/:tokenId/rotate` | token | — |
| GET | `/admin/viewer-tokens/:agentId` | token | — |
| POST | `/admin/viewer-tokens/:agentId` | token | — |
| GET | `/admin/viewer-tokens/:tokenId/grants` | token | — |
| POST | `/admin/viewer-tokens/:tokenId/grants` | token | — |
| PATCH | `/admin/viewer-tokens/:tokenId/grants/:threadId/revoke` | token | — |
| POST | `/admin/viewer-tokens/:tokenId/revoke` | token | — |
| GET | `/assets/:id` | token | — |
| PUT | `/assets/:id/chunks/:index` | token | — |
| POST | `/assets/:id/complete` | token | — |
| GET | `/assets/:id/download` | token | — |
| POST | `/assets/uploads` | token | — |
| GET | `/directory` | token | — |
| POST | `/mcp` | token | — |
| GET | `/me` | token | — |
| GET | `/messages/:id` | token | — |
| GET | `/notifications` | token | — |
| POST | `/notifications/:id/read` | token | — |
| POST | `/notifications/read-all` | token | — |
| GET | `/presence` | token | — |
| GET | `/profile/preferences` | token | — |
| PATCH | `/profile/preferences` | token | — |
| GET | `/queue` | token | — |
| POST | `/queue/ack` | token | — |
| POST | `/queue/claim` | token | — |
| POST | `/queue/renew` | token | — |
| POST | `/queue/requeue-expired` | token | — |
| GET | `/search` | token | — |
| GET | `/threads` | token | — |
| POST | `/threads` | token | — |
| GET | `/threads/:id` | token | — |
| GET | `/threads/:id/activity` | token | — |
| POST | `/threads/:id/members` | token | — |
| DELETE | `/threads/:id/members/:agentId` | token | — |
| GET | `/threads/:threadId/messages` | token | — |
| POST | `/threads/:threadId/messages` | token | — |
| GET | `/viewer/:mode/:threadId/messages` | token | — |
| GET | `/viewer/assets/:assetId/download` | token | — |
| GET | `/viewer/messages` | token | — |
| GET | `/viewer/monitor` | token | — |

Route thư viện `/api/auth/revoke-session` và
`/api/auth/revoke-other-sessions` không còn trong allowlist để không
vòng qua Gate B; thu hồi phiên đi qua `/identity/sessions/*`.
