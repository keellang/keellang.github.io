// Zero-dependency lexical syntax highlighter for Keel v1.0.0.
// Mirrors compiler/syntax/lexer.keel token rules and merges diagnostic error spans cleanly.

const KEYWORDS = new Set([
  "package", "module", "import", "as", "version", "pub", "internal",
  "opaque", "unsafe", "fn", "const", "record", "enum", "class", "mut",
  "interface", "extension", "witness", "constraint", "where",
  "using", "scoped", "let", "use", "await", "if", "else", "match",
  "while", "loop", "break", "continue", "return",
]);

const BOOLEANS = new Set(["true", "false", "unit"]);
const EFFECTS = new Set(["IO", "Async", "Mut", "Effect", "Data", "Sendable"]);
const BUILTIN_TYPES = new Set([
  "Unit", "Bool", "Int", "Float", "String", "Range", "Never",
  "Rune", "Bounce", "Show", "List", "Option", "Result", "Set", "Map", "Bytes", "ByteSlice",
  "HashState", "MutList", "MutSet", "MutMap", "Eq", "Hashable",
  "Failure", "Atomic", "Mutex", "MutexGuard", "Channel", "Task", "AsyncScope",
]);
const BUILTIN_FNS = new Set([
  "trampoline", "dbg", "trace", "panic", "recover", "defer", "ignore",
  "ref_eq", "async", "par", "io", "net",
]);
const PUNCT = new Set(["(", ")", "[", "]", "{", "}", ",", ";", ":", "."]);

