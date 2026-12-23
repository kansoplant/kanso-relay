/**
 * Endpoint matrix fail-closed test (ADR-0028): every controller
 * route in apps/api/src must be classified in ENDPOINT_MATRIX,
 * every matrix entry must exist as a route, and every sensitive
 * route (except confirmation issuance itself) must carry the
 * matching @SensitiveAction decorator. A new unclassified route
 * fails here instead of silently inheriting signed-in authority.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ENDPOINT_MATRIX } from './endpoint-matrix';

const SRC = join(__dirname, '..');

function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return controllerFiles(path);
    return name.endsWith('.controller.ts') ? [path] : [];
  });
}

interface ScannedRoute {
  method: string;
  path: string;
  sensitiveAction: string | null;
  file: string;
}

function scanRoutes(): ScannedRoute[] {
  const routes: ScannedRoute[] = [];
  for (const file of controllerFiles(SRC)) {
    const text = readFileSync(file, 'utf8');
    let prefix = '';
    // Decorator block for the next handler: @Post/@SensitiveAction
    // may appear in either order above the method definition.
    let pending: { method: string; segment: string } | null = null;
    let pendingAction: string | null = null;
    const flush = () => {
      if (!pending) return;
      const path = `/${[prefix, pending.segment].filter(Boolean).join('/')}`;
      routes.push({
        method: pending.method,
        path,
        sensitiveAction: pendingAction,
        file,
      });
      pending = null;
      pendingAction = null;
    };
    for (const line of text.split('\n')) {
      const controller = line.match(/@Controller\((?:'([^']*)')?\)/);
      if (controller) {
        flush();
        prefix = controller[1] ?? '';
        continue;
      }
      const sensitive = line.match(/@SensitiveAction\('([^']+)'\)/);
      if (sensitive) {
        pendingAction = sensitive[1];
        continue;
      }
      const handler = line.match(
        /@(Get|Post|Patch|Put|Delete|All)\((?:'([^']*)')?\)/);
      if (handler) {
        flush();
        pending = {
          method: handler[1].toUpperCase(),
          segment: handler[2] ?? '',
        };
        // One-line handler: `@Get() list(...) {` on the same line.
        if (/\w+\s*\(/.test(line.slice(line.indexOf(')') + 1))) flush();
        continue;
      }
      // Method definition line ends the decorator block.
      if (pending && /^\s+(async\s+)?[A-Za-z_]\w*\s*\(/.test(line)) {
        flush();
      }
    }
    flush();
  }
  return routes;
}

describe('endpoint matrix', () => {
  const scanned = scanRoutes();
  const key = (method: string, path: string) => `${method} ${path}`;

  it('classifies every controller route exactly once', () => {
    const matrixKeys = ENDPOINT_MATRIX.map((e) => key(e.method, e.path));
    expect(new Set(matrixKeys).size).toBe(matrixKeys.length);
    const scannedKeys = scanned.map((r) => key(r.method, r.path));
    expect(new Set(scannedKeys).size).toBe(scannedKeys.length);
    expect([...scannedKeys].sort()).toEqual([...matrixKeys].sort());
  });

  it('sensitive entries carry an action, others do not', () => {
    for (const entry of ENDPOINT_MATRIX) {
      if (entry.level === 'sensitive') {
        expect(entry.action).toBeTruthy();
      } else {
        expect(entry.action).toBeUndefined();
      }
    }
  });

  it('every sensitive route is decorated with its matrix action', () => {
    const byKey = new Map(
      scanned.map((r) => [key(r.method, r.path), r]));
    for (const entry of ENDPOINT_MATRIX) {
      const route = byKey.get(key(entry.method, entry.path));
      expect(route).toBeDefined();
      if (entry.level === 'sensitive' &&
          entry.action !== 'sensitive-confirmation.create') {
        expect(route?.sensitiveAction).toBe(entry.action);
      } else {
        expect(route?.sensitiveAction).toBeNull();
      }
    }
  });

  it('audit log view is sensitive; chat reads are session level', () => {
    const find = (method: string, path: string) =>
      ENDPOINT_MATRIX.find((e) => e.method === method && e.path === path);
    expect(find('GET', '/identity/settings/audit-logs')?.level)
      .toBe('sensitive');
    expect(find('GET', '/human/messages')?.level).toBe('session');
    expect(find('GET', '/human/monitor')?.level).toBe('session');
    expect(find('POST', '/identity/session/activity')?.level)
      .toBe('session');
    expect(find('POST', '/identity/session/unlock')?.level)
      .toBe('auth-flow');
  });
});
