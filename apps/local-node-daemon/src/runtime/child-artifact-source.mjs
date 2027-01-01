// Entry-source conformance for the supported child-adapter
// artifact format (ADR-0051, PR #133). The exact verified bytes
// are parsed as an ECMAScript module by acorn, a maintained
// complete parser declared as a runtime dependency of this
// package, and the resulting AST is judged — never raw text or
// a hand-written token scan. Lexical goal (regex vs division),
// comments/line breaks as trivia, escapes, template
// substitutions vs raw text and every other grammar context are
// therefore decided by the parser exactly as the engine decides
// them; a division slash can no longer hide an ImportExpression
// inside a misread regex literal, and words inside comments,
// strings, template raw text and regex literals are not code.
//
// The supported loading boundary is closed and fail-closed:
//   - static import / export-from specifiers must be allowlisted
//     `node:` builtins that cannot load code or spawn processes,
//     with no import attributes/assertions;
//   - dynamic import() and import.meta refuse in every spelling;
//   - require/createRequire/eval/Function/dlopen and friends
//     refuse as identifiers, as exact string/template literals
//     (Reflect.get(globalThis, "eval")), as `.constructor` /
//     computed ["constructor"]-style member access, and as
//     process.binding in dot or computed form.
// Unparseable source refuses rather than being waved through to
// a syntax error at load time. The gate is a format-conformance
// check over the exact verified bytes before any of them
// execute, not a sandbox: qualification of the pinned bytes
// remains the trust decision (ADR-0051).
import { parse } from "acorn";

const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

/**
 * Builtins a conforming entry may import: data/filesystem and
 * pure computation only. Anything that loads code, spawns,
 * reaches the network or inspects the process (child_process,
 * module, vm, worker_threads, net/http, inspector, ...) is
 * outside the format; native execution goes through the host.
 */
const ALLOWED_BUILTINS = new Set([
  "node:buffer", "node:crypto", "node:events", "node:fs",
  "node:fs/promises", "node:os", "node:path", "node:path/posix",
  "node:path/win32", "node:stream", "node:stream/promises",
  "node:timers", "node:timers/promises", "node:url",
  "node:util", "node:util/types",
]);

// Loader-escape names refused as identifier nodes anywhere in
// the entry (property names included), whatever escapes spell
// them: the parser has already decoded identifier escapes.
const FORBIDDEN_IDENTIFIERS = new Set([
  "require", "createRequire", "eval", "Function", "dlopen",
  "mainModule", "fetch", "WebAssembly", "Worker",
]);
// The same names refused as computed member keys
// (globalThis["eval"], obj[`constructor`], process["binding"]).
const FORBIDDEN_MEMBER_KEYS = new Set([
  ...FORBIDDEN_IDENTIFIERS, "constructor", "binding",
]);

/**
 * Refuse (via `refuse`, which must throw) unless the entry
 * bytes conform to the supported format's source rules.
 */
export function assertEntrySourceConforms(entryBytes, refuse) {
  if (entryBytes.length > MAX_ENTRY_BYTES) refuse();
  let source;
  try {
    source = new TextDecoder("utf-8", { fatal: true })
      .decode(entryBytes);
  } catch { refuse(); }
  if (source.includes("\0")) refuse();
  let program;
  try {
    program = parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowHashBang: true,
    });
  } catch { refuse(); }

  function checkModuleSource(node) {
    if (!node.source) return;
    if (typeof node.source.value !== "string" ||
        !ALLOWED_BUILTINS.has(node.source.value)) refuse();
    // Import assertions/attributes (`assert {}` / `with {}`):
    // no allowlisted builtin needs them, and they are the
    // JSON/WASM loading path the format excludes.
    if ((node.attributes?.length ?? 0) > 0 ||
        (node.assertions?.length ?? 0) > 0) refuse();
    // An empty `with {}` / `assert {}` yields an empty
    // attributes list, so also refuse any non-trivia text
    // between the specifier and the end of the declaration.
    const tail = source.slice(node.source.end, node.end)
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n\r\u2028\u2029]*/g, "")
      .trim();
    if (tail !== "" && tail !== ";") refuse();
  }

  // Exact string value of a literal / substitution-free
  // template node, else null.
  function exactString(node) {
    if (node.type === "Literal" &&
        typeof node.value === "string") return node.value;
    if (node.type === "TemplateLiteral" &&
        node.expressions.length === 0 &&
        node.quasis.length === 1) {
      return node.quasis[0].value.cooked ?? null;
    }
    return null;
  }

  function checkMember(node) {
    const key = exactString(node.property);
    if (node.computed) {
      if (key !== null && FORBIDDEN_MEMBER_KEYS.has(key)) {
        refuse();
      }
      return;
    }
    if (node.property.type === "Identifier" &&
        node.property.name === "constructor") refuse();
    if (node.object.type === "Identifier" &&
        node.object.name === "process" &&
        node.property.type === "Identifier" &&
        node.property.name === "binding") refuse();
  }

  // Iterative AST walk: every node the parser produced, so no
  // grammar context (classic for with `of` as an identifier,
  // template substitution, class body, ...) can hide a node
  // from the gate.
  const stack = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node.type !== "string") continue;
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration":
        checkModuleSource(node);
        break;
      case "ImportExpression":
        refuse();
        break;
      case "MetaProperty":
        if (node.meta?.name === "import") refuse();
        break;
      case "Identifier":
        if (FORBIDDEN_IDENTIFIERS.has(node.name)) refuse();
        break;
      case "Literal":
        if (typeof node.value === "string" &&
            FORBIDDEN_IDENTIFIERS.has(node.value)) refuse();
        break;
      case "TemplateLiteral": {
        const value = exactString(node);
        if (value !== null &&
            FORBIDDEN_IDENTIFIERS.has(value)) refuse();
        break;
      }
      case "MemberExpression":
        checkMember(node);
        break;
      default:
        break;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item.type === "string") {
            stack.push(item);
          }
        }
      } else if (value && typeof value.type === "string") {
        stack.push(value);
      }
    }
  }
}
