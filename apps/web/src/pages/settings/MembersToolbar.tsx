import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { Select } from '@/components/ui/select';
import { ROLE_LABELS, type MemberRole } from '@/lib/identity-api';
import type { MembersTab } from './MembersTable';
import type { MemberStatusFilter } from './visual-helpers';

const ROLE_OPTIONS: MemberRole[] = ['owner', 'admin', 'participant', 'monitor'];

/**
 * Members search row (Owner reference 2026-12-26): search field
 * plus an advanced-filter icon button (sliders) that opens a
 * panel holding the role/status filters. The button carries a
 * count badge while filters are active, so a collapsed panel
 * never hides that the list is filtered. Role/status filters
 * apply to members only, so the button/panel stay off the
 * invites tab; search itself is shared by both tabs.
 */
export function MembersToolbar({
  tab, query, onQueryChange, roleFilter, onRoleFilterChange,
  statusFilter, onStatusFilterChange,
}: {
  tab: MembersTab;
  query: string;
  onQueryChange: (query: string) => void;
  roleFilter: 'all' | MemberRole;
  onRoleFilterChange: (role: 'all' | MemberRole) => void;
  statusFilter: MemberStatusFilter;
  onStatusFilterChange: (status: MemberStatusFilter) => void;
}) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const activeFilterCount =
    (roleFilter !== 'all' ? 1 : 0) + (statusFilter !== 'all' ? 1 : 0);
  return (
    <>
      <div className="flex items-center gap-[var(--space-2)]">
        <div className="min-w-0 flex-1">
          <SearchInput
            label={tab === 'members' ? 'Tìm thành viên' : 'Tìm lời mời'}
            hideLabel
            placeholder={tab === 'members' ? 'Tìm theo tên hoặc email...' : 'Tìm theo email được mời...'}
            value={query}
            onValueChange={onQueryChange}
          />
        </div>
        {tab === 'members' && (
          <Button
            variant="outline"
            size="icon"
            aria-label={activeFilterCount > 0
              ? `Bộ lọc nâng cao, đang áp dụng ${activeFilterCount} bộ lọc`
              : 'Bộ lọc nâng cao'}
            aria-expanded={filtersOpen}
            aria-controls="members-filter-panel"
            className="relative size-11 shrink-0 rounded-[var(--radius-md)] md:size-10"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
              <path d="M4 7h9M19 7h1M4 17h3M13 17h7" />
              <circle cx="16" cy="7" r="2.25" /><circle cx="10" cy="17" r="2.25" />
            </svg>
            {activeFilterCount > 0 && (
              <span aria-hidden className="tnum absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full bg-[var(--action-primary)] text-[length:var(--text-label-sm)] leading-[var(--leading-label-sm)] font-semibold text-[var(--text-inverse)]">
                {activeFilterCount}
              </span>
            )}
          </Button>
        )}
      </div>

      {tab === 'members' && filtersOpen && (
        <div
          id="members-filter-panel"
          className="grid gap-[var(--space-3)] rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-3)] sm:grid-cols-2"
        >
          <div className="min-w-0">
            <label htmlFor="members-role-filter" className="mb-[var(--space-1)] block text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
              Vai trò
            </label>
            <Select
              id="members-role-filter"
              aria-label="Lọc theo vai trò"
              value={roleFilter}
              onChange={(event) => onRoleFilterChange(event.target.value as 'all' | MemberRole)}
            >
              <option value="all">Tất cả vai trò</option>
              {ROLE_OPTIONS.map((role) => (
                <option key={role} value={role}>{ROLE_LABELS[role]}</option>
              ))}
            </Select>
          </div>
          <div className="min-w-0">
            <label htmlFor="members-status-filter" className="mb-[var(--space-1)] block text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
              Trạng thái
            </label>
            <Select
              id="members-status-filter"
              aria-label="Lọc theo trạng thái"
              value={statusFilter}
              onChange={(event) => onStatusFilterChange(event.target.value as MemberStatusFilter)}
            >
              <option value="all">Tất cả trạng thái</option>
              <option value="active">Đang hoạt động</option>
              <option value="locked">Bị khóa</option>
            </Select>
          </div>
          {activeFilterCount > 0 && (
            <Button
              variant="ghost" size="sm"
              className="justify-self-start text-[var(--action-primary)] sm:col-span-2"
              onClick={() => { onRoleFilterChange('all'); onStatusFilterChange('all'); }}
            >
              Xóa bộ lọc
            </Button>
          )}
        </div>
      )}
    </>
  );
}
