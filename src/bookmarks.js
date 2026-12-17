// Bookmarks: Ctrl+F2 toggles one on the cursor line, F2 / Shift+F2 jump to
// the next / previous in the file. They live in a state field that maps them
// through every edit (so they stay on their lines), show in a gutter, and are
// saved per file path in localStorage.
import { StateField, StateEffect, RangeSet } from "@codemirror/state";
import { gutter, GutterMarker, EditorView } from "@codemirror/view";

const KEY = "bookmarks";
const toggle = StateEffect.define();   // line start position
const replace = StateEffect.define();  // array of 1-based line numbers

class Mark extends GutterMarker {
  toDOM() {
    const el = document.createElement("div");
    el.className = "cm-bookmark";
    el.textContent = "◆";
    return el;
  }
}
const mark = new Mark();
// Text inserted at the start of a bookmarked line goes before the mark, so
// the mark stays with the line's original content.
mark.startSide = mark.endSide = 1;

const field = StateField.define({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(replace)) {
        const doc = tr.state.doc;
        const lines = [...new Set(e.value.map((l) => Math.min(Math.max(l, 1), doc.lines)))].sort((a, b) => a - b);
        set = RangeSet.of(lines.map((l) => mark.range(doc.line(l).from)));
      } else if (e.is(toggle)) {
        let found = false;
        set = set.update({ filter: (from) => (from === e.value ? ((found = true), false) : true) });
        if (!found) set = set.update({ add: [mark.range(e.value)] });
      }
    }
    // Keep one mark per line, at the line start (an edit can move a mark mid-line).
    if (tr.docChanged) {
      const seen = new Set(), ranges = [];
      for (const it = set.iter(); it.value; it.next()) {
        const line = tr.state.doc.lineAt(it.from);
        if (!seen.has(line.number)) { seen.add(line.number); ranges.push(mark.range(line.from)); }
      }
      set = RangeSet.of(ranges);
    }
    return set;
  },
});

export function bookmarkExtension() {
  return [field, gutter({ class: "cm-bookmarks", markers: (v) => v.state.field(field) })];
}

/** 1-based line numbers of the bookmarks in `state`. */
export function bookmarkLines(state) {
  const set = state.field(field, false);
  if (!set) return [];
  const lines = [];
  for (const it = set.iter(); it.value; it.next()) lines.push(state.doc.lineAt(it.from).number);
  return lines;
}

/** Transaction spec that loads the saved bookmarks of `path`. */
export function loadBookmarks(path) {
  const lines = stored()[path.toLowerCase()]?.lines ?? [];
  return { effects: replace.of(lines) };
}

export const clearBookmarksSpec = () => ({ effects: replace.of([]) });

export function toggleBookmark(view) {
  view.dispatch({ effects: toggle.of(view.state.doc.lineAt(view.state.selection.main.head).from) });
  return true;
}

/** Moves the cursor to the next (dir 1) or previous (-1) bookmark, wrapping around. */
export function gotoBookmark(view, dir) {
  const lines = bookmarkLines(view.state);
  if (!lines.length) return false;
  const cur = view.state.doc.lineAt(view.state.selection.main.head).number;
  const target = dir > 0 ? lines.find((l) => l > cur) ?? lines[0] : [...lines].reverse().find((l) => l < cur) ?? lines[lines.length - 1];
  const pos = view.state.doc.line(target).from;
  view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  return true;
}

/** True when the transaction changed the bookmarks (to know when to save). */
export const bookmarksChanged = (u) => u.startState.field(field, false) !== u.state.field(field, false);

export function stored() {
  try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; }
}

/** Saves the bookmarks of `path` (removes the entry when there are none). */
export function saveBookmarks(path, state) {
  const all = stored();
  const lines = bookmarkLines(state);
  const key = path.toLowerCase();
  if (lines.length) all[key] = { path, lines };
  else delete all[key];
  localStorage.setItem(KEY, JSON.stringify(all));
}
