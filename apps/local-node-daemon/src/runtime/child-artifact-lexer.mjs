// Grammar-aware lexer for the supported child-adapter artifact
// format (ADR-0051, PR #133 finding 2). The previous regex scan
// demanded whitespace between `from`/`import` and the following
// quote/paren, so a comment in between (`from /*x*/ "file:..."`,
// `import/*x*/(...)`) hid an out-of-manifest module load. This
// lexer tokenises the verified entry bytes as the ECMAScript
// grammar does — comments/line breaks are trivia between any
// two tokens, escapes are decoded, template substitutions are
// code while raw template text, strings, comments and regex
// literals are not — so child-artifact-source.mjs can judge
// every import/export that can actually execute. Context for
// regex-vs-division lives in child-artifact-lexer-context.mjs.
// Not a full parser: it fails closed (`refuse`) wherever it
// cannot lex unambiguously (unterminated string/comment/
// template/regex, invalid escapes, unbalanced brackets, HTML-
// like comments, regex class readings that disagree on the
// boundary). No parser dependency: the daemon is dependency-
// free, typescript here is a devDependency, acorn is only an
// undeclared transitive package.
import { createLexerContext }
  from "./child-artifact-lexer-context.mjs";

const ID_START = /^[\p{ID_Start}$_]$/u;
const ID_CONTINUE = /^[\p{ID_Continue}$\u200c\u200d]$/u;
const LINE_TERMINATORS = new Set(["\n", "\r", "\u2028", "\u2029"]);
const WHITESPACE = new Set((" \t\v\f\u00a0\ufeff\u1680" +
  "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007" +
  "\u2008\u2009\u200a\u202f\u205f\u3000").split(""));
const PUNCTUATORS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=",
  "||=", "??=", "...", "=>", "++", "--", "<<", ">>", "<=",
  ">=", "==", "!=", "&&", "||", "??", "+=", "-=", "*=", "%=",
  "&=", "|=", "^=", "**",
];
const SINGLE_PUNCT = new Set("{}()[];,:<>=!+-*%&|^~?.".split(""));
const SIMPLE_ESCAPES = { n: "\n", r: "\r", t: "\t",
  b: "\b", f: "\f", v: "\v" };
