// Read-only journal/continuity proof for preflight: anchor
// validates, segments scan clean, anchor matches the journal
// tail exactly, and the anchor parent, journal dir, state store
// and registration file all pass the platform protection guard.
// On Windows the guard runs through the builder's native handle
// inspector + ACL policy — never the unlinked default inspector,
// which refuses every path. A torn tail or an anchor behind the
// tail needs recovery, which preflight must not perform — both
// are blockers here. No lock, append, anchor-write or recovery
// port is touched.
import { existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { safeBlockerCode } from "./evidence.mjs";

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
 * Read-only journal/anchor proof: anchor validates, segments
 * scan clean, anchor matches the journal tail exactly, and the
 * anchor parent, journal dir, state store and registration file
 * all pass the platform protection guard. On Windows the guard
 * runs through the builder's native handle inspector + ACL
 * policy — never the unlinked default inspector, which refuses
 * every path. A torn tail or an anchor behind the tail needs
 * recovery, which preflight must not perform — both are
 * blockers here. No lock, append, anchor-write or recovery port
 * is touched.
 */
export function checkJournalReadOnly({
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
    // State/registration protection: registration must exist and
    // be guarded; the state store is guarded when present (its
    // absence is the runtime's fresh-store case, not a breach).
    pkg.guardPath(effectiveInspector,
      resolveConfigPath(configDir, composition.registrationPath),
      "file", guard);
    const stateStorePath = resolveConfigPath(
      configDir, composition.stateStorePath);
    if (existsSync(stateStorePath)) {
      pkg.guardPath(effectiveInspector, stateStorePath, "file", guard);
    }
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
    if (scan.tornTailBytes > 0) {
      return { ok: false, code: "journal_recovery_required" };
    }
    const tail = scan.records.at(-1);
    if (!tail || anchor.lastSeq !== tail.seq || anchor.lastHash !== tail.hash) {
      return { ok: false, code: "journal_anchor_behind_tail" };
    }
    return {
      ok: true,
      summary: Object.freeze({
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
        records: scan.records.length,
        tornTailBytes: 0,
      }),
      anchor: {
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
      },
    };
  } catch (err) {
    return { ok: false, code: safeBlockerCode(err, "journal_integrity_failed") };
  }
}

