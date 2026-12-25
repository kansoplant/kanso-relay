/**
 * The authenticated identity attached to a request by `BearerAuthGuard`.
 *
 * - `scope` decides what the token may do: `messaging` for agent
 *   mailboxes/threads, `admin` for `/admin/*` (checked by `AdminGuard`).
 * - `tokenId` is the `agent_tokens` row that authenticated the request —
 *   used for audit rows and for per-token debugging (never logged with
 *   the plaintext token, which is never available after issuance).
 */
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';

export interface AuthenticatedAgent {
  agentId: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  scope: TokenScope | 'viewer';
  status: AgentStatus;
  tokenId: string;
  tenantId: string;
}

/** HTTP request carrying a verified agent (set by `BearerAuthGuard`). */
export interface RequestWithAgent {
  user?: AuthenticatedAgent;
  headers: Record<string, string | string[] | undefined>;
}
