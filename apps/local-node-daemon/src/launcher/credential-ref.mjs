// Credential resolution by reference only (launcher plan v3
// point 3): config names where a secret lives, never the secret.
// Two reference kinds: an environment-variable name, or a
// DPAPI-protected file (Windows CurrentUser scope) whose plaintext
// is unprotected in-process at build time. Resolved values are
// handed only to the client/Pool constructors that need them;
// they are never logged, put in evidence, or included in errors.
// Any failure is the single code credential_reference_unresolved.
import { spawnSync } from "node:child_process";

import { minimalSpawnEnv } from "../codex-b/clean-env.mjs";

function unresolved() {
  const e = new Error("credential_reference_unresolved");
  e.code = "credential_reference_unresolved";
  return e;
}

/**
 * Default DPAPI reader: Windows only. The file holds raw
 * ProtectedData bytes (CurrentUser scope, no entropy); PowerShell
 * unprotects and returns base64 so the plaintext never appears on
 * a command line. The path travels via environment, not argv
 * interpolation. Non-Windows hosts fail closed — a DPAPI
 * reference is meaningless there, never a plaintext fallback.
 */
export function readDpapiFile(path, { platform = process.platform, spawn = spawnSync, env = process.env } = {}) {
  if (platform !== "win32") throw unresolved();
  // Narrow spawn grant: absolute system PowerShell only, never a
  // PATH lookup an attacker-writable entry could hijack.
  const systemRoot = env.SystemRoot ?? env.WINDIR;
  if (typeof systemRoot !== "string" ||
      !/^[A-Za-z]:[\\/]/.test(systemRoot)) {
    throw unresolved();
  }
  const powershell =
    `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes=[IO.File]::ReadAllBytes($env:KANSO_DPAPI_FILE)",
    "$plain=[Security.Cryptography.ProtectedData]::Unprotect(" +
      "$bytes,$null,'CurrentUser')",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join(";");
  let result;
  try {
    result = spawn(powershell,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      {
        encoding: "utf8",
        timeout: 15000,
        windowsHide: true,
        cwd: `${systemRoot}\\System32`,
        // Minimal env: the unprotect child needs no daemon secret
        // and no inherited PATH.
        env: { ...minimalSpawnEnv(env), KANSO_DPAPI_FILE: path },
      });
  } catch {
    throw unresolved();
  }
  if (!result || result.error || result.status !== 0 ||
      typeof result.stdout !== "string" || result.stdout.trim() === "") {
    throw unresolved();
  }
  const value = Buffer.from(result.stdout.trim(), "base64")
    .toString("utf8").trim();
  if (!value) throw unresolved();
  return value;
}

/**
 * Resolve one validated credential reference to its value.
 * `deps.readDpapiFile` is the test-injection seam; production
 * uses the Windows DPAPI reader above.
 */
export function resolveCredentialRef(ref, { env = process.env, readDpapiFile: read = readDpapiFile } = {}) {
  let value = null;
  try {
    if (ref?.kind === "env") value = env[ref.name] ?? null;
    else if (ref?.kind === "dpapi-file") value = read(ref.path);
  } catch {
    throw unresolved();
  }
  if (typeof value !== "string" || value.trim() === "") throw unresolved();
  return value;
}

/** Metadata-only description of a reference, safe for evidence. */
export function describeCredentialRef(ref) {
  return ref?.kind === "env"
    ? { kind: "env", name: ref.name }
    : { kind: "dpapi-file" };
}
