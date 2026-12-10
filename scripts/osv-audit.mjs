#!/usr/bin/env node
/**
 * osv-audit.mjs — dependency vulnerability audit via the OSV API.
 *
 * WHY THIS SCRIPT EXISTS (M5 security review, 2026-12-08): `pnpm audit`
 * and `npm audit` cannot run in this environment — the egress proxy
 * denies POST to the npm audit endpoint
 * (`POST /-/npm/v1/security/audits not permitted by policy`,
 * `ERR_PNPM_AUDIT_BAD_RESPONSE`). The OSV API
 * (https://api.osv.dev/v1/querybatch) is reachable and covers the same
 * npm advisory data (GHSA + CVE), so this script queries it for every
 * package pinned in `pnpm-lock.yaml` instead.
 *
 * Usage:
 *   node scripts/osv-audit.mjs [--lockfile pnpm-lock.yaml] [--json out.json]
 *
 * Exit code: 1 when any HIGH or CRITICAL vulnerability is found,
 * 0 otherwise (MEDIUM/LOW/UNKNOWN are reported, not fatal).
 * Network access to https://api.osv.dev is required.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const OSV_URL = 'https://api.osv.dev/v1/querybatch';
const BATCH_SIZE = 100;

function parseArgs(argv) {
  const args = { lockfile: 'pnpm-lock.yaml', json: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--lockfile') args.lockfile = argv[++i];
    else if (argv[i] === '--json') args.json = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

/**
 * Extract unique `name@version` pairs from the `packages:` section of a
 * pnpm v9 lockfile. Keys look like `'@scope/name@1.2.3':` or
 * `'name@1.2.3(peer@4.5.6)':` — the peer suffix is stripped.
 */
export function parseLockfile(text) {
  const packages = new Map();
  const inPackages = text.split('\npackages:\n')[1]?.split('\nsnapshots:')[0] ?? '';
  for (const line of inPackages.split('\n')) {
    const m = /^  '(.+)':\s*$/.exec(line);
    if (!m) continue;
    let key = m[1];
    const paren = key.indexOf('(');
    if (paren !== -1) key = key.slice(0, paren);
    const at = key.lastIndexOf('@');
    if (at <= 0) continue;
    const name = key.slice(0, at);
    const version = key.slice(at + 1);
    if (/^\d+\.\d+\.\d+/.test(version)) packages.set(`${name}@${version}`, { name, version });
  }
  return [...packages.values()];
}

function severityBand(vuln) {
  let score = null;
  for (const s of vuln.severity ?? []) {
    if (s.type === 'CVSS_V3' || s.type === 'CVSS_V4') {
      const parsed = cvssBaseScore(s.score);
      if (parsed !== null && (score === null || parsed > score)) score = parsed;
    }
  }
  // Fallback: GHSA records carry a qualitative severity in database_specific.
  if (score === null && typeof vuln.database_specific?.severity === 'string') {
    const map = { critical: 9.0, high: 7.0, moderate: 5.0, low: 2.0 };
    score = map[vuln.database_specific.severity.toLowerCase()] ?? null;
  }
  const band =
    score === null ? 'UNKNOWN' : score >= 9 ? 'CRITICAL' : score >= 7 ? 'HIGH' : score >= 4 ? 'MEDIUM' : 'LOW';
  return { score, band };
}

/**
 * CVSS 3.x base score from a vector string
 * (e.g. `CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:H/I:N/A:N`).
 * Implements the FIRST CVSS v3.1 specification formula, including its
 * round-up rule. Returns the score rounded to 1 decimal, or null when
 * the vector cannot be parsed. (CVSS v4 vectors are not scored here —
 * they fall back to `database_specific.severity` above.)
 */
export function cvssBaseScore(vector) {
  if (typeof vector !== 'string' || !vector.startsWith('CVSS:3.')) return null;
  const m = {};
  for (const part of vector.split('/').slice(1)) {
    const [k, v] = part.split(':');
    m[k] = v;
  }
  const av = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV];
  const ac = { L: 0.77, H: 0.44 }[m.AC];
  const ui = { N: 0.85, R: 0.62 }[m.UI];
  const cia = { N: 0, L: 0.22, H: 0.56 };
  const c = cia[m.C];
  const i = cia[m.I];
  const a = cia[m.A];
  if ([av, ac, ui, c, i, a].some((x) => x === undefined) || !m.S || !m.PR) return null;
  const scopeChanged = m.S === 'C';
  const pr = scopeChanged
    ? { N: 0.85, L: 0.68, H: 0.5 }[m.PR]
    : { N: 0.85, L: 0.62, H: 0.27 }[m.PR];
  if (pr === undefined) return null;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const exploitability = 8.22 * av * ac * pr * ui;
  let impact;
  if (scopeChanged) {
    impact = 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.029, 5);
    if (impact <= 0) return 0;
    return roundUp(Math.min(1.08 * (impact + exploitability), 10));
  }
  impact = 6.42 * iss;
  return roundUp(Math.min(impact + exploitability, 10));
}

