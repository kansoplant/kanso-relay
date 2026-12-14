// ES-21 checker configuration validation: baseline/exception entries
// and vendor provenance registrations in line-count-baseline.json.
// Split from check-line-counts.mjs so each file stays under the
// ES-21 shared-module ceiling it enforces.

const SENSITIVE = /(^|\/)(auth|crypto|queue|admin)(\/|[-_.])/i;

// A vendor path is exempt only under a registered provenance entry
// (config.vendorExemptions): moving hand-written code into a vendor/
// directory must not, by itself, escape the ceilings.
export function vendorExemptionFor(relPath, config) {
  return (config.vendorExemptions ?? []).find(
    (entry) =>
      typeof entry?.path === 'string' &&
      relPath.startsWith(`${entry.path.replace(/\/$/, '')}/`),
  );
}

// Generated output is deliberately exact-path only. A comment in a source
// file is descriptive; this registration plus a content digest is the
// checker-verifiable part of the exemption.
export function generatedExemptionFor(relPath, config) {
  const entries = Array.isArray(config.generatedExemptions) ? config.generatedExemptions : [];
  return entries.find((entry) => entry?.path === relPath);
}

export function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed) && parsed.toISOString().slice(0, 10) === value;
}

function dayDiff(from, to) {
  return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000;
}

