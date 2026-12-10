/**
 * DTO for the break-glass endpoints (rest.md §5.8). `reason` is
 * mandatory: every purge/inspect is audit-logged with it, and the
 * endpoint exists only for incident debugging with Owner approval.
 */
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class BreakGlassDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
