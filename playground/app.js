import { EXAMPLES } from "./examples.js";
import { STAGE_SUMMARY, DUNE_LAYERS, BOOTSTRAP_CHAIN, STAGES } from "./stages.js";
import { tokenizeKeel } from "./highlight.js";
import {
  EditorState,
  StateEffect,
  StateField,
  Prec,
  RangeSetBuilder,
  EditorView,
  Decoration,
  ViewPlugin,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  hoverTooltip,
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  bracketMatching,
  indentUnit,
  closeBrackets,
  closeBracketsKeymap,
  searchKeymap,
  highlightSelectionMatches,
} from "./cm6.mjs";

const SOURCE_NAME = "playground.keel";
const RUN_TIMEOUT_MS = 120_000;
const LIVE_CHECK_DELAY_MS = 300;
const textEncoder = new TextEncoder();

const editorHost = document.getElementById("editor");
const cursorPos = document.getElementById("cursor-pos");
const exampleSelect = document.getElementById("example-select");
const runBtn = document.getElementById("run-btn");
const runLabel = document.getElementById("run-label");
const runIcon = document.getElementById("run-icon");
const shareBtn = document.getElementById("share-btn");
const shareLabel = document.getElementById("share-label");
const stagesBtn = document.getElementById("stages-btn");
const resetBtn = document.getElementById("reset-btn");
const statusBar = document.getElementById("status-bar");
const statusText = document.getElementById("status-text");
const metricsText = document.getElementById("metrics-text");
const outputBody = document.getElementById("output-body");
const panelOutput = document.getElementById("panel-output");
const panelStages = document.getElementById("panel-stages");
const panelRepl = document.getElementById("panel-repl");
const replMeta = document.getElementById("repl-meta");
const replResetBtn = document.getElementById("repl-reset-btn");
const replHistory = document.getElementById("repl-history");
const replInput = document.getElementById("repl-input");
const replRunBtn = document.getElementById("repl-run-btn");
const panelDump = document.getElementById("panel-dump");
const dumpMeta = document.getElementById("dump-meta");
const syntaxOutline = document.getElementById("syntax-outline");
const dumpContent = document.getElementById("dump-content");
const copyDumpBtn = document.getElementById("copy-dump-btn");
const tabs = Array.from(document.querySelectorAll(".tab"));

let worker = null;
let reqSeq = 0;
let sourceRev = 0;
let activeRunId = null;
let activeDumpId = null;
let activeCheckId = null;
let activeReplId = null;
let runTimer = null;
let checkTimer = null;
let replTimer = null;
let showingLiveError = false;
let isProgrammaticLoad = false;
let activeTab = "output";
let currentExampleId = EXAMPLES[0].id;
let activeHovers = [];
let hoverRev = -1;
let lastDumpText = "";
let replDecls = [];
let replCmdHistory = [];
let replHistoryIdx = -1;
let pendingReplPrompt = "";

function clearRunTimer() {
  if (runTimer !== null) {
    clearTimeout(runTimer);
    runTimer = null;
  }
}

function clearCheckTimer() {
  if (checkTimer !== null) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }
}

function clearReplTimer() {
  if (replTimer !== null) {
    clearTimeout(replTimer);
    replTimer = null;
  }
}

function setReplRunning(running) {
  replRunBtn.classList.toggle("is-running", running);
  replRunBtn.textContent = running ? "Stop" : "Eval";
}

function updateReplMeta() {
  replMeta.textContent =
    replDecls.length > 0
      ? `Stateless WASM 1.0 · ${replDecls.length} ${replDecls.length === 1 ? "decl" : "decls"}`
      : "Stateless WASM 1.0 REPL";
}

function spawnWorker() {
  if (worker) worker.terminate();
  worker = new Worker("./worker.js");
  worker.onmessage = handleWorkerMessage;
  worker.onerror = (ev) => {
    clearRunTimer();
    clearCheckTimer();
    clearReplTimer();
    activeRunId = null;
    activeCheckId = null;
    activeReplId = null;
    pendingReplPrompt = "";
    setRunningState(false);
    setReplRunning(false);
    setStatus("error", "Worker error", "");
    renderDiagnostic({
      code: "E_WORKER",
      message: ev.message || "Unexpected Web Worker error",
      formatted: ev.message || "Unexpected Web Worker error",
      locations: [],
    });
  };
}

// Convert UTF-8 byte offsets from the OCaml compiler into JS UTF-16 code unit indices
function byteToCharIndex(text, byteOffset) {
  let bytes = 0;
  let i = 0;
  while (i < text.length && bytes < byteOffset) {
    const cp = text.codePointAt(i);
    const step = cp > 0xffff ? 2 : 1;
    bytes += textEncoder.encode(text.slice(i, i + step)).length;
    i += step;
  }
  return i;
}

function charToByteIndex(text, charPos) {
  return textEncoder.encode(text.slice(0, Math.max(0, Math.min(charPos, text.length)))).length;
}

function charLineIndex(text, charPos) {
  let line = 1;
  const limit = Math.min(charPos, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function buildHighlightDecos(docText) {
  const builder = new RangeSetBuilder();
  const tokens = tokenizeKeel(docText);
  for (const t of tokens) {
    if (t.kind !== "identifier" && t.stop > t.start) {
      builder.add(t.start, t.stop, Decoration.mark({ class: `tok-${t.kind}` }));
    }
  }
  return builder.finish();
}

const keelHighlightPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildHighlightDecos(view.state.doc.toString());
    }
    update(update) {
      if (update.docChanged) {
        this.decorations = buildHighlightDecos(update.state.doc.toString());
      }
    }
  },
  { decorations: (v) => v.decorations }
);

const setDiagnosticsEffect = StateEffect.define();

