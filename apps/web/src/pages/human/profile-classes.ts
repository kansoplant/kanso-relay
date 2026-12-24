/**
 * Shared class strings for the Profile visual (S4, export
 * docs/visual/screens/profile/{desktop,mobile}/export):
 * radius-12 cards, section header px20 py16 border-b with
 * title-md 17/22 + body-sm 13/18, body p20 (mobile p16),
 * label-lg row titles, divider rows. One place so the info
 * and security cards cannot drift apart.
 */
export const profileCardCls =
  'overflow-hidden rounded-[var(--radius-md)] border ' +
  'border-[var(--border-default)] bg-[var(--bg-surface)]';

export const profileSectionHeaderCls =
  'hidden items-center justify-between gap-4 border-b ' +
  'border-[var(--border-default)] px-5 py-4 md:flex';

export const profileSectionTitleCls =
  'text-[length:var(--text-title-md)] ' +
  'leading-[var(--leading-title-md)] font-semibold ' +
  'text-[var(--text-primary)]';

export const profileBodyTextCls =
  'text-[length:var(--text-body-sm)] ' +
  'leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';

export const profileRowTitleCls =
  'text-[13px] leading-[18px] font-semibold text-[var(--text-primary)]';

/** Mobile numbered group label (export: label-sm uppercase). */
export const profileGroupLabelCls =
  'px-1 text-[length:var(--text-label-sm)] ' +
  'leading-[var(--leading-label-sm)] font-medium uppercase ' +
  'tracking-wider text-[var(--text-muted)] md:hidden';
