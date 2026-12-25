/**
 * Settings content width (Owner 2026-12-25): one shared cap for
 * the frame wrapper and every section page, so the two never
 * drift apart. At a 24-inch desktop (1920px) the content column
 * has ~1556px after the 76px app sidebar, the 240px Settings
 * menu and 48px of page padding; the old 1040px cap left ~516px
 * empty on the right. A 1600px cap fills that column (only the
 * page padding remains) while still bounding line length on
 * wider monitors. Left-aligned, as before.
 */
export const SETTINGS_CONTENT_CLASS = 'w-full max-w-[1600px] min-w-0';
