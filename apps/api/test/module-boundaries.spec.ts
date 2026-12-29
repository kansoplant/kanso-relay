/**
 * Module-boundary architecture test (unit-level, no database).
 *
 * Enforces ARCHITECTURE.md §4 (CODE-REVIEW-REMEDIATION-2026-12-08,
 * findings 4.6 + 4.9):
 *
 * - One owner per table: a module may WRITE only the tables it owns
 *   (see OWNERSHIP below, mirroring §2.1).
 * - Cross-module READS through a repository (`find`, `findOne`,
 *   `count`, query-builder selects) are allowed; they change no other
 *   module's state.
 * - Cross-module WRITES are forbidden, except the APPROVED EXCEPTIONS
 *   in WRITE_EXCEPTIONS (ARCHITECTURE.md §4 rule 7, recorded in
 *   ADR-0017). Each exception exists because a normative requirement
 *   forces the write into the same database transaction as the
 *   owning module's write (§3: one send = one transaction; §6.2: ack
 *   sets message status).
 * - Type-only imports of another module's entity/enum are allowed and
 *   are not tracked here: this test only looks at repository access
 *   (`getRepository(X)` / `InjectRepository(X)`), never at imports.
 *
 * How it works: the test parses every production TypeScript file under
 * `apps/api/src/<module>/` with the TypeScript compiler API, resolves
 * each repository write (`.save` / `.update` / `.delete` / `.remove` /
 * `.insert` / `.upsert` / query-builder `.delete()` / `.update()`,
 * including writes through a transaction `EntityManager`) to its
 * entity, and asserts the entity is owned by the module or covered
 * by WRITE_EXCEPTIONS. It also asserts every exception is actually
 * exercised (so a stale exception fails) and every repository target
 * is a known entity.
 *
 * Regression proof: run this test once with WRITE_EXCEPTIONS emptied
 * and it FAILS, listing the five sanctioned writes (messaging →
 * QueueEntry / ThreadMember, queue → Message, admin → Message,
 * retention → Message). With the list in place it passes.
 *
 * DEFERRED FOLLOW-UP (frozen MVP scope — not done here): refactor the
 * services so each cross-module write goes through an owner-service
 * method that accepts an `EntityManager` (for example
 * `QueueService.createEntries(manager, …)` and
 * `MessagingService.setStatus(manager, …)`), so the transaction
 * requirement is met without any module holding another module's
 * repository. Until that refactor lands, WRITE_EXCEPTIONS is the
 * boundary.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

const SRC_DIR = path.resolve(__dirname, '..', 'src');

/** Entity name → owning module (ARCHITECTURE.md §2.1). */
const OWNERSHIP: Record<string, string> = {
  Agent: 'agents',
  AgentToken: 'auth',
  AllowlistEntry: 'policy',
  ThreadMember: 'policy',
  Thread: 'messaging',
  Message: 'messaging',
  MessageDispositionRecord: 'messaging',
  QueueEntry: 'queue',
  ProcessedEvent: 'queue',
  AuditLog: 'audit',
  Asset: 'assets',
  MessageAsset: 'assets',
  // M9 identity (Slice 1/2): tenant, membership, invite, grant,
  // mail-outbox and binding tables are owned by the identity module.
  Organization: 'identity',
  OrganizationMember: 'identity',
  HumanInvite: 'identity',
  HumanInviteGrant: 'identity',
  HumanThreadGrant: 'identity',
  IdentityMailOutbox: 'identity',
  IdentityInviteBinding: 'identity',
  ViewerToken: 'auth',
  ViewerThreadGrant: 'viewer',
  Department: 'directory',
  DepartmentMember: 'directory',
  NotificationRead: 'notifications',
  ProfilePreference: 'profile-search',
  // Decision cards (ADR-0034): opaque state/tombstone/idempotency
  // tables are owned by the decisions module.
  DecisionCard: 'decisions',
  DecisionTombstone: 'decisions',
  DecisionIdempotency: 'decisions',
  // S1 admission/evidence (ADR-0035): node, registration, route
  // ownership, attempt and evidence-event tables are owned by the
  // delivery module; queue calls its tx helpers on claim/requeue.
  DeliveryNode: 'delivery',
  DeliveryRegistration: 'delivery',
  DeliveryRouteOwnership: 'delivery',
  DeliveryAttempt: 'delivery',
  DeliveryEvidenceEvent: 'delivery',
};

