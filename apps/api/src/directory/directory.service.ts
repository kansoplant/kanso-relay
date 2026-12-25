import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { DepartmentCode, DirectoryEntry } from '@kanso-relay/shared';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AgentToken, TokenScope } from '../database/entities/agent-token.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { Department, DepartmentActivationState } from '../database/entities/department.entity';
import { DepartmentMember, DepartmentMembershipState } from '../database/entities/department-member.entity';

export type DirectoryKind='human'|'agent'|'department';
const active=(t:{revokedAt:Date|null;expiresAt:Date|null},now:Date)=>!t.revokedAt&&(!t.expiresAt||t.expiresAt>now);
const initials=(name:string)=>name.trim().split(/\s+/).slice(-2).map(p=>p[0]?.toUpperCase()??'').join('')||'?';
/**
 * Directory read model (M8.5 Slice 4). Until M9 human identities exist,
 * a human entry is an identity holding a viewer credential and no active
 * agent/admin credential; identities with agent credentials are agents.
 * Department membership is display/filter data only and grants no rights.
 */
@Injectable()
export class DirectoryService {
 constructor(
  @InjectRepository(Agent) private readonly agents:Repository<Agent>,
  @InjectRepository(AgentToken) private readonly agentTokens:Repository<AgentToken>,
  @InjectRepository(ViewerToken) private readonly viewerTokens:Repository<ViewerToken>,
  @InjectRepository(Department) private readonly departments:Repository<Department>,
  @InjectRepository(DepartmentMember) private readonly members:Repository<DepartmentMember>,
 ){}
 async list(query:{kind?:DirectoryKind;search?:string;status?:'active'|'inactive';tenantId:string}):Promise<DirectoryEntry[]>{
  const tenantId=query.tenantId;
  const [agentRows,agentTokenRows,viewerTokenRows,departmentRows,memberRows]=await Promise.all([
   this.agents.find({where:{tenantId},order:{handle:'ASC'}}),this.agentTokens.find({where:{tenantId}}),
   this.viewerTokens.find({where:{tenantId}}),this.departments.find({where:{tenantId},order:{name:'ASC'}}),
   this.members.find({where:{tenantId},relations:{department:true}})]);
  // Defense in depth against cross-tenant departments, counts and
  // avatar member IDs if a repository ignores its tenant predicate.
  const agents=agentRows.filter(a=>a.tenantId===tenantId);
  const agentTokens=agentTokenRows.filter(t=>t.tenantId===tenantId);
  const viewerTokens=viewerTokenRows.filter(t=>t.tenantId===tenantId);
  const departments=departmentRows.filter(d=>d.tenantId===tenantId);
  const agentIds=new Set(agents.map(a=>a.id)); const departmentIds=new Set(departments.map(d=>d.id));
  const members=memberRows.filter(m=>m.tenantId===tenantId&&agentIds.has(m.agentId)&&departmentIds.has(m.departmentId));
  const now=new Date(); const deptById=new Map(departments.map(d=>[d.id,d]));
  // Preserve every membership state end to end: a current membership wins
  // over former/not-member links, but former/not-member links are still
  // returned (not silently dropped) so the UI can show the true state.
  const rank={member:0,former_member:1,not_member:2} as const;
  const memberByAgent=new Map<string,DepartmentMember>();
  for(const m of members){const prev=memberByAgent.get(m.agentId);
   if(!prev||rank[m.membershipState]<rank[prev.membershipState]) memberByAgent.set(m.agentId,m);}
  const people:DirectoryEntry[]=[];
  for(const a of agents){
   const at=agentTokens.filter(t=>t.agentId===a.id); const vt=viewerTokens.filter(t=>t.agentId===a.id);
   const hasAgent=at.some(t=>active(t,now)); const hasViewer=vt.some(t=>active(t,now));
   if(!hasAgent&&!hasViewer&&at.length===0&&vt.length===0) continue;
   const kind=hasAgent||at.length>0?'agent':'human';
   const name=a.displayName??a.handle; const link=memberByAgent.get(a.id); const dept=link?deptById.get(link.departmentId):undefined;
   people.push({kind,id:a.id,displayName:name,title:a.title??null,handle:a.handle,avatar:{initials:initials(name),tone:kind==='human'?'blue':'sage'},
    description:a.handle,status:a.status===AgentStatus.Active&&(hasAgent||hasViewer)?'active':'inactive',
    role:kind==='human'?'Viewer / Monitor':at.some(t=>active(t,now)&&t.scope===TokenScope.Admin)?'Admin agent':'Agent',
    ...(link&&dept?{department:{code:dept.code as DepartmentCode,membershipState:link.membershipState,appointmentState:link.appointmentState}}:{})});
  }
  const deptEntries:DirectoryEntry[]=departments.map(d=>{
   const current=members.filter(m=>m.departmentId===d.id&&m.membershipState===DepartmentMembershipState.Member);
   return {kind:'department',id:d.id,displayName:d.name,avatar:{initials:initials(d.name),tone:'neutral'},
    description:d.code,status:d.activationState===DepartmentActivationState.Activated?'active':'inactive',code:d.code as DepartmentCode,
    structureState:d.structureState,activationState:d.activationState,memberCount:current.length,
    avatarMemberIds:current.slice(0,3).map(m=>m.agentId)};
  });
  const search=query.search?.trim().toLowerCase();
  return [...people,...deptEntries].filter(e=>
   (!query.kind||e.kind===query.kind)&&(!query.status||e.status===query.status)&&
   (!search||[e.displayName,e.description??'',e.kind==='department'?e.code:e.role??'',e.kind!=='department'?e.title??'':'',e.kind!=='department'?e.department?.code??'':''].join(' ').toLowerCase().includes(search)));
 }
}
