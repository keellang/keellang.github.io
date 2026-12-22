#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cat > "$TMP_DIR/package.json" <<'EOF'
{
  "name": "keel-cm6-bundle",
  "private": true,
  "type": "module"
}
EOF

npm --prefix "$TMP_DIR" install --no-audit --no-fund --silent \
  @codemirror/state \
  @codemirror/view \
  @codemirror/commands \
  @codemirror/language \
  @codemirror/autocomplete \
  @codemirror/search

cat > "$TMP_DIR/entry.mjs" <<'EOF'
export {
  EditorState,
  StateEffect,
  StateField,
  Prec,
  RangeSetBuilder,
} from "@codemirror/state";
export {
  EditorView,
  Decoration,
  ViewPlugin,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  hoverTooltip,
} from "@codemirror/view";
export {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
export {
  bracketMatching,
  indentUnit,
} from "@codemirror/language";
export {
  closeBrackets,
  closeBracketsKeymap,
} from "@codemirror/autocomplete";
export {
  searchKeymap,
  highlightSelectionMatches,
} from "@codemirror/search";
EOF

bun build "$TMP_DIR/entry.mjs" \
  --outfile playground/cm6.mjs \
  --target=browser \
  --format=esm \
  --minify

ls -lh playground/cm6.mjs
