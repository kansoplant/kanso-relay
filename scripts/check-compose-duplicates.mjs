#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Small duplicate-key guard for the repository's Compose files. YAML parsers
 * commonly keep only the last duplicate mapping key, which silently dropped
 * the first `environment:` block in docker-compose.yml during M7. This is not
 * a general YAML parser; it checks mapping keys by indentation/path in the
 * Compose subset used here and skips block-scalar bodies.
 */
export function findDuplicateKeys(source, filename = '<yaml>') {
  const duplicates = [];
  const stack = [];
  const seenByParent = new Map();
  let blockScalarIndent = null;

  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = raw.match(/^ */)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    let content = raw.slice(indent);
    let effectiveIndent = indent;
    if (content === '-' || content.startsWith('- ')) {
      effectiveIndent += 2;
      content = content.slice(1).trimStart();
      if (!content) {
        while (stack.length && stack.at(-1).indent >= effectiveIndent) stack.pop();
        continue;
      }
    }

    const match = content.match(/^("[^"]+"|'[^']+'|[^:#][^:]*?):(?:\s+(.*))?$/);
    if (!match) continue;
    const key = match[1].trim().replace(/^(['"])(.*)\1$/, '$2');
    const value = match[2] ?? '';

    while (stack.length && stack.at(-1).indent >= effectiveIndent) stack.pop();
    const parent = stack.map((entry) => entry.key).join('.');
    const scope = `${parent}@${effectiveIndent}`;
    const seen = seenByParent.get(scope) ?? new Map();
    if (seen.has(key)) {
      duplicates.push({
        filename,
        key,
        path: parent ? `${parent}.${key}` : key,
        firstLine: seen.get(key),
        line: index + 1,
      });
    } else {
      seen.set(key, index + 1);
      seenByParent.set(scope, seen);
    }
    stack.push({ indent: effectiveIndent, key });
    if (/^[|>][+-]?\s*(#.*)?$/.test(value.trim())) {
      blockScalarIndent = effectiveIndent;
    }
  }
  return duplicates;
}

function main() {
  const files = process.argv.slice(2);
  const targets = files.length ? files : ['docker-compose.yml', 'docker-compose.trial.yml'];
  const duplicates = targets.flatMap((file) =>
    findDuplicateKeys(readFileSync(file, 'utf8'), file));
  if (duplicates.length) {
    for (const duplicate of duplicates) {
      console.error(
        `${duplicate.filename}:${duplicate.line}: duplicate YAML key ` +
        `${duplicate.path} (first defined on line ${duplicate.firstLine})`,
      );
    }
    process.exitCode = 1;
    return;
  }
  console.log(`compose duplicate-key check passed: ${targets.join(', ')}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
