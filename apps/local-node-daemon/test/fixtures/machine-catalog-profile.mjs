// Per-fixture machine-catalog isolation (PR #136
// P2-R3-3): production derives the machine catalog root
// from the OS user profile only (HOME / USERPROFILE),
// never from config, so independent test fixtures that
// reuse fixed synthetic account ids, provider hashes and
// bindings would collide in one shared catalog when test
// files run in parallel workers under one HOME
// (duplicate_membership / binding_reserved). Each fixture
// therefore gets its own synthetic OS profile: registries,
// configs and child processes inside one fixture still
// share that profile's catalog exactly as production
// configs on one machine do (deliberate cross-config
// sharing is preserved), while independent fixtures and
// parallel test files cannot see each other's claims.
// This is a test-harness seam only — no production config
// override is added and the machine boundary is unchanged.
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Point HOME/USERPROFILE at a fresh temp profile for the
 * duration of one test; restored (and the profile removed)
 * in t.after. Returns the profile path for fixtures that
 * need to name it (e.g. explicit child-process env).
 */
export function isolateMachineCatalog(t) {
  const profile = fs.mkdtempSync(
    join(tmpdir(), "kanso-machine-profile-"));
  fs.chmodSync(profile, 0o700);
  const saved = { HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = profile;
  process.env.USERPROFILE = profile;
  t.after(() => {
    // Restore only if this fixture's profile is still the
    // installed one, so nested/overlapping fixtures cannot
    // resurrect a deleted profile regardless of hook order.
    for (const [key, value] of Object.entries(saved)) {
      if (process.env[key] !== profile) continue;
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(profile, { recursive: true, force: true });
  });
  return profile;
}