const diagnosticsField = StateField.define({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const ef of tr.effects) {
      if (ef.is(setDiagnosticsEffect)) {
        const spans = ef.value || [];
        const text = tr.state.doc.toString();
        const entries = [];
        const errLines = new Set();
        const relatedLines = new Set();
        spans.forEach((sp, idx) => {
          const isRelated = idx > 0;
          const markClass = isRelated ? "cm-keel-related" : "cm-keel-error";
          const lineSet = isRelated ? relatedLines : errLines;
          if (typeof sp.start === "number" && typeof sp.stop === "number" && sp.stop > sp.start) {
            const s = byteToCharIndex(text, sp.start);
            const e = Math.max(s + 1, byteToCharIndex(text, sp.stop));
            if (e <= text.length) {
              entries.push({
                from: s,
                to: e,
                side: 0,
                deco: Decoration.mark({ class: markClass }),
              });
            }
            const startLine = tr.state.doc.lineAt(Math.min(s, text.length)).number;
            const endLine = tr.state.doc.lineAt(Math.min(Math.max(s, e - 1), text.length)).number;
            for (let ln = startLine; ln <= endLine; ln++) lineSet.add(ln);
          } else if (typeof sp.line === "number" && sp.line >= 1 && sp.line <= tr.state.doc.lines) {
            lineSet.add(sp.line);
          }
        });
        for (const ln of errLines) {
          const lineObj = tr.state.doc.line(ln);
          entries.push({
            from: lineObj.from,
            to: lineObj.from,
            side: -1,
            deco: Decoration.line({ class: "cm-keel-error-line" }),
          });
        }
        for (const ln of relatedLines) {
          if (errLines.has(ln)) continue;
          const lineObj = tr.state.doc.line(ln);
          entries.push({
            from: lineObj.from,
            to: lineObj.from,
            side: -1,
            deco: Decoration.line({ class: "cm-keel-related-line" }),
          });
        }
        entries.sort((a, b) => a.from - b.from || a.side - b.side || a.to - b.to);
        const builder = new RangeSetBuilder();
        for (const item of entries) {
          builder.add(item.from, item.to, item.deco);
        }
        return builder.finish();
      }
    }
    if (tr.docChanged) return Decoration.none;
    return decos;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const keelHoverExtension = hoverTooltip(
  (view, pos) => {
    if (hoverRev !== sourceRev || !activeHovers.length) return null;
    const text = view.state.doc.toString();
    const bytePos = charToByteIndex(text, pos);
    let best = null;
    let bestLen = Infinity;
    for (const h of activeHovers) {
      if (bytePos >= h.s && bytePos < h.e) {
        const len = h.e - h.s;
        if (len < bestLen || (len === bestLen && h.k !== "expr")) {
          best = h;
          bestLen = len;
        }
      }
    }
    if (!best) return null;
    const startChar = byteToCharIndex(text, best.s);
    const endChar = byteToCharIndex(text, best.e);
    return {
      pos: startChar,
      end: Math.max(startChar + 1, endChar),
      above: true,
      create() {
        const dom = document.createElement("div");
        dom.className = "keel-hover-card";
        const head = document.createElement("div");
        head.className = "keel-hover-head";
        const kindEl = document.createElement("span");
        kindEl.className = `keel-hover-kind keel-hover-kind-${best.k}`;
        kindEl.textContent = best.k;
        const sigEl = document.createElement("code");
        sigEl.className = "keel-hover-sig";
        sigEl.textContent = best.t;
        head.append(kindEl, sigEl);
        dom.appendChild(head);
        if (best.d) {
          const detailEl = document.createElement("div");
          detailEl.className = "keel-hover-detail";
          detailEl.textContent = best.d;
          dom.appendChild(detailEl);
        }
        return { dom };
      },
    };
  },
  { hoverTime: 180 }
);

const editorView = new EditorView({
  state: EditorState.create({
    doc: "",
    extensions: [
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      history(),
      bracketMatching(),
      closeBrackets(),
      highlightSelectionMatches(),
      indentUnit.of("  "),
      EditorState.tabSize.of(2),
      EditorState.languageData.of(() => [
        { commentTokens: { line: "//", block: { open: "/*", close: "*/" } } },
      ]),
      Prec.highest(
        keymap.of([
          {
            key: "Mod-Enter",
            run: () => {
              runCode();
              return true;
            },
          },
        ])
      ),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        indentWithTab,
      ]),
      keelHighlightPlugin,
      diagnosticsField,
      keelHoverExtension,
      EditorView.updateListener.of((update) => {
        if (update.selectionSet || update.docChanged) {
          updateCursorReadout();
        }
        if (update.docChanged && !isProgrammaticLoad) {
          sourceRev++;
          activeHovers = [];
          hoverRev = -1;
          invalidateLocationButtons();
          scheduleLiveCheck();
        }
      }),
    ],
  }),
  parent: editorHost,
});

function getCode() {
  return editorView.state.doc.toString();
}

function applyDiagnostics(spans) {
  editorView.dispatch({ effects: setDiagnosticsEffect.of(spans || []) });
}

function updateCursorReadout() {
  const head = editorView.state.selection.main.head;
  const line = editorView.state.doc.lineAt(head);
  cursorPos.textContent = `Ln ${line.number}, Col ${head - line.from + 1}`;
}

function jumpToSpan(sp) {
  if (!sp || typeof sp.start !== "number") return;
  const text = getCode();
  const start = byteToCharIndex(text, sp.start);
  const stop = byteToCharIndex(text, Math.max(sp.stop || sp.start, sp.start));
  editorView.dispatch({
    selection: { anchor: start, head: stop },
    effects: EditorView.scrollIntoView(start, { y: "center" }),
  });
  editorView.focus();
}

function buildExcerpt(text, sp) {
  const lines = text.split("\n");
  const idx = (sp.line || 1) - 1;
  if (idx < 0 || idx >= lines.length) return null;
  const lineText = lines[idx];
  let lineStartChar = 0;
  for (let i = 0; i < idx; i++) lineStartChar += lines[i].length + 1;
  const startChar =
    typeof sp.start === "number" ? byteToCharIndex(text, sp.start) : lineStartChar + Math.max(0, (sp.col || 1) - 1);
  const stopChar =
    typeof sp.stop === "number" && sp.stop > (sp.start || 0) ? byteToCharIndex(text, sp.stop) : startChar + 1;
  const startCol0 = Math.max(0, Math.min(lineText.length, startChar - lineStartChar));
  const lineEndChar = lineStartChar + lineText.length;
  const endLine = charLineIndex(text, Math.max(startChar, stopChar - 1));
  const clampedStop = Math.min(stopChar, lineEndChar);
  const spanLen = Math.max(1, clampedStop - (lineStartChar + startCol0));
  const lineNum = String(sp.line).padStart(3, " ");
  const pad = " ".repeat(startCol0);
  const extraLines = endLine > sp.line ? ` (+${endLine - sp.line} more ${endLine - sp.line === 1 ? "line" : "lines"})` : "";
  const carets = "^" + "~".repeat(Math.max(0, spanLen - 1)) + extraLines;
  return {
    prefix: `${lineNum} | ${lineText}\n    | ${pad}`,
    carets,
  };
}

function setRunningState(running) {
  runBtn.classList.toggle("is-running", running);
  runLabel.textContent = running ? "Stop" : "Run";
  runIcon.innerHTML = running
    ? '<rect x="4" y="4" width="8" height="8" rx="1.2" fill="currentColor" />'
    : '<path d="M4.5 3.2L13 8L4.5 12.8V3.2Z" fill="currentColor" />';
}

