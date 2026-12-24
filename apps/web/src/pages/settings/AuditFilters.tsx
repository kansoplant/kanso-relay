import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { SearchInput } from '@/components/ui/search-input';
import { Select } from '@/components/ui/select';
import {
  AUDIT_ACTION_OPTIONS, AUDIT_PRESETS, type AuditPreset,
} from './audit-helpers';
import type { AuditAdvancedState } from './use-audit';

const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';

const ADVANCED_TEXT: Array<{
  key: 'actor' | 'action' | 'targetType' | 'targetId';
  label: string; placeholder: string;
}> = [
  { key: 'actor', label: 'Người / agent thực hiện (khớp chính xác)', placeholder: 'vd human:<mã người> hoặc muse-hanah' },
  { key: 'action', label: 'Mã hành động (khớp chính xác)', placeholder: 'vd allowlist.add' },
  { key: 'targetType', label: 'Loại đối tượng (khớp chính xác)', placeholder: 'vd allowlist' },
  { key: 'targetId', label: 'Mã đối tượng (khớp chính xác)', placeholder: 'UUID đối tượng' },
];

/**
 * Audit filters (visual S3, plan mục 4): one compact row like
 * the export — client search over loaded rows, exact action
 * select, time preset (Hôm nay/7/30 ngày) — plus an advanced
 * panel that only opens for deep lookup (exact actor/action/
 * target and specific local datetimes). No six permanent
 * fields, no horizontal overflow at 768–1024 or on mobile.
 */
export function AuditFilters({
  query, onQueryChange, preset, action, advanced, onAdvancedChange,
  busy, loadedCount, total, onApplyMain, onApplyAdvanced, onClear,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  preset: AuditPreset | null;
  action: string;
  advanced: AuditAdvancedState;
  onAdvancedChange: (next: AuditAdvancedState) => void;
  busy: boolean;
  loadedCount: number;
  total: number;
  onApplyMain: (preset: AuditPreset, action: string) => void;
  onApplyAdvanced: () => void;
  onClear: () => void;
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const set = (key: keyof AuditAdvancedState, value: string) =>
    onAdvancedChange({ ...advanced, [key]: value });

  return (
    <div className="flex min-w-0 flex-col gap-[var(--space-3)]">
      <div className="flex min-w-0 flex-wrap items-end gap-[var(--space-3)]">
        <div className="min-w-[220px] flex-1">
          <SearchInput
            label="Tìm trong dữ liệu đã tải"
            hideLabel
            placeholder="Tìm trong dữ liệu đã tải"
            value={query}
            onValueChange={onQueryChange}
          />
        </div>
        <div className="min-w-[200px] flex-1 sm:max-w-[280px]">
          <FormField label="Loại hành động">
            {(field) => (
              <Select
                {...field}
                value={action}
                disabled={busy}
                onChange={(e) => onApplyMain(preset ?? '7d', e.target.value)}
              >
                <option value="">Tất cả loại hành động</option>
                {AUDIT_ACTION_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            )}
          </FormField>
        </div>
        <div className="min-w-[160px] flex-1 sm:max-w-[200px]">
          <FormField label="Khoảng thời gian">
            {(field) => (
              <Select
                {...field}
                value={preset ?? 'custom'}
                disabled={busy}
                onChange={(e) => {
                  if (e.target.value !== 'custom') {
                    onApplyMain(e.target.value as AuditPreset, action);
                  }
                }}
              >
                {preset === null && (
                  <option value="custom">Khoảng nâng cao</option>
                )}
                {AUDIT_PRESETS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            )}
          </FormField>
        </div>
        <Button
          type="button" variant="outline" disabled={busy}
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((open) => !open)}
        >
          Lọc nâng cao
        </Button>
      </div>

      {loadedCount < total && (
        <p className={bodyCls}>
          Ô tìm kiếm chỉ tìm trong {loadedCount} dòng đã tải, tổng số{' '}
          {total} dòng khớp bộ lọc. Bấm “Tải thêm” để mở rộng phạm vi tìm.
        </p>
      )}

      {advancedOpen && (
        <form
          className="rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)]"
          onSubmit={(event) => {
            event.preventDefault();
            onApplyAdvanced();
          }}
        >
          <p className={bodyCls}>
            Lọc khớp chính xác phía máy chủ. Ngày giờ nhập theo giờ
            của thiết bị này; mốc “đến trước” không gồm chính mốc đó
            (khoảng nửa mở), đúng như các khoảng Hôm nay/7/30 ngày.
          </p>
          <div className="mt-[var(--space-3)] grid min-w-0 gap-[var(--space-3)] sm:grid-cols-2">
            {ADVANCED_TEXT.map(({ key, label, placeholder }) => (
              <FormField key={key} label={label}>
                {(field) => (
                  <Input
                    {...field}
                    value={advanced[key]}
                    placeholder={placeholder}
                    onChange={(e) => set(key, e.target.value)}
                  />
                )}
              </FormField>
            ))}
            <FormField label="Từ thời điểm (giờ thiết bị)">
              {(field) => (
                <Input
                  {...field} type="datetime-local"
                  value={advanced.from}
                  onChange={(e) => set('from', e.target.value)}
                />
              )}
            </FormField>
            <FormField label="Đến trước thời điểm (giờ thiết bị)">
              {(field) => (
                <Input
                  {...field} type="datetime-local"
                  value={advanced.to}
                  onChange={(e) => set('to', e.target.value)}
                />
              )}
            </FormField>
          </div>
          <div className="mt-[var(--space-3)] flex flex-wrap gap-[var(--space-2)]">
            <Button type="submit" disabled={busy}>
              Áp dụng lọc nâng cao
            </Button>
            <Button
              type="button" variant="outline" disabled={busy}
              onClick={onClear}
            >
              Xoá bộ lọc
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
