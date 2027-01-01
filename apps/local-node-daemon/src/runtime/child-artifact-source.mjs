// Entry-source conformance for the supported child-adapter
// artifact format (ADR-0051, PR #133 finding 2). Judges the
// token stream from child-artifact-lexer.mjs, never raw text:
// comments and line breaks between tokens therefore cannot hide
// a load (`from /*x*/ "file:..."`, `import/*x*/(...)`,
// `import//x\n(...)`), escapes are already decoded
// (`"node\u003afs"` is the allowlisted specifier it spells,
// `ev\u0061l` is the forbidden identifier it spells), and words
// inside comments, template raw text and regex literals are
// not code and do not trip the gate.
//
// The supported loading boundary is closed and fail-closed:
//   - static import / export-from specifiers must be allowlisted
//     `node:` builtins that cannot load code or spawn processes;
//   - dynamic import() and import.meta refuse in every spelling;
//   - import assertions/attributes (`assert {}` / `with {}`)
//     refuse: no allowlisted builtin needs them, and they are
//     the JSON/WASM loading path the format excludes;
//   - require/createRequire/eval/Function/dlopen and friends
//     refuse as identifiers, as exact string/template literals
//     (Reflect.get(globalThis, "eval")), as `.constructor` /
//     computed ["constructor"]-style member access, and as
//     process.binding in dot or computed form.
// A malformed import/export declaration refuses rather than
// being waved through to a syntax error at load time. The gate
// is a format-conformance check over the exact verified bytes
// before any of them execute, not a sandbox: qualification of
// the pinned bytes remains the trust decision (ADR-0051).
import { tokenizeEntrySource } from "./child-artifact-lexer.mjs";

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