function setStatus(state, label, metrics) {
  statusBar.dataset.state = state;
  statusText.textContent = label;
  metricsText.textContent = metrics;
}

function makeSection(title) {
  const sec = document.createElement("div");
  sec.className = "out-section";
  const h = document.createElement("h2");
  h.className = "out-heading";
  h.textContent = title;
  sec.appendChild(h);
  return sec;
}

function makeEventList(items) {
  const ol = document.createElement("ol");
  ol.className = "event-list";
  items.forEach((item, i) => {
    const li = document.createElement("li");
    li.className = "event-item";
    const idx = document.createElement("span");
    idx.className = "event-idx";
    idx.textContent = String(i + 1);
    const val = document.createElement("span");
    val.className = "event-val";
    val.textContent = item;
    li.append(idx, val);
    ol.appendChild(li);
  });
  return ol;
}

function renderRunSuccess(msg) {
  showingLiveError = false;
  const { result, compileMs, runMs, wasmByteLength, ctfeDbg } = msg;
  const allDbg = [...(ctfeDbg || []), ...(result.dbg || [])];

  if (result.status === "ok") {
    activeHovers = msg.hovers || [];
    hoverRev = msg.rev;
    applyDiagnostics([]);
    setStatus(
      "ok",
      "Returned",
      `compile ${compileMs.toFixed(1)} ms · wasm ${runMs.toFixed(1)} ms · ${wasmByteLength.toLocaleString()} B`
    );

    const frag = document.createDocumentFragment();
    const valSec = makeSection("Value");
    const pre = document.createElement("pre");
    pre.className = "code-block";
    pre.id = "output-value";
    pre.textContent = result.value;
    valSec.appendChild(pre);
    frag.appendChild(valSec);

    if (result.output && result.output.length > 0) {
      const outSec = makeSection(`Output (${result.output.length})`);
      outSec.appendChild(
        makeEventList(result.output.map(([stream, text]) => `[${stream}] ${text.replace(/\n$/, "")}`))
      );
      frag.appendChild(outSec);
    }

    if (result.trace && result.trace.length > 0) {
      const trSec = makeSection(`Trace (${result.trace.length})`);
      trSec.appendChild(makeEventList(result.trace));
      frag.appendChild(trSec);
    }

    if (allDbg.length > 0) {
      const dbgSec = makeSection(`Debug output (${allDbg.length})`);
      dbgSec.appendChild(makeEventList(allDbg));
      frag.appendChild(dbgSec);
    }

    outputBody.replaceChildren(frag);
    return;
  }

  // Runtime panic (compile succeeded, so keep hover metadata)
  activeHovers = msg.hovers || [];
  hoverRev = msg.rev;
  const f = result.failure || { primary: "panic", at: null, suppressed: [] };
  const spans = f.at ? [{ ...f.at, label: "panic" }] : [];
  for (const [message, at] of f.suppressed || []) {
    if (at) spans.push({ ...at, label: `suppressed: ${message}` });
  }
  applyDiagnostics(spans);

  setStatus(
    "panic",
    "Panicked",
    `compile ${compileMs.toFixed(1)} ms · wasm ${runMs.toFixed(1)} ms · ${wasmByteLength.toLocaleString()} B`
  );

  const frag = document.createDocumentFragment();
  const pSec = makeSection("Runtime panic");
  const head = document.createElement("div");
  head.className = "diag-header";
  const codeEl = document.createElement("span");
  codeEl.className = "diag-code";
  codeEl.textContent = "PANIC";
  const msgEl = document.createElement("span");
  msgEl.className = "diag-msg";
  msgEl.textContent = f.primary;
  head.append(codeEl, msgEl);
  pSec.appendChild(head);

  if (spans.length > 0) {
    const locList = document.createElement("div");
    locList.className = "loc-list";
    for (const sp of spans) {
      locList.appendChild(makeLocationItem(sp, msg.rev));
    }
    pSec.appendChild(locList);
  }
  frag.appendChild(pSec);

  if (result.output && result.output.length > 0) {
    const outSec = makeSection(`Output before panic (${result.output.length})`);
    outSec.appendChild(
      makeEventList(result.output.map(([stream, text]) => `[${stream}] ${text.replace(/\n$/, "")}`))
    );
    frag.appendChild(outSec);
  }

  if (result.trace && result.trace.length > 0) {
    const trSec = makeSection(`Trace before panic (${result.trace.length})`);
    trSec.appendChild(makeEventList(result.trace));
    frag.appendChild(trSec);
  }

  if (allDbg.length > 0) {
    const dbgSec = makeSection(`Debug output (${allDbg.length})`);
    dbgSec.appendChild(makeEventList(allDbg));
    frag.appendChild(dbgSec);
  }

  outputBody.replaceChildren(frag);
}

function makeLocationItem(sp, rev, isRelated = false) {
  const wrap = document.createElement("div");
  wrap.className = isRelated ? "loc-item is-related" : "loc-item";

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "loc-btn";
  const posSpan = document.createElement("span");
  posSpan.textContent = `${sp.source}:${sp.line}:${sp.col}`;
  const lblSpan = document.createElement("span");
  lblSpan.className = "loc-label";
  lblSpan.textContent = sp.label;
  btn.append(posSpan, lblSpan);
  btn.addEventListener("click", () => {
    if (rev !== sourceRev) return;
    jumpToSpan(sp);
  });
  wrap.appendChild(btn);

  const ex = buildExcerpt(getCode(), sp);
  if (ex) {
    const pre = document.createElement("pre");
    pre.className = "excerpt";
    pre.append(document.createTextNode(ex.prefix));
    const caret = document.createElement("span");
    caret.className = "excerpt-caret";
    caret.textContent = ex.carets;
    pre.appendChild(caret);
    wrap.appendChild(pre);
  }

  return wrap;
}

function invalidateLocationButtons() {
  for (const btn of outputBody.querySelectorAll(".loc-btn")) {
    btn.disabled = true;
    btn.title = "Source edited since last run; re-run to refresh spans";
  }
  for (const btn of syntaxOutline.querySelectorAll(".sym-btn")) {
    btn.disabled = true;
    btn.title = "Source edited since last export; switch or re-run to refresh";
  }
}

