import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { Agent } from './agent.entity';
import { Message } from './message.entity';
import { ThreadMember } from './thread-member.entity';

/** Loại thread: tin riêng 2 thành viên (`dm`) hoặc nhóm N thành viên (`group`). */
export enum ThreadKind {
  Direct = 'dm',
  Group = 'group',
}

/**
 * Một cuộc hội thoại: DM (2 thành viên) hoặc nhóm (N thành viên).
 *
 * Theo thiết kế tham khảo (DESIGN.md §2): thread được tạo ngầm khi gửi tin
 * đầu tiên; không có thread fork/reply-tree trong MVP. Tính duy nhất của
 * DM theo cặp thành viên được kiểm tra ở tầng service (M2) và được ép
 * buộc ở DB bằng partial unique index `UQ_threads_dm_pair` trên
 * (`dm_agent_a_id`, `dm_agent_b_id`) với `kind = 'dm'`
 * (migration `DmPairIndex20261208180000`, finding 4.3): hai cột chỉ
 * có giá trị với DM, luôn theo thứ tự chuẩn (a < b) của hai member id.
 * Service vẫn kiểm tra trước bằng `findDmThread` và xử lý 23505 khi
 * hai lần tạo DM cùng cặp đua nhau (xem `MessagingService.createThread`).
 */
@Entity({ name: 'threads' })
export class Thread {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'tenant_id', type: 'uuid', default: '00000000-0000-4000-8000-000000000001' })
  tenantId!: string;

  @Column({ name: 'kind', 
    type: 'enum',
    enum: ThreadKind,
    enumName: 'thread_kind',
    default: ThreadKind.Direct,
  })
  kind!: ThreadKind;

  /** Agent tạo thread (người gửi tin đầu tiên). NULL nếu tạo bởi hệ thống. */
  @Column({ name: 'created_by_agent_id', type: 'uuid', nullable: true })
  createdByAgentId!: string | null;

  /**
   * DM pair in canonical order (`dm_agent_a_id` < `dm_agent_b_id`):
   * the two member ids of a DM thread, NULL for group threads.
   * Enforced by the DB (partial unique index `UQ_threads_dm_pair` +
   * CHECKs, migration `DmPairIndex20261208180000`) — see class doc.
   */
  @Column({ name: 'dm_agent_a_id', type: 'uuid', nullable: true })
  dmAgentAId!: string | null;

  @Column({ name: 'dm_agent_b_id', type: 'uuid', nullable: true })
  dmAgentBId!: string | null;

  @ManyToOne(() => Agent, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'created_by_agent_id' })
  createdBy!: Agent | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;

  // ---- Relations ---------------------------------------------------------

  @OneToMany(() => ThreadMember, (member) => member.thread)
  members!: ThreadMember[];

  @OneToMany(() => Message, (message) => message.thread)
  messages!: Message[];
}