interface WriteException {
  module: string;
  entity: string;
  /** Why the write must happen in the owning module's transaction. */
  why: string;
}

/**
 * Approved cross-module writes (ARCHITECTURE.md §4 rule 7, ADR-0017).
 * The `why` text must stay in sync with the rule-7 list in
 * ARCHITECTURE.md; the test asserts every entry here is exercised by
 * at least one real write, so a stale entry fails loudly.
 */
const WRITE_EXCEPTIONS: WriteException[] = [
  {
    module: 'messaging',
    entity: 'QueueEntry',
    why: 'send transaction (§3, §6.1 step 6): message + N queue entries in one transaction',
  },
  {
    module: 'messaging',
    entity: 'ThreadMember',
    why: 'thread create/add/remove member: membership rows atomically with their thread',
  },
  {
    module: 'queue',
    entity: 'Message',
    why: 'ack/delivered/dead-letter sync (§6.2): message status in the same transaction as the queue-entry update',
  },
  {
    module: 'admin',
    entity: 'Message',
    why: 'purgeMessage: break-glass purge deletes the message row (FK cascades) with its audit row',
  },
  {
    module: 'retention',
    entity: 'Message',
    why: 'expiry marking + TTL purge: retention owns expires_at (§2.1); no separate expiry table exists',
  },
  {
    module: 'decisions',
    entity: 'Message',
    why: 'atomic resolve (ADR-0034): encrypted decision_response message in the same transaction as the card claim, idempotency record, tombstone and audit',
  },
  {
    module: 'decisions',
    entity: 'QueueEntry',
    why: 'atomic resolve fanout (ADR-0034): response queue entries in the same transaction as the card claim and response message',
  },
];

const WRITE_METHODS = new Set([
  'save',
  'insert',
  'update',
  'delete',
  'remove',
  'softDelete',
  'softRemove',
  'restore',
  'upsert',
  'increment',
  'decrement',
]);

interface DetectedWrite {
  module: string;
  entity: string;
  file: string;
  line: number;
  method: string;
}

interface ServiceScan {
  module: string;
  file: string;
  writes: DetectedWrite[];
  /** Every entity named by getRepository(X) / InjectRepository(X). */
  targets: string[];
}

function listServiceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'dto') walk(full);
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        !entry.name.endsWith('.spec.ts') &&
        !entry.name.endsWith('.controller.ts') &&
        !entry.name.endsWith('.module.ts')
      ) {
        out.push(full);
      }
    }
  };
  for (const module of fs.readdirSync(SRC_DIR, { withFileTypes: true })) {
    if (module.isDirectory()) walk(path.join(SRC_DIR, module.name));
  }
  return out.sort();
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/**
 * Resolve the entity behind a repository-access expression, or null
 * when the expression is not a repository (e.g. a Map or a cipher).
 * `lookup` resolves a repository holder to its entity: bare variable
 * names (`repo`) and `this.<prop>` names (`this.tokens`).
 */
function resolveEntity(
  expr: ts.Expression,
  sf: ts.SourceFile,
  lookup: (key: string) => string | null,
): string | null {
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === 'getRepository'
    ) {
      const arg = expr.arguments[0];
      return arg && ts.isIdentifier(arg) ? arg.text : null;
    }
    if (ts.isPropertyAccessExpression(callee)) {
      return resolveEntity(callee.expression, sf, lookup);
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(expr)) {
    const key = expr.getText(sf);
    const hit = lookup(key);
    if (hit) return hit;
    return resolveEntity(expr.expression, sf, lookup);
  }
  if (ts.isIdentifier(expr)) {
    return lookup(expr.text);
  }
  return null;
}

