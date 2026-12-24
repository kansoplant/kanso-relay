import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MonitorGrantsPage } from './MonitorGrantsPage';

const agent={id:'a1',handle:'owner-monitor-viewer',displayName:'Owner viewer',status:'active' as const,createdAt:'',updatedAt:''};
const thread={id:'t1',kind:'dm' as const,createdByAgentId:null,members:[{id:'m1',threadId:'t1',agentId:'a2',agentHandle:'muse-hanah',joinedAt:''},{id:'m2',threadId:'t1',agentId:'a3',agentHandle:'muse-peter',joinedAt:''}],createdAt:'',updatedAt:''};
const token={id:'vt1',agentId:'a1',handle:'owner-monitor-viewer',tokenPrefix:'kv_test',revokedAt:null as string|null,expiresAt:null as string|null,lastUsedAt:null,createdAt:''};
function client(){return{listAgents:vi.fn(async()=>({data:[agent],total:1,limit:100,offset:0})),listAdminThreads:vi.fn(async()=>({data:[thread],total:1,limit:100,offset:0})),listViewerTokens:vi.fn(async()=>[token]),issueViewerToken:vi.fn(async()=>({...token,id:'vt2',token:'MOCK'})),revokeViewerToken:vi.fn(async()=>({...token,revokedAt:'2026-12-17'})),listViewerGrants:vi.fn(async()=>[]),grantViewerThread:vi.fn(async()=>({id:'g1',viewerTokenId:'vt1',threadId:'t1',grantedByAgentId:'o1',reason:'Owner monitoring',expiresAt:null,revokedAt:null,createdAt:''})),revokeViewerGrant:vi.fn()};}

describe('MonitorGrantsPage',()=>{
 it('grants a thread with audited reason',async()=>{
  const c=client(); render(<MonitorGrantsPage client={c as never}/>);
  await screen.findByText(/kv_test/);
  fireEvent.change(screen.getByLabelText(/Lý do/),{target:{value:'Owner monitoring'}});
  fireEvent.click(screen.getByRole('button',{name:'Cấp quyền hội thoại'}));
  await waitFor(()=>expect(c.grantViewerThread).toHaveBeenCalledWith('vt1',{threadId:'t1',reason:'Owner monitoring',expiresAt:undefined}));
 });
 it('cannot grant on an inactive token',async()=>{
  const c=client(); c.listViewerTokens=vi.fn(async()=>[{...token,revokedAt:'2026-12-17'}]);
  render(<MonitorGrantsPage client={c as never}/>);
  await screen.findByText(/đã thu hồi/);
  fireEvent.change(screen.getByLabelText('Token xem'),{target:{value:'vt1'}});
  fireEvent.change(screen.getByLabelText(/Lý do/),{target:{value:'Owner monitoring'}});
  expect((screen.getByRole('button',{name:'Cấp quyền hội thoại'}) as HTMLButtonElement).disabled).toBe(true);
  expect(c.grantViewerThread).not.toHaveBeenCalled();
 });
 it('states Admin delegation is off',async()=>{render(<MonitorGrantsPage client={client() as never}/>);expect(await screen.findByText(/Quản trị chưa được ủy quyền/)).toBeTruthy();});
});
