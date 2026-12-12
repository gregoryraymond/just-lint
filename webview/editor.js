// An editable range of a justfile in the structured view: the whole file
// (raw mode) or one recipe's lines (a recipe panel). Problems are underlined
// and explained in blocks under their line. Edits go to the extension as
// line/column changes, which it applies to VS Code's document, so undo, save
// and the dirty state are VS Code's own.
// @ts-check

import { Annotation, EditorState, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  drawSelection,
  gutter,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { StreamLanguage, indentUnit, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { shell } from "@codemirror/legacy-modes/mode/shell";

/** Marks changes that came from the document, so they are not sent back. */
const fromDocument = Annotation.define();

/**
 * What the extension said about the lines shown: the first line's number in
 * the file, the lines with their diagnostics (src/view.ts LineView), and the
 * recipe headers (raw mode).
 * @typedef {{ first: number, lines: any[], headers: any[] }} Info
 */
/** @type {import("@codemirror/state").StateEffectType<Info>} */
const setInfo = StateEffect.define();

const infoField = StateField.define({
  create: () => /** @type {Info} */ ({ first: 0, lines: [], headers: [] }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setInfo)) return e.value;
    return value;
  },
});

const RANK = { error: 3, warning: 2, info: 1, hint: 0 };

class DiagnosticsWidget extends WidgetType {
  /** @param {any[]} diags @param {(diags: any[]) => HTMLElement} render */
  constructor(diags, render) {
    super();
    this.diags = diags;
    this.render = render;
    this.json = JSON.stringify(diags);
  }
  /** @param {DiagnosticsWidget} other */
  eq(other) {
    return other.json === this.json;
  }
  toDOM() {
    return this.render(this.diags);
  }
  ignoreEvent() {
    // Clicks on the fix buttons are the widget's, not the editor's.
    return true;
  }
}

/** Underlines and message blocks, from the info and the current text. */
function decorations(state, render) {
  const { first, lines } = state.field(infoField);
  const doc = state.doc;
  const ranges = [];
  for (const l of lines) {
    const local = l.n - first + 1;
    if (!l.diags.length || local < 1 || local > doc.lines) continue;
    const line = doc.line(local);
    const sorted = [...l.diags].sort((a, b) => RANK[a.severity] - RANK[b.severity]);
    for (const d of sorted) {
      if (d.startCol === undefined) continue;
      let from = Math.min(d.startCol, line.length);
      let to = Math.min(Math.max(d.endCol, from), line.length);
      if (from === to) {
        // Zero width: underline the character there, or the one before.
        if (to < line.length) to++;
        else if (from > 0) from--;
        else continue;
      }
      ranges.push(Decoration.mark({ class: `squiggle squiggle-${d.severity}` }).range(line.from + from, line.from + to));
    }
    ranges.push(Decoration.widget({ widget: new DiagnosticsWidget(l.diags, render), block: true, side: 1 }).range(line.to));
  }
  return Decoration.set(ranges, true);
}

class StatusMarker extends GutterMarker {
  constructor(header, icon) {
    super();
    this.header = header;
    this.icon = icon;
  }
  eq(other) {
    return other.header.key === this.header.key && other.header.status === this.header.status;
  }
  toDOM() {
    return this.icon(this.header);
  }
}

const theme = EditorView.theme({
  "&": {
    color: "var(--vscode-editor-foreground)",
    backgroundColor: "transparent",
    fontSize: "var(--vscode-editor-font-size)",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--vscode-editor-font-family)", lineHeight: "1.5" },
  ".cm-content": { caretColor: "var(--vscode-editorCursor-foreground)", padding: "2px 0" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--vscode-editorCursor-foreground)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": {
    background: "var(--vscode-editor-selectionBackground)",
  },
  ".cm-activeLine": { backgroundColor: "var(--vscode-editor-lineHighlightBackground, transparent)" },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--vscode-editorLineNumber-foreground)",
    border: "none",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--vscode-editorLineNumber-activeForeground)",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "3em", padding: "0 0.75em 0 0.25em" },
});

