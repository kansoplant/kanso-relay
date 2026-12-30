// Crash-window / recovery classification for journal append +
// anchor publication (contract freeze v1, packet R4).
//
// The table below is the normative crash/recovery table; the doc
// (WINDOWS-DURABILITY.md) mirrors it and tests pin every row.
// Two failure models are kept apart throughout:
// - process-kill: OS/filesystem/storage survive, only the daemon
//   dies. Ordering below is enough to classify recovery.
// - power-loss: additionally the OS/filesystem/storage must honour
//   flush ordering. On Windows that is NOT claimed until Gate 3
//   qualifies the exact OS/NTFS/storage scope; FlushFileBuffers
//   proves a file flush only and says nothing about namespace
//   (directory entry) persistence.
//
// In every row the recorded intent is kept and a fresh submit of
// the same command is forbidden. Unknown publication is held
// across restart until journal + server continuity reconcile it.

export type DurabilityClassification =
  /** Frame + anchor verified durable within the stated scope. */
  | 'durable_recorded'
  /** Intent is on record; resume/reconcile it, never resubmit. */
  | 'recorded_intent_held'
  /** Publish was issued, outcome unknown; held across restart. */
  | 'unknown_publication_held'
  /** Integrity/continuity breach; refuse to open or proceed. */
  | 'refused_integrity'
  /** Proven nothing was recorded (only with continuity proof). */
  | 'not_recorded';

export interface CrashRecoveryRow {
  step: string;
  crashWindow: string;
  observableOnRestart: string;
  classification: DurabilityClassification;
  guaranteeScope: string;
  nextAction: string;
}

const PROCESS_KILL = 'process-kill recovery (OS/filesystem survive)';
const POSIX_FSYNC =
  'POSIX fsync scope (file + directory fsync, storage honouring flush)';
const WINDOWS_UNQUALIFIED =
  'Windows unqualified: file flush only, no namespace/power-loss claim';

