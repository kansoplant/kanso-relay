/**
 * DTOs for the queue endpoints (rest.md §5.7). The service re-checks
 * the limits (`limit` 1..100, non-empty `entryIds`, UUID `batchId`).
 */
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ClaimDto {
  /** Max entries to claim in one batch. Omitted = all pending (max 100). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  /**
   * S1: registration claiming for an admission_required recipient.
   * Required (and must be the route's active registration) once a
   * recipient is cut over; ignored on the legacy route.
   */
  @IsOptional()
  @IsUUID()
  registrationId?: string;
}

export class AckDto {
  @IsUUID()
  batchId!: string;

  /** Queue entry ids to ack. Empty -> 422 (service rule, rest.md §5.7). */
  @IsArray()
  @ArrayMinSize(1)
  @IsUUID('all', { each: true })
  entryIds!: string[];
}

export class RenewDto {
  /** Id of the claimed batch whose lease to extend (rest.md §5.7). */
  @IsUUID()
  batchId!: string;
}