export function validateConfig(config, today) {
  const errors = [];
  if (!config || typeof config !== 'object') return ['config must be an object'];
  if (config.version !== 1) errors.push('config.version must be 1');
  for (const field of [
    'baseline', 'exceptions', 'vendorExemptions', 'generatedExemptions', 'historicalMigrations',
  ]) {
    if (config[field] != null && !Array.isArray(config[field])) {
      errors.push(`config.${field} must be an array`);
      config = { ...config, [field]: [] };
    }
  }
  const seen = new Map();
  const checkEntry = (entry, kind) => {
    if (!entry || typeof entry.path !== 'string' || !entry.path) {
      errors.push(`${kind} entry is missing a path`);
      return;
    }
    if (entry.path.startsWith('/') || entry.path.includes('..')) {
      errors.push(`${kind} path must be repo-relative: ${entry.path}`);
    }
    if (!Number.isInteger(entry.maxLines) || entry.maxLines <= 0) {
      errors.push(`${kind} ${entry.path}: maxLines must be a positive integer`);
    }
    if (seen.has(entry.path)) {
      errors.push(
        `duplicate ${kind} entry for ${entry.path} (already in ${seen.get(entry.path)})`,
      );
    } else {
      seen.set(entry.path, kind);
    }
  };
  for (const entry of config.baseline ?? []) checkEntry(entry, 'baseline');
  for (const entry of config.exceptions ?? []) {
    checkEntry(entry, 'exception');
    if (!entry || typeof entry !== 'object') continue;
    for (const field of ['reason', 'owner', 'followUp', 'milestone']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) {
        errors.push(`exception ${entry.path}: ${field} is required`);
      }
    }
    // Expiry is capped at the sooner of 30 days from creation and the
    // next milestone date; both bounds are recorded on the entry so
    // the cap is machine-checkable, not reviewer memory.
    for (const field of ['created', 'expires', 'milestoneDate']) {
      if (!isIsoDate(entry[field])) {
        errors.push(`exception ${entry.path}: ${field} must be YYYY-MM-DD`);
      }
    }
    if (isIsoDate(entry.created) && entry.created > today) {
      errors.push(`exception ${entry.path}: created ${entry.created} is in the future`);
    }
    if (isIsoDate(entry.expires) && entry.expires < today) {
      errors.push(`exception ${entry.path}: expired ${entry.expires} (today ${today})`);
    }
    if (isIsoDate(entry.created) && isIsoDate(entry.expires)) {
      if (dayDiff(entry.created, entry.expires) > 30) {
        errors.push(
          `exception ${entry.path}: expires ${entry.expires} is more than 30 days after created ${entry.created}`,
        );
      }
      if (entry.expires < entry.created) {
        errors.push(`exception ${entry.path}: expires is before created`);
      }
    }
    if (isIsoDate(entry.expires) && isIsoDate(entry.milestoneDate)) {
      if (entry.expires > entry.milestoneDate) {
        errors.push(
          `exception ${entry.path}: expires ${entry.expires} is after next milestone ${entry.milestone} (${entry.milestoneDate})`,
        );
      }
    }
    if (SENSITIVE.test(entry.path ?? '') && entry.ownerApproval !== true) {
      errors.push(
        `exception ${entry.path}: auth/crypto/queue/admin surface needs ownerApproval: true`,
      );
    }
  }
  const vendorPaths = [];
  for (const entry of config.vendorExemptions ?? []) {
    const label = `vendor exemption ${entry?.path ?? '(missing path)'}`;
    if (!entry || typeof entry.path !== 'string' || !entry.path) {
      errors.push('vendor exemption entry is missing a path');
      continue;
    }
    const parts = entry.path.replace(/\/$/, '').split('/');
    const vendorAt = parts.findIndex((p) => p === 'vendor' || p === 'third_party');
    if (
      entry.path.startsWith('/') || entry.path.endsWith('/') ||
      entry.path.includes('..') || entry.path.includes('\\')
    ) {
      errors.push(`${label}: path must be repo-relative`);
    }
    // The registered prefix must name one vendored library
    // (vendor/<library>), never the whole vendor directory.
    if (vendorAt === -1 || vendorAt === parts.length - 1) {
      errors.push(`${label}: path must be vendor/<library> (or third_party/<library>)`);
    }
    for (const field of ['upstream', 'version', 'source', 'sha256']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) {
        errors.push(`${label}: ${field} is required (vendor provenance)`);
      }
    }
    if (typeof entry.sha256 === 'string' && !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      errors.push(`${label}: sha256 must be a lowercase 64-character SHA-256 digest`);
    }
    if (
      typeof entry.version === 'string' &&
      (/^(latest|main|master|head|\*|x)$/i.test(entry.version.trim()) ||
        /[\^~<>=|]/.test(entry.version))
    ) {
      errors.push(`${label}: version must be pinned, not a range or moving ref`);
    }
    for (const other of vendorPaths) {
      if (entry.path.startsWith(`${other}/`) || other.startsWith(`${entry.path}/`)) {
        errors.push(`${label}: overlaps vendor exemption ${other}`);
      }
    }
    if (vendorPaths.includes(entry.path)) {
      errors.push(`${label}: duplicate vendor exemption`);
    }
    vendorPaths.push(entry.path);
  }
  const generatedPaths = new Set();
  for (const entry of config.generatedExemptions ?? []) {
    const label = `generated exemption ${entry?.path ?? '(missing path)'}`;
    if (!entry || typeof entry.path !== 'string' || !entry.path) {
      errors.push('generated exemption entry is missing a path');
      continue;
    }
    if (
      entry.path.startsWith('/') || entry.path.endsWith('/') || entry.path.includes('..') ||
      entry.path.includes('\\')
    ) {
      errors.push(`${label}: path must be an exact repo-relative file path`);
    }
    if (generatedPaths.has(entry.path)) errors.push(`${label}: duplicate generated exemption`);
    generatedPaths.add(entry.path);
    for (const field of ['generator', 'regenerationCommand', 'sha256']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) {
        errors.push(`${label}: ${field} is required`);
      }
    }
    if (typeof entry.sha256 === 'string' && !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      errors.push(`${label}: sha256 must be a lowercase 64-character SHA-256 digest`);
    }
  }
  const historical = config.historicalMigrations ?? [];
  if (new Set(historical).size !== historical.length) {
    errors.push('historicalMigrations contains duplicates');
  }
  return errors;
}
