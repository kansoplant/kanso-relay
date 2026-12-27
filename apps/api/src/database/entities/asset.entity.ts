import {
  Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne,
  PrimaryGeneratedColumn, UpdateDateColumn,
} from 'typeorm';
import { Agent } from './agent.entity';

export enum AssetStatus {
  Uploading = 'uploading',
  Completing = 'completing',
  Ready = 'ready',
  Failed = 'failed',
  Expired = 'expired',
}

@Entity({ name: 'assets' })
@Index(['ownerAgentId', 'status'])
@Index(['ownerHumanUserId', 'status'])
@Index(['expiresAt'])
@Check(`"size_bytes" >= 1 AND "size_bytes" <= 52428800`)
@Check(`"status" IN ('uploading','completing','ready','failed','expired')`)
export class Asset {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column({ name: 'tenant_id', type: 'uuid' })
  tenantId!: string;

  @Column({ name: 'owner_principal_kind', type: 'varchar', length: 16, default: 'agent' })
  ownerPrincipalKind!: 'agent' | 'human';
  @Column({ name: 'owner_agent_id', type: 'uuid', nullable: true }) ownerAgentId!: string | null;
  @Column({ name: 'owner_human_user_id', type: 'text', nullable: true }) ownerHumanUserId!: string | null;
  @Column({ name: 'owner_display_name', type: 'varchar', length: 128, nullable: true }) ownerDisplayName!: string | null;
  @ManyToOne(() => Agent, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'owner_agent_id' }) owner!: Agent | null;
  @Column({ type: 'varchar', length: 255 }) filename!: string;
  @Column({ name: 'declared_mime_type', type: 'varchar', length: 128 }) declaredMimeType!: string;
  @Column({ name: 'detected_mime_type', type: 'varchar', length: 128, nullable: true }) detectedMimeType!: string | null;
  @Column({ name: 'size_bytes', type: 'bigint' }) sizeBytes!: string;
  @Column({ type: 'varchar', length: 64 }) sha256!: string;
  @Column({ type: 'varchar', length: 32, default: AssetStatus.Uploading }) status!: AssetStatus;
  @Column({ name: 'chunk_size_bytes', type: 'integer' }) chunkSizeBytes!: number;
  @Column({ name: 'total_chunks', type: 'integer' }) totalChunks!: number;
  @Column({ name: 'received_chunks', type: 'jsonb', default: () => "'[]'::jsonb" }) receivedChunks!: number[];
  @Column({ name: 'storage_key', type: 'varchar', length: 512, nullable: true }) storageKey!: string | null;
  @Column({ name: 'encryption_key_id', type: 'varchar', length: 64, nullable: true }) encryptionKeyId!: string | null;
  @Column({ name: 'encryption_nonce', type: 'bytea', nullable: true }) encryptionNonce!: Buffer | null;
  @Column({ type: 'integer', nullable: true }) width!: number | null;
  @Column({ type: 'integer', nullable: true }) height!: number | null;
  @Column({ name: 'attached_at', type: 'timestamptz', nullable: true }) attachedAt!: Date | null;
  @Column({ name: 'expires_at', type: 'timestamptz', nullable: true }) expiresAt!: Date | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' }) updatedAt!: Date;
}