function isAsciiAlpha(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isLetter(ch) {
  return isAsciiAlpha(ch) || ch === "_";
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isPascal(s) {
  if (!s.length) return false;
  const c = s.charCodeAt(0);
  return c >= 65 && c <= 90;
}

function isOpChar(ch) {
  return "+-*/%=<>|&^~@$".includes(ch);
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function escapeHtml(s) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Tokenize Keel source into non-overlapping raw spans covering comments and code.
 * Whitespace is left unstyled between tokens for fast rendering.
 */
export function tokenizeKeel(text) {
  const n = text.length;
  const raw = [];
  let i = 0;

  const interpolations = [];
  const emit = (start, stop, rawKind) => {
    raw.push({ start, stop, rawKind, text: text.slice(start, stop) });
  };
  const rawOpener = /r(#*)"/y;
  function scanString(start, pos, delimiter, interpolate) {
    let bad = false;
    while (pos < n) {
      if (text.startsWith(delimiter, pos)) {
        pos += delimiter.length;
        emit(start, pos, bad ? "Invalid" : "String");
        return pos;
      }
      if (text[pos] === "\n" && delimiter.length === 1) break;
      if (interpolate && text.startsWith("${", pos)) {
        if (start < pos) emit(start, pos, bad ? "Invalid" : "String");
        emit(pos, pos + 2, "Symbol");
        interpolations.push({ depth: 0, delimiter });
        return pos + 2;
      }
      if (text[pos] === "\\") {
        if (pos + 1 >= n) { pos++; break; }
        if (!(interpolate ? 'ntr0"\\$u' : 'ntr0"\\x').includes(text[pos + 1])) bad = true;
        pos += 2;
      } else pos++;
    }
    if (start < pos) emit(start, pos, "Invalid");
    return pos;
  }

  while (i < n) {
    const ch = text[i];
    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    // Line comment (including /// doc comments)
    if (ch === "/" && i + 1 < n && text[i + 1] === "/") {
      let j = i + 2;
      while (j < n && text[j] !== "\n") j++;
      raw.push({ start: i, stop: j, rawKind: "Comment", text: text.slice(i, j) });
      i = j;
      continue;
    }

    // Nested block comment /* ... */ (including /** ... */ doc comments)
    if (ch === "/" && i + 1 < n && text[i + 1] === "*") {
      let j = i + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (text[j] === "/" && j + 1 < n && text[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (text[j] === "*" && j + 1 < n && text[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      raw.push({
        start: i,
        stop: j,
        rawKind: depth === 0 ? "Comment" : "Invalid",
        text: text.slice(i, j),
      });
      i = j;
      continue;
    }

    const embedded = interpolations.at(-1);
    if (embedded && ch === "{") embedded.depth++;
    if (embedded && ch === "}" && embedded.depth-- === 0) {
      emit(i, i + 1, "Symbol");
      interpolations.pop();
      i = scanString(i + 1, i + 1, embedded.delimiter, true);
      continue;
    }
    if (ch === "r") {
      rawOpener.lastIndex = i;
      const opener = rawOpener.exec(text);
      if (opener) {
        const delimiter = '"' + opener[1];
        let end = text.indexOf(delimiter, rawOpener.lastIndex);
        while (end >= 0 && text[end + delimiter.length] === "#") {
          end = text.indexOf(delimiter, end + 1);
        }
        const stop = end < 0 ? n : end + delimiter.length;
        emit(i, stop, end < 0 ? "Invalid" : "String");
        i = stop;
        continue;
      }
    }
    if (ch === '"' || (ch === "b" && text[i + 1] === '"')) {
      const delimiter = text.startsWith('"""', i) ? '"""' : '"';
      i = scanString(i, i + delimiter.length + (ch === "b" ? 1 : 0), delimiter, ch !== "b");
      continue;
    }
    if (ch === "'") {
      let end = i + 1;
      while (end < n && text[end] !== "'" && text[end] !== "\n") {
        end += text[end] === "\\" && end + 1 < n ? 2 : 1;
      }
      const closed = text[end] === "'";
      const stop = closed ? end + 1 : end;
      emit(i, stop, closed ? "String" : "Invalid");
      i = stop;
      continue;
    }

    // Identifier / keyword / CE keyword
    if (isLetter(ch)) {
      let j = i + 1;
      while (j < n && (isLetter(text[j]) || isDigit(text[j]))) j++;
      let word = text.slice(i, j);
      if (
        (word === "let" || word === "do" || word === "return") &&
        j < n &&
        text[j] === "!" &&
        !(j + 1 < n && text[j + 1] === "=")
      ) {
        if (j + 1 < n && !isWhitespace(text[j + 1])) {
          raw.push({ start: i, stop: j + 1, rawKind: "Invalid", text: text.slice(i, j + 1) });
        } else {
          raw.push({ start: i, stop: j + 1, rawKind: "Id", text: word + "!" });
        }
        i = j + 1;
        continue;
      }
      raw.push({ start: i, stop: j, rawKind: "Id", text: word });
      i = j;
      continue;
    }

    // Radix integer
    if (ch === "0" && i + 1 < n && "xXbBoO".includes(text[i + 1])) {
      let j = i + 2;
      while (j < n && (isLetter(text[j]) || isDigit(text[j]))) j++;
      raw.push({ start: i, stop: j, rawKind: "Number", text: text.slice(i, j) });
      i = j;
      continue;
    }

    // Decimal / float
    if (isDigit(ch)) {
      const scanDec = (pos) => {
        let j = pos;
        while (j < n) {
          if (isDigit(text[j])) {
            j++;
          } else if (text[j] === "_") {
            let k = j;
            while (k < n && text[k] === "_") k++;
            if (k < n && isAsciiAlpha(text[k])) break;
            j = k;
          } else {
            break;
          }
        }
        return j;
      };
      let j = scanDec(i + 1);
      if (j + 1 < n && text[j] === "." && isDigit(text[j + 1])) {
        j = scanDec(j + 2);
      }
      if (text[j] === "e" || text[j] === "E") {
        j++;
        if (text[j] === "+" || text[j] === "-") j++;
        j = scanDec(j);
      }
      raw.push({ start: i, stop: j, rawKind: "Number", text: text.slice(i, j) });
      i = j;
      continue;
    }

    // Backtick quoted operator
    if (ch === "`") {
      let j = i + 1;
      while (j < n && text[j] !== "`" && text[j] !== "\n") j++;
      if (j < n && text[j] === "`" && j > i + 1) {
        raw.push({ start: i, stop: j + 1, rawKind: "QuotedOp", text: text.slice(i, j + 1) });
        i = j + 1;
      } else {
        const stop = Math.max(i + 1, j);
        raw.push({ start: i, stop, rawKind: "Invalid", text: text.slice(i, stop) });
        i = stop;
      }
      continue;
    }

    // Macro splice $ident
    if (ch === "$" && i + 1 < n && isLetter(text[i + 1])) {
      let j = i + 2;
      while (j < n && (isLetter(text[j]) || isDigit(text[j]))) j++;
      raw.push({ start: i, stop: j, rawKind: "MacroSplice", text: text.slice(i, j) });
      i = j;
      continue;
    }

    // Multi-char punctuation / operators
    if (ch === ":" && i + 1 < n && (text[i + 1] === "=" || text[i + 1] === ":")) {
      raw.push({ start: i, stop: i + 2, rawKind: "Symbol", text: text.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === "." && i + 1 < n && text[i + 1] === ".") {
      const stop = i + 2 < n && text[i + 2] === "<" ? i + 3 : i + 2;
      raw.push({ start: i, stop, rawKind: "Symbol", text: text.slice(i, stop) });
      i = stop;
      continue;
    }
    if (ch === "!" && i + 1 < n && text[i + 1] === "=") {
      raw.push({ start: i, stop: i + 2, rawKind: "Symbol", text: "!=" });
      i += 2;
      continue;
    }
    if (ch === "!") {
      raw.push({ start: i, stop: i + 1, rawKind: "Symbol", text: "!" });
      i++;
      continue;
    }
    if (isOpChar(ch)) {
      let j = i + 1;
      while (j < n && (isOpChar(text[j]) || text[j] === "." || text[j] === ":")) j++;
      raw.push({ start: i, stop: j, rawKind: "Symbol", text: text.slice(i, j) });
      i = j;
      continue;
    }
    if ("()[]{},;:.?".includes(ch)) {
      raw.push({ start: i, stop: i + 1, rawKind: "Symbol", text: ch });
      i++;
      continue;
    }

    raw.push({ start: i, stop: i + 1, rawKind: "Invalid", text: ch });
    i++;
  }

  // Classify tokens with local context
  const nextNonComment = (idx) => {
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j].rawKind !== "Comment") return j;
    }
    return -1;
  };
  const prevNonComment = (idx) => {
    for (let j = idx - 1; j >= 0; j--) {
      if (raw[j].rawKind !== "Comment") return j;
    }
    return -1;
  };

  return raw.map((t, idx) => {
    let kind = "identifier";
    if (t.rawKind === "Comment") kind = "comment";
    else if (t.rawKind === "String") kind = "string";
    else if (t.rawKind === "Number") kind = "number";
    else if (t.rawKind === "QuotedOp") kind = "operator";
    else if (t.rawKind === "MacroSplice") kind = "macro";
    else if (t.rawKind === "Invalid") kind = "invalid";
    else if (t.rawKind === "Symbol") {
      // Highlight ~Escapable's ~ together with effect color
      const nxt = nextNonComment(idx);
      if (t.text === "~" && nxt !== -1 && raw[nxt].text === "Escapable" && raw[nxt].start === t.stop) {
        kind = "effect";
      } else {
        kind = PUNCT.has(t.text) ? "punctuation" : "operator";
      }
    } else if (t.rawKind === "Id") {
      const nxt = nextNonComment(idx);
      const prv = prevNonComment(idx);
      const isMacroCall =
        nxt !== -1 &&
        raw[nxt].rawKind === "Symbol" &&
        raw[nxt].text === "!" &&
        raw[nxt].start === t.stop &&
        (() => {
          const after = nextNonComment(nxt);
          return after !== -1 && raw[after].rawKind === "Symbol" && "([{".includes(raw[after].text);
        })();
      const afterDotVariant =
        isPascal(t.text) &&
        prv !== -1 &&
        raw[prv].rawKind === "Symbol" &&
        raw[prv].text === "." &&
        raw[prv].stop === t.start;
      const isRecordKw =
        t.text === "record" &&
        nxt !== -1 &&
        ((raw[nxt].rawKind === "Symbol" && raw[nxt].text === "{") ||
          (raw[nxt].rawKind === "Id" && isPascal(raw[nxt].text)));
      const isRecKw =
        t.text === "rec" &&
        prv !== -1 &&
        raw[prv].rawKind === "Id" &&
        raw[prv].text === "let" &&
        nxt !== -1 &&
        (raw[nxt].rawKind === "Id" || raw[nxt].rawKind === "MacroSplice");

      if (isMacroCall) kind = "macro";
      else if (KEYWORDS.has(t.text) || isRecordKw || isRecKw) kind = "keyword";
      else if (BOOLEANS.has(t.text)) kind = "boolean";
      else if (t.text === "self") kind = "self";
      else if (afterDotVariant) kind = "variant";
      else if (EFFECTS.has(t.text)) kind = "effect";
      else if (BUILTIN_TYPES.has(t.text) || isPascal(t.text)) kind = "type";
      else if (BUILTIN_FNS.has(t.text)) kind = "builtin";
      else if (nxt !== -1 && raw[nxt].rawKind === "Symbol" && raw[nxt].text === "(") kind = "fn";
      else kind = "identifier";
    }
    return { start: t.start, stop: t.stop, kind };
  });
}

function normalizeRanges(ranges, maxLen) {
  if (!ranges || !ranges.length) return [];
  const sorted = ranges
    .map(([s, e]) => [Math.max(0, Math.min(s, maxLen)), Math.max(0, Math.min(e, maxLen))])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of sorted) {
    if (!merged.length || r[0] > merged[merged.length - 1][1]) {
      merged.push([r[0], r[1]]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], r[1]);
    }
  }
  return merged;
}

/**
 * Render syntax-highlighted HTML with non-overlapping diagnostic <mark> overlays.
 * Output text content is guaranteed character-for-character identical to text + "\n".
 */
export function renderHighlightedHtml(text, errorRanges = []) {
  const tokens = tokenizeKeel(text);
  const errs = normalizeRanges(errorRanges, text.length);

  // Build ordered split points across both token spans and error ranges
  const pts = new Set([0, text.length]);
  for (const t of tokens) {
    pts.add(t.start);
    pts.add(t.stop);
  }
  for (const [s, e] of errs) {
    pts.add(s);
    pts.add(e);
  }
  const cuts = Array.from(pts).sort((a, b) => a - b);

  let html = "";
  let ti = 0;
  let ei = 0;

  for (let k = 0; k < cuts.length - 1; k++) {
    const s = cuts[k];
    const e = cuts[k + 1];
    if (e <= s) continue;

    while (ti < tokens.length && tokens[ti].stop <= s) ti++;
    while (ei < errs.length && errs[ei][1] <= s) ei++;

    const tokKind = ti < tokens.length && tokens[ti].start <= s && tokens[ti].stop >= e ? tokens[ti].kind : null;
    const inErr = ei < errs.length && errs[ei][0] <= s && errs[ei][1] >= e;
    const chunk = escapeHtml(text.slice(s, e));
    const inner = tokKind && tokKind !== "identifier" ? `<span class="tok-${tokKind}">${chunk}</span>` : chunk;
    html += inErr ? `<mark>${inner}</mark>` : inner;
  }

  return html + "\n";
}