const isDigit = (ch) => ch >= "0" && ch <= "9";
const isHex = (ch) => isDigit(ch) ||
  (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");

// Tokenise module source: {type, value, lineBreakBefore} with
// type identifier/private/string/template/number/regex/punct;
// identifier/string values escape-decoded, substitution-free
// template value cooked (null on invalid escape, tagged-only).
export function tokenizeEntrySource(source, refuse) {
  const tokens = [];
  const context = createLexerContext(tokens, refuse);
  let pos = 0;
  let lineClean = true; // only trivia since last line terminator
  let lineBreak = false; // trivia before next token had a break
  const peek = (offset = 0) => source[pos + offset] ?? "";

  function emit(type, value, extra = {}) {
    const token = { type, value, lineBreakBefore: lineBreak, ...extra };
    tokens.push(token);
    lineBreak = false; lineClean = false;
    context.prune(token);
    return token;
  }

  function skipTrivia() {
    if (pos === 0 && source.startsWith("#!")) {
      while (pos < source.length &&
          !LINE_TERMINATORS.has(peek())) pos++;
    }
    for (;;) {
      const ch = peek();
      if (WHITESPACE.has(ch)) { pos++; continue; }
      if (LINE_TERMINATORS.has(ch)) {
        pos += ch === "\r" && peek(1) === "\n" ? 2 : 1;
        lineBreak = true; lineClean = true; continue;
      }
      if (ch === "/" && peek(1) === "/") {
        pos += 2;
        while (pos < source.length &&
            !LINE_TERMINATORS.has(peek())) pos++;
        continue;
      }
      if (ch === "/" && peek(1) === "*") {
        const end = source.indexOf("*/", pos + 2);
        if (end === -1) refuse();
        const comment = source.slice(pos, end + 2);
        if ([...comment].some((c) => LINE_TERMINATORS.has(c))) {
          lineBreak = true; lineClean = true;
        }
        pos = end + 2;
        continue;
      }
      return;
    }
  }

  // "\u" escape body in `text` at `at`: HHHH or {H...}, or
  // null when malformed.
  function parseUnicodeEscape(text, at) {
    if (text[at] === "{") {
      let end = at + 1;
      while (isHex(text[end] ?? "")) end++;
      if (end === at + 1 || text[end] !== "}") return null;
      const code = Number.parseInt(text.slice(at + 1, end), 16);
      return code > 0x10ffff ? null : { code, next: end + 1 };
    }
    const hex = text.slice(at, at + 4);
    if (hex.length < 4 || ![...hex].every(isHex)) return null;
    return { code: Number.parseInt(hex, 16), next: at + 4 };
  }

  function readUnicodeEscape(at) {
    const parsed = parseUnicodeEscape(source, at);
    if (!parsed) refuse();
    return parsed;
  }

  function decodeStringEscape() {
    // pos is just past the backslash.
    const ch = peek();
    if (ch === "") refuse();
    if (LINE_TERMINATORS.has(ch)) { // line continuation
      pos += ch === "\r" && peek(1) === "\n" ? 2 : 1;
      return "";
    }
    pos++;
    if (ch in SIMPLE_ESCAPES) return SIMPLE_ESCAPES[ch];
    if (ch === "0") {
      if (isDigit(peek())) refuse(); // octal: invalid in module
      return "\0";
    }
    if (ch === "x") {
      const hex = source.slice(pos, pos + 2);
      if (hex.length < 2 || ![...hex].every(isHex)) refuse();
      pos += 2;
      return String.fromCharCode(Number.parseInt(hex, 16));
    }
    if (ch === "u") {
      const { code, next } = readUnicodeEscape(pos);
      pos = next;
      return String.fromCodePoint(code);
    }
    if (ch >= "1" && ch <= "9") refuse(); // octal escape
    return ch; // NonEscapeCharacter stands for itself
  }

  function readString(quote) {
    pos++;
    let value = "";
    for (;;) {
      const ch = peek();
      if (ch === "") refuse();
      if (ch === quote) { pos++; return value; }
      if (LINE_TERMINATORS.has(ch)) refuse();
      if (ch === "\\") { pos++; value += decodeStringEscape(); }
      else { value += ch; pos++; }
    }
  }

  function readIdentifierEscape(first) {
    if (peek(1) !== "u") refuse();
    let { code, next } = readUnicodeEscape(pos + 2);
    pos = next;
    if (code >= 0xd800 && code <= 0xdbff &&
        peek() === "\\" && peek(1) === "u") {
      const low = readUnicodeEscape(pos + 2);
      if (low.code >= 0xdc00 && low.code <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low.code - 0xdc00);
        pos = low.next;
      }
    }
    const ch = String.fromCodePoint(code);
    if (!(first ? ID_START : ID_CONTINUE).test(ch)) refuse();
    return ch;
  }

  function readIdentifier() {
    let value = "";
    let first = true;
    while (pos < source.length) {
      const ch = peek();
      if (ch === "\\") {
        value += readIdentifierEscape(first);
      } else {
        const code = source.codePointAt(pos);
        const char = String.fromCodePoint(code);
        const ok = code < 128
          ? /[A-Za-z$_]/.test(char) || (!first && isDigit(char))
          : (first ? ID_START : ID_CONTINUE).test(char);
        if (!ok) break;
        value += char;
        pos += char.length;
      }
      first = false;
    }
    if (value === "") refuse();
    return value;
  }

  // Cooked value of a substitution-free template chunk, or null
  // when an escape is invalid (only legal in a tagged template,
  // whose value is the tag's return, never the literal text).
  function cookTemplate(raw) {
    let value = "";
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "\r") {
        value += "\n";
        if (raw[i + 1] === "\n") i++;
        continue;
      }
      if (ch !== "\\") { value += ch; continue; }
      const next = raw[++i];
      if (next === undefined) return null;
      if (LINE_TERMINATORS.has(next)) {
        if (next === "\r" && raw[i + 1] === "\n") i++;
        continue;
      }
      if (next in SIMPLE_ESCAPES) {
        value += SIMPLE_ESCAPES[next]; continue;
      }
      if (next === "`" || next === "\\" || next === "$") {
        value += next; continue;
      }
      if (next === "0" && !isDigit(raw[i + 1] ?? "")) {
        value += "\0"; continue;
      }
      if (next === "x") {
        const hex = raw.slice(i + 1, i + 3);
        if (hex.length < 2 || ![...hex].every(isHex)) return null;
        value += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
      if (next === "u") {
        const parsed = parseUnicodeEscape(raw, i + 1);
        if (!parsed) return null;
        value += String.fromCodePoint(parsed.code);
        i = parsed.next - 1;
        continue;
      }
      if (isDigit(next)) return null; // octal: invalid untagged
      value += next;
    }
    return value;
  }

  // One template chunk: "`" fresh, "}" resuming a substitution.
  function readTemplateChunk(opening) {
    pos++;
    let raw = "";
    for (;;) {
      const ch = peek();
      if (ch === "") refuse();
      if (ch === "\\") {
        raw += source.slice(pos, pos + 2); pos += 2; continue;
      }
      if (ch === "`") {
        pos++;
        const whole = opening === "`";
        emit("template", whole ? cookTemplate(raw) : null,
          { part: whole ? "whole" : "tail" });
        return;
      }
      if (ch === "$" && peek(1) === "{") {
        pos += 2;
        emit("template", null, { part: opening === "`" ? "head" : "middle" });
        context.pushTemplateFrame();
        return;
      }
      raw += ch; pos++;
    }
  }

  function readNumber() {
    const start = pos;
    while (pos < source.length) {
      const ch = peek();
      if (/[0-9A-Za-z_$]/.test(ch)) { pos++; continue; }
      if (ch === "." && isDigit(peek(1)) &&
          !source.slice(start, pos).includes(".")) {
        pos++; continue;
      }
      if ((ch === "+" || ch === "-") &&
          /[eE]/.test(source[pos - 1] ?? "")) pos++; else break;
    }
    return source.slice(start, pos);
  }

  // Regex end under one character-class reading: nested=true is
  // the v-flag reading, nested=false the classic reading (first
  // "]" closes). Null when no closing slash on this line.
  function scanRegexEnd(start, nested) {
    let i = start + 1;
    let classDepth = 0;
    while (i < source.length) {
      const ch = source[i];
      if (LINE_TERMINATORS.has(ch)) return null;
      if (ch === "\\") { i += 2; continue; }
      if (ch === "[") classDepth = nested ? classDepth + 1 : 1;
      else if (ch === "]" && classDepth > 0) classDepth--;
      else if (ch === "/" && classDepth === 0) {
        let end = i + 1;
        while (end < source.length &&
            /[A-Za-z0-9$_]/.test(source[end])) end++;
        return { end, flags: source.slice(i + 1, end) };
      }
      i++;
    }
    return null;
  }

  function readRegex() {
    const classic = scanRegexEnd(pos, false);
    const nested = scanRegexEnd(pos, true);
    if (classic && nested && classic.end !== nested.end) refuse();
    const found = classic ?? nested;
    if (!found) refuse();
    const { flags } = found;
    if (!/^[dgimsuvy]*$/.test(flags) ||
        new Set(flags).size !== flags.length ||
        (flags.includes("u") && flags.includes("v"))) refuse();
    pos = found.end;
    return flags;
  }

  while (true) {
    skipTrivia();
    if (pos >= source.length) break;
    const ch = peek();
    if (source.startsWith("<!--", pos)) refuse();
    if (lineClean && source.startsWith("-->", pos)) refuse();

    if (ch === '"' || ch === "'") {
      emit("string", readString(ch)); continue;
    }
    if (ch === "`") { readTemplateChunk("`"); continue; }
    if (ch === "#") {
      pos++; emit("private", readIdentifier()); continue;
    }
    if (isDigit(ch) || (ch === "." && isDigit(peek(1)))) {
      emit("number", readNumber()); continue;
    }
    if (ch === "/") {
      if (context.regexAllowedHere()) {
        emit("regex", readRegex());
      } else if (peek(1) === "=") {
        pos += 2;
        emit("punct", "/=");
      } else {
        pos++;
        emit("punct", "/");
      }
      continue;
    }
    const code = source.codePointAt(pos);
    if (ch === "\\" || code >= 128 || /[A-Za-z$_]/.test(ch)) {
      const value = readIdentifier();
      emit("identifier", value);
      if (value === "class") context.noteClassToken();
      continue;
    }
    let punct = null;
    if (ch === "?" && peek(1) === "." && !isDigit(peek(2))) {
      punct = "?.";
    } else {
      punct = PUNCTUATORS.find((p) => source.startsWith(p, pos)) ??
        (SINGLE_PUNCT.has(ch) ? ch : null);
    }
    if (punct === null) refuse();
    pos += punct.length;

    if (punct === "(") {
      context.openParen(); emit("punct", punct);
    } else if (punct === "[") {
      emit("punct", punct); context.openBracket();
    } else if (punct === "{") {
      context.openBrace(); emit("punct", punct);
    } else if (punct === ")" || punct === "]" || punct === "}") {
      const frame = context.close(punct);
      emit("punct", punct, {
        control: frame.control === true,
        controlKind: frame.controlKind ?? null,
        functionKind: frame.functionKind ?? null,
        after: frame.after ?? null,
        matchOpenIndex: frame.openIndex,
      });
      if (punct === "}" && frame.after === "template") {
        pos--; // readTemplateChunk consumes the closing brace
        readTemplateChunk("}");
      }
    } else if (punct === "?") {
      emit("punct", punct); context.question();
    } else if (punct === ":") {
      context.colon(emit("punct", punct));
    } else {
      emit("punct", punct);
    }
  }
  context.finish();
  return tokens;
}
