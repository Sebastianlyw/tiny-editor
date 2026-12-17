// Merge conflict helper: colors the current / base / incoming parts of
// <<<<<<< ... ======= ... >>>>>>> blocks and shows "Accept Current |
// Accept Incoming | Accept Both" above each. The scan runs 200 ms after the
// last edit and only goes past a quick check when a line starts with <<<<<<<.
import { StateField, StateEffect } from "@codemirror/state";
import { EditorView, Decoration, ViewPlugin, WidgetType } from "@codemirror/view";

const setConflicts = StateEffect.define();

/** Conflict blocks of `doc`: [{ start, base, sep, end }] (line numbers; base may be 0). */
export function scanConflicts(doc) {
  const out = [];
  if (!hasMarker(doc)) return out;
  let cur = null;
  for (let i = 1; i <= doc.lines; i++) {
    const t = doc.line(i).text;
    if (t.startsWith("<<<<<<<")) cur = { start: i, base: 0, sep: 0, end: 0 };
    else if (!cur) continue;
    else if (t.startsWith("|||||||") && !cur.sep) cur.base = i;
    else if (t.startsWith("=======") && !cur.sep && t.trim() === "=======") cur.sep = i;
    else if (t.startsWith(">>>>>>>") && cur.sep) { cur.end = i; out.push(cur); cur = null; }
  }
  return out;
}

function hasMarker(doc) {
  for (const it = doc.iterLines(); !it.next().done;) if (it.value.startsWith("<<<<<<<")) return true;
  return false;
}

const field = StateField.define({
  create: () => ({ list: [], deco: Decoration.none }),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setConflicts)) return { list: e.value, deco: build(tr.state, e.value) };
    if (tr.docChanged && v.list.length) return { list: v.list, deco: v.deco.map(tr.changes), stale: true };
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.deco),
});

class Actions extends WidgetType {
  constructor(start) { super(); this.start = start; }
  eq(o) { return o.start === this.start; }
  toDOM(view) {
    const el = document.createElement("div");
    el.className = "cm-conflict-actions";
    for (const [label, which] of [["Accept Current", "current"], ["Accept Incoming", "incoming"], ["Accept Both", "both"]]) {
      if (el.childNodes.length) el.append(" | ");
      const a = document.createElement("span");
      a.className = "cm-conflict-action";
      a.textContent = label;
      a.onmousedown = (e) => {
        e.preventDefault();
        const line = view.state.doc.lineAt(view.posAtDOM(el)).number;
        resolve(view, line, which);
      };
      el.appendChild(a);
    }
    return el;
  }
  ignoreEvent() { return true; }
}

const lineDeco = (cls) => Decoration.line({ class: cls });

function build(state, list) {
  const doc = state.doc, ranges = [];
  for (const c of list) {
    ranges.push(Decoration.widget({ widget: new Actions(c.start), block: true, side: -1 }).range(doc.line(c.start).from));
    for (let i = c.start; i <= c.end; i++) {
      const cls = i === c.start || i === c.sep || i === c.end || i === c.base ? "cm-conflict-marker"
        : i < (c.base || c.sep) ? "cm-conflict-current" : i < c.sep ? "cm-conflict-base" : "cm-conflict-incoming";
      ranges.push(lineDeco(cls).range(doc.line(i).from));
    }
  }
  return Decoration.set(ranges, true);
}

const scanner = ViewPlugin.fromClass(class {
  constructor(view) { this.view = view; this.timer = 0; this.schedule(0); }
  update(u) { if (u.docChanged) this.schedule(200); }
  schedule(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const list = scanConflicts(this.view.state.doc);
      const old = this.view.state.field(field);
      if (!list.length && !old.list.length) return; // no conflicts: nothing to do
      this.view.dispatch({ effects: setConflicts.of(list) });
    }, ms);
  }
  destroy() { clearTimeout(this.timer); }
});

export const conflictExtension = () => [field, scanner];

/** Number of conflict blocks found by the last scan. */
export const conflictCount = (state) => state.field(field, false)?.list.length ?? 0;

/** Replaces the conflict block starting at line `start` (as one undoable edit). */
export function resolve(view, start, which) {
  const c = scanConflicts(view.state.doc).find((x) => x.start === start);
  if (!c) return;
  const doc = view.state.doc;
  const part = (a, b) => (b > a ? doc.sliceString(doc.line(a).from, doc.line(b - 1).to) + "\n" : "");
  const current = part(c.start + 1, c.base || c.sep), incoming = part(c.sep + 1, c.end);
  const text = which === "current" ? current : which === "incoming" ? incoming : current + incoming;
  const from = doc.line(c.start).from;
  const endLine = doc.line(c.end);
  const to = endLine.to < doc.length ? endLine.to + 1 : endLine.to;
  const insert = endLine.to < doc.length ? text : text.replace(/\n$/, "");
  view.dispatch({ changes: { from, to, insert }, selection: { anchor: from }, userEvent: "input.conflict" });
  view.focus();
}

/** Moves to the next (1) or previous (-1) conflict. */
export function gotoConflict(view, dir) {
  const list = scanConflicts(view.state.doc);
  if (!list.length) return false;
  const cur = view.state.doc.lineAt(view.state.selection.main.head).number;
  const c = dir > 0 ? list.find((x) => x.start > cur) ?? list[0] : [...list].reverse().find((x) => x.start < cur) ?? list[list.length - 1];
  const pos = view.state.doc.line(c.start).from;
  view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  view.focus();
  return true;
}
