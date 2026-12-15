/**
 * DTOs for the thread/message endpoints (rest.md §5.5–§5.6). Controllers
 * validate incoming payloads against these with the global
 * ValidationPipe; the service enforces the rest (DM member count,
 * allowlist, membership, empty/oversize text, idempotency).
 *
 * Note: the 256 KiB byte limit on `text` is NOT expressible with
 * class-validator's character-based `MaxLength`, so it stays in
 * `MessagingService.validateSendInput` (which measures UTF-8 bytes).
 */
import {
  Allow,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
} from 'class-validator';
import { ThreadKind } from '../../database/entities/thread.entity';

export class CreateThreadDto {
  @IsEnum(ThreadKind)
  kind!: ThreadKind;

  /**
   * Handles of the OTHER members (the creator is added automatically).
   * DM: exactly one handle; group: one or more.
   */
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  memberHandles!: string[];
}

export class AddThreadMemberDto {
  @IsString()
  @IsNotEmpty()
  agentHandle!: string;
}

export class SendMessageDto {
  /**
   * Legacy text shape. Mutually exclusive with the canonical fields;
   * exactly-one-shape and all content bounds are enforced by
   * MessagingService via the shared envelope validator.
   */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  text?: string;

  /** Canonical typed-message shape (M6). */
  @IsOptional()
  @IsInt()
  schemaVersion?: number;

  /** Ordered text/data parts; deep validation is in shared code. */
  @Allow()
  parts?: unknown;

  /** Namespaced extensions; registry/bounds are in shared code. */
  @Allow()
  extensions?: unknown;

  @IsOptional()
  @IsUUID()
  correlationId?: string;

  @IsOptional()
  @IsUUID()
  replyToMessageId?: string;

  /** Client-generated UUID, required (rest.md §5.6). */
  @IsUUID()
  idempotencyKey!: string;
}
