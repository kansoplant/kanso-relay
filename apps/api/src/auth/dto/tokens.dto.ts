/**
 * DTOs for the admin token endpoints (rest.md §5.4). Controllers
 * validate incoming payloads against these with the global
 * ValidationPipe; the service re-checks semantics (agent exists,
 * `expiresAt` in the future).
 */
import { IsEnum, IsISO8601, IsOptional } from 'class-validator';
import { TokenScope } from '../../database/entities/agent-token.entity';

export class IssueTokenDto {
  /** Defaults to `messaging` in the service. */
  @IsOptional()
  @IsEnum(TokenScope)
  scope?: TokenScope;

  /** ISO 8601 expiry. Omitted = never expires. */
  @IsOptional()
  @IsISO8601()
  expiresAt?: string;
}
