/**
 * loadAllSettingsAgents completeness contract (simulated):
 * limit=100 pages, offset advances by records received,
 * de-duplication by id, and loud failure — never a silently
 * truncated list — on an empty page before total, a total
 * that changes mid-load, or any page error.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  loadAllSettingsAgents, type SettingsAgent,
} from './settings-agents-api';

const agent = (n: number): SettingsAgent => ({
  id: `a${n}`, handle: `muse-${n}`, displayName: `Agent ${n}`,
  title: null, status: 'active', activeTokenCount: 0,
  createdAt: '2026-12-20T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
});
const pageOf = (
  agents: SettingsAgent[], total: number, offset: number,
) => ({ data: agents, total, limit: 100, offset });

describe('loadAllSettingsAgents (simulated)', () => {
  it('loads every page, offset by received count, de-duplicated', async () => {
    const list = vi.fn(async (page?: {
      limit?: number; offset?: number;
    }) => {
      // Server returns short pages: offset must follow the
      // received count (0, 2, 4), not the requested limit.
      const offset = page?.offset ?? 0;
      const rows = [agent(1), agent(2), agent(2), agent(3),
        agent(4)];
      return pageOf(rows.slice(offset, offset + 2), 5, offset);
    });
    const agents = await loadAllSettingsAgents(list);
    expect(agents.map((a) => a.id)).toEqual(
      ['a1', 'a2', 'a3', 'a4']);
    expect(list.mock.calls.map(([p]) => p)).toEqual([
      { limit: 100, offset: 0 },
      { limit: 100, offset: 2 },
      { limit: 100, offset: 4 },
    ]);
  });

  it('empty tenant is a complete empty list', async () => {
    const list = vi.fn(async () => pageOf([], 0, 0));
    await expect(loadAllSettingsAgents(list)).resolves.toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('empty page before total fails as incomplete', async () => {
    const list = vi.fn(async (page?: { offset?: number }) => (
      (page?.offset ?? 0) === 0
        ? pageOf([agent(1)], 3, 0)
        : pageOf([], 3, page?.offset ?? 0)));
    await expect(loadAllSettingsAgents(list))
      .rejects.toThrow('Danh sách agent tải chưa đủ.');
  });

  it('total changing mid-load fails as incomplete', async () => {
    const list = vi.fn(async (page?: { offset?: number }) => (
      (page?.offset ?? 0) === 0
        ? pageOf([agent(1)], 2, 0)
        : pageOf([agent(2)], 3, 1)));
    await expect(loadAllSettingsAgents(list))
      .rejects.toThrow('Danh sách agent tải chưa đủ.');
  });

  it('a page error propagates instead of truncating', async () => {
    const list = vi.fn(async (page?: { offset?: number }) => {
      if ((page?.offset ?? 0) > 0) throw new Error('network down');
      return pageOf([agent(1)], 2, 0);
    });
    await expect(loadAllSettingsAgents(list))
      .rejects.toThrow('network down');
  });
});
