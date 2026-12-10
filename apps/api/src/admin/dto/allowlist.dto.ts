/**
 * DTO for the allowlist admin endpoints (rest.md §5.10). Both ids are
 * agent ids (UUIDs); the service resolves handles and enforces the
 * rules (no self-allowlisting, both agents must exist).
 */
import { IsUUID } from 'class-validator';

export class AddAllowlistDto {
  @IsUUID()
  senderAgentId!: string;

  @IsUUID()
  recipientAgentId!: string;
}