/** FIRST round-up: smallest 1-decimal number >= input. */
function roundUp(input) {
  const intInput = Math.round(input * 100000);
  if (intInput % 10000 === 0) return intInput / 100000;
  return (Math.floor(intInput / 10000) * 10000 + 10000) / 100000;
}

function fixedVersion(vuln, packageName) {
  for (const affected of vuln.affected ?? []) {
    if (affected.package?.name !== packageName) continue;
    for (const range of affected.ranges ?? []) {
      if (range.type !== 'ECOSYSTEM' && range.type !== 'SEMVER') continue;
      for (const e of range.events ?? []) {
        // OSV only returns vulns affecting the queried version, so the
        // first `fixed` event in the covering range is the fix to take.
        if (e.fixed) return e.fixed;
      }
    }
  }
  return null;
}

async function queryBatch(queries) {
  const res = await fetch(OSV_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ queries }),
  });
  if (!res.ok) throw new Error(`OSV query failed: HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const lockText = readFileSync(resolve(args.lockfile), 'utf8');
  const packages = parseLockfile(lockText);
  console.log(`osv-audit: ${packages.length} pinned packages in ${args.lockfile}`);

  const findings = [];
  // NOTE: querybatch returns only `{ id, modified }` per vuln, so full
  // details (summary, severity, fixed versions) are fetched per id
  // via GET /v1/vulns/{id} below, deduplicated across packages.
  const vulnIds = new Map(); // id -> { package, version }
  for (let i = 0; i < packages.length; i += BATCH_SIZE) {
    const chunk = packages.slice(i, i + BATCH_SIZE);
    const { results } = await queryBatch(
      chunk.map((p) => ({ package: { name: p.name, ecosystem: 'npm' }, version: p.version })),
    );
    results.forEach((r, idx) => {
      for (const vuln of r.vulns ?? []) {
        if (!vulnIds.has(vuln.id)) {
          vulnIds.set(vuln.id, { package: chunk[idx].name, version: chunk[idx].version });
        }
      }
    });
    process.stderr.write(`\rqueried ${Math.min(i + BATCH_SIZE, packages.length)}/${packages.length}`);
  }
  process.stderr.write('\n');
  console.log(`osv-audit: ${vulnIds.size} distinct vulnerabilities to detail`);
  for (const [id, where] of vulnIds) {
    const res = await fetch(`${OSV_URL.replace('querybatch', `vulns/${id}`)}`);
    if (!res.ok) throw new Error(`OSV vuln lookup failed for ${id}: HTTP ${res.status}`);
    const vuln = await res.json();
    const sev = severityBand(vuln);
    findings.push({
      package: where.package,
      version: where.version,
      id: vuln.id,
      summary: vuln.summary ?? '',
      severity: sev.band,
      cvss: sev.score,
      fixed: fixedVersion(vuln, where.package),
      aliases: vuln.aliases ?? [],
    });
  }

  const counts = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
  for (const f of findings) counts[f.severity]++;
  findings.sort(
    (a, b) =>
      ({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 })[a.severity] -
        ({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3, UNKNOWN: 4 })[b.severity] ||
      a.package.localeCompare(b.package),
  );
  for (const f of findings) {
    console.log(
      `[${f.severity}${f.cvss !== null ? ` ${f.cvss}` : ''}] ${f.package}@${f.version} — ${f.id}: ${f.summary}${f.fixed ? ` (fixed in ${f.fixed})` : ' (no fixed version listed)'}${f.aliases.length ? ` [${f.aliases.join(', ')}]` : ''}`,
    );
  }
  console.log(
    `\nSummary: ${findings.length} vulnerabilities — ` +
      `CRITICAL ${counts.CRITICAL}, HIGH ${counts.HIGH}, MEDIUM ${counts.MEDIUM}, LOW ${counts.LOW}, UNKNOWN ${counts.UNKNOWN}`,
  );
  if (args.json) {
    writeFileSync(resolve(args.json), JSON.stringify({ generatedAt: new Date().toISOString(), counts, findings }, null, 2));
    console.log(`Wrote ${args.json}`);
  }
  if (counts.CRITICAL + counts.HIGH > 0) {
    console.log('Result: FAIL (HIGH/CRITICAL vulnerabilities present)');
    process.exitCode = 1;
  } else {
    console.log('Result: PASS (no HIGH/CRITICAL vulnerabilities)');
  }
}

// Only run when executed directly (importing the module, e.g. for the
// exported CVSS helper in tests, must not trigger an audit).
if (new URL(import.meta.url).pathname === process.argv[1]) {
  main().catch((err) => {
    console.error(`osv-audit failed: ${err.message}`);
    process.exit(1);
  });
}
