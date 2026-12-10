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
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsNotEmpty,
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
  @IsString()
  @IsNotEmpty()
  text!: string;

  /** Client-generated UUID, required (rest.md §5.6). */
  @IsUUID()
  idempotencyKey!: string;
}
