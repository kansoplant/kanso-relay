// Read-only journal reader for status (plan v0.5 §7): anchor
// validates, segments scan clean, anchor matches the journal
// tail, protected paths pass the platform guard — the same
// read-only proof preflight's journal check makes, returning
// the scanned records for delivery-state derivation. No lock,
// append, anchor-write or recovery port is touched; a torn
// tail is reported as a fact for status, never repaired here.
//
// This mirrors launcher/journal-check.mjs because status may
// not widen that module; the journal package itself (scan,
// anchor, platform guard) is the shared implementation. The
// reader is an injection seam: tests supply synthetic records
// without the built journal package.
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { safeBlockerCode } from "../launcher/evidence.mjs";

const require = createRequire(import.meta.url);
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;
const resolveConfigPath = (configDir, value) =>
  isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);

function loadJournalPackage() {
  const dist = (name) =>
    require(`../../../../packages/local-daemon/dist/${name}.js`);
  return {
    ...dist("journal-scan"),
    ...dist("continuity-anchor"),
    ...dist("platform"),
  };
}

/**
 * Read the journal read-only. Returns {ok:true, records,
 * anchor:{journalId,lastSeq,lastHash}, tornTailBytes,
 * anchorMatchesTail} or {ok:false, code}. On Windows the
 * native handle inspector + ACL policy must be supplied by the
 * caller (builder); without them status reports
 * native_unavailable instead of guessing at protection.
 */
export function readJournalReadOnly({
  cfg, configPath, journalPackage, inspector = null,
  platform = process.platform, aclPolicy = null,
}) {
  let pkg;
  try {
    pkg = journalPackage ?? loadJournalPackage();
  } catch {
    return { ok: false, code: "journal_package_unavailable" };
  }
  const composition = cfg.composition;
  const configDir = dirname(resolve(configPath));
  const journalDir = resolveConfigPath(configDir, composition.journalDir);
  const anchorPath = resolveConfigPath(
    configDir, composition.continuityAnchorPath);
  const guardPlatform = platform === "win32" ? "windows" : "posix";
  let effectiveInspector = inspector;
  if (!effectiveInspector) {
    if (guardPlatform === "windows") {
      return { ok: false, code: "native_unavailable" };
    }
    effectiveInspector = pkg.defaultInspector().inspector;
  }
  const guard = {
    platform: guardPlatform,
    ...(aclPolicy ? { aclPolicy } : {}),
  };
  const registrationId = composition.expectedBinding.registrationId;
  if (!existsSync(anchorPath) || !existsSync(journalDir)) {
    return { ok: false, code: "missing_journal_or_anchor" };
  }
  try {
    pkg.assertAnchorOutsideJournal(journalDir, anchorPath, guardPlatform);
    pkg.guardAnchorParent(anchorPath, effectiveInspector, guard);
    pkg.guardPath(effectiveInspector, journalDir, "directory", guard);
    const anchor = pkg.readContinuityAnchor(
      anchorPath, effectiveInspector, guard);
    if (anchor.registrationId !== registrationId) {
      return { ok: false, code: "journal_continuity_failed" };
    }
    const { segmentNames } = pkg.listSegments(journalDir);
    if (segmentNames.length === 0) {
      return { ok: false, code: "missing_journal_or_anchor" };
    }
    const scan = pkg.scanJournalSegments(
      journalDir, segmentNames, registrationId, effectiveInspector, guard);
    pkg.validateAnchorAgainstRecords(anchor, scan.records, registrationId);
    const tail = scan.records.at(-1);
    return {
      ok: true,
      records: scan.records,
      tornTailBytes: scan.tornTailBytes,
      anchor: {
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
      },
      anchorMatchesTail: Boolean(tail) &&
        anchor.lastSeq === tail.seq && anchor.lastHash === tail.hash,
    };
  } catch (err) {
    return { ok: false, code: safeBlockerCode(err, "journal_integrity_failed") };
  }
}