function renderSyntaxOutline(symbols, rev) {
  if (!symbols || !symbols.length) {
    syntaxOutline.hidden = true;
    syntaxOutline.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  const label = document.createElement("span");
  label.className = "outline-label";
  label.textContent = `Outline (${symbols.length})`;
  frag.appendChild(label);

  const list = document.createElement("div");
  list.className = "outline-list";

  const addBtn = (sym, isChild = false) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = isChild ? "sym-btn is-child" : "sym-btn";
    btn.title = sym.detail ? `${sym.kind} ${sym.name} ${sym.detail}` : `${sym.kind} ${sym.name}`;
    const kindSpan = document.createElement("span");
    kindSpan.className = `sym-kind sym-kind-${sym.kind}`;
    kindSpan.textContent = sym.kind;
    const nameSpan = document.createElement("span");
    nameSpan.className = "sym-name";
    nameSpan.textContent = sym.name;
    const lnSpan = document.createElement("span");
    lnSpan.className = "sym-line";
    const sp = sym.selectionSpan || sym.span;
    lnSpan.textContent = `:${sp.line}`;
    btn.append(kindSpan, nameSpan, lnSpan);
    btn.addEventListener("click", () => {
      if (rev !== sourceRev) return;
      jumpToSpan(sp);
    });
    list.appendChild(btn);
  };

  for (const sym of symbols) {
    addBtn(sym, false);
    if (sym.children && sym.children.length) {
      for (const child of sym.children) {
        addBtn(child, true);
      }
    }
  }

  frag.appendChild(list);
  syntaxOutline.replaceChildren(frag);
  syntaxOutline.hidden = false;
}

function renderSuggestOutline(suggestions, rev) {
  if (!suggestions || !suggestions.length) {
    syntaxOutline.hidden = true;
    syntaxOutline.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  const label = document.createElement("span");
  label.className = "outline-label";
  label.textContent = `Suggestions (${suggestions.length})`;
  frag.appendChild(label);

  const list = document.createElement("div");
  list.className = "outline-list";

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "sym-btn suggest-apply-btn";
  applyBtn.textContent = "Apply all";
  applyBtn.title = "Apply all suggested signature edits to the editor";
  applyBtn.addEventListener("click", () => {
    if (rev !== sourceRev) return;
    const allEdits = suggestions
      .flatMap((s) => s.edits || [])
      .slice()
      .sort((a, b) => b.start - a.start || b.stop - a.stop);
    let nextText = getCode();
    for (const edit of allEdits) {
      const startChar = byteToCharIndex(nextText, edit.start);
      const stopChar = byteToCharIndex(nextText, edit.stop);
      nextText = nextText.slice(0, startChar) + edit.replacement + nextText.slice(stopChar);
    }
    loadCode(nextText);
    runCode();
  });
  list.appendChild(applyBtn);

  for (const s of suggestions) {
    const decl = s.declaration;
    const firstEdit = (s.edits && s.edits[0]) || null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sym-btn";
    btn.title = `${s.basis} at ${decl.source}:${decl.line}:${decl.col}`;
    const kindSpan = document.createElement("span");
    kindSpan.className = s.basis === "Interface_default" ? "sym-kind sym-kind-interface" : "sym-kind";
    kindSpan.textContent = s.basis === "Interface_default" ? "iface" : "infer";
    const nameSpan = document.createElement("span");
    nameSpan.className = "sym-name";
    nameSpan.textContent = firstEdit ? firstEdit.replacement.trim() : "signature";
    const lnSpan = document.createElement("span");
    lnSpan.className = "sym-line";
    lnSpan.textContent = `:${decl.line}:${decl.col}`;
    btn.append(kindSpan, nameSpan, lnSpan);
    btn.addEventListener("click", () => {
      if (rev !== sourceRev) return;
      jumpToSpan(decl);
    });
    list.appendChild(btn);
  }

  frag.appendChild(list);
  syntaxOutline.replaceChildren(frag);
  syntaxOutline.hidden = false;
}

function renderDiagnostic(diag, compileMs, rev = sourceRev, { live = false } = {}) {
  showingLiveError = live;
  activeHovers = [];
  hoverRev = -1;
  const locs = diag.locations || [];
  applyDiagnostics(locs);

  setStatus(
    "error",
    `Diagnostic ${diag.code}`,
    typeof compileMs === "number" ? `checked in ${compileMs.toFixed(1)} ms` : ""
  );

  const frag = document.createDocumentFragment();
  const sec = makeSection("Spanned diagnostic");

  const head = document.createElement("div");
  head.className = "diag-header";
  const codeEl = document.createElement("span");
  codeEl.className = "diag-code";
  codeEl.textContent = diag.code;
  const msgEl = document.createElement("span");
  msgEl.className = "diag-msg";
  msgEl.textContent = diag.message;
  head.append(codeEl, msgEl);
  sec.appendChild(head);

  if (locs.length > 0) {
    const list = document.createElement("div");
    list.className = "loc-list";
    locs.forEach((sp, idx) => {
      list.appendChild(makeLocationItem(sp, rev, idx > 0));
    });
    sec.appendChild(list);
  } else if (diag.formatted) {
    const pre = document.createElement("pre");
    pre.className = "code-block is-error";
    pre.textContent = diag.formatted;
    sec.appendChild(pre);
  }

  frag.appendChild(sec);
  outputBody.replaceChildren(frag);
}

function handleWorkerMessage(event) {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === "check") {
    if (msg.id !== activeCheckId || msg.rev !== sourceRev || activeRunId !== null) return;
    activeCheckId = null;
    if (!msg.ok) {
      renderDiagnostic(msg.diagnostic, msg.checkMs, msg.rev, { live: true });
    } else {
      activeHovers = msg.hovers || [];
      hoverRev = msg.rev;
      applyDiagnostics([]);
      setStatus("ok", "Checked", `checked in ${msg.checkMs.toFixed(1)} ms · press Run`);
      if (showingLiveError) {
        showingLiveError = false;
        const p = document.createElement("p");
        p.className = "repl-welcome";
        p.textContent = "No static errors — press Run (Ctrl/Cmd + Enter) to execute in WASM.";
        outputBody.replaceChildren(p);
      }
    }
    return;
  }

  if (msg.type === "repl") {
    if (msg.id !== activeReplId) return;
    clearReplTimer();
    activeReplId = null;
    setReplRunning(false);
    renderReplMessage(msg);
    return;
  }

  if (msg.type === "run") {
    if (msg.id !== activeRunId) return;
    clearRunTimer();
    activeRunId = null;
    setRunningState(false);
    if (msg.rev !== sourceRev) return;
    if (msg.ok) {
      renderRunSuccess(msg);
    } else {
      renderDiagnostic(msg.diagnostic, msg.compileMs, msg.rev);
    }
    if (activeTab !== "output" && activeTab !== "repl" && activeTab !== "stages") {
      requestDump(activeTab);
    }
    return;
  }

  if (msg.type === "dump") {
    if (msg.id !== activeDumpId || msg.phase !== activeTab || msg.rev !== sourceRev) return;
    activeDumpId = null;
    if (msg.phase === "syntax" && msg.syntaxData) {
      const d = msg.syntaxData;
      lastDumpText = msg.text;
      const statusTag = d.ok ? "ok" : `${(d.diagnostics || []).length} diag`;
      dumpMeta.textContent = `${d.schema} · ${statusTag} · ${(d.tokens || []).length} tokens · ${(d.symbols || []).length} symbols · ${msg.dumpMs.toFixed(1)} ms`;
      renderSyntaxOutline(d.symbols || [], msg.rev);
      dumpContent.textContent = msg.text;
      return;
    }
    if (msg.phase === "suggest" && msg.ok) {
      const suggestions = msg.suggestions || [];
      lastDumpText = msg.text;
      dumpMeta.textContent = `Suggest · ${suggestions.length} ${suggestions.length === 1 ? "edit" : "edits"} · ${msg.dumpMs.toFixed(1)} ms`;
      renderSuggestOutline(suggestions, msg.rev);
      dumpContent.textContent = msg.text;
      return;
    }
    syntaxOutline.hidden = true;
    syntaxOutline.replaceChildren();
    if (msg.ok) {
      lastDumpText = msg.text;
      const lines = msg.text ? msg.text.split("\n").length : 0;
      dumpMeta.textContent = `${msg.phase.toUpperCase()} · ${lines.toLocaleString()} lines · ${msg.dumpMs.toFixed(1)} ms`;
      dumpContent.textContent = msg.text;
    } else {
      lastDumpText = msg.diagnostic.formatted || msg.diagnostic.message;
      dumpMeta.textContent = `${msg.diagnostic.code}`;
      dumpContent.textContent = lastDumpText;
    }
  }
}

