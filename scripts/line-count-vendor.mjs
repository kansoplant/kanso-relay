// Immutable, offline-verifiable vendor provenance for ES-21.
// The digest is SHA-256 over sorted relative paths and file-byte hashes.

import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

// JavaScript relational comparison is code-unit ordering and therefore does
// not depend on the host locale (unlike localeCompare()).
export function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function filesIn(root, relDir = '') {
  const entries = await readdir(path.join(root, relDir), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => compareCodeUnits(a.name, b.name))) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await filesIn(root, rel));
    else if (entry.isFile()) files.push(rel);
    else if (entry.isSymbolicLink()) throw new Error(`vendor tree contains symlink: ${rel}`);
  }
  return files;
}

// This deliberately covers every regular file, not only counted source, so a
// registration remains tied to the exact imported library tree.
export async function vendorTreeDigest(root, relPath) {
  const absolute = path.join(root, relPath);
  if ((await lstat(absolute)).isDirectory() === false) {
    throw new Error('vendor path is not a directory');
  }
  const files = await filesIn(absolute);
  const manifest = [];
  for (const rel of files) manifest.push(`${rel}\0${sha256(await readFile(path.join(absolute, rel)))}`);
  return sha256(`${manifest.join('\n')}\n`);
}

export async function generatedFileDigest(root, relPath) {
  return sha256(await readFile(path.join(root, relPath)));
}
