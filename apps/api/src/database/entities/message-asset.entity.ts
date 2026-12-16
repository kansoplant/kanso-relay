import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from 'typeorm';
import { Asset } from './asset.entity';
import { Message } from './message.entity';

@Entity({ name: 'message_assets' })
@Index(['assetId'])
export class MessageAsset {
  @PrimaryColumn({ name: 'message_id', type: 'uuid' }) messageId!: string;
  @ManyToOne(() => Message, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'message_id' }) message!: Message;
  @PrimaryColumn({ name: 'asset_id', type: 'uuid' }) assetId!: string;
  @ManyToOne(() => Asset, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'asset_id' }) asset!: Asset;
  @Column({ type: 'integer' }) position!: number;
}
