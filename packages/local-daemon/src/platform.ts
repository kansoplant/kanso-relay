// Platform safety guard: ACL / reparse / no-follow, fail-closed.
//
// The Windows policy decisions are pure functions over facts reported by a
// native inspector, so they are unit-testable on Linux. The native Windows
// binding (GetFileInformationByHandleEx, DACL read, reparse tag, LockFileEx,
// FlushFileBuffers file flush) is NOT implemented in this slice: without an
// injected native inspector the Windows guard refuses to open anything
// instead of silently passing checks it cannot perform. Contract freeze v1
// (packet R4, durability-contract.ts) governs the binding to come:
// REPLACEFILE_WRITE_THROUGH is forbidden and FlushFileBuffers never proves
// namespace persistence. POSIX gets a real implementation: lstat without
// following links, owner-only mode bits, fsync of file and directory.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { failClosed } from './types';

export interface AclAce {
  sid: string;
  type: 'allow' | 'deny';
  /** Coarse rights summary from the native inspector. */
  rights: 'read' | 'write' | 'read_write' | 'full' | 'none';
}

export interface AclFacts {
  /** DACL protected from inheritance. */
  protectedDacl: boolean;
  ownerSid: string;
  aces: AclAce[];
}

export interface PathFacts {
  exists: boolean;
  kind: 'file' | 'directory' | 'other' | 'missing';
  /** Symlink on POSIX; any reparse point (symlink/junction/mount) on Windows. */
  isReparse: boolean;
  reparseTag: number;
  hardLinkCount: number;
  /** Volume + file id style identity, comparable for equality only. */
  identity: string;
  acl: AclFacts | null;
  /** POSIX mode bits; null on Windows. */
  mode: number | null;
}

export interface PathInspector {
  inspect(targetPath: string): PathFacts;
}

export const SID_EVERYONE = 'S-1-1-0';
export const SID_AUTHENTICATED_USERS = 'S-1-5-11';
export const SID_SYSTEM = 'S-1-5-18';
export const SID_BUILTIN_USERS = 'S-1-5-32-545';

const BROAD_SIDS = new Set([SID_EVERYONE, SID_AUTHENTICATED_USERS, SID_BUILTIN_USERS]);

export interface AclPolicy {
  /** SID of the user the sidecar runs as; the only allowed grantee. */
  ownerSid: string;
  /** Installer/operator decision (spec open point O8); default false. */
  allowSystem: boolean;
}

/** Pure Windows ACL policy. Returns a reason code, or null when acceptable. */
export function evaluateWindowsAcl(facts: AclFacts | null, policy: AclPolicy): string | null {
  if (!facts) return 'acl_unavailable';
  if (!facts.protectedDacl) return 'acl_not_protected';
  if (facts.ownerSid !== policy.ownerSid) return 'acl_owner_mismatch';
  for (const ace of facts.aces) {
    if (ace.type === 'deny') return 'acl_deny_ace_unexpected';
    if (ace.rights === 'none') continue;
    if (BROAD_SIDS.has(ace.sid)) return 'acl_broad_grant';
    if (ace.sid === policy.ownerSid) continue;
    if (ace.sid === SID_SYSTEM && policy.allowSystem) continue;
    return 'acl_foreign_grant';
  }
  return null;
}