// Loader-escape names refused as identifier tokens anywhere in
// the entry (property names included), whatever trivia or
// identifier escapes spell them.
const FORBIDDEN_IDENTIFIERS = new Set([
  "require", "createRequire", "eval", "Function", "dlopen",
  "mainModule", "fetch", "WebAssembly", "Worker",
]);
// The same names refused as computed member keys
// (globalThis["eval"], obj[`constructor`], process["binding"]).
const FORBIDDEN_MEMBER_KEYS = new Set([
  ...FORBIDDEN_IDENTIFIERS, "constructor", "binding",
]);
// Names that cannot be an import binding in module code.
const RESERVED_BINDINGS = new Set([
  "await", "break", "case", "catch", "class", "const",
  "continue", "debugger", "default", "delete", "do", "else",
  "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "package", "private",
  "protected", "public", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "typeof", "void", "while",
  "with", "yield", "arguments",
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
  const tokens = tokenizeEntrySource(source, refuse);
  const at = (index) => tokens[index];
  const isPunct = (index, value) =>
    at(index)?.type === "punct" && at(index).value === value;
  const isIdent = (index, value) =>
    at(index)?.type === "identifier" &&
    (value === undefined || at(index).value === value);

  // Forbidden identifiers and member-access spellings, over the
  // whole token stream including inside import/export clauses.
  for (let i = 0; i < tokens.length; i++) {
    const token = at(i);
    if (token.type === "identifier" &&
        FORBIDDEN_IDENTIFIERS.has(token.value)) refuse();
    if ((token.type === "string" || token.type === "template") &&
        FORBIDDEN_IDENTIFIERS.has(token.value)) refuse();
    if ((isPunct(i, ".") || isPunct(i, "?.")) &&
        isIdent(i + 1, "constructor")) refuse();
    if (isIdent(i, "process") &&
        (isPunct(i + 1, ".") || isPunct(i + 1, "?.")) &&
        isIdent(i + 2, "binding")) refuse();
    if (isPunct(i, "[") && isPunct(i + 2, "]") &&
        (at(i + 1)?.type === "string" ||
          at(i + 1)?.type === "template") &&
        FORBIDDEN_MEMBER_KEYS.has(at(i + 1).value)) refuse();
  }

  function checkSpecifier(index) {
    if (at(index)?.type !== "string" ||
        !ALLOWED_BUILTINS.has(at(index).value)) refuse();
    return index + 1;
  }

  // After a specifier: assertions/attributes refuse. `assert`
  // followed by "(" is a separate statement, not an attribute.
  function afterSpecifier(index) {
    if ((isIdent(index, "assert") || isIdent(index, "with")) &&
        isPunct(index + 1, "{")) refuse();
    return index;
  }

  function expectFromSpecifier(index) {
    if (!isIdent(index, "from")) refuse();
    return afterSpecifier(checkSpecifier(index + 1));
  }

  function checkBinding(index) {
    if (!isIdent(index) ||
        RESERVED_BINDINGS.has(at(index).value)) refuse();
    return index + 1;
  }

  // { name [as name], ... } for import (binding after `as`) and
  // export (either side may be a string or reserved name).
  // `index` is just past "{"; returns just past "}".
  function parseSpecifierList(index, isImport) {
    let i = index;
    if (isPunct(i, "}")) return i + 1;
    for (;;) {
      const nameIsString = at(i)?.type === "string";
      if (!nameIsString && !isIdent(i)) refuse();
      i++;
      if (isIdent(i, "as")) {
        i++;
        if (isImport) i = checkBinding(i);
        else if (at(i)?.type === "string" || isIdent(i)) i++;
        else refuse();
      } else if (nameIsString && isImport) {
        refuse(); // import {"x"} needs `as`
      }
      if (isPunct(i, ",")) {
        i++;
        if (isPunct(i, "}")) return i + 1;
        continue;
      }
      if (isPunct(i, "}")) return i + 1;
      refuse();
    }
  }

  // import clause after the default binding / namespace / named
  // imports: returns the index just past the specifier.
  function parseImportClause(index) {
    let i = index;
    if (isPunct(i, "*")) {
      if (!isIdent(i + 1, "as")) refuse();
      i = checkBinding(i + 2);
    } else if (isPunct(i, "{")) {
      i = parseSpecifierList(i + 1, true);
    } else {
      refuse();
    }
    return expectFromSpecifier(i);
  }

  // `import`/`export` as a member, key or field name: the token
  // before it is a member-start position and the token after it
  // cannot continue a declaration.
  function isNamePosition(index, nextValues) {
    const prev = at(index - 1);
    const prevOk = prev?.type === "punct"
      ? ["{", ",", ";", "}", "*"].includes(prev.value)
      : isIdent(index - 1) &&
        ["static", "async", "get", "set"].includes(prev.value);
    const next = at(index + 1);
    return prevOk && next?.type === "punct" &&
      nextValues.includes(next.value);
  }

  function parseImport(index) {
    const prev = at(index - 1);
    if (prev?.type === "punct" &&
        (prev.value === "." || prev.value === "?.")) {
      // Property named import: a call or .meta through it is
      // refused exactly as the dynamic forms are.
      if (isPunct(index + 1, "(") || isPunct(index + 1, ".")) {
        refuse();
      }
      return index + 1;
    }
    if (isPunct(index + 1, "(")) refuse(); // dynamic import()
    if (isPunct(index + 1, ".")) refuse(); // import.meta
    if (at(index + 1)?.type === "string") {
      return afterSpecifier(checkSpecifier(index + 1));
    }
    if (isPunct(index + 1, "{") || isPunct(index + 1, "*")) {
      return parseImportClause(index + 1);
    }
    if (isIdent(index + 1)) {
      // Default binding, optionally followed by , {..} / , * as.
      let i = checkBinding(index + 1);
      if (isPunct(i, ",")) return parseImportClause(i + 1);
      return expectFromSpecifier(i);
    }
    if (isNamePosition(index, [":", "=", ";", ",", "}"])) {
      return index + 1;
    }
    refuse();
  }

  function parseExport(index) {
    const prev = at(index - 1);
    if (prev?.type === "punct" &&
        (prev.value === "." || prev.value === "?.")) {
      return index + 1; // property named export
    }
    const next = index + 1;
    if (isIdent(next, "default")) return next + 1;
    if (isPunct(next, "*")) {
      let i = next + 1;
      if (isIdent(i, "as")) {
        i++;
        if (at(i)?.type === "string" || isIdent(i)) i++;
        else refuse();
      }
      return expectFromSpecifier(i);
    }
    if (isPunct(next, "{")) {
      const i = parseSpecifierList(next + 1, false);
      return isIdent(i, "from") ? expectFromSpecifier(i) : i;
    }
    if (isIdent(next) &&
        ["var", "let", "const", "function", "class"]
          .includes(at(next).value)) {
      return next + 1;
    }
    if (isIdent(next, "async") && isIdent(next + 1, "function")) {
      return next + 1;
    }
    if (isNamePosition(index, [":", "=", ";", ",", "}", "("])) {
      return index + 1;
    }
    refuse();
  }

  for (let i = 0; i < tokens.length;) {
    if (isIdent(i, "import")) i = parseImport(i);
    else if (isIdent(i, "export")) i = parseExport(i);
    else i++;
  }
}