function stopExecution() {
  clearRunTimer();
  clearCheckTimer();
  clearReplTimer();
  activeRunId = null;
  activeDumpId = null;
  activeCheckId = null;
  activeReplId = null;
  pendingReplPrompt = "";
  spawnWorker();
  setRunningState(false);
  setReplRunning(false);
  setStatus("error", "Stopped", "worker terminated");
}

function scheduleLiveCheck() {
  clearCheckTimer();
  const rev = sourceRev;
  checkTimer = setTimeout(() => {
    checkTimer = null;
    if (rev !== sourceRev || activeRunId !== null || activeReplId !== null) return;
    const id = ++reqSeq;
    activeCheckId = id;
    setStatus("running", "Checking...", "");
    worker.postMessage({
      id,
      rev,
      type: "check",
      source: SOURCE_NAME,
      code: getCode(),
    });
  }, LIVE_CHECK_DELAY_MS);
}

function runCode() {
  clearRunTimer();
  clearCheckTimer();
  activeCheckId = null;
  if (activeRunId !== null || activeReplId !== null) {
    // Cancel the in-flight run cleanly before starting the replacement run
    clearReplTimer();
    activeRunId = null;
    activeDumpId = null;
    activeReplId = null;
    pendingReplPrompt = "";
    setReplRunning(false);
    spawnWorker();
  }

  const id = ++reqSeq;
  const rev = sourceRev;
  activeRunId = id;
  setRunningState(true);
  setStatus("running", "Compiling & running in WASM...", "");
  runTimer = setTimeout(() => {
    if (activeRunId !== id) return;
    runTimer = null;
    activeRunId = null;
    activeDumpId = null;
    spawnWorker();
    setRunningState(false);
    setStatus("error", "Timed out", "exceeded 2 min limit");
    renderDiagnostic({
      code: "E_TIMEOUT",
      message: "Execution exceeded the 2-minute timeout and the Web Worker was terminated.",
      formatted: "E_TIMEOUT: Execution exceeded the 2-minute timeout and the Web Worker was terminated.",
      locations: [],
    });
  }, RUN_TIMEOUT_MS);
  worker.postMessage({
    id,
    rev,
    type: "run",
    source: SOURCE_NAME,
    code: getCode(),
    stdin: "",
  });
}

function toggleRunOrStop() {
  if (activeRunId !== null) {
    stopExecution();
  } else {
    runCode();
  }
}

function requestDump(phase) {
  const id = ++reqSeq;
  const rev = sourceRev;
  activeDumpId = id;
  syntaxOutline.hidden = true;
  syntaxOutline.replaceChildren();
  dumpMeta.textContent =
    phase === "syntax"
      ? "Exporting keel.syntax.v3..."
      : phase === "suggest"
        ? "Inferring signatures..."
        : `Building ${phase.toUpperCase()}...`;
  dumpContent.textContent = "";
  worker.postMessage({
    id,
    rev,
    type: "dump",
    source: SOURCE_NAME,
    phase,
    code: getCode(),
  });
}

function switchTab(nextTab) {
  activeTab = nextTab;
  for (const t of tabs) {
    const active = t.dataset.tab === nextTab;
    t.classList.toggle("is-active", active);
    t.setAttribute("aria-selected", active ? "true" : "false");
  }
  const isOutput = nextTab === "output";
  const isStages = nextTab === "stages";
  const isRepl = nextTab === "repl";
  panelOutput.hidden = !isOutput;
  panelStages.hidden = !isStages;
  panelRepl.hidden = !isRepl;
  panelDump.hidden = isOutput || isStages || isRepl;
  if (stagesBtn) {
    stagesBtn.classList.toggle("is-active", isStages);
  }
  if (isRepl) {
    replInput.focus();
  } else if (!isOutput && !isStages) {
    requestDump(nextTab);
  }
}

let activeStageFilter = "all";

function loadExampleAndInspect(exampleId, targetTab = "output") {
  const found = EXAMPLES.find((e) => e.id === exampleId);
  if (!found) return;
  currentExampleId = found.id;
  exampleSelect.value = found.id;
  if (location.hash) {
    window.history.replaceState(null, "", location.pathname + location.search);
  }
  loadCode(found.code);
  switchTab(targetTab);
  runCode();
}

