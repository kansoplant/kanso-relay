import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { atomicJson, checkpointFile, checkpointMaxAge, coordinationError, gitIdentity, pathsFor, readCoordinator, readJson, validateCheckpoint, withCoordinatorLock } from './coordinator-store.mjs';

// Called by the agent CLI, never by message transport. Attestations are
// operational evidence, not proof that a language model understood the file.
export async function coordinatorCommand({ workspace, recipient, terminal, command, file, epoch, verifiedHead,
  quiescent = false, identity = gitIdentity, now = Date.now }) {
  const paths = pathsFor(workspace);
  if (!terminal) throw coordinationError('terminal_identity_required');
  return withCoordinatorLock(paths, () => {
    const state = readCoordinator(paths, recipient);
    if (command === 'checkpoint') {
      if (state && !((state.phase === 'active' && state.handle === terminal) ||
          (state.phase === 'fenced' && (state.previous?.handle === terminal || state.handle === terminal)))) {
        throw coordinationError('coordinator_not_active');
      }
      const actual = checkpointFile(paths, file ?? '');
      const index = { version: 1, path: relative(paths.root, actual).replaceAll('\\', '/'),
        digest: createHash('sha256').update(readFileSync(actual)).digest('hex'),
        ...identity(paths.root), terminal, epoch: state?.epoch ?? null, updatedAt: now() };
      atomicJson(paths.index, index);
      return { status: 'checkpoint_published', ...index };
    }
    if (!state || state.epoch !== epoch) throw coordinationError('handoff_epoch_mismatch');
    if (state.recoveryRequired) throw coordinationError('coordinator_recovery_required');
    if (command === 'resume') {
      if (state.handle !== terminal || !['bootstrapping', 'verified'].includes(state.phase)) throw coordinationError('handoff_terminal_mismatch');
      const current = identity(paths.root);
      if (verifiedHead !== current.head || current.head !== state.identity?.head || current.branch !== state.identity?.branch) throw coordinationError('checkpoint_head_mismatch');
      if (state.checkpoint) {
        validateCheckpoint(paths, state.checkpoint, { identity, now, maxAgeMs: checkpointMaxAge(state) });
        if (readJson(paths.index)?.digest !== state.checkpoint.digest) throw coordinationError('checkpoint_changed');
      } else if (state.mode !== 'initialize') throw coordinationError('checkpoint_missing');
      atomicJson(paths.state, { ...state, phase: 'verified', verifiedAt: now(), verifiedHead: current.head });
      return { status: 'handoff_verified', epoch, terminal };
    }
    if (command === 'retire') {
      if (state.previous?.handle !== terminal || state.phase !== 'fenced' || !quiescent) throw coordinationError('retirement_not_quiescent');
      const index = validateCheckpoint(paths, readJson(paths.index), { identity });
      if (index.terminal !== terminal) {
        throw coordinationError('checkpoint_changed');
      }
      atomicJson(paths.state, { ...state, checkpoint: index, retirementReady: true, retiredCheckpointDigest: index.digest });
      return { status: 'retirement_ready', epoch, terminal };
    }
    throw coordinationError('unknown_coordinator_command');
  });
}
