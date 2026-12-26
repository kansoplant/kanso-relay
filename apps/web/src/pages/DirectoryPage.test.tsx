import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { AuthProvider, ADMIN_TOKEN_STORAGE_KEY } from '@/lib/auth';
import { adminMe, installFetchMock } from '@/test/fetch-mock';
import { DirectoryPage } from './DirectoryPage';
const rows=[
 {kind:'agent',id:'a1',displayName:'Peter',title:'Content Marketing Specialist',handle:'muse-peter',description:'muse-peter',avatar:{initials:'P',tone:'sage'},status:'active',role:'Agent',department:{code:'marketing-creative',membershipState:'member',appointmentState:'not_appointed'}},
 {kind:'agent',id:'a2',displayName:'Former Agent',handle:'former',description:'former',avatar:{initials:'F',tone:'sage'},status:'active',role:'Agent',department:{code:'marketing-creative',membershipState:'former_member',appointmentState:'not_appointed'}},
 {kind:'agent',id:'a3',displayName:'Non Member',handle:'nonmember',description:'nonmember',avatar:{initials:'N',tone:'sage'},status:'active',role:'Agent',department:{code:'marketing-creative',membershipState:'not_member',appointmentState:'not_appointed'}},
 {kind:'human',id:'h1',displayName:'Owner Viewer',handle:'owner-viewer',description:'owner-viewer',avatar:{initials:'OV',tone:'blue'},status:'active',role:'Viewer / Monitor'},
 {kind:'department',id:'d1',displayName:'Marketing & Creative',description:'marketing-creative',avatar:{initials:'MC',tone:'neutral'},status:'inactive',code:'marketing-creative',structureState:'approved',activationState:'not_activated',memberCount:1,avatarMemberIds:['a1']}];
describe('DirectoryPage',()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it('shows real agents, humans and departments with separate states and search',async()=>{
  sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY,'kr_admin');
  installFetchMock(url=>url.endsWith('/me')?{status:200,body:adminMe()}:url.includes('/directory')?{status:200,body:rows}:null);
  render(<AuthProvider><DirectoryPage/></AuthProvider>);
  expect((await screen.findAllByText('Peter')).length).toBeGreaterThan(0);
  // Name main line, job title leads the small subline (row + detail).
  expect(screen.getAllByText('Peter')[0].className)
    .toContain('text-[length:var(--text-subheadline)]');
  expect(screen.getAllByText(/Content Marketing Specialist · Agent/)
    .length).toBeGreaterThan(0);
  expect(screen.getAllByText(/marketing-creative · Thành viên · Chưa bổ nhiệm/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Cựu thành viên/).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/Không phải thành viên/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('tab',{name:'Người'}));
  expect((await screen.findAllByText('Owner Viewer')).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('tab',{name:'Phòng ban'}));
  expect((await screen.findAllByText(/Cơ cấu đã duyệt · Chưa kích hoạt/)).length).toBeGreaterThan(0);
  fireEvent.change(screen.getByLabelText('Tìm Danh bạ'),{target:{value:'không có'}});
  expect(await screen.findByText('Không có mục phù hợp')).toBeTruthy();
 });
});