function renderStagesPanel() {
  if (!panelStages) return;
  const frag = document.createDocumentFragment();

  const hero = document.createElement("div");
  hero.className = "stages-hero";
  const heroHead = document.createElement("div");
  heroHead.className = "stages-hero-head";
  const title = document.createElement("h2");
  title.className = "stages-title";
  title.textContent = STAGE_SUMMARY.headline;
  const badge = document.createElement("span");
  badge.className = "stage-status-pill";
  badge.textContent = "All Stages Done";
  heroHead.append(title, badge);
  const sub = document.createElement("p");
  sub.className = "stages-subtitle";
  sub.textContent = STAGE_SUMMARY.subtitle;
  hero.append(heroHead, sub);

  const kpiGrid = document.createElement("div");
  kpiGrid.className = "kpi-grid";
  for (const k of STAGE_SUMMARY.kpis) {
    const tile = document.createElement("div");
    tile.className = "kpi-tile";
    const val = document.createElement("div");
    val.className = "kpi-value";
    val.textContent = k.value;
    const lbl = document.createElement("div");
    lbl.className = "kpi-label";
    lbl.textContent = k.label;
    const det = document.createElement("div");
    det.className = "kpi-detail";
    det.textContent = k.detail;
    tile.append(val, lbl, det);
    kpiGrid.appendChild(tile);
  }
  hero.appendChild(kpiGrid);
  frag.appendChild(hero);

  // Filter chips
  const filterRow = document.createElement("div");
  filterRow.className = "stage-filters";
  const filters = [
    { id: "all", label: `All Stages (${STAGES.length})` },
    { id: "core", label: "Core 0–3" },
    { id: "polish", label: "Dogfood & Polish 4–4d" },
    { id: "native", label: "Native, LSP & Self-Host 5–6" },
    { id: "v04", label: "Modules, CLI & std (v0.4)" },
    { id: "v05", label: "Debug & Interop (v0.5)" },
    { id: "v09", label: "Self-Hosted, Proofs & Release (v0.6–v1.0)" },
  ];
  for (const f of filters) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = f.id === activeStageFilter ? "filter-chip is-active" : "filter-chip";
    btn.textContent = f.label;
    btn.addEventListener("click", () => {
      activeStageFilter = f.id;
      renderStagesPanel();
    });
    filterRow.appendChild(btn);
  }
  frag.appendChild(filterRow);

  // Milestone cards
  const list = document.createElement("div");
  list.className = "stage-list";
  const visible =
    activeStageFilter === "all"
      ? STAGES
      : STAGES.filter((s) => s.group === activeStageFilter);
  for (const st of visible) {
    const card = document.createElement("article");
    card.className = "stage-card";

    const head = document.createElement("div");
    head.className = "stage-card-head";
    const left = document.createElement("div");
    left.className = "stage-card-title-row";
    const tag = document.createElement("span");
    tag.className = "stage-tag";
    tag.textContent = st.tag;
    const h3 = document.createElement("h3");
    h3.className = "stage-card-title";
    h3.textContent = st.title;
    left.append(tag, h3);

    const status = document.createElement("span");
    status.className = "stage-status-pill";
    status.textContent = st.status;
    head.append(left, status);

    const summary = document.createElement("p");
    summary.className = "stage-card-summary";
    summary.textContent = st.summary;

    const ul = document.createElement("ul");
    ul.className = "stage-highlights";
    for (const item of st.highlights) {
      const li = document.createElement("li");
      li.textContent = item;
      ul.appendChild(li);
    }

    const foot = document.createElement("div");
    foot.className = "stage-card-foot";

    const meta = document.createElement("div");
    meta.className = "stage-card-meta";
    const invRow = document.createElement("div");
    invRow.className = "inv-chips";
    for (const inv of st.invariants) {
      const chip = document.createElement("span");
      chip.className = "inv-chip";
      chip.textContent = inv;
      invRow.appendChild(chip);
    }
    const ver = document.createElement("div");
    ver.className = "stage-verification";
    ver.textContent = st.verification;
    meta.append(invRow, ver);

    const actions = document.createElement("div");
    actions.className = "stage-card-actions";
    if (st.exampleId) {
      const runDemo = document.createElement("button");
      runDemo.type = "button";
      runDemo.className = "stage-action-btn";
      runDemo.textContent =
        st.inspectTab === "llvm"
          ? "Inspect LLVM IR →"
          : st.inspectTab === "ir"
            ? "Inspect IR →"
            : st.inspectTab === "wat"
              ? "Inspect WAT →"
              : st.inspectTab === "desugar"
                ? "Inspect Desugar →"
                : "Run Demo →";
      runDemo.addEventListener("click", () => loadExampleAndInspect(st.exampleId, st.inspectTab));
      actions.appendChild(runDemo);
    }
    foot.append(meta, actions);

    card.append(head, summary, ul, foot);
    list.appendChild(card);
  }
  frag.appendChild(list);

  // Layered Dune Architecture section
  const archSec = document.createElement("section");
  archSec.className = "stage-extra-section";
  const archTitle = document.createElement("h3");
  archTitle.className = "stage-extra-title";
  archTitle.textContent = `Layered Dune Architecture (${DUNE_LAYERS.length} Wrapped Sub-Libraries)`;
  const layerGrid = document.createElement("div");
  layerGrid.className = "layer-grid";
  for (const l of DUNE_LAYERS) {
    const item = document.createElement("div");
    item.className = "layer-item";
    const lHead = document.createElement("div");
    lHead.className = "layer-head";
    const lName = document.createElement("code");
    lName.className = "layer-name";
    lName.textContent = l.name;
    const lDeps = document.createElement("span");
    lDeps.className = "layer-deps";
    lDeps.textContent = `deps: ${l.deps}`;
    lHead.append(lName, lDeps);
    const lMods = document.createElement("div");
    lMods.className = "layer-mods";
    lMods.textContent = l.modules;
    item.append(lHead, lMods);
    layerGrid.appendChild(item);
  }
  archSec.append(archTitle, layerGrid);
  frag.appendChild(archSec);

  // Stage 6 Self-Hosting Fixed-Point section
  const bsSec = document.createElement("section");
  bsSec.className = "stage-extra-section";
  const bsTitle = document.createElement("h3");
  bsTitle.className = "stage-extra-title";
  bsTitle.textContent = "Stage 6 · 3-Generation Self-Hosting Bootstrap Chain";
  const bsGrid = document.createElement("div");
  bsGrid.className = "bootstrap-grid";
  for (const step of BOOTSTRAP_CHAIN) {
    const box = document.createElement("div");
    box.className = "bootstrap-step";
    const sHead = document.createElement("div");
    sHead.className = "bootstrap-step-title";
    sHead.textContent = step.step;
    const sDet = document.createElement("div");
    sDet.className = "bootstrap-step-detail";
    sDet.textContent = step.detail;
    const sArt = document.createElement("code");
    sArt.className = "bootstrap-step-artifact";
    sArt.textContent = step.artifact;
    box.append(sHead, sDet, sArt);
    bsGrid.appendChild(box);
  }
  bsSec.append(bsTitle, bsGrid);
  frag.appendChild(bsSec);

  panelStages.replaceChildren(frag);
}

