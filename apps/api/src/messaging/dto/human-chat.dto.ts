/**
 * DTOs for human chat mutations (ADR-0033). Shape only; membership,
 * policy, tenant and content bounds are enforced in services.
 * Unknown fields are rejected by the global ValidationPipe
 * (whitelist + forbidNonWhitelisted), so a client cannot smuggle
 * sender/tenant/role fields — thread creation (Owner-only in
 * v0.1) reads role/tenant from the authenticated principal only.
 */
import {
  ArrayMaxSize, IsArray, IsEnum, IsOptional, IsString, MaxLength,
} from 'class-validator';
import { ThreadKind } from '../../database/entities/thread.entity';

export class CreateHumanThreadDto {
  @IsEnum(ThreadKind)
  kind!: ThreadKind;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  memberAgentHandles?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  memberUserIds?: string[];
}
