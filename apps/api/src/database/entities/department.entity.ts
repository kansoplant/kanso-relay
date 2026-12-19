import { Column, CreateDateColumn, Entity, Index, OneToMany, PrimaryGeneratedColumn, Unique, UpdateDateColumn } from 'typeorm';
import { DepartmentMember } from './department-member.entity';
export enum DepartmentStructureState { Approved='approved', NotApproved='not_approved' }
export enum DepartmentActivationState { Activated='activated', NotActivated='not_activated' }
/** Simple Agent Standard department: name/members/activation only; membership grants no rights. */
@Entity({name:'departments'}) @Unique(['tenantId','code']) @Unique(['id','tenantId']) @Index(['tenantId'])
export class Department {
 @PrimaryGeneratedColumn('uuid') id!:string;
 @Column({name:'tenant_id',type:'uuid'}) tenantId!:string;
 @Column({type:'varchar',length:80}) code!:string;
 @Column({type:'varchar',length:160}) name!:string;
 @Column({name:'structure_state',type:'enum',enum:DepartmentStructureState,enumName:'department_structure_state',default:DepartmentStructureState.Approved}) structureState!:DepartmentStructureState;
 @Column({name:'activation_state',type:'enum',enum:DepartmentActivationState,enumName:'department_activation_state',default:DepartmentActivationState.NotActivated}) activationState!:DepartmentActivationState;
 @CreateDateColumn({name:'created_at',type:'timestamptz'}) createdAt!:Date;
 @UpdateDateColumn({name:'updated_at',type:'timestamptz'}) updatedAt!:Date;
 @OneToMany(()=>DepartmentMember,m=>m.department) members!:DepartmentMember[];
}
