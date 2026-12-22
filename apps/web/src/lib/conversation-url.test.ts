import { describe, expect, it } from 'vitest';
import {
  conversationPath, isConversationPath, parseConversationPath,
} from './conversation-url';

describe('canonical conversation URLs (V0 contract)', () => {
  it('builds mode root and thread paths, never the /messages API prefix', () => {
    expect(conversationPath('messages')).toBe('/messenger');
    expect(conversationPath('messages', 't-1')).toBe('/messenger/t-1');
    expect(conversationPath('monitor')).toBe('/monitor');
    expect(conversationPath('monitor', 't-2')).toBe('/monitor/t-2');
    expect(conversationPath('monitor', 'a/b')).toBe('/monitor');
  });

  it('parses mode + thread and round-trips', () => {
    expect(parseConversationPath('/messenger'))
      .toEqual({ mode: 'messages', threadId: null });
    expect(parseConversationPath('/monitor/abc-123'))
      .toEqual({ mode: 'monitor', threadId: 'abc-123' });
    expect(parseConversationPath(conversationPath('messages', 'x y')))
      .toEqual({ mode: 'messages', threadId: null });
  });

  it('rejects non-conversation and API paths', () => {
    for (const path of ['/', '/messages', '/messages/t1', '/settings',
      '/settings/members', '/directory', '/monitor/a/b', '/nope']) {
      expect(parseConversationPath(path)).toBeNull();
      expect(isConversationPath(path)).toBe(false);
    }
  });

  it('malformed thread segment degrades to the mode root', () => {
    expect(parseConversationPath('/monitor/%E0%A4%A'))
      .toEqual({ mode: 'monitor', threadId: null });
    expect(parseConversationPath('/messenger/%20'))
      .toEqual({ mode: 'messages', threadId: null });
  });
});
