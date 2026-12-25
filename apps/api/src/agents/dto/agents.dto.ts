/**
 * DTOs for the admin agent endpoints (rest.md §5.3). Controllers (Worker C)
 * validate incoming payloads against these with the global ValidationPipe.
 */
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { AgentStatus } from '../../database/entities/agent.entity';

export class CreateAgentDto {
  /** Unique lowercase slug, e.g. `muse-peter`. */
  @IsString()
  @Matches(/^[a-z0-9][a-z0-9_-]{0,63}$/, {
    message: 'handle must be a lowercase slug (letters, digits, - or _), max 64 characters',
  })
  handle!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  displayName?: string;

  /** Job title shown under the short name; blank clears to null. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  title?: string | null;
}

export class UpdateAgentDto {
  @IsOptional()
  @IsString()
  @MaxLength(128)
  displayName?: string;

  /** Job title; `null` or blank clears it. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  title?: string | null;

  @IsOptional()
  @IsEnum(AgentStatus)
  status?: AgentStatus;
}

export class ListAgentsQueryDto {
  @IsOptional()
  @IsEnum(AgentStatus)
  status?: AgentStatus;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}
