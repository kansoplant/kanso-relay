#!/usr/bin/env node
// ES-21 deterministic line-count checker. See
// docs/standards/engineering-standard.md (ES-21) for the rule this
// implements: counting scope, ceilings, exemptions and the baseline
// ratchet. No dependencies; run with plain Node >= 20.

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOTS = ['apps', 'packages', 'scripts'];
export const EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.sh', '.py', '.sql',
]);
export const CEILINGS = {
  component: 250,
  hook: 200,
  controller: 150,
  service: 350,
  shared: 400,
  test: 600,
};
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.next', '.turbo',
]);
const SENSITIVE = /(^|\/)(auth|crypto|queue|admin)(\/|[-_.])/i;

export function countLines(text) {
  if (text === '') return 0;
  const lines = text.split('\n').length;
  return text.endsWith('\n') ? lines - 1 : lines;
}

function segments(relPath) {
  return relPath.split('/');
}

export function isTestPath(relPath) {
  const parts = segments(relPath);
  const base = parts[parts.length - 1];
  if (parts.some((p) => ['test', 'tests', '__tests__', 'e2e', 'fixtures'].includes(p))) {
    return true;
  }
  return (
    /\.(spec|test)\./.test(base) ||
    base.includes('e2e-spec') ||
    /(^|[-_.])harness\./.test(base) ||
    /(^|[-_.])mock\./.test(base) ||
    base.startsWith('test-')
  );
}

export function classifyPath(relPath) {
  const parts = segments(relPath);
  const base = parts[parts.length - 1];
  if (isTestPath(relPath)) return 'test';
  if (/^use-[^/]+\.tsx?$/.test(base) || parts.includes('hooks')) return 'hook';
  if (base.endsWith('.tsx')) return 'component';
  if (base.endsWith('.controller.ts')) return 'controller';
  if (base.endsWith('.service.ts')) return 'service';
  if (relPath.startsWith('apps/orca-wake/') && base.endsWith('.mjs')) {
    return 'service';
  }
  if (relPath.startsWith('apps/hook/') && base.endsWith('.sh')) return 'service';
  return 'shared';
}

export function exemptionFor(relPath, text, config) {
  const parts = segments(relPath);
  const base = parts[parts.length - 1];
  if ((config.historicalMigrations ?? []).includes(relPath)) {
    return 'historical-migration';
  }
  if (parts.some((p) => p === 'vendor' || p === 'third_party')) return 'vendor';
  if (parts.includes('__snapshots__') || /\.min\.(js|cjs|mjs)$/.test(base)) {
    return 'snapshot-or-minified';
  }
  const head = text.split('\n').slice(0, 20).join('\n');
  const generatedBy = /(?:@generated|generated-by)\s*:?\s*\S+/i.test(head);
  const regenerate = /(?:regenerate|regeneration-command)\s*:\s*\S+/i.test(head);
  if (generatedBy && regenerate) return 'generated';
  return null;
}

function isIsoDate(value) {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  );
}

export function validateConfig(config, today) {
  const errors = [];
  if (!config || typeof config !== 'object') return ['config must be an object'];
  if (config.version !== 1) errors.push('config.version must be 1');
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
    for (const field of ['reason', 'owner', 'followUp']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) {
        errors.push(`exception ${entry.path}: ${field} is required`);
      }
    }
    if (!isIsoDate(entry.expires)) {
      errors.push(`exception ${entry.path}: expires must be YYYY-MM-DD`);
    } else if (entry.expires < today) {
      errors.push(
        `exception ${entry.path}: expired ${entry.expires} (today ${today})`,
      );
    }
    if (SENSITIVE.test(entry.path ?? '') && entry.ownerApproval !== true) {
      errors.push(
        `exception ${entry.path}: auth/crypto/queue/admin surface needs ownerApproval: true`,
      );
    }
  }
  const historical = config.historicalMigrations ?? [];
  if (new Set(historical).size !== historical.length) {
    errors.push('historicalMigrations contains duplicates');
  }
  return errors;
}