/**
 * Resolve the entity of a variable that is handed to
 * `manager.save(x)` / `manager.update(Entity, …)`:
 * - the identifier itself is an entity class name, or
 * - its declaration (in the same function as the call) creates it via
 *   `manager.create(Entity, …)`, `<repo>.create(…)` (repo resolved
 *   through `lookup`), or `new Entity(…)`.
 */
function resolveVariableEntity(
  name: string,
  callNode: ts.Node,
  sf: ts.SourceFile,
  lookup: (key: string) => string | null,
): string | null {
  if (OWNERSHIP[name] !== undefined) return name;
  // Search the enclosing function first; fall back to the whole file.
  let scope: ts.Node = sf;
  let cursor: ts.Node | undefined = callNode;
  while (cursor !== undefined) {
    if (
      ts.isFunctionDeclaration(cursor) ||
      ts.isMethodDeclaration(cursor) ||
      ts.isFunctionExpression(cursor) ||
      ts.isArrowFunction(cursor) ||
      ts.isConstructorDeclaration(cursor)
    ) {
      scope = cursor;
      break;
    }
    cursor = cursor.parent;
  }
  let found: string | null = null;
  const visit = (node: ts.Node): void => {
    if (found !== null) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === name &&
      node.initializer
    ) {
      const init = node.initializer;
      if (ts.isNewExpression(init) && ts.isIdentifier(init.expression)) {
        found = init.expression.text;
        return;
      }
      if (ts.isCallExpression(init)) {
        const callee = init.expression;
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === 'create'
        ) {
          const first = init.arguments[0];
          if (first && ts.isIdentifier(first)) {
            found = first.text;
            return;
          }
          found = resolveEntity(callee.expression, sf, lookup);
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  if (found === null && scope !== sf) {
    visit(sf);
  }
  return found;
}

function isFunctionLike(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function scanServiceFile(file: string, module: string): ServiceScan {
  const content = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const rel = path.relative(SRC_DIR, file);

  // Bindings: `this.<prop>` → entity (class level), plus one map per
  // enclosing function for bare variable names (`repo`, `existing`),
  // because the same name is reused with different entities in
  // different methods (e.g. messaging.service.ts `existing`).
  const propBindings = new Map<string, string>();
  const scopeStack: Map<string, string>[] = [];
  const lookup = (key: string): string | null => {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      const hit = scopeStack[i].get(key);
      if (hit !== undefined) return hit;
    }
    const propHit = propBindings.get(key);
    return propHit ?? null;
  };
  const bindConflicts: string[] = [];
  const bind = (
    key: string,
    entity: string,
    node: ts.Node,
    prop: boolean,
  ): void => {
    const table = prop
      ? propBindings
      : (scopeStack[scopeStack.length - 1] ??
        (() => {
          const m = new Map<string, string>();
          scopeStack.push(m);
          return m;
        })());
    const prev = table.get(key);
    if (prev !== undefined && prev !== entity) {
      bindConflicts.push(
        `${rel}:${lineOf(sf, node)}: ${key} binds to both ${prev} and ${entity} — ` +
          'the test cannot tell them apart; rename one holder',
      );
    } else {
      table.set(key, entity);
    }
  };

  const targets: string[] = [];
  const writes: DetectedWrite[] = [];

  const visit = (node: ts.Node): void => {
    const pushed = isFunctionLike(node);
    if (pushed) scopeStack.push(new Map());
    // @InjectRepository(Entity) on a property → `this.<prop>` binding.
    if (ts.isPropertyDeclaration(node)) {
      for (const dec of ts.getDecorators(node) ?? []) {
        const call = dec.expression;
        if (
          ts.isCallExpression(call) &&
          ts.isIdentifier(call.expression) &&
          call.expression.text === 'InjectRepository'
        ) {
          const arg = call.arguments[0];
          if (arg && ts.isIdentifier(arg) && ts.isIdentifier(node.name)) {
            targets.push(arg.text);
            bind(`this.${node.name.text}`, arg.text, node, true);
          }
        }
      }
    }
    // const x = …getRepository(Entity) → `x` binding.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const init = node.initializer;
      if (init) {
        const findGetRepo = (n: ts.Node): string | null => {
          if (
            ts.isCallExpression(n) &&
            ts.isPropertyAccessExpression(n.expression) &&
            n.expression.name.text === 'getRepository'
          ) {
            const arg = n.arguments[0];
            return arg && ts.isIdentifier(arg) ? arg.text : null;
          }
          let found: string | null = null;
          ts.forEachChild(n, (child) => {
            if (found === null) found = findGetRepo(child);
          });
          return found;
        };
        const entity = findGetRepo(init);
        if (entity !== null) {
          targets.push(entity);
          bind(node.name.text, entity, node, false);
        }
      }
    }
    // Repository write: <repo>.<writeMethod>(…) or manager.<write>(…).
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      WRITE_METHODS.has(node.expression.name.text)
    ) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression;
      let entity: string | null = null;
      if (ts.isIdentifier(receiver) && receiver.text === 'manager') {
        // Transaction manager write: entity is the first argument
        // (manager.update(AgentToken, …)) or the entity behind the
        // variable being saved (manager.save(next)).
        const first = node.arguments[0];
        if (first && ts.isIdentifier(first)) {
          entity = resolveVariableEntity(first.text, node, sf, lookup);
        }
      } else {
        entity = resolveEntity(receiver, sf, lookup);
      }
      if (entity !== null) {
        writes.push({
          module,
          entity,
          file: rel,
          line: lineOf(sf, node),
          method,
        });
      }
    }
    ts.forEachChild(node, visit);
    if (pushed) scopeStack.pop();
  };
  visit(sf);

  // Inline getRepository(X) chains (not bound to a variable) still
  // count as targets for the known-entity check.
  const collectTargets = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'getRepository'
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isIdentifier(arg) && !targets.includes(arg.text)) {
        targets.push(arg.text);
      }
    }
    ts.forEachChild(node, collectTargets);
  };
  collectTargets(sf);

  expect(bindConflicts).toEqual([]);

  return { module, file: rel, writes, targets };
}