export const CRASH_RECOVERY_TABLE: readonly CrashRecoveryRow[] = [
  {
    step: 'before_append',
    crashWindow: 'crash before the frame write is issued',
    observableOnRestart: 'journal tail and anchor unchanged',
    classification: 'not_recorded',
    guaranteeScope: PROCESS_KILL,
    nextAction:
      'not_recorded only with registered server continuity + ' +
      'authoritative outstanding=none; otherwise hold_unknown',
  },
  {
    step: 'append_write_partial',
    crashWindow: 'crash during WriteFile/write of the frame',
    observableOnRestart: 'torn tail after the last valid record',
    classification: 'recorded_intent_held',
    guaranteeScope: PROCESS_KILL,
    nextAction:
      'seal the torn segment, recovery_hold, classify the attempt ' +
      'from the last valid record; never truncate history',
  },
  {
    step: 'append_written_not_flushed',
    crashWindow: 'frame written, FlushFileBuffers/fsync not completed',
    observableOnRestart:
      'frame present, torn, or absent; anchor still at prior tail',
    classification: 'recorded_intent_held',
    guaranteeScope:
      'process-kill: frame usually visible; power-loss: may vanish, ' +
      'so the side effect it gated must not have happened yet',
    nextAction:
      'caller had not proceeded (append had not returned), so no ' +
      'submit followed; reconcile from journal + server state',
  },
  {
    step: 'append_flushed_anchor_not_published',
    crashWindow: 'segment flushed, anchor publish not yet issued',
    observableOnRestart: 'anchor matches a strict journal prefix',
    classification: 'recorded_intent_held',
    guaranteeScope: `${POSIX_FSYNC}; ${WINDOWS_UNQUALIFIED}`,
    nextAction: 'catch the anchor up to the journal tail on open',
  },
  {
    step: 'anchor_tmp_written_not_flushed',
    crashWindow: 'anchor tmp written, tmp flush not completed',
    observableOnRestart: 'old anchor intact; stray tmp may exist',
    classification: 'recorded_intent_held',
    guaranteeScope: PROCESS_KILL,
    nextAction: 'ignore/remove tmp, republish anchor from journal tail',
  },
  {
    step: 'anchor_tmp_flushed_not_published',
    crashWindow: 'anchor tmp flushed, move/rename not yet issued',
    observableOnRestart: 'old anchor intact (prefix), tmp complete',
    classification: 'recorded_intent_held',
    guaranteeScope: `${POSIX_FSYNC}; ${WINDOWS_UNQUALIFIED}`,
    nextAction: 'republish anchor from journal tail; tmp is not truth',
  },
  {
    step: 'anchor_publish_issued_outcome_unknown',
    crashWindow:
      'MoveFileExW/rename issued, result unknown (crash or API error)',
    observableOnRestart:
      'anchor is old (prefix), new (tail), or unreadable',
    classification: 'unknown_publication_held',
    guaranteeScope:
      'held across restart in both failure models; namespace ' +
      'persistence on Windows is unqualified until Gate 3',
    nextAction:
      'reconcile anchor against journal prefix + server continuity; ' +
      'prefix => catch up, tail => proceed, anything else => refused',
  },
  {
    step: 'anchor_published_not_verified',
    crashWindow: 'move returned, reopen/verify not completed',
    observableOnRestart: 'anchor at journal tail, checksum valid',
    classification: 'recorded_intent_held',
    guaranteeScope: `${POSIX_FSYNC}; ${WINDOWS_UNQUALIFIED}`,
    nextAction: 'verify identity + checksum on open, then proceed',
  },
  {
    step: 'anchor_verified',
    crashWindow: 'append + flush + publish + verify all returned',
    observableOnRestart: 'anchor matches journal tail exactly',
    classification: 'durable_recorded',
    guaranteeScope: `${POSIX_FSYNC}; ${WINDOWS_UNQUALIFIED}`,
    nextAction: 'caller may take the next side-effect step',
  },
  {
    step: 'disk_full_during_append_or_publish',
    crashWindow: 'ERROR_DISK_FULL / ENOSPC at any write/flush step',
    observableOnRestart: 'prior anchor intact; frame absent or torn',
    classification: 'recorded_intent_held',
    guaranteeScope: PROCESS_KILL,
    nextAction:
      'keep recorded intent, refuse new intents, operator frees ' +
      'space, then resume the recorded intent; never fresh-submit',
  },
  {
    step: 'sharing_violation_or_antivirus_lock',
    crashWindow: 'ERROR_SHARING_VIOLATION opening segment/anchor/tmp',
    observableOnRestart: 'files unchanged; lock holder unknown',
    classification: 'recorded_intent_held',
    guaranteeScope: PROCESS_KILL,
    nextAction:
      'fail closed, bounded retry of the open only (never of a ' +
      'submit), escalate to operator if it persists',
  },
  {
    step: 'acl_reparse_hardlink_ads_detected',
    crashWindow: 'guard breach found at open or before append',
    observableOnRestart: 'path facts violate policy',
    classification: 'refused_integrity',
    guaranteeScope: 'fail-closed in both failure models',
    nextAction:
      'refuse to open/append; operator investigates; never repair ' +
      'permissions in place or follow the reparse point',
  },
  {
    step: 'lock_held_by_other_writer',
    crashWindow: 'second process tries to open the same registration',
    observableOnRestart: 'LockFileEx/O_EXCL refusal',
    classification: 'refused_integrity',
    guaranteeScope: PROCESS_KILL,
    nextAction:
      'second process exits; on Windows the OS releases the lock ' +
      'when the holder dies, no stale-lock deletion by hand',
  },
  {
    step: 'anchor_ahead_of_journal',
    crashWindow: 'anchor seq beyond journal tail (records lost)',
    observableOnRestart: 'anchor lastSeq > valid journal records',
    classification: 'refused_integrity',
    guaranteeScope: 'continuity breach in both failure models',
    nextAction:
      'refuse to open; reconcile with server continuity; never ' +
      'recreate the journal as fresh',
  },
  {
    step: 'anchor_divergent_or_wrong_journal',
    crashWindow: 'journalId/hash mismatch against the anchor',
    observableOnRestart: 'journal replaced or diverged',
    classification: 'refused_integrity',
    guaranteeScope: 'continuity breach in both failure models',
    nextAction: 'refuse to open; operator + server reconcile only',
  },
  {
    step: 'journal_missing_anchor_present',
    crashWindow: 'journal directory gone, anchor survives',
    observableOnRestart: 'anchor without a journal',
    classification: 'refused_integrity',
    guaranteeScope: 'continuity breach in both failure models',
    nextAction: 'refuse provisioning-as-fresh; investigate loss first',
  },
  {
    step: 'anchor_missing_journal_present',
    crashWindow: 'anchor gone, journal content survives',
    observableOnRestart: 'journal without continuity proof',
    classification: 'refused_integrity',
    guaranteeScope: 'continuity breach in both failure models',
    nextAction: 'refuse to adopt the journal; server reconcile only',
  },
] as const;