function renderReplWelcome() {
  const mkCode = (txt) => {
    const c = document.createElement("code");
    c.textContent = txt;
    return c;
  };
  const p = document.createElement("p");
  p.className = "repl-welcome";
  p.append(
    "Each prompt compiles to a fresh WebAssembly 1.0 module (no saved runtime heap or ",
    mkCode("let"),
    " state across runs; pure declarations stay in scope until ",
    mkCode(":reset"),
    "). Commands: ",
    mkCode(":help"),
    ", ",
    mkCode(":show"),
    ", ",
    mkCode(":clear"),
    ", ",
    mkCode(":reset"),
    "."
  );
  replHistory.replaceChildren(p);
  updateReplMeta();
}

function makeReplCard(promptText, isError = false) {
  const card = document.createElement("div");
  card.className = isError ? "repl-entry is-error" : "repl-entry";
  const inLine = document.createElement("div");
  inLine.className = "repl-input-line";
  const promptEl = document.createElement("span");
  promptEl.textContent = "keel>";
  const codeEl = document.createElement("pre");
  codeEl.className = "repl-input-code";
  codeEl.textContent = promptText;
  inLine.append(promptEl, codeEl);
  card.appendChild(inLine);
  return card;
}

function appendReplCard(card) {
  replHistory.appendChild(card);
  replHistory.scrollTop = replHistory.scrollHeight;
}

function renderReplMessage(msg) {
  const promptText = pendingReplPrompt;
  pendingReplPrompt = "";
  if (msg.ok && msg.kind === "empty") return;

  if (!msg.ok) {
    const card = makeReplCard(promptText, true);
    const pre = document.createElement("pre");
    pre.className = "code-block is-error";
    pre.textContent = (msg.diagnostic && (msg.diagnostic.formatted || msg.diagnostic.message)) || "Diagnostic error";
    card.appendChild(pre);
    appendReplCard(card);
    return;
  }

  if (msg.kind === "decl") {
    if (msg.decl) replDecls.push(msg.decl);
    updateReplMeta();
    const card = makeReplCard(promptText, false);
    const note = document.createElement("div");
    note.className = "repl-meta-note";
    note.textContent = `defined · compile ${msg.compileMs.toFixed(1)} ms · ${msg.wasmByteLength.toLocaleString()} B validated`;
    card.appendChild(note);
    appendReplCard(card);
    return;
  }

  const { result, compileMs, runMs, wasmByteLength, ctfeDbg, inferredType } = msg;
  const allDbg = [...(ctfeDbg || []), ...(result.dbg || [])];

  if (result.status === "ok") {
    const card = makeReplCard(promptText, false);
    const row = document.createElement("div");
    row.className = "repl-result-line";
    const valEl = document.createElement("pre");
    valEl.className = "repl-value";
    valEl.textContent = result.value;
    row.appendChild(valEl);
    if (inferredType) {
      const badge = document.createElement("span");
      badge.className = "repl-type-badge";
      badge.textContent = `: ${inferredType}`;
      row.appendChild(badge);
    }
    card.appendChild(row);
    if (result.output && result.output.length > 0) {
      card.appendChild(
        makeEventList(result.output.map(([stream, text]) => `[${stream}] ${text.replace(/\n$/, "")}`))
      );
    }
    if (result.trace && result.trace.length > 0) {
      card.appendChild(makeEventList(result.trace));
    }
    if (allDbg.length > 0) {
      card.appendChild(makeEventList(allDbg));
    }
    const note = document.createElement("div");
    note.className = "repl-meta-note";
    note.textContent = `compile ${compileMs.toFixed(1)} ms · wasm ${runMs.toFixed(1)} ms · ${wasmByteLength.toLocaleString()} B`;
    card.appendChild(note);
    appendReplCard(card);
    return;
  }

  const card = makeReplCard(promptText, true);
  const f = result.failure || { primary: "panic", at: null, suppressed: [] };
  const head = document.createElement("div");
  head.className = "diag-header";
  const codeEl = document.createElement("span");
  codeEl.className = "diag-code";
  codeEl.textContent = "PANIC";
  const msgEl = document.createElement("span");
  msgEl.className = "diag-msg";
  msgEl.textContent = f.primary;
  head.append(codeEl, msgEl);
  card.appendChild(head);
  if (result.output && result.output.length > 0) {
    card.appendChild(
      makeEventList(result.output.map(([stream, text]) => `[${stream}] ${text.replace(/\n$/, "")}`))
    );
  }
  if (result.trace && result.trace.length > 0) {
    card.appendChild(makeEventList(result.trace));
  }
  if (allDbg.length > 0) {
    card.appendChild(makeEventList(allDbg));
  }
  const note = document.createElement("div");
  note.className = "repl-meta-note";
  note.textContent = `compile ${compileMs.toFixed(1)} ms · wasm ${runMs.toFixed(1)} ms · ${wasmByteLength.toLocaleString()} B`;
  card.appendChild(note);
  appendReplCard(card);
}

function stopReplExecution() {
  clearReplTimer();
  const promptText = pendingReplPrompt;
  pendingReplPrompt = "";
  activeReplId = null;
  spawnWorker();
  setReplRunning(false);
  if (promptText) {
    const card = makeReplCard(promptText, true);
    const pre = document.createElement("pre");
    pre.className = "code-block is-error";
    pre.textContent = "Stopped: Web Worker terminated.";
    card.appendChild(pre);
    appendReplCard(card);
  }
}