describe('module boundaries (ARCHITECTURE.md §4)', () => {
  const scans = listServiceFiles().map((file) =>
    scanServiceFile(file, path.relative(SRC_DIR, file).split(path.sep)[0]),
  );
  const allWrites = scans.flatMap((s) => s.writes);
  const allTargets = scans.flatMap((s) => s.targets);

  it('scans every service file', () => {
    expect(scans.length).toBeGreaterThan(0);
    expect(
      scans.map((s) => s.module),
    ).toEqual(expect.arrayContaining(['messaging', 'queue', 'admin', 'retention']));
  });

  it('every repository target is a known entity', () => {
    const unknown = [...new Set(allTargets)].filter(
      (t) => OWNERSHIP[t] === undefined,
    );
    expect(unknown).toEqual([]);
  });

  it('every cross-module repository write is an approved exception', () => {
    const isException = (w: DetectedWrite): boolean =>
      WRITE_EXCEPTIONS.some(
        (e) => e.module === w.module && e.entity === w.entity,
      );
    const violations = allWrites.filter(
      (w) => OWNERSHIP[w.entity] !== w.module && !isException(w),
    );
    expect(
      violations.map(
        (v) =>
          `${v.module} writes ${v.entity} (${v.file}:${v.line}, .${v.method}()) ` +
          `— owner is ${OWNERSHIP[v.entity]}; add an ADR-level exception or move the write to the owner`,
      ),
    ).toEqual([]);
  });

  it('every approved exception is exercised by at least one write', () => {
    const unused = WRITE_EXCEPTIONS.filter(
      (e) =>
        !allWrites.some(
          (w) => w.module === e.module && w.entity === e.entity,
        ),
    );
    expect(
      unused.map((e) => `${e.module} → ${e.entity}: ${e.why}`),
    ).toEqual([]);
  });

  it('the exception list is documented and non-empty', () => {
    expect(WRITE_EXCEPTIONS.length).toBeGreaterThan(0);
    for (const e of WRITE_EXCEPTIONS) {
      expect(OWNERSHIP[e.entity]).toBeDefined();
      expect(e.why.length).toBeGreaterThan(0);
    }
  });
});