/** Pure reparse/hardlink policy over inspector facts. */
export function evaluatePathFacts(
  facts: PathFacts,
  expected: 'file' | 'directory',
): string | null {
  if (!facts.exists || facts.kind === 'missing') return 'path_missing';
  if (facts.isReparse || facts.reparseTag !== 0) return 'reparse_point';
  if (facts.kind !== expected) return 'path_kind_mismatch';
  if (expected === 'file' && facts.hardLinkCount !== 1) return 'hardlink_count';
  return null;
}

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** Reject ADS, reserved device names and other unsafe Windows components. */
export function validateWindowsComponent(name: string): string | null {
  if (name.length === 0 || name.length > 255) return 'name_length';
  if (name.includes(':')) return 'alternate_data_stream';
  // eslint-disable-next-line no-control-regex -- control chars are the point
  if (/[\u0000-\u001f<>"/\\|?*]/.test(name)) return 'name_characters';
  if (name === '.' || name === '..') return 'dot_component';
  if (name.endsWith('.') || name.endsWith(' ')) return 'name_trailing_dot_or_space';
  if (RESERVED_NAMES.test(name)) return 'reserved_name';
  return null;
}

/** NTFS is case-insensitive: paths differing only by case are one target. */
export function sameWindowsPath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Windows inspector seam. A native binding must be injected after Windows
 * qualification; until then every inspection fails closed.
 */
export class WindowsPathInspector implements PathInspector {
  constructor(private readonly native: PathInspector | null = null) {}
  inspect(targetPath: string): PathFacts {
    if (!this.native) {
      failClosed(
        'windows_native_inspector_unavailable',
        `refusing to trust path without native ACL/reparse inspection: ${path.basename(targetPath)}`,
      );
    }
    return this.native.inspect(targetPath);
  }
}

export class PosixPathInspector implements PathInspector {
  inspect(targetPath: string): PathFacts {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(targetPath);
    } catch {
      return {
        exists: false, kind: 'missing', isReparse: false, reparseTag: 0,
        hardLinkCount: 0, identity: '', acl: null, mode: null,
      };
    }
    return {
      exists: true,
      kind: st.isFile() ? 'file' : st.isDirectory() ? 'directory' : 'other',
      isReparse: st.isSymbolicLink(),
      reparseTag: 0,
      hardLinkCount: st.nlink,
      identity: `${st.dev}:${st.ino}`,
      acl: null,
      mode: st.mode & 0o7777,
    };
  }
}

/** POSIX analogue of the ACL policy: owner-only access, nothing broader. */
export function evaluatePosixMode(mode: number | null): string | null {
  if (mode === null) return 'mode_unavailable';
  if ((mode & 0o077) !== 0) return 'mode_too_broad';
  return null;
}

export interface GuardOptions {
  platform: 'posix' | 'windows';
  aclPolicy?: AclPolicy;
}

/**
 * Validate one path through the inspector and the platform policy.
 * Throws SidecarError (fail-closed) on any violation; returns the facts.
 */
export function guardPath(
  inspector: PathInspector,
  targetPath: string,
  expected: 'file' | 'directory',
  options: GuardOptions,
): PathFacts {
  if (options.platform === 'windows') {
    for (const component of targetPath.split(/[\\/]+/).filter(Boolean)) {
      if (/^[a-zA-Z]:$/.test(component)) continue; // drive letter
      const bad = validateWindowsComponent(component);
      if (bad) failClosed(bad, `unsafe Windows path component: ${component}`);
    }
  }
  const facts = inspector.inspect(targetPath);
  const pathProblem = evaluatePathFacts(facts, expected);
  if (pathProblem) failClosed(pathProblem, `path check failed: ${targetPath}`);
  if (options.platform === 'windows') {
    if (!options.aclPolicy) failClosed('acl_policy_missing', 'Windows ACL policy required');
    const aclProblem = evaluateWindowsAcl(facts.acl, options.aclPolicy);
    if (aclProblem) failClosed(aclProblem, `ACL check failed: ${targetPath}`);
  } else {
    const modeProblem = evaluatePosixMode(facts.mode);
    if (modeProblem) failClosed(modeProblem, `mode check failed: ${targetPath}`);
  }
  return facts;
}

/**
 * fsync a directory so a creation/replacement inside it is durable.
 * Windows has no directory-fsync equivalent (fsync on a directory
 * handle returns EPERM) and namespace persistence there is NOT
 * claimed until the qualified durability binding proves it
 * (durability-contract.ts), so this is a no-op on win32 — the same
 * precedent as the gatekeeper/state-store directory fsync guards.
 */
export function fsyncDirectory(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function defaultInspector(): { inspector: PathInspector; platform: 'posix' | 'windows' } {
  if (process.platform === 'win32') {
    return { inspector: new WindowsPathInspector(null), platform: 'windows' };
  }
  return { inspector: new PosixPathInspector(), platform: 'posix' };
}
