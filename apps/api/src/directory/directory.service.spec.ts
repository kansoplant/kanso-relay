import { DirectoryService } from './directory.service';
import { DirectoryController } from './directory.controller';
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import { DepartmentActivationState, DepartmentStructureState } from '../database/entities/department.entity';
import { DepartmentAppointmentState, DepartmentMembershipState } from '../database/entities/department-member.entity';
const repo=(rows:unknown[])=>({find:jest.fn().mockResolvedValue(rows)});
const T='00000000-0000-4000-8000-000000000001'; const OTHER='00000000-0000-4000-8000-000000000002';
describe('DirectoryService',()=>{
 it('classifies viewer-only identity as human, token identity as agent, departments separate states',async()=>{
  const svc=new DirectoryService(
   repo([{id:'a1',tenantId:T,handle:'muse-peter',displayName:'Peter',title:'Content Marketing Specialist',status:AgentStatus.Active},{id:'h1',tenantId:T,handle:'owner-viewer',displayName:'Owner',status:AgentStatus.Active}]) as never,
   repo([{agentId:'a1',tenantId:T,scope:TokenScope.Messaging,revokedAt:null,expiresAt:null}]) as never,
   repo([{agentId:'h1',tenantId:T,revokedAt:null,expiresAt:null}]) as never,
   repo([{id:'d1',tenantId:T,code:'marketing-creative',name:'Marketing & Creative',structureState:DepartmentStructureState.Approved,activationState:DepartmentActivationState.NotActivated}]) as never,
   repo([{departmentId:'d1',tenantId:T,agentId:'a1',membershipState:DepartmentMembershipState.Member,appointmentState:DepartmentAppointmentState.NotAppointed}]) as never);
  const rows=await svc.list({tenantId:T});
  expect(rows).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'agent',handle:'muse-peter',title:'Content Marketing Specialist',department:expect.objectContaining({code:'marketing-creative',appointmentState:'not_appointed'})}),
   expect.objectContaining({kind:'human',handle:'owner-viewer',role:'Viewer / Monitor'}),
   expect.objectContaining({kind:'department',memberCount:1,structureState:'approved',activationState:'not_activated'})]));
  expect(await svc.list({kind:'department',search:'marketing',tenantId:T})).toHaveLength(1);
  // Title is searchable directory data, like the name.
  expect((await svc.list({search:'content marketing',tenantId:T}))
   .map(r=>r.id)).toEqual(['a1']);
 });
 it('preserves former/not-member states and prefers current membership',async()=>{
  const agent=(id:string)=>({id,tenantId:T,handle:id,displayName:id,status:AgentStatus.Active});
  const tok=(agentId:string)=>({agentId,tenantId:T,scope:TokenScope.Messaging,revokedAt:null,expiresAt:null});
  const dept=(id:string,code:string)=>({id,tenantId:T,code,name:code,structureState:DepartmentStructureState.Approved,activationState:DepartmentActivationState.Activated});
  const link=(departmentId:string,agentId:string,membershipState:DepartmentMembershipState)=>({departmentId,tenantId:T,agentId,membershipState,appointmentState:DepartmentAppointmentState.NotAppointed});
  const svc=new DirectoryService(
   repo([agent('former'),agent('notmember'),agent('both')]) as never,
   repo([tok('former'),tok('notmember'),tok('both')]) as never, repo([]) as never,
   repo([dept('d1','marketing-creative'),dept('d2','technology-automation')]) as never,
   repo([link('d1','former',DepartmentMembershipState.FormerMember),
         link('d1','notmember',DepartmentMembershipState.NotMember),
         link('d1','both',DepartmentMembershipState.FormerMember),
         link('d2','both',DepartmentMembershipState.Member)]) as never);
  const rows=await svc.list({tenantId:T});
  const byId=(id:string)=>rows.find(r=>r.id===id);
  expect(byId('former')).toMatchObject({department:{code:'marketing-creative',membershipState:'former_member'}});
  expect(byId('notmember')).toMatchObject({department:{code:'marketing-creative',membershipState:'not_member'}});
  expect(byId('both')).toMatchObject({department:{code:'technology-automation',membershipState:'member'}});
  // Department counts/avatar include current members only.
  expect(byId('d1')).toMatchObject({memberCount:0,avatarMemberIds:[]});
  expect(byId('d2')).toMatchObject({memberCount:1,avatarMemberIds:['both']});
 });
 it('cross-tenant departments/counts/avatar IDs never leak',async()=>{
  const agent=(id:string,tenantId:string)=>({id,tenantId,handle:id,displayName:id,status:AgentStatus.Active});
  const tok=(agentId:string,tenantId:string)=>({agentId,tenantId,scope:TokenScope.Messaging,revokedAt:null,expiresAt:null});
  const dept=(id:string,tenantId:string)=>({id,tenantId,code:'ops',name:id,structureState:DepartmentStructureState.Approved,activationState:DepartmentActivationState.Activated});
  const link=(departmentId:string,agentId:string,tenantId:string)=>({departmentId,agentId,tenantId,membershipState:DepartmentMembershipState.Member,appointmentState:DepartmentAppointmentState.NotAppointed});
  const agents=repo([agent('mine',T),agent('theirs',OTHER)]); const depts=repo([dept('d-mine',T),dept('d-theirs',OTHER)]);
  const members=repo([link('d-mine','mine',T),link('d-mine','theirs',OTHER),link('d-theirs','theirs',OTHER)]);
  const svc=new DirectoryService(agents as never,repo([tok('mine',T),tok('theirs',OTHER)]) as never,
   repo([]) as never,depts as never,members as never);
  const rows=await svc.list({tenantId:T});
  expect(rows.map(r=>r.id).sort()).toEqual(['d-mine','mine']);
  expect(rows.find(r=>r.id==='d-mine')).toMatchObject({memberCount:1,avatarMemberIds:['mine']});
  for(const r of [agents,depts,members]) expect(r.find).toHaveBeenCalledWith(expect.objectContaining({where:{tenantId:T}}));
 });
 it('controller forbids Monitor-only viewer',()=>{
  const c=new DirectoryController({list:jest.fn()} as never);
  expect(()=>c.list({scope:'viewer'} as never,{})).toThrow('Forbidden');
 });
});
