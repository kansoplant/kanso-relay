// Syntactic context for the child-artifact lexer (ADR-0051,
// PR #133 finding 2): the bracket-frame stack and the
// classifications that decide whether a `/` starts a regex
// literal or is a division operator. That reading depends on
// context a plain token scan cannot see — a control-head paren
// vs a grouping/call paren, a function declaration vs expression
// vs method body, a class declaration vs expression body, an
// object literal vs a block, a ternary vs case/label/object
// colon, and a module-specifier string (after which a `/` starts
// the next statement, never a division). Where the context
// cannot be classified, the frame is marked ambiguous and a `/`
// after it refuses the format instead of guessing.
const REGEX_KEYWORDS = new Set([
  "return", "throw", "case", "typeof", "void", "delete", "in",
  "instanceof", "new", "else", "do", "default", "extends",
  "await", "yield",
]);
const CONTROL_PAREN = new Set([
  "if", "for", "while", "with", "switch", "catch",
]);

export function createLexerContext(tokens, refuse) {
  const frames = [];
  const ternaryDepths = [];
  let pendingClasses = [];
  const last = (back = 1) => tokens[tokens.length - back];
  const isPunct = (token, value) =>
    token?.type === "punct" && token.value === value;
  const isIdent = (token, value) =>
    token?.type === "identifier" &&
    (value === undefined || token.value === value);
  const inner = () => frames[frames.length - 1];

  function regexAllowedHere() {
    const prev = last();
    if (!prev) return true;
    if (prev.type === "template") {
      return prev.part === "head" || prev.part === "middle";
    }
    if (prev.type === "string") {
      // Module specifier string: declaration ends, `/` cannot
      // divide it, so it starts the next statement's regex.
      const before = last(2);
      return isIdent(before, "from") || isIdent(before, "import");
    }
    if (prev.type === "identifier") {
      if (isPunct(last(2), ".") || isPunct(last(2), "?.")) {
        return false; // property name: o.return / 2 divides
      }
      if (REGEX_KEYWORDS.has(prev.value)) return true;
      if (prev.value === "of") {
        return inner()?.kind === "paren" &&
          inner().controlKind === "for";
      }
      return false;
    }
    if (prev.type !== "punct") return false;
    if (prev.value === ")") return prev.control === true;
    if (prev.value === "}") {
      if (prev.after === "ambiguous") refuse();
      return prev.after === "regex";
    }
    return !["]", "++", "--", ".", "?."].includes(prev.value);
  }

  // Is tokens[index] at a class/object member-name position?
  function memberStartBefore(index) {
    const before = tokens[index - 1];
    if (!before) return false;
    if (before.type === "punct") {
      return ["{", ",", ";", "}", "*"].includes(before.value);
    }
    return isIdent(before) &&
      ["static", "async", "get", "set"].includes(before.value);
  }

  // Called before the "(" token is emitted.
  function openParen() {
    const prev = last();
    const prev2 = last(2);
    const frame = { kind: "paren", control: false,
      controlKind: null, functionKind: null };
    const inMemberBody = inner()?.kind === "brace" &&
      (inner().braceKind === "object" ||
        inner().braceKind === "class");
    if (isIdent(prev) && CONTROL_PAREN.has(prev.value) &&
        !isPunct(prev2, ".") && !isPunct(prev2, "?.") &&
        !(inMemberBody && memberStartBefore(tokens.length - 1))) {
      frame.control = true;
      frame.controlKind = prev.value;
    } else if (isIdent(prev, "await") && isIdent(prev2, "for")) {
      frame.control = true;
      frame.controlKind = "for";
    } else {
      // Function paren: function [*] [name] (
      let fnIndex = -1;
      if (isIdent(prev, "function")) fnIndex = tokens.length - 1;
      else if (isPunct(prev, "*") && isIdent(prev2, "function")) {
        fnIndex = tokens.length - 2;
      } else if (isIdent(prev) && isIdent(prev2, "function")) {
        fnIndex = tokens.length - 2;
      } else if (isIdent(prev) && isPunct(prev2, "*") &&
          isIdent(last(3), "function")) {
        fnIndex = tokens.length - 3;
      }
      if (fnIndex !== -1) {
        let before = tokens[fnIndex - 1];
        let beforeIndex = fnIndex - 1;
        if (isIdent(before, "async")) {
          before = tokens[fnIndex - 2];
          beforeIndex = fnIndex - 2;
        }
        const declaration = !before || isPunct(before, ";") ||
          isPunct(before, "{") || isPunct(before, "}") ||
          isIdent(before, "export") ||
          (isIdent(before, "default") &&
            isIdent(tokens[beforeIndex - 1], "export")) ||
          (isPunct(before, ":") &&
            (before.colonKind === "case" ||
              before.colonKind === "label"));
        frame.functionKind = declaration
          ? "declaration" : "expression";
      } else if (inMemberBody &&
          (isIdent(prev) || prev?.type === "string" ||
            prev?.type === "number" || prev?.type === "private" ||
            isPunct(prev, "]"))) {
        const nameIndex = isPunct(prev, "]")
          ? prev.matchOpenIndex : tokens.length - 1;
        if (nameIndex !== undefined &&
            memberStartBefore(nameIndex)) {
          frame.functionKind = "method";
        }
      }
    }
    frames.push(frame);
  }

  // Called after the "[" token is emitted.
  function openBracket() {
    frames.push({ kind: "bracket",
      openIndex: tokens.length - 1 });
  }

  function pushTemplateFrame() {
    frames.push({ kind: "brace", braceKind: "template",
      after: "template" });
  }

  // Called before the "{" token is emitted.
  function openBrace() {
    const prev = last();
    const prev2 = last(2);
    const brace = (braceKind, after) =>
      ({ kind: "brace", braceKind, after });
    let frame;
    const pending = pendingClasses[pendingClasses.length - 1];
    if (pending && pending.depth === frames.length &&
        !isPunct(prev, "=>") &&
        !(isPunct(prev, ")") && prev.functionKind)) {
      // Class body, unless a heritage function expression's body
      // (prev ")" with a functionKind) comes first.
      pendingClasses.pop();
      frame = brace("class", pending.ambiguous ? "ambiguous"
        : pending.declaration ? "regex" : "division");
    } else if (!prev || isPunct(prev, ";") || isPunct(prev, "}") ||
        isPunct(prev, "{") || isPunct(prev, "=>")) {
      frame = brace("block", "regex");
    } else if (isPunct(prev, ")")) {
      if (prev.functionKind === "declaration" || prev.control) {
        frame = brace(
          prev.controlKind === "switch" ? "switch" : "block",
          "regex");
      } else if (prev.functionKind === "expression") {
        frame = brace("block", "division");
      } else if (prev.functionKind === "method") {
        frame = brace("block", "ambiguous");
      } else {
        frame = brace("block", "regex");
      }
    } else if (isPunct(prev, ":")) {
      if (prev.colonKind === "case" ||
          prev.colonKind === "label") {
        frame = brace("block", "regex");
      } else if (prev.colonKind === "ambiguous") {
        frame = brace("object", "ambiguous");
      } else {
        frame = brace("object", "division");
      }
    } else if (isIdent(prev) && !isPunct(prev2, ".") &&
        !isPunct(prev2, "?.")) {
      if (["else", "do", "try", "finally", "catch"]
          .includes(prev.value)) {
        frame = brace("block", "regex");
      } else if (prev.value === "static" &&
          inner()?.braceKind === "class") {
        frame = brace("block", "ambiguous"); // static block
      } else if (prev.value === "import" ||
          prev.value === "export") {
        frame = brace("declaration", "regex");
      } else if (["var", "let", "const"].includes(prev.value) ||
          REGEX_KEYWORDS.has(prev.value)) {
        frame = brace("object", "division");
      } else {
        frame = brace("object", "ambiguous");
      }
    } else if (prev.type === "punct") {
      // Object literal / destructuring pattern after an operator
      // or opening delimiter: division follows its "}".
      frame = brace("object", "division");
    } else {
      frame = brace("object", "ambiguous");
    }
    frames.push(frame);
  }

  // Pop and validate the frame a closing punctuator matches.
  function close(punct) {
    const frame = frames.pop();
    const want = punct === ")" ? "paren"
      : punct === "]" ? "bracket" : "brace";
    if (!frame || frame.kind !== want) refuse();
    while (ternaryDepths.length &&
        ternaryDepths[ternaryDepths.length - 1] > frames.length) {
      ternaryDepths.pop();
    }
    return frame;
  }

  function question() {
    ternaryDepths.push(frames.length);
  }

  // Called after the ":" token is emitted; stamps its kind.
  function colon(token) {
    let kind = "ambiguous";
    if (ternaryDepths[ternaryDepths.length - 1] ===
        frames.length) {
      ternaryDepths.pop();
      kind = "ternary";
    } else if (inner()?.braceKind === "object") {
      kind = "object";
    } else {
      const prev = last(2);
      const beforePrev = last(3);
      const label = isIdent(prev) &&
        (!beforePrev || isPunct(beforePrev, ";") ||
          isPunct(beforePrev, "{") || isPunct(beforePrev, "}") ||
          isPunct(beforePrev, ":"));
      if (label) kind = "label";
      else if (inner()?.braceKind === "switch") kind = "case";
    }
    token.colonKind = kind;
  }

  // Called after a `class` identifier token is emitted.
  function noteClassToken() {
    const prev = last(2);
    const prev2 = last(3);
    if (isPunct(prev, ".") || isPunct(prev, "?.")) return;
    let declaration = false;
    let ambiguous = false;
    if (!prev || isPunct(prev, ";") || isPunct(prev, "{") ||
        isPunct(prev, "}") || isIdent(prev, "export") ||
        (isIdent(prev, "default") && isIdent(prev2, "export"))) {
      declaration = true;
    } else if (isPunct(prev, ":")) {
      if (prev.colonKind === "case" ||
          prev.colonKind === "label") declaration = true;
      else if (prev.colonKind === "ambiguous") ambiguous = true;
    }
    pendingClasses.push({ depth: frames.length, declaration,
      ambiguous, tokenIndex: tokens.length - 1 });
  }

  // Called after every emitted token.
  function prune(token) {
    pendingClasses = pendingClasses.filter((pending) => {
      if (pending.depth > frames.length) return false;
      // `class` as a member/key/field name opens no class body.
      if (pending.tokenIndex === tokens.length - 2 &&
          token.type === "punct" &&
          ["(", ":", "=", ";", ",", "}", "]", ")"]
            .includes(token.value)) {
        return false;
      }
      if (isPunct(token, ";") &&
          pending.depth === frames.length) {
        return false;
      }
      return true;
    });
    if (isPunct(token, ";")) {
      while (ternaryDepths.length &&
          ternaryDepths[ternaryDepths.length - 1] ===
            frames.length) {
        ternaryDepths.pop();
      }
    }
  }

  function finish() {
    if (frames.length !== 0) refuse();
  }

  return { regexAllowedHere, openParen, openBracket, openBrace,
    pushTemplateFrame, close, question, colon, noteClassToken,
    prune, finish };
}
