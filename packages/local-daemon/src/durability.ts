// Durability binding selection (contract freeze v1, packet R4).
//
// win32 always gets the Windows binding with NO native primitives
// linked in this slice, so every operation fails closed with
// `native_unavailable` until a handle-based native binding is
// linked and qualified at Gate 3. There is no environment flag,
// config switch or fallback that turns Windows durability "on"
// from JavaScript: claiming it requires the native binding plus
// qualification evidence, not a boolean.
//
// POSIX gets the reviewed POSIX binding unchanged.

import { AclPolicy } from './platform';
import {
  DurabilityBinding, DurabilityPlatform,
} from './durability-contract';
import { PosixDurabilityBinding } from './durability-posix';
import { WindowsDurabilityBinding } from './durability-windows';

export function defaultDurabilityBinding(
  aclPolicy: AclPolicy | null = null,
  platform: NodeJS.Platform = process.platform,
): DurabilityBinding {
  if (platform === 'win32') {
    return new WindowsDurabilityBinding(null, aclPolicy);
  }
  return new PosixDurabilityBinding();
}

export function durabilityPlatformOf(
  platform: NodeJS.Platform = process.platform,
): DurabilityPlatform {
  return platform === 'win32' ? 'windows' : 'posix';
}