async function walk(root, relDir, out) {
  let entries;
  try {
    entries = await readdir(path.join(root, relDir), { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(root, rel, out);
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
      out.push(rel);
    }
  }
}

export async function collectFiles(root) {
  const files = [];
  for (const dir of ROOTS) await walk(root, dir, files);
  return files.sort();
}

export async function checkLineCounts({ root, config, today }) {
  const violations = validateConfig(config, today).map((message) => ({
    kind: 'config',
    message,
  }));
  const baseline = new Map((config.baseline ?? []).map((e) => [e.path, e]));
  const exceptions = new Map((config.exceptions ?? []).map((e) => [e.path, e]));
  const files = await collectFiles(root);
  const seen = new Set();
  let checked = 0;
  let exempt = 0;
  let largest = null;

  for (const relPath of files) {
    const text = await readFile(path.join(root, relPath), 'utf8');
    if (exemptionFor(relPath, text, config)) {
      exempt += 1;
      continue;
    }
    checked += 1;
    seen.add(relPath);
    const lines = countLines(text);
    const category = classifyPath(relPath);
    const ceiling = CEILINGS[category];
    if (category !== 'test' && (!largest || lines > largest.lines)) {
      largest = { path: relPath, lines, category, ceiling };
    }
    const base = baseline.get(relPath);
    const exception = exceptions.get(relPath);
    if (base) {
      if (lines > base.maxLines) {
        violations.push({
          kind: 'baseline-growth',
          path: relPath,
          message:
            `${relPath}: ${lines} lines exceeds baseline ratchet ` +
            `${base.maxLines} (ceiling ${ceiling}); baseline files must not grow`,
        });
      } else if (lines <= ceiling) {
        violations.push({
          kind: 'baseline-stale',
          path: relPath,
          message:
            `${relPath}: ${lines} lines is within ceiling ${ceiling}; ` +
            'remove the baseline entry in the same PR',
        });
      } else if (lines < base.maxLines) {
        violations.push({
          kind: 'baseline-stale',
          path: relPath,
          message:
            `${relPath}: shrank to ${lines} lines; lower the baseline ` +
            `entry from ${base.maxLines} to ${lines} in the same PR (ratchet)`,
        });
      }
    } else if (exception) {
      if (lines > exception.maxLines) {
        violations.push({
          kind: 'exception-exceeded',
          path: relPath,
          message:
            `${relPath}: ${lines} lines exceeds exception allowance ` +
            `${exception.maxLines} (ceiling ${ceiling}, expires ${exception.expires})`,
        });
      } else if (lines <= ceiling) {
        violations.push({
          kind: 'exception-stale',
          path: relPath,
          message:
            `${relPath}: ${lines} lines is within ceiling ${ceiling}; ` +
            'remove the exception in the same PR',
        });
      }
    } else if (lines > ceiling) {
      violations.push({
        kind: 'over-ceiling',
        path: relPath,
        message:
          `${relPath}: ${lines} lines exceeds ${category} ceiling ${ceiling}; ` +
          'split by responsibility or add a time-boxed exception',
      });
    }
  }

  for (const entry of [...baseline.values(), ...exceptions.values()]) {
    if (!seen.has(entry.path)) {
      violations.push({
        kind: 'missing-file',
        path: entry.path,
        message:
          `${entry.path}: listed in baseline/exceptions but not found ` +
          '(or exempt); remove or correct the entry',
      });
    }
  }
  violations.sort((a, b) => a.message.localeCompare(b.message));
  return { violations, checked, exempt, largest };
}

function parseArgs(argv) {
  const args = { root: process.cwd(), config: null, today: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--root') args.root = argv[++i];
    else if (argv[i] === '--config') args.config = argv[++i];
    else if (argv[i] === '--today') args.today = argv[++i];
    else if (argv[i] === '--json') args.json = true;
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const root = path.resolve(args.root);
  const configPath = args.config
    ? path.resolve(args.config)
    : path.join(root, 'scripts', 'line-count-baseline.json');
  const today = args.today ?? new Date().toISOString().slice(0, 10);
  if (!isIsoDate(today)) throw new Error(`--today must be YYYY-MM-DD: ${today}`);
  await stat(root);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const result = await checkLineCounts({ root, config, today });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.violations.length === 0) {
    const largest = result.largest
      ? ` Largest production file: ${result.largest.path} ` +
        `(${result.largest.lines}/${result.largest.ceiling}).`
      : '';
    console.log(
      `ES-21 line counts: PASS (${result.checked} files checked, ` +
        `${result.exempt} exempt, ${(config.baseline ?? []).length} baseline, ` +
        `${(config.exceptions ?? []).length} exceptions).${largest}`,
    );
  } else {
    console.error(
      `ES-21 line counts: FAIL (${result.violations.length} violation(s))`,
    );
    for (const violation of result.violations) {
      console.error(`- [${violation.kind}] ${violation.message}`);
    }
  }
  return result.violations.length === 0 ? 0 : 1;
}

const invokedAsScript =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`ES-21 line counts: ERROR ${error.message}`);
      process.exitCode = 2;
    });
}