/**
 * @param {{
 *   text: string, info: Info, raw: boolean, nonce?: string,
 *   onEdit: (changes: any[]) => void,
 *   renderDiags: (diags: any[]) => HTMLElement,
 *   statusIcon?: (header: any) => HTMLElement,
 * }} options
 */
export function createEditor(options) {
  const { renderDiags, statusIcon, onEdit } = options;
  const diagnosticField = StateField.define({
    create: (state) => decorations(state, renderDiags),
    update(value, tr) {
      if (tr.effects.some((e) => e.is(setInfo))) return decorations(tr.state, renderDiags);
      return tr.docChanged ? value.map(tr.changes) : value;
    },
    provide: (f) => EditorView.decorations.from(f),
  });
  const extensions = [
    infoField,
    diagnosticField,
    lineNumbers({ formatNumber: (n, state) => String(n + state.field(infoField).first) }),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    drawSelection(),
    // Wrap long lines: no sideways scrolling, and problem blocks fit the panel.
    EditorView.lineWrapping,
    highlightActiveLine(),
    StreamLanguage.define(shell),
    syntaxHighlighting(classHighlighter),
    indentUnit.of("    "),
    EditorState.tabSize.of(4),
    // No history: undo and redo are VS Code's, on the document.
    keymap.of([...defaultKeymap, indentWithTab]),
    theme,
    EditorView.updateListener.of((u) => {
      for (const tr of u.transactions) {
        if (!tr.docChanged || tr.annotation(fromDocument)) continue;
        const first = tr.startState.field(infoField).first;
        const before = tr.startState.doc;
        const changes = [];
        tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          const a = before.lineAt(fromA);
          const b = before.lineAt(toA);
          changes.push({
            fromLine: a.number - 1 + first,
            fromCol: fromA - a.from,
            toLine: b.number - 1 + first,
            toCol: toA - b.from,
            insert: inserted.toString(),
          });
        });
        if (changes.length) onEdit(changes);
      }
    }),
  ];
  if (options.nonce) extensions.push(EditorView.cspNonce.of(options.nonce));
  if (options.raw && statusIcon) {
    extensions.unshift(
      gutter({
        class: "cm-status-gutter",
        lineMarker(view, line) {
          const { first, headers } = view.state.field(infoField);
          const n = view.state.doc.lineAt(line.from).number - 1 + first;
          const header = headers.find((x) => x.line === n);
          return header ? new StatusMarker(header, statusIcon) : null;
        },
        lineMarkerChange: (u) => u.transactions.some((tr) => tr.effects.some((e) => e.is(setInfo))),
        initialSpacer: () => new StatusMarker({ key: "", status: "unknown" }, () => document.createElement("span")),
      }),
    );
  }
  const view = new EditorView({
    state: EditorState.create({ doc: options.text, extensions }),
  });
  view.dispatch({ effects: setInfo.of(options.info) });

  return {
    view,
    /** Show the document's text and diagnostics, keeping the selection. */
    update(text, info) {
      const current = view.state.doc.toString();
      const spec = { effects: setInfo.of(info), annotations: fromDocument.of(true) };
      if (current !== text) {
        // Replace only what differs, so the cursor stays put.
        let start = 0;
        const max = Math.min(current.length, text.length);
        while (start < max && current.charCodeAt(start) === text.charCodeAt(start)) start++;
        let end = 0;
        while (end < max - start && current.charCodeAt(current.length - 1 - end) === text.charCodeAt(text.length - 1 - end)) end++;
        spec.changes = { from: start, to: current.length - end, insert: text.slice(start, text.length - end) };
      }
      view.dispatch(spec);
    },
    /** Put the cursor on line `n` of the file (0-based), scroll it into view, and focus. */
    reveal(n, selectLine = false) {
      const local = Math.min(Math.max(n - view.state.field(infoField).first + 1, 1), view.state.doc.lines);
      const line = view.state.doc.line(local);
      // `selectLine`: select the line's text after its indent, to type over it.
      const indent = line.text.length - line.text.trimStart().length;
      const selection = selectLine ? { anchor: line.from + indent, head: line.to } : { anchor: line.from };
      view.dispatch({ selection, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
      view.focus();
    },
    destroy() {
      view.destroy();
    },
  };
}
