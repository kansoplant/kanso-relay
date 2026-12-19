import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';
import { Agent } from './agent.entity';
import { Department } from './department.entity';
export enum DepartmentMembershipState { Member='member', FormerMember='former_member', NotMember='not_member' }
export enum DepartmentAppointmentState { Appointed='appointed', NotAppointed='not_appointed' }
/** Membership/appointment are separate; neither grants chat, Monitor or admin rights. */
@Entity({name:'department_members'}) @Unique(['tenantId','departmentId','agentId']) @Unique(['id','tenantId']) @Index(['agentId']) @Index(['tenantId'])
export class DepartmentMember {
 @PrimaryGeneratedColumn('uuid') id!:string;
 @Column({name:'tenant_id',type:'uuid'}) tenantId!:string;
 @Column({name:'department_id',type:'uuid'}) departmentId!:string;
 @ManyToOne(()=>Department,d=>d.members,{onDelete:'CASCADE'}) @JoinColumn({name:'department_id'}) department!:Department;
 @Column({name:'agent_id',type:'uuid'}) agentId!:string;
 @ManyToOne(()=>Agent,{onDelete:'CASCADE'}) @JoinColumn({name:'agent_id'}) agent!:Agent;
 @Column({name:'membership_state',type:'enum',enum:DepartmentMembershipState,enumName:'department_membership_state',default:DepartmentMembershipState.Member}) membershipState!:DepartmentMembershipState;
 @Column({name:'appointment_state',type:'enum',enum:DepartmentAppointmentState,enumName:'department_appointment_state',default:DepartmentAppointmentState.NotAppointed}) appointmentState!:DepartmentAppointmentState;
 @CreateDateColumn({name:'created_at',type:'timestamptz'}) createdAt!:Date;
 @UpdateDateColumn({name:'updated_at',type:'timestamptz'}) updatedAt!:Date;
}
