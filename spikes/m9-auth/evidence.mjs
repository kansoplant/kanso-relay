// M9 Slice 0 — parent-boundary evidence runner.
// The in-process scan in run.mjs only sees lines the runner itself emits;
// library output (e.g. Better Auth ERROR lines) goes straight to
// stdout/stderr and bypasses it. This parent spawns run.mjs, captures ALL
// of its stdout+stderr, receives the tracked-secret manifest over a
// private fd 3 (never stdout/stderr), and scans every captured byte for
// exact secret values and secret patterns. Captured streams are
// re-emitted only after the scan passes; on any leak they are suppressed
// and only counts are printed. Exit 1 on any deviation.
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

const PATTERNS = [
  ["session-cookie-value", /session_token=[A-Za-z0-9._-]{8,}/],
  ["otpauth-uri", /otpauth:\/\//],
  ["totp-secret-param", /[?&]secret=[A-Za-z0-9]{8,}/],
  ["oauth-state-param", /[?&]state=[^&\s]{4,}/],
  ["oauth-code-param", /[?&]code=[^&\s]{4,}/],
  ["bearer-token", /Bearer\s+[A-Za-z0-9._-]{8,}/],
  ["set-cookie-header", /set-cookie:/i],
  ["totp-uri-field", /totpURI/],
  ["password-literal", /(OwnerPass|StrangerPass)/],
  ["auth-secret-literal", /spike-secret-/],
  ["backup-code-array", /backupCodes"?\s*[:=]\s*\[/],
];

function scanStreams(stdout, stderr, secrets) {
  const exact = (text) =>
    secrets.filter((s) => s && String(s).length >= 6 && text.includes(String(s))).length;
  const patternHits = [];
  for (const [stream, text] of [["stdout", stdout], ["stderr", stderr]])
    for (const [name, re] of PATTERNS) if (re.test(text)) patternHits.push(`${stream}:${name}`);
  return { leakedStdout: exact(stdout), leakedStderr: exact(stderr), patternHits };
}

let deviations = 0;
const check = (name, ok, evidence) => {
  if (!ok) deviations++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${evidence}`);
};

// Scanner self-test: a planted secret in either stream must be caught,
// otherwise a clean scan below proves nothing.
const planted = scanStreams(
  "evidence session_token=plantedtoken123456\n",
  "ERROR [Better Auth]: callback?state=plantedstate123 planted-secret-value\n",
  ["planted-secret-value"],
);
check("scanner-self-test-planted-secret",
  planted.leakedStderr === 1 && planted.patternHits.length >= 2,
  `plantedLeakedStderr=${planted.leakedStderr} plantedPatternHits=${planted.patternHits.length}`);

const child = spawn(process.execPath, ["run.mjs"], {
  cwd: here, stdio: ["ignore", "pipe", "pipe", "pipe"],
});
const chunks = { stdout: [], stderr: [], manifest: [] };
child.stdout.on("data", (d) => chunks.stdout.push(d));
child.stderr.on("data", (d) => chunks.stderr.push(d));
child.stdio[3].on("data", (d) => chunks.manifest.push(d));
const childExit = await new Promise((res) => child.on("close", res));

const stdout = Buffer.concat(chunks.stdout).toString("utf8");
const stderr = Buffer.concat(chunks.stderr).toString("utf8");
let secrets = [];
try { secrets = JSON.parse(Buffer.concat(chunks.manifest).toString("utf8")); } catch { /* handled below */ }
if (!Array.isArray(secrets)) secrets = [];
secrets = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 6))];

const stdoutLines = stdout.split("\n").filter(Boolean).length;
const stderrLines = stderr.split("\n").filter(Boolean).length;
const betterAuthErrorLines = stderr.split("\n").filter((l) => /ERROR \[Better Auth\]/.test(l)).length;
const scan = scanStreams(stdout, stderr, secrets);
const clean = scan.leakedStdout === 0 && scan.leakedStderr === 0 && scan.patternHits.length === 0;

// Re-emit captured evidence only when clean; a leaking stream is never
// echoed back into the terminal/log.
if (clean) {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
}
check("child-runner-exit", childExit === 0, `childExit=${childExit}`);
check("parent-capture-includes-library-stderr",
  stderrLines > 0 && betterAuthErrorLines > 0,
  `capturedStdoutLines=${stdoutLines} capturedStderrLines=${stderrLines} betterAuthErrorLines=${betterAuthErrorLines}`);
check("secret-manifest-received", secrets.length >= 10, `secretsTracked=${secrets.length}`);
check("parent-redaction-scan-all-streams", clean,
  `secretsTracked=${secrets.length} leakedStdout=${scan.leakedStdout} leakedStderr=${scan.leakedStderr} leaked=${scan.leakedStdout + scan.leakedStderr} patternHits=${scan.patternHits.length}${scan.patternHits.length ? ` patterns=${scan.patternHits.join(",")}` : ""}`);
console.log(`summary deviations=${deviations} capturedStreamsReemitted=${clean}`);
process.exit(deviations === 0 ? 0 : 1);
