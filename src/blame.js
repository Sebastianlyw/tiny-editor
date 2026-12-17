// GitLens-style blame: the cursor line ends with "author, time • summary".
// git blame runs once per file in the backend, on the editor's text (so
// unsaved edits are fine), and the result lives in the tab's EditorState.
// Later edits are tracked with mapped range sets, so typing never runs git.
// Repository-changing git commands make every result stale; a stale result is
// refreshed when its tab is shown.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { StateField, StateEffect, RangeValue, RangeSet } from "@codemirror/state";
import { EditorView, Decoration, ViewPlugin, WidgetType } from "@codemirror/view";

const MAX_CHARS = 2 << 20;
const UNCOMMITTED = "Uncommitted changes";
let enabled = localStorage.getItem("blame") === "1";
let gen = 0;
let onStale = () => {};

class Mark extends RangeValue {
  constructor(i) { super(); this.i = i; }
  eq(o) { return o.i === this.i; }
}
Mark.prototype.point = true; // keep empty ranges when mapping
const touch = new Mark(-1);

const setBlame = StateEffect.define();
const redraw = StateEffect.define();

// null: not blamed yet. Otherwise { gen, path, commits, marks, touched }:
// marks has a point at each line start (value: commit index), touched covers
// text edited since the blame ran.
const blameField = StateField.define({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBlame)) return e.value;
    if (!value || !tr.docChanged) return value;
    const add = [];
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => add.push(touch.range(fromB, toB)));
    return { ...value, marks: value.marks.map(tr.changes), touched: value.touched.map(tr.changes).update({ add, sort: true }) };
  },
});

function ago(sec) {
  const s = Date.now() / 1000 - sec;
  const units = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [u, n] of units) {
    if (s >= n) { const k = Math.floor(s / n); return `${k} ${u}${k > 1 ? "s" : ""} ago`; }
  }
  return "just now";
}

function lineText(state) {
  const b = state.field(blameField, false);
  if (!enabled || !b?.commits.length) return null;
  const line = state.doc.lineAt(state.selection.main.head);
  if (line.number === state.doc.lines && !line.length && line.from > 0) return null; // after the last newline
  let edited = false;
  b.touched.between(line.from, line.to, (f, t) => {
    if ((f < line.to && t > line.from) || (f === t && f > line.from && f < line.to)) { edited = true; return false; }
  });
  if (edited) return UNCOMMITTED;
  let idx = -1;
  b.marks.between(line.from, line.from, (f, t, v) => { if (f === line.from) idx = v.i; });
  const c = b.commits[idx];
  if (!c || /^0+$/.test(c.hash)) return UNCOMMITTED; // new line, or changed since HEAD
  return `${c.author}, ${ago(c.time)} • ${c.summary}`;
}

class BlameWidget extends WidgetType {
  constructor(text) { super(); this.text = text; }
  eq(o) { return o.text === this.text; }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-blame";
    el.textContent = this.text;
    return el;
  }
  ignoreEvent() { return true; }
}

function build(state) {
  const text = lineText(state);
  if (!text) return Decoration.none;
  const line = state.doc.lineAt(state.selection.main.head);
  return Decoration.set([Decoration.widget({ widget: new BlameWidget(text), side: 1 }).range(line.to)]);
}

const blamePlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = build(view.state); }
  update(u) {
    if (u.docChanged || u.selectionSet || u.startState.field(blameField, false) !== u.state.field(blameField, false)
      || u.transactions.some((tr) => tr.effects.some((e) => e.is(redraw)))) this.decorations = build(u.state);
  }
}, { decorations: (p) => p.decorations });

const theme = EditorView.baseTheme({
  ".cm-blame": { marginLeft: "3em", opacity: ".45", fontStyle: "italic", whiteSpace: "pre", pointerEvents: "none", userSelect: "none" },
});

/** Editor extension; add it to every EditorState. */
export const blame = () => [blameField, blamePlugin, theme];

export const isBlameEnabled = () => enabled;
export function setBlameEnabled(on) {
  enabled = !!on;
  localStorage.setItem("blame", enabled ? "1" : "0");
}

/** `fn` runs when a git command may have changed blame results. */
export const onBlameStale = (fn) => (onStale = fn);
listen("git-output", () => { gen++; onStale(); });

const seqs = new WeakMap();

/** Shows blame in `view` for the file at `path` (null: no file), running git if needed. */
export async function refreshBlame(view, path) {
  if (!view) return;
  const seq = (seqs.get(view) || 0) + 1;
  seqs.set(view, seq);
  const cur = view.state.field(blameField, false);
  if (!enabled || !path || !/^[a-z]:[\\/]/i.test(path) || cur === undefined || (cur && cur.gen === gen && cur.path === path)) {
    view.dispatch({ effects: redraw.of(null) });
    return;
  }
  const doc = view.state.doc, text = doc.toString(), g = gen;
  let res = null;
  if (text.length <= MAX_CHARS) {
    try { res = await invoke("git_blame", { path, contents: text }); } catch {} // not in a repository, untracked, ...
  }
  if (seqs.get(view) !== seq || !view.dom.isConnected) return; // another tab or file took over
  if (view.state.doc !== doc) {
    // Typed while git ran: try again once typing pauses.
    setTimeout(() => seqs.get(view) === seq && refreshBlame(view, path), 1000);
    return;
  }
  const commits = res?.commits ?? [];
  const values = commits.map((_, i) => new Mark(i));
  const ranges = [];
  const n = Math.min(res?.lines.length ?? 0, doc.lines);
  for (let i = 0; i < n; i++) {
    const v = values[res.lines[i]];
    if (v) ranges.push(v.range(doc.line(i + 1).from));
  }
  view.dispatch({ effects: setBlame.of({ gen: g, path, commits, marks: RangeSet.of(ranges), touched: RangeSet.empty }) });
}
