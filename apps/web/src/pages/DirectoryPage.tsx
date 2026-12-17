import { useEffect, useMemo, useState } from 'react';
import type { DirectoryEntry, PresenceStatus } from '@kanso-relay/shared';
import { Avatar, EmptyState, FilterTabs, GroupAvatar, SearchPanel } from '@/components/shared';
import { useApi } from '@/lib/auth';
import { listDirectory, listPresence } from '@/lib/viewer-api';
import { cn } from '@/lib/utils';

type Kind='human'|'agent'|'department';
const TABS=[{value:'human',label:'Humans'},{value:'agent',label:'Agents'},{value:'department',label:'Departments'}] as const;
const membershipLabel=(s:string)=>s==='member'?'Thành viên':s==='former_member'?'Cựu thành viên':'Không phải thành viên';
const label=(e:DirectoryEntry)=>e.kind==='department'
 ? `${e.memberCount} thành viên · Cơ cấu ${e.structureState==='approved'?'đã duyệt':'chưa duyệt'} · ${e.activationState==='activated'?'Đã kích hoạt':'Chưa kích hoạt'}`
 : `${e.role??e.kind}${e.department?` · ${e.department.code} · ${membershipLabel(e.department.membershipState)} · ${e.department.appointmentState==='appointed'?'Đã bổ nhiệm':'Chưa bổ nhiệm'}`:''}`;
/** M8.5 Slice 4 Directory: real humans/agents/departments, read-only. Grants stay in Settings. */
export function DirectoryPage({onOpenThread}:{onOpenThread?:(threadId:string,mode:'messages'|'monitor')=>void}={}){
 const api=useApi(); const [kind,setKind]=useState<Kind>('agent'); const [search,setSearch]=useState('');
 const [status,setStatus]=useState<'all'|'active'|'inactive'>('all'); const [rows,setRows]=useState<DirectoryEntry[]>([]);
 const [selectedId,setSelectedId]=useState<string|null>(null); const [error,setError]=useState<string|null>(null); const [loading,setLoading]=useState(true); const [presence,setPresence]=useState<Record<string,PresenceStatus>>({});
 useEffect(()=>{let live=true;setLoading(true);listDirectory(api).then(r=>{if(live){setRows(r);setError(null)}})
  .catch(e=>{if(live)setError(e instanceof Error?e.message:'Không tải được Directory')}).finally(()=>{if(live)setLoading(false)}); listPresence(api).then(r=>{if(live)setPresence(Object.fromEntries(r.map(x=>[x.agentId,x.presence.status])))}).catch(()=>undefined);return()=>{live=false}},[api]);
 const visible=useMemo(()=>rows.filter(e=>e.kind===kind&&(status==='all'||e.status===status)&&
  [e.displayName,e.description??'',label(e)].join(' ').toLowerCase().includes(search.trim().toLowerCase())),[rows,kind,status,search]);
 const selected=visible.find(e=>e.id===selectedId)??visible[0];
 const names=(e:DirectoryEntry)=>e.kind==='department'?e.avatarMemberIds.map(id=>rows.find(r=>r.id===id)?.displayName??id):[];
 return <section className="grid h-full min-h-0 lg:grid-cols-[minmax(280px,380px)_1fr]">
  <div className="min-h-0 overflow-y-auto border-r border-[var(--border-default)] bg-[var(--bg-surface)]">
   <header className="p-[var(--space-4)]"><h1 className="text-[length:var(--text-title3)] leading-[var(--leading-title3)] font-semibold text-[var(--text-primary)]">Directory</h1>
   <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">Danh bạ con người, agent và phòng ban. Cấp quyền Monitor thực hiện ở Settings.</p>
   <input aria-label="Tìm Directory" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Tìm tên, vai trò, phòng ban"
    className="mt-[var(--space-3)] w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-canvas)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]"/>
   <div className="mt-[var(--space-3)]"><SearchPanel onOpenThread={onOpenThread}
    onOpenDirectory={id=>{const e=rows.find(r=>r.id===id); if(e){setKind(e.kind); setStatus('all'); setSearch(''); setSelectedId(e.id);}}}/></div>
   <select aria-label="Lọc trạng thái" value={status} onChange={e=>setStatus(e.target.value as typeof status)}
    className="mt-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-2)] py-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
    <option value="all">Tất cả trạng thái</option><option value="active">Đang hoạt động</option><option value="inactive">Chưa hoạt động</option></select></header>
   <FilterTabs tabs={TABS} value={kind} onChange={setKind} label="Loại Directory"/>
   {loading?<p role="status" className="p-[var(--space-4)] text-[var(--text-secondary)]">Đang tải Directory…</p>
   :error?<p role="alert" className="p-[var(--space-4)] text-[var(--status-error)]">{error}</p>
   :visible.length===0?<EmptyState title={kind==='human'?'Chưa có người dùng thật':'Không có mục phù hợp'} hint={kind==='human'?'Danh tính đăng nhập con người hoàn chỉnh thuộc M9; hiện chỉ hiện danh tính xem Monitor thật.':'Thử đổi tìm kiếm hoặc trạng thái.'}/>
   :visible.map(e=><button key={e.id} onClick={()=>setSelectedId(e.id)} aria-current={selected?.id===e.id||undefined}
     className={cn('flex w-full items-center gap-[var(--space-3)] border-b border-[var(--bg-subtle)] px-[var(--space-4)] py-[var(--space-3)] text-left hover:bg-[var(--bg-hover)]',selected?.id===e.id&&'bg-[var(--bg-selected)]')}>
     {e.kind==='department'?<GroupAvatar members={names(e).length?names(e):[e.displayName]} memberCount={e.memberCount}/>:<Avatar name={e.displayName} tone={e.avatar.tone} presence={presence[e.id]}/>}
     <span className="min-w-0 flex-1"><strong className="block truncate text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">{e.displayName}</strong>
     <span className="block truncate text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-secondary)]">{label(e)}</span></span>
     <span className={cn('size-2 rounded-full',e.status==='active'?'bg-[var(--status-success)]':'bg-[var(--status-offline)]')} aria-label={e.status}/></button>)}
  </div>
  <div className="min-h-0 overflow-y-auto p-[var(--space-6)]">
   {selected?<div className="mx-auto max-w-xl rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)]">
    {selected.kind==='department'?<GroupAvatar members={names(selected).length?names(selected):[selected.displayName]} memberCount={selected.memberCount} size="lg"/>:<Avatar name={selected.displayName} size="lg" tone={selected.avatar.tone} presence={presence[selected.id]}/>}
    <h2 className="mt-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">{selected.displayName}</h2>
    <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{selected.kind==='human'?'Humans':selected.kind==='agent'?'Agents':'Departments'} · {selected.status==='active'?'Đang hoạt động':'Chưa hoạt động'}</p>
    <dl className="mt-[var(--space-4)] space-y-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]">
     <div><dt className="text-[var(--text-secondary)]">Thông tin</dt><dd>{label(selected)}</dd></div>
     {selected.kind!=='department'&&presence[selected.id]?<div><dt className="text-[var(--text-secondary)]">Presence vận hành</dt><dd>{presence[selected.id]}</dd></div>:null}
     {selected.description?<div><dt className="text-[var(--text-secondary)]">Định danh</dt><dd>{selected.description}</dd></div>:null}
    </dl></div>:<EmptyState title="Chọn một mục" hint="Chi tiết Directory hiện ở đây."/>}
  </div></section>;
}
