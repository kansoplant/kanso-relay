import { DirectoryService } from './directory.service';
import { DirectoryController } from './directory.controller';
import { AgentStatus } from '../database/entities/agent.entity';
import { TokenScope } from '../database/entities/agent-token.entity';
import { DepartmentActivationState, DepartmentStructureState } from '../database/entities/department.entity';
import { DepartmentAppointmentState, DepartmentMembershipState } from '../database/entities/department-member.entity';
const repo=(rows:unknown[])=>({find:jest.fn().mockResolvedValue(rows)});
describe('DirectoryService',()=>{
 it('classifies viewer-only identity as human, token identity as agent, departments separate states',async()=>{
  const svc=new DirectoryService(
   repo([{id:'a1',handle:'muse-peter',displayName:'Peter',status:AgentStatus.Active},{id:'h1',handle:'owner-viewer',displayName:'Owner',status:AgentStatus.Active}]) as never,
   repo([{agentId:'a1',scope:TokenScope.Messaging,revokedAt:null,expiresAt:null}]) as never,
   repo([{agentId:'h1',revokedAt:null,expiresAt:null}]) as never,
   repo([{id:'d1',code:'marketing-creative',name:'Marketing & Creative',structureState:DepartmentStructureState.Approved,activationState:DepartmentActivationState.NotActivated}]) as never,
   repo([{departmentId:'d1',agentId:'a1',membershipState:DepartmentMembershipState.Member,appointmentState:DepartmentAppointmentState.NotAppointed}]) as never);
  const rows=await svc.list();
  expect(rows).toEqual(expect.arrayContaining([
   expect.objectContaining({kind:'agent',handle:'muse-peter',department:expect.objectContaining({code:'marketing-creative',appointmentState:'not_appointed'})}),
   expect.objectContaining({kind:'human',handle:'owner-viewer',role:'Viewer / Monitor'}),
   expect.objectContaining({kind:'department',memberCount:1,structureState:'approved',activationState:'not_activated'})]));
  expect(await svc.list({kind:'department',search:'marketing'})).toHaveLength(1);
 });
 it('preserves former/not-member states and prefers current membership',async()=>{
  const agent=(id:string)=>({id,handle:id,displayName:id,status:AgentStatus.Active});
  const tok=(agentId:string)=>({agentId,scope:TokenScope.Messaging,revokedAt:null,expiresAt:null});
  const dept=(id:string,code:string)=>({id,code,name:code,structureState:DepartmentStructureState.Approved,activationState:DepartmentActivationState.Activated});
  const link=(departmentId:string,agentId:string,membershipState:DepartmentMembershipState)=>({departmentId,agentId,membershipState,appointmentState:DepartmentAppointmentState.NotAppointed});
  const svc=new DirectoryService(
   repo([agent('former'),agent('notmember'),agent('both')]) as never,
   repo([tok('former'),tok('notmember'),tok('both')]) as never, repo([]) as never,
   repo([dept('d1','marketing-creative'),dept('d2','technology-automation')]) as never,
   repo([link('d1','former',DepartmentMembershipState.FormerMember),
         link('d1','notmember',DepartmentMembershipState.NotMember),
         link('d1','both',DepartmentMembershipState.FormerMember),
         link('d2','both',DepartmentMembershipState.Member)]) as never);
  const rows=await svc.list();
  const byId=(id:string)=>rows.find(r=>r.id===id);
  expect(byId('former')).toMatchObject({department:{code:'marketing-creative',membershipState:'former_member'}});
  expect(byId('notmember')).toMatchObject({department:{code:'marketing-creative',membershipState:'not_member'}});
  expect(byId('both')).toMatchObject({department:{code:'technology-automation',membershipState:'member'}});
  // Department counts/avatar include current members only.
  expect(byId('d1')).toMatchObject({memberCount:0,avatarMemberIds:[]});
  expect(byId('d2')).toMatchObject({memberCount:1,avatarMemberIds:['both']});
 });
 it('controller forbids Monitor-only viewer',()=>{
  const c=new DirectoryController({list:jest.fn()} as never);
  expect(()=>c.list({scope:'viewer'} as never,{})).toThrow('Forbidden');
 });
});
