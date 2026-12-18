// Quick pick: an input box with a filtered list at the top centre of the
// editor area (command palette, outline, recent folders, bookmarks, branches,
// compare, indentation). Without an input box it is a plain list driven by
// the caller (Ctrl+Tab).
//
// Items: { label, detail?, hint?, indent?, ...anything the caller needs }.
// Filtering: every word typed must appear in the label (or `filterText`),
// ignoring case, as in Ctrl+P.

const MAX_SHOWN = 300;
const box = document.createElement("div");
box.id = "quickpick";
box.hidden = true;
const input = document.createElement("input");
input.spellcheck = false;
const list = document.createElement("div");
list.className = "qplist";
box.append(input, list);
document.getElementById("main").appendChild(box);

let cur = null; // the open pick: { opts, shown, sel, restore }

/** True while a quick pick is open. */
export const isQuickPickOpen = () => !!cur;

/**
 * Opens a quick pick. `opts`: items (array, or function(query) -> array),
 * placeholder, value, noInput, selected (index), onPick(item), onCancel().
 * Returns { move(delta), accept(), cancel() }.
 */
export function quickPick(opts) {
  if (cur) close(true, false);
  const restore = document.activeElement;
  cur = { opts, shown: [], sel: opts.selected ?? 0, restore };
  input.hidden = !!opts.noInput;
  input.value = opts.value ?? "";
  input.placeholder = opts.placeholder ?? "";
  box.hidden = false;
  render();
  if (!opts.noInput) {
    input.focus();
    // A given value (the palette's ">") keeps the caret at its end; otherwise select it.
    if (opts.value) input.setSelectionRange(input.value.length, input.value.length); else input.select();
  }
  return { move, accept, cancel: () => close(true) };
}

function filtered() {
  const { items } = cur.opts;
  const q = input.value.trim().toLowerCase();
  const all = typeof items === "function" ? items(q) : items;
  if (!q || typeof items === "function") return all;
  const words = q.split(/\s+/);
  return all.filter((it) => {
    const s = (it.filterText ?? it.label).toLowerCase();
    return words.every((w) => s.includes(w));
  });
}

function render() {
  const shown = (cur.shown = filtered());
  cur.sel = Math.max(0, Math.min(cur.sel, shown.length - 1));
  const frag = document.createDocumentFragment();
  shown.slice(0, MAX_SHOWN).forEach((it, i) => {
    const el = document.createElement("div");
    el.className = "qpitem" + (i === cur.sel ? " sel" : "");
    if (it.indent) el.style.paddingLeft = 10 + it.indent * 16 + "px";
    const label = document.createElement("span");
    label.className = "qplabel";
    label.textContent = it.label;
    el.appendChild(label);
    if (it.detail) {
      const d = document.createElement("span");
      d.className = "qpdetail";
      d.textContent = it.detail;
      el.appendChild(d);
    }
    if (it.hint) {
      const h = document.createElement("span");
      h.className = "qphint";
      h.textContent = it.hint;
      el.appendChild(h);
    }
    el.title = it.title ?? "";
    el.onmousedown = (e) => e.preventDefault(); // keep focus in the input
    el.onclick = () => { cur.sel = i; accept(); };
    frag.appendChild(el);
  });
  if (!shown.length) {
    const el = document.createElement("div");
    el.className = "qpitem empty";
    el.textContent = cur.opts.emptyText ?? "No matches";
    frag.appendChild(el);
  }
  list.replaceChildren(frag);
  list.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  if (!cur || !cur.shown.length) return;
  const n = Math.min(cur.shown.length, MAX_SHOWN);
  cur.sel = (cur.sel + delta + n) % n;
  for (const [i, el] of [...list.children].entries()) el.classList.toggle("sel", i === cur.sel);
  list.children[cur.sel]?.scrollIntoView({ block: "nearest" });
}

function accept() {
  if (!cur) return;
  const it = cur.shown[cur.sel];
  const { onPick } = cur.opts;
  close(!it, !it);
  if (it) onPick(it);
}

// `refocus`: put focus back where it was before the pick opened.
function close(refocus = true, cancelled = true) {
  if (!cur) return;
  const { restore, opts } = cur;
  cur = null;
  box.hidden = true;
  list.replaceChildren();
  if (refocus && restore?.isConnected) restore.focus();
  if (!refocus && restore?.isConnected && document.activeElement === input) restore.focus();
  if (cancelled) opts.onCancel?.();
}

input.addEventListener("input", () => { if (cur) { cur.sel = 0; render(); } });
input.addEventListener("keydown", (e) => {
  if (!cur) return;
  if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
  else if (e.key === "PageDown") { e.preventDefault(); move(10); }
  else if (e.key === "PageUp") { e.preventDefault(); move(-10); }
  else if (e.key === "Enter") { e.preventDefault(); accept(); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
  else return;
});
input.addEventListener("blur", () => { if (cur && !cur.opts.noInput) setTimeout(() => cur && document.activeElement !== input && close(false), 0); });
