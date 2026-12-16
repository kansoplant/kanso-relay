import { useEffect, useState } from 'react';
import type { ThreadDto, ViewerConversationDto, ViewerMode } from '@kanso-relay/shared';
import { useApi } from '@/lib/auth';
import { downloadViewerAsset, getViewerConversation, listViewerThreads } from '@/lib/viewer-api';

const modes: { id: ViewerMode; label: string }[] = [
  { id: 'messages', label: 'Messages' },
  { id: 'monitor', label: 'Monitor' },
];

export function ViewerWorkspace({ agentId, handle, onLogout }: { agentId: string; handle: string; onLogout: () => void }) {
  const api = useApi();
  const [mode, setMode] = useState<ViewerMode>('messages');
  const [kind, setKind] = useState<'all' | 'dm' | 'group'>('all');
  const [infoTab, setInfoTab] = useState<'information' | 'files' | 'activity'>('information');
  const [threads, setThreads] = useState<ThreadDto[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [conversation, setConversation] = useState<ViewerConversationDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true); setError(null); setSelected(null); setConversation(null);
    listViewerThreads(api, mode, { kind: kind === 'all' ? undefined : kind }).then((page) => {
      if (!live) return;
      setThreads(page.data); setSelected(page.data[0]?.id ?? null);
    }).catch((err: unknown) => {
      if (live) setError(err instanceof Error ? err.message : 'Could not load conversations.');
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, mode, kind]);

  useEffect(() => {
    if (!selected) { setConversation(null); return; }
    let live = true;
    setConversation(null); setError(null);
    getViewerConversation(api, mode, selected).then((result) => {
      if (live) setConversation(result);
    }).catch((err: unknown) => {
      if (live) setError(err instanceof Error ? err.message : 'Could not load this conversation.');
    });
    return () => { live = false; };
  }, [api, mode, selected]);

  const thread = threads.find((item) => item.id === selected);
  const members = thread?.members ?? conversation?.thread.members ?? [];

  const attachments = conversation?.messages.data.flatMap((message) => message.parts.filter((part) => part.type === 'file' || part.type === 'image')) ?? [];
  return (
    <main className="viewer-app" aria-label="KANSO Relay conversations">
      <aside className="viewer-nav" aria-label="Main navigation">
        <div className="viewer-brand" aria-label="KANSO Relay">K</div>
        {modes.map((item) => <button key={item.id} className={mode === item.id ? 'viewer-nav-button active' : 'viewer-nav-button'} onClick={() => { setMode(item.id); setKind('all'); }} aria-current={mode === item.id ? 'page' : undefined}>{item.id === 'messages' ? '✉' : '◉'}<span>{item.label}</span></button>)}
        <div className="viewer-nav-spacer" />
        <button className="viewer-nav-button" onClick={onLogout} aria-label="Sign out">↪<span>Sign out</span></button>
      </aside>

      <section className={`viewer-list-pane ${selected ? 'has-selection' : ''}`} aria-label={`${mode} conversations`}>
        <header className="viewer-pane-heading"><div><p className="viewer-eyebrow">KANSO RELAY</p><h1>{mode === 'messages' ? 'Messages' : 'Monitor'}</h1></div><span className="viewer-count">{threads.length}</span></header>
        <div className="viewer-filter" aria-label="Conversation type">{(['all', 'dm', 'group'] as const).map((filter) => <button key={filter} aria-pressed={kind === filter} onClick={() => setKind(filter)}>{filter === 'all' ? 'All' : mode === 'messages' ? (filter === 'dm' ? 'Personal' : 'Groups') : (filter === 'dm' ? '1-1' : 'Groups')}</button>)}</div>
        {loading && <p className="viewer-state" role="status">Loading conversations…</p>}
        {!loading && !threads.length && <p className="viewer-state">{mode === 'messages' ? 'No conversations yet.' : 'No conversations are shared with you.'}</p>}
        <div className="viewer-thread-list" role="list">
          {threads.map((item) => {
            const names = item.members.map((member) => member.agentHandle).join(', ');
            return <button key={item.id} className={`viewer-thread-row ${selected === item.id ? 'selected' : ''}`} onClick={() => setSelected(item.id)} role="listitem" aria-label={`Open ${names || item.kind} conversation`}>
              <span className="viewer-avatar">{(names || 'C').slice(0, 1).toUpperCase()}</span><span className="viewer-thread-copy"><strong>{names || (item.kind === 'dm' ? 'Direct conversation' : 'Group conversation')}</strong><small>{item.kind === 'dm' ? 'Personal conversation' : `${item.members.length} participants`}</small></span><span className="viewer-unread-dot" aria-hidden="true" />
            </button>;
          })}
        </div>
      </section>

      <section className={`viewer-conversation-pane ${selected ? 'has-selection' : ''}`} aria-label="Conversation">
        {selected ? <>
          <header className="viewer-conversation-header"><button className="viewer-back" onClick={() => setSelected(null)} aria-label="Back to conversations">←</button><div><h2>{members.map((member) => member.agentHandle).join(', ') || 'Conversation'}</h2><p>{mode === 'monitor' ? 'Read-only monitoring' : 'Conversation'} · {members.length} participants</p></div><button className="viewer-info-toggle" onClick={() => setInfoOpen((value) => !value)} aria-expanded={infoOpen} aria-label="Conversation information">ⓘ</button></header>
          <div className="viewer-timeline" aria-live="polite">
            {error && <p className="viewer-state error" role="alert">{error}</p>}
            {!conversation && !error && <p className="viewer-state" role="status">Loading messages…</p>}
            {conversation?.messages.data.map((message) => {
              const alignRight = mode === 'messages'
                ? message.senderAgentId === agentId
                : conversation.thread.kind === 'dm' && message.senderAgentId !== conversation.thread.createdByAgentId;
              return <article key={message.id} className={`viewer-message ${alignRight ? 'from-right' : ''}`} aria-label={`Message from ${message.senderHandle}`}>
              <div className="viewer-message-meta"><strong>{message.senderHandle}</strong><time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString()}</time></div>
              <div className="viewer-bubble">{message.contentError ? <span>Message content unavailable.</span> : message.parts.map((part, index) => part.type === 'text' ? <p key={index}>{part.text}</p> : part.type === 'data' ? <pre key={index}>{JSON.stringify(part.data, null, 2)}</pre> : <AssetLink key={index} part={part} onDownload={(id) => downloadViewerAsset(api, id)} />)}</div>
            </article>;
            })}
            {conversation && conversation.messages.data.length === 0 && <p className="viewer-state">No messages in this conversation.</p>}
          </div>
          <footer className="viewer-readonly-note">This conversation is read-only</footer>
        </> : <div className="viewer-empty"><span>✉</span><h2>Select a conversation</h2><p>Choose a thread to view its messages.</p></div>}
      </section>

      <aside className={`viewer-info-pane ${infoOpen ? 'open' : ''}`} aria-label="Conversation details">
        <div className="viewer-info-tabs" role="tablist">{(['information', 'files', 'activity'] as const).map((tab) => <button key={tab} role="tab" aria-selected={infoTab === tab} onClick={() => setInfoTab(tab)}>{tab === 'information' ? 'Information' : tab === 'files' ? 'Files' : 'Activity'}</button>)}</div>
        {infoTab === 'information' && <><h3>Participants</h3>{members.map((member) => <div className="viewer-member" key={member.agentId}><span className="viewer-avatar small">{member.agentHandle.slice(0, 1).toUpperCase()}</span><span><strong>{member.agentHandle}</strong><small>Agent</small></span></div>)}</>}
        {infoTab === 'files' && <><h3>Attachments</h3>{attachments.map((part) => <AssetLink key={part.assetId} part={part} onDownload={(id) => downloadViewerAsset(api, id)} />)}{conversation && attachments.length === 0 && <p className="viewer-state">No files in this conversation.</p>}</>}
        {infoTab === 'activity' && <><h3>Activity</h3>{conversation?.messages.data.map((message) => <div className="viewer-member" key={message.id}><span className="viewer-avatar small">{message.senderHandle.slice(0, 1).toUpperCase()}</span><span><strong>{message.senderHandle}</strong><small>{new Date(message.createdAt).toLocaleString()}</small></span></div>)}</>}
        <div className="viewer-profile"><span>{handle.slice(0, 1).toUpperCase()}</span><div><strong>{handle}</strong><small>Viewer</small></div></div>
      </aside>
    </main>
  );
}

function AssetLink({ part, onDownload }: { part: Extract<import('@kanso-relay/shared').MessagePart, { type: 'file' | 'image' }>; onDownload: (id: string) => Promise<Blob> }) {
  const [error, setError] = useState<string | null>(null);
  async function download() {
    try { const blob = await onDownload(part.assetId); const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = part.filename; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
    catch { setError('Download unavailable'); }
  }
  return <div className="viewer-attachment"><button onClick={download}>{part.type === 'image' ? '▧' : '↧'} {part.filename}</button><small>{Math.ceil(part.sizeBytes / 1024)} KB</small>{error && <span role="alert">{error}</span>}</div>;
}