export interface DurabilityObservation {
  journal: 'intact' | 'torn_tail' | 'missing' | 'corrupt';
  anchor:
    | 'matches_tail'
    | 'behind_prefix'
    | 'ahead'
    | 'divergent'
    | 'missing'
    | 'unreadable';
  publication: 'not_started' | 'recorded' | 'unknown' | 'verified';
  /** Server-side continuity for this journal, when known. */
  serverContinuity: 'registered_match' | 'unknown' | 'divergent';
}

export interface DurabilityRecoveryVerdict {
  classification: DurabilityClassification;
  /** Always false: recovery never authorises a fresh submit. */
  mayFreshSubmit: false;
  /** The recorded intent may resume its normal next step. */
  mayProceedWithRecordedIntent: boolean;
  nextAction: string;
}

/**
 * Pure recovery classification over restart observations. Anchor
 * mismatch is held/refused, unknown publication stays held, and
 * only a verified tail match proceeds. `not_recorded` is never
 * returned here: absence of records proves nothing without the
 * server continuity + outstanding proof in attempt-machine.
 */
export function classifyDurabilityRecovery(
  observation: DurabilityObservation,
): DurabilityRecoveryVerdict {
  const held = (
    classification: DurabilityClassification,
    nextAction: string,
  ): DurabilityRecoveryVerdict => ({
    classification,
    mayFreshSubmit: false,
    mayProceedWithRecordedIntent: false,
    nextAction,
  });

  if (observation.serverContinuity === 'divergent') {
    return held(
      'refused_integrity',
      'server continuity diverges from the local journal; refuse ' +
        'and reconcile with the operator, never resubmit',
    );
  }
  if (observation.journal === 'missing' || observation.journal === 'corrupt') {
    return held(
      'refused_integrity',
      'journal missing/corrupt; refuse to recreate or adopt, ' +
        'reconcile against anchor + server continuity',
    );
  }
  switch (observation.anchor) {
    case 'ahead':
    case 'divergent':
    case 'missing':
    case 'unreadable':
      return held(
        'refused_integrity',
        `anchor ${observation.anchor}; held/refused until operator ` +
          '+ server continuity reconcile it',
      );
    case 'behind_prefix':
      return held(
        'recorded_intent_held',
        'anchor matches a journal prefix; catch it up to the tail, ' +
          'then resume the recorded intent',
      );
    case 'matches_tail':
      break;
  }
  if (observation.publication === 'unknown') {
    return held(
      'unknown_publication_held',
      'publication outcome unknown; held across restart until ' +
        'journal + server continuity reconcile it',
    );
  }
  if (observation.journal === 'torn_tail') {
    return held(
      'recorded_intent_held',
      'torn tail sealed with recovery_hold; classify the attempt ' +
        'from the last valid record',
    );
  }
  if (observation.publication === 'verified') {
    return {
      classification: 'durable_recorded',
      mayFreshSubmit: false,
      mayProceedWithRecordedIntent: true,
      nextAction: 'proceed with the recorded intent',
    };
  }
  return held(
    'recorded_intent_held',
    'recorded but not verified; verify anchor, then resume intent',
  );
}
