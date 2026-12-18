// M9 Slice 0 — parent-boundary evidence runner.
// The in-process scan in run.mjs only sees lines the runner itself emits;
// library output (e.g. Better Auth ERROR lines) goes straight to
// stdout/stderr and bypasses it. This parent spawns run.mjs, captures ALL
// of its stdout+stderr, receives the tracked-secret manifest over a
// private fd 3 (never stdout/stderr), and scans every captured byte for
// exact secret values and secret patterns.
//
// Fail-closed re-emission: captured streams are re-emitted ONLY when the
// fd 3 manifest was received, parsed and validated, the scan is clean,
// AND the child exited successfully. A missing/unparseable/invalid
// manifest means the exact-secret scan had nothing to check against, so
// a pattern-only "clean" result proves nothing — in that case (and on
// any leak or child failure) the streams are suppressed and only counts
// are printed. Exit 1 on any deviation.
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const MIN_MANIFEST_SECRETS = 10;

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

// A manifest is valid only if fd 3 delivered parseable JSON: an array of
// at least MIN_MANIFEST_SECRETS distinct secret strings (each >= 6 chars,
// the scan's minimum). Anything else — empty fd, garbage, wrong shape,
// too few entries — is invalid and must suppress re-emission.
function parseManifest(raw) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return { valid: false, secrets: [] }; }
  if (!Array.isArray(parsed)) return { valid: false, secrets: [] };
  if (!parsed.every((s) => typeof s === "string" && s.length >= 6))
    return { valid: false, secrets: [] };
  const secrets = [...new Set(parsed)];
  return { valid: secrets.length >= MIN_MANIFEST_SECRETS, secrets };
}

// Spawn a child with piped stdout/stderr/fd3, capture everything, scan,
// and decide re-emission fail-closed. Never prints captured content.
async function captureChild(args) {
  const child = spawn(process.execPath, args, {
    cwd: here, stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  const chunks = { stdout: [], stderr: [], manifest: [] };
  child.stdout.on("data", (d) => chunks.stdout.push(d));
  child.stderr.on("data", (d) => chunks.stderr.push(d));
  child.stdio[3].on("data", (d) => chunks.manifest.push(d));
  const childExit = await new Promise((res) => child.on("close", res));

  const stdout = Buffer.concat(chunks.stdout).toString("utf8");
  const stderr = Buffer.concat(chunks.stderr).toString("utf8");
  const { valid: manifestValid, secrets } =
    parseManifest(Buffer.concat(chunks.manifest).toString("utf8"));
  const scan = scanStreams(stdout, stderr, secrets);
  const clean = scan.leakedStdout === 0 && scan.leakedStderr === 0 && scan.patternHits.length === 0;
  const reemitAllowed = manifestValid && clean && childExit === 0;
  return { stdout, stderr, childExit, manifestValid, secrets, scan, clean, reemitAllowed };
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

// Fail-closed self-test: a child that emits an UNPATTERNED planted secret
// (no pattern above matches it) and closes WITHOUT writing the fd 3
// manifest. The pattern-only scan sees nothing wrong, yet re-emission
// must be suppressed — counts only, planted value never echoed.
const unpatterned = "planted-unpatterned-value-9f3k7";
const noManifest = await captureChild(["-e",
  `process.stdout.write("child line ${unpatterned}\\n");` +
  `process.stderr.write("child err ${unpatterned}\\n");`]);
check("fail-closed-no-manifest-suppresses-reemit",
  noManifest.childExit === 0 && !noManifest.manifestValid && noManifest.clean &&
    !noManifest.reemitAllowed &&
    noManifest.stdout.includes(unpatterned) && noManifest.stderr.includes(unpatterned),
  `childExit=${noManifest.childExit} manifestValid=${noManifest.manifestValid} ` +
  `patternOnlyClean=${noManifest.clean} reemitAllowed=${noManifest.reemitAllowed} ` +
  `capturedStdoutBytes=${Buffer.byteLength(noManifest.stdout)} ` +
  `capturedStderrBytes=${Buffer.byteLength(noManifest.stderr)}`);

const run = await captureChild(["run.mjs"]);
const stdoutLines = run.stdout.split("\n").filter(Boolean).length;
const stderrLines = run.stderr.split("\n").filter(Boolean).length;
const betterAuthErrorLines =
  run.stderr.split("\n").filter((l) => /ERROR \[Better Auth\]/.test(l)).length;

// Re-emit captured evidence only fail-closed (valid manifest + clean
// scan + successful child); otherwise counts only below.
if (run.reemitAllowed) {
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
}
check("child-runner-exit", run.childExit === 0, `childExit=${run.childExit}`);
check("parent-capture-includes-library-stderr",
  stderrLines > 0 && betterAuthErrorLines > 0,
  `capturedStdoutLines=${stdoutLines} capturedStderrLines=${stderrLines} betterAuthErrorLines=${betterAuthErrorLines}`);
check("secret-manifest-received", run.manifestValid,
  `manifestValid=${run.manifestValid} secretsTracked=${run.secrets.length}`);
check("parent-redaction-scan-all-streams", run.clean && run.manifestValid,
  `secretsTracked=${run.secrets.length} leakedStdout=${run.scan.leakedStdout} leakedStderr=${run.scan.leakedStderr} leaked=${run.scan.leakedStdout + run.scan.leakedStderr} patternHits=${run.scan.patternHits.length}${run.scan.patternHits.length ? ` patterns=${run.scan.patternHits.join(",")}` : ""}`);
console.log(`summary deviations=${deviations} capturedStreamsReemitted=${run.reemitAllowed}`);
process.exit(deviations === 0 ? 0 : 1);