function submitRepl() {
  if (activeReplId !== null) {
    stopReplExecution();
    return;
  }
  const raw = replInput.value;
  const trimmed = raw.trim();
  if (!trimmed) return;

  replCmdHistory.push(raw);
  replHistoryIdx = replCmdHistory.length;
  replInput.value = "";
  replInput.style.height = "auto";

  if (trimmed === ":clear") {
    renderReplWelcome();
    return;
  }
  if (trimmed === ":reset") {
    replDecls = [];
    renderReplWelcome();
    return;
  }
  if (trimmed === ":help") {
    const card = makeReplCard(trimmed, false);
    const pre = document.createElement("pre");
    pre.className = "code-block";
    pre.textContent =
      "Stateless WASM 1.0 REPL commands:\n" +
      "  :show / :defs  Show accumulated declarations\n" +
      "  :clear         Clear transcript (keep declarations)\n" +
      "  :reset         Clear transcript and declarations\n" +
      "  :help          Show this help";
    card.appendChild(pre);
    appendReplCard(card);
    return;
  }
  if (trimmed === ":show" || trimmed === ":defs") {
    const card = makeReplCard(trimmed, false);
    const pre = document.createElement("pre");
    pre.className = "code-block";
    pre.textContent = replDecls.length ? replDecls.join("\n\n") : "(no declarations defined)";
    card.appendChild(pre);
    appendReplCard(card);
    return;
  }

  clearRunTimer();
  clearCheckTimer();
  clearReplTimer();
  activeCheckId = null;
  if (activeRunId !== null) {
    activeRunId = null;
    activeDumpId = null;
    setRunningState(false);
    spawnWorker();
  }

  const id = ++reqSeq;
  activeReplId = id;
  pendingReplPrompt = raw;
  setReplRunning(true);
  replTimer = setTimeout(() => {
    if (activeReplId !== id) return;
    replTimer = null;
    const timedPrompt = pendingReplPrompt;
    pendingReplPrompt = "";
    activeReplId = null;
    spawnWorker();
    setReplRunning(false);
    const card = makeReplCard(timedPrompt, true);
    const pre = document.createElement("pre");
    pre.className = "code-block is-error";
    pre.textContent = "E_TIMEOUT: REPL execution exceeded the 2-minute timeout and the Web Worker was terminated.";
    card.appendChild(pre);
    appendReplCard(card);
  }, RUN_TIMEOUT_MS);

  worker.postMessage({
    id,
    type: "repl",
    source: "<repl>",
    decls: replDecls.join("\n"),
    code: raw,
    stdin: "",
  });
}

// UTF-8 safe base64url encoding for #code= share links
function encodeCodeHash(str) {
  const bytes = textEncoder.encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCodeHash(hash) {
  const m = /^#code=([A-Za-z0-9\-_]*)$/.exec(hash);
  if (!m) return null;
  if (m[1] === "") return "";
  try {
    let b64 = m[1].replaceAll("-", "+").replaceAll("_", "/");
    while (b64.length % 4) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function loadCode(code) {
  clearCheckTimer();
  activeCheckId = null;
  showingLiveError = false;
  sourceRev++;
  activeHovers = [];
  hoverRev = -1;
  invalidateLocationButtons();
  isProgrammaticLoad = true;
  try {
    editorView.dispatch({
      changes: { from: 0, to: editorView.state.doc.length, insert: code },
      selection: { anchor: 0 },
      effects: [setDiagnosticsEffect.of([]), EditorView.scrollIntoView(0)],
    });
  } finally {
    isProgrammaticLoad = false;
  }
  updateCursorReadout();
}

// Initialize examples dropdown
for (const ex of EXAMPLES) {
  const opt = document.createElement("option");
  opt.value = ex.id;
  opt.textContent = ex.title;
  exampleSelect.appendChild(opt);
}

exampleSelect.addEventListener("change", () => {
  const found = EXAMPLES.find((e) => e.id === exampleSelect.value);
  if (!found) return;
  currentExampleId = found.id;
  if (location.hash) {
    window.history.replaceState(null, "", location.pathname + location.search);
  }
  loadCode(found.code);
  switchTab("output");
  runCode();
});

resetBtn.addEventListener("click", () => {
  const found = EXAMPLES.find((e) => e.id === currentExampleId) || EXAMPLES[0];
  loadCode(found.code);
  switchTab("output");
  runCode();
});

shareBtn.addEventListener("click", async () => {
  const hash = "#code=" + encodeCodeHash(getCode());
  window.history.replaceState(null, "", location.pathname + location.search + hash);
  const fullUrl = location.href;
  try {
    await navigator.clipboard.writeText(fullUrl);
    shareLabel.textContent = "Copied";
  } catch {
    shareLabel.textContent = "Linked";
  }
  setTimeout(() => {
    shareLabel.textContent = "Share";
  }, 1400);
});

copyDumpBtn.addEventListener("click", async () => {
  if (!lastDumpText) return;
  try {
    await navigator.clipboard.writeText(lastDumpText);
    copyDumpBtn.textContent = "Copied";
    setTimeout(() => {
      copyDumpBtn.textContent = "Copy";
    }, 1200);
  } catch {
    copyDumpBtn.textContent = "Copy";
  }
});

runBtn.addEventListener("click", toggleRunOrStop);
replRunBtn.addEventListener("click", submitRepl);
replResetBtn.addEventListener("click", () => {
  if (activeReplId !== null) stopReplExecution();
  replDecls = [];
  renderReplWelcome();
  replInput.focus();
});

replInput.addEventListener("input", () => {
  replInput.style.height = "auto";
  replInput.style.height = `${Math.min(140, replInput.scrollHeight)}px`;
});

replInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    submitRepl();
    return;
  }
  if (e.key === "ArrowUp" && replInput.selectionStart === 0 && replInput.selectionEnd === 0) {
    if (replCmdHistory.length > 0 && replHistoryIdx > 0) {
      e.preventDefault();
      replHistoryIdx--;
      replInput.value = replCmdHistory[replHistoryIdx];
      replInput.style.height = "auto";
      replInput.style.height = `${Math.min(140, replInput.scrollHeight)}px`;
    }
    return;
  }
  if (
    e.key === "ArrowDown" &&
    replInput.selectionStart === replInput.value.length &&
    replInput.selectionEnd === replInput.value.length
  ) {
    if (replHistoryIdx < replCmdHistory.length - 1) {
      e.preventDefault();
      replHistoryIdx++;
      replInput.value = replCmdHistory[replHistoryIdx];
    } else if (replHistoryIdx === replCmdHistory.length - 1) {
      e.preventDefault();
      replHistoryIdx = replCmdHistory.length;
      replInput.value = "";
    }
    replInput.style.height = "auto";
    replInput.style.height = `${Math.min(140, replInput.scrollHeight)}px`;
  }
});

for (const t of tabs) {
  t.addEventListener("click", () => switchTab(t.dataset.tab));
}
if (stagesBtn) {
  stagesBtn.addEventListener("click", () => {
    switchTab(activeTab === "stages" ? "output" : "stages");
  });
}

// Boot worker & initial code
spawnWorker();
renderReplWelcome();
renderStagesPanel();
const fromHash = decodeCodeHash(location.hash);
if (fromHash !== null) {
  loadCode(fromHash);
} else {
  loadCode(EXAMPLES[0].code);
}
if (location.hash === "#stages") {
  switchTab("stages");
}
runCode();
