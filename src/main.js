import { EditorView, basicSetup } from "codemirror";
import { EditorState, Compartment } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { showImage } from "./imageview.js";
import { open, ask } from "@tauri-apps/plugin-dialog";
import { startTerminal, setTerminalTheme } from "./terminal.js";
import { watchBranch } from "./gitbranch.js";
import { solarizedLight } from "./solarized.js";
import { renderMarkdown } from "./markdown.js";
import { parseQuery, isEmptyQuery, matchPath, highlightRanges } from "./search.js";
import helpText from "./helper.txt?raw";
const previewEl = document.getElementById("preview");

let light = localStorage.getItem("theme") === "light";
const themeComp = new Compartment();
const editorTheme = () => (light ? solarizedLight : oneDark);
function applyTheme() {
  document.documentElement.classList.toggle("light", light);
  // Shows the mode you will switch to.
  $("theme").innerHTML = light
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
  setTerminalTheme(light);
}

const $ = (id) => document.getElementById(id);
const tree = $("tree"), status = $("status");
const lang = new Compartment();
let rootDir = null;
const searchBox = $("search"), results = $("results");
let searchTimer = 0;
// File index: built once per folder in Rust, filtered here per keystroke.
// While the folder watcher works, the index is rebuilt only after files are
// added, removed or renamed (indexStale). Without a watcher it falls back to
// rescanning when search is focused and the index is older than 5 s.
let index = [], indexLower = [], indexRoot = null, indexAt = 0;
let indexing = null, indexingRoot = null, indexStale = false, watching = false;

function showResults(on) { results.hidden = !on; tree.hidden = on; }

// One scan per folder at a time. Changes that arrive during a scan set
// indexStale again, and the scan is repeated when it finishes.
function buildIndex() {
  const root = rootDir;
  if (!root) return Promise.resolve();
  if (indexing && indexingRoot === root) return indexing;
  indexStale = false;
  const job = invoke("index_files", { root })
    .then((list) => {
      if (root !== rootDir) return;
      index = list; indexLower = list.map((s) => s.toLowerCase());
      indexRoot = root; indexAt = Date.now();
      if (searchBox.value.trim()) runSearch();
    })
    .catch((e) => (status.textContent = "Index failed: " + e))
    .finally(() => {
      if (indexing !== job) return; // a scan of another folder replaced this one
      indexing = indexingRoot = null;
      if (indexStale && root === rootDir && searchBox.value.trim()) buildIndex();
    });
  indexing = job; indexingRoot = root;
  return job;
}

// Called for added / removed / renamed files: rescan now if results are
// showing, otherwise when search is next focused.
function markIndexStale() {
  indexStale = true;
  if (!indexing && searchBox.value.trim()) buildIndex();
}

searchBox.addEventListener("focus", () => {
  if (!rootDir || indexing) return;
  if (indexStale || (!watching && Date.now() - indexAt > 5000)) buildIndex();
});


searchBox.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 60);
});
searchBox.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { searchBox.value = ""; runSearch(); view.focus(); }
  if (e.key === "Enter") results.querySelector(".item[title]")?.click();
});

function runSearch() {
  const raw = searchBox.value.trim();
  if (!raw || !rootDir) { showResults(false); return; }
  showResults(true);
  if (raw.length < 2) { results.innerHTML = '<div class="item">Type at least 2 characters</div>'; return; }
  if (indexRoot !== rootDir) { results.innerHTML = '<div class="item">Indexing...</div>'; return; }
  const q = parseQuery(raw);
  if (isEmptyQuery(q)) { results.innerHTML = '<div class="item">Add a search word or filter (see Help)</div>'; return; }
  // Strong matches (all words in the file name) first, then path matches.
  const strong = [], weak = [];
  for (let i = 0; i < indexLower.length && strong.length < 300; i++) {
    const r = matchPath(q, indexLower[i]);
    if (r === 0) strong.push(i);
    else if (r === 1 && weak.length < 300) weak.push(i);
  }
  const hits = strong.concat(weak).slice(0, 300);
  const frag = document.createDocumentFragment();
  for (const i of hits) {
    const rel = index[i];
    const el = document.createElement("div");
    el.className = "item";
    const low = indexLower[i];
    if (low.length === rel.length) {
      let pos = 0;
      for (const [s, e] of highlightRanges(q, low)) {
        const mark = document.createElement("mark");
        mark.textContent = rel.slice(s, e);
        el.append(rel.slice(pos, s), mark);
        pos = e;
      }
      el.append(rel.slice(pos));
    } else el.textContent = rel;
    el.title = rootDir.replace(/[\\/]$/, "") + "\\" + rel.replaceAll("/", "\\");
    attachFile(el, el.title);
    frag.appendChild(el);
  }
  results.replaceChildren(frag);
  if (!hits.length) results.innerHTML = '<div class="item">No matching files</div>';
}

// ---------------------------------------------------------------- tabs
// Each tab keeps its own EditorState; the single EditorView swaps between them.
// Tabs are grouped automatically by the file's parent folder (browser-style
// groups); a group with 2+ tabs gets a chip that collapses / expands it.
const tabbar = $("tabbar");
const tabs = [];
let active = null;
const collapsed = new Set();
const GROUP_COLORS = ["#61afef", "#98c379", "#e5c07b", "#c678dd", "#56b6c2", "#e06c75", "#d19a66"];
const groupColor = new Map();

const notePath = () => rootDir && rootDir.replace(/[\\/]$/, "") + "\\note.txt";
const samePath = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const baseName = (p) => p.split(/[\\/]/).pop();
const parentDir = (p) => p.replace(/[\\/][^\\/]*$/, "");

function groupOf(tab) {
  if (tab.kind !== "file") return null;
  const key = parentDir(tab.path).toLowerCase();
  return { key, label: baseName(parentDir(tab.path)) || parentDir(tab.path) };
}

const setStatus = () =>
  (status.textContent = active
    ? (active.dirty ? "● " : "") + active.path + (active.kind === "help" ? "  (read-only)" : "")
    : "No file open");

const view = new EditorView({
  parent: $("editor"),
  state: EditorState.create({ extensions: extensions() }),
});

function extensions() {
  return [
    basicSetup, themeComp.of(editorTheme()), lang.of([]),
    keymap.of([indentWithTab, { key: "Mod-s", run: () => (save(), true) }]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged && active && !active.dirty) { active.dirty = true; setStatus(); renderTabs(); }
    }),
  ];
}

function renderTabs() {
  tabbar.replaceChildren();
  tabbar.hidden = !tabs.length;
  // Note first, then groups in order of their first tab.
  const order = [];
  const byKey = new Map();
  for (const t of tabs) {
    const g = groupOf(t);
    const key = g ? g.key : "\0" + t.kind;
    if (!byKey.has(key)) { byKey.set(key, { ...g, key, tabs: [] }); order.push(key); }
    byKey.get(key).tabs.push(t);
  }
  // Note and help tabs (keys starting with \0) come first.
  order.sort((a, b) => (b.startsWith("\0") ? 1 : 0) - (a.startsWith("\0") ? 1 : 0));
  for (const key of order) {
    const g = byKey.get(key);
    const grouped = !key.startsWith("\0");
    let color = null;
    if (grouped) {
      if (!groupColor.has(key)) groupColor.set(key, GROUP_COLORS[groupColor.size % GROUP_COLORS.length]);
      color = groupColor.get(key);
      const isCollapsed = collapsed.has(key);
      const chip = document.createElement("div");
      chip.className = "groupchip";
      chip.style.background = color;
      chip.title = parentDir(g.tabs[0].path) + (isCollapsed ? "  (click to expand)" : "  (click to collapse)");
      chip.textContent = (isCollapsed ? "▸ " : "▾ ") + g.label + (isCollapsed ? ` (${g.tabs.length})` : "");
      chip.onclick = () => {
        // Only hides the tabs; the editor keeps showing the active file.
        if (collapsed.has(key)) collapsed.delete(key);
        else collapsed.add(key);
        renderTabs();
      };
      const x = document.createElement("span");
      x.className = "chipclose";
      x.textContent = "×";
      x.title = "Close all tabs in this group";
      x.onclick = (e) => { e.stopPropagation(); closeTabs(g.tabs); };
      chip.appendChild(x);
      tabbar.appendChild(chip);
      if (isCollapsed) continue;
    }
    for (const t of g.tabs) tabbar.appendChild(tabEl(t, color));
  }
  tabbar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function tabEl(t, color) {
  const el = document.createElement("div");
  el.className = "tab" + (t === active ? " active" : "") + (t.kind !== "file" ? " note" : "");
  el.title = t.path;
  if (color) el.style.borderTopColor = color;
  const name = document.createElement("span");
  name.textContent = (t.kind === "note" ? "✎ " : t.kind === "help" ? "? " : "") + baseName(t.path);
  const x = document.createElement("span");
  x.className = "close";
  x.textContent = t.dirty ? "●" : "×";
  x.onclick = (e) => { e.stopPropagation(); closeTab(t); };
  el.append(name, x);
  el.onclick = () => activate(t);
  el.onauxclick = (e) => e.button === 1 && closeTab(t);
  return el;
}

function activate(t) {
  if (active && !active.binary) active.state = view.state;
  active = t;
  if (t) {
    view.setState(t.state);
    view.dispatch({ effects: themeComp.reconfigure(editorTheme()) });
    const g = groupOf(t);
    if (g) collapsed.delete(g.key);
  } else {
    view.setState(EditorState.create({ extensions: extensions() }));
  }
  setMode(t?.mode ?? "raw");
  setStatus();
  renderTabs();
  highlightInSidebar(t);
}

// Highlight the active file in the sidebar, expanding its folders in the tree.
let revealToken = 0;
async function highlightInSidebar(t) {
  const token = ++revealToken;
  for (const el of document.querySelectorAll("#side .item.active")) el.classList.remove("active");
  if (!t) return;
  const root = rootDir?.replace(/[\\/]$/, "");
  if (root && t.path.toLowerCase().startsWith(root.toLowerCase() + "\\")) {
    const parts = t.path.slice(root.length + 1).split(/[\\/]/);
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir += "\\" + part;
      const el = [...tree.querySelectorAll(".item.dir")].find((e) => samePath(e.title, dir));
      if (!el) break;
      await el.expand();
      if (token !== revealToken) return; // another tab was activated meanwhile
    }
  }
  let target = null;
  for (const el of document.querySelectorAll("#side .item[title]"))
    if (samePath(el.title, t.path)) { el.classList.add("active"); if (el.offsetParent) target = el; }
  target?.scrollIntoView({ block: "nearest" });
}

async function closeTab(t) {
  if (t.dirty && !(await ask(`${baseName(t.path)} has unsaved changes. Close anyway?`, { kind: "warning" }))) return;
  const i = tabs.indexOf(t);
  tabs.splice(i, 1);
  if (t === active) {
    active = null; // don't save the closing tab's state
    const g = groupOf(t)?.key;
    const next = tabs.find((o) => groupOf(o)?.key === g) ?? tabs[Math.min(i, tabs.length - 1)] ?? null;
    activate(next);
  } else renderTabs();
}

// Closes several tabs at once (one confirmation for all unsaved ones).
async function closeTabs(list) {
  list = [...list];
  const unsaved = list.filter((t) => t.dirty).length;
  if (unsaved && !(await ask(`${unsaved} file(s) in this group have unsaved changes. Close anyway?`, { kind: "warning" }))) return;
  const wasActive = list.includes(active);
  const i = tabs.indexOf(active);
  for (const t of list) tabs.splice(tabs.indexOf(t), 1);
  if (wasActive) {
    active = null; // don't save the closing tab's state
    activate(tabs[Math.min(Math.max(i - list.length, 0), tabs.length - 1)] ?? null);
  } else renderTabs();
}

async function closeAllTabs() {
  const dirty = tabs.filter((t) => t.dirty).length;
  if (dirty && !(await ask(`${dirty} file(s) have unsaved changes. Discard them?`, { kind: "warning" }))) return false;
  tabs.length = 0; active = null; collapsed.clear(); groupColor.clear();
  activate(null);
  return true;
}

async function openFolder() {
  const dir = await open({ directory: true });
  if (!dir || !(await closeAllTabs())) return;
  tree.innerHTML = "";
  document.title = "Tiny Editor - " + dir;
  rootDir = dir;
  await invoke("allow_folder", { path: dir });
  watching = false;
  invoke("watch_folder", { root: dir })
    .then(() => (watching = rootDir === dir))
    .catch((e) => (status.textContent = "Cannot watch folder for changes: " + e));
  loadedDirs.clear();
  index = []; indexLower = []; indexRoot = null;
  buildIndex();
  startTerminal(dir);
  watchBranch(dir);
  searchBox.value = ""; showResults(false);
  await renderDir(dir, tree, 0);
  setStatus();
}

// Folders whose children are in the tree (lower-case path -> { path, container, depth }),
// so file-watcher events can refresh them.
const loadedDirs = new Map();
const dirKey = (p) => p.replace(/[\\/]+$/, "").toLowerCase(); // "D:\" and "D:" match

// Fills `container` with the entries of `path`. When called again for the same
// container, items that still exist are kept (with their expanded subfolders).
async function renderDir(path, container, depth) {
  let entries;
  try { entries = await invoke("list_dir", { path }); }
  catch (e) {
    if (loadedDirs.has(dirKey(path))) forgetDirs(path); // folder was deleted
    else status.textContent = "Error: " + e;
    return;
  }
  if (!container.isConnected && container !== tree) return; // removed meanwhile
  loadedDirs.set(dirKey(path), { path, container, depth });
  const old = new Map();
  for (const el of container.children)
    if (el.title) old.set(el.title.toLowerCase(), el);
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    const prev = old.get(e.path.toLowerCase());
    if (prev && !!prev.kids === e.is_dir && prev.title === e.path) {
      old.delete(e.path.toLowerCase());
      frag.appendChild(prev);
      if (prev.kids) frag.appendChild(prev.kids);
      continue;
    }
    const el = document.createElement("div");
    el.className = "item";
    el.style.paddingLeft = 6 + depth * 14 + "px";
    el.title = e.path;
    frag.appendChild(el);
    if (e.is_dir) {
      const kids = document.createElement("div");
      kids.hidden = true;
      el.kids = kids;
      el.classList.add("dir");
      el.textContent = "▸ " + e.name;
      let loading = null;
      const load = () => (loading ??= renderDir(e.path, kids, depth + 1));
      const show = (open) => { kids.hidden = !open; el.textContent = (open ? "▾ " : "▸ ") + e.name; };
      el.expand = async () => { await load(); show(true); };
      el.onclick = async () => { await load(); show(kids.hidden); };
      frag.appendChild(kids);
    } else {
      el.textContent = "  " + e.name;
      if (active && samePath(e.path, active.path)) el.classList.add("active");
      attachFile(el, e.path);
    }
  }
  for (const el of old.values()) if (el.kids) forgetDirs(el.title);
  container.replaceChildren(frag);
}

// Drops `path` and its subfolders from loadedDirs.
function forgetDirs(path) {
  const key = dirKey(path);
  for (const k of loadedDirs.keys())
    if (k === key || k.startsWith(key + "\\")) loadedDirs.delete(k);
}

// ---------------------------------------------------------------- external changes
// The backend watches the opened folder and sends batches of changed paths.
// The tree, the search index and unmodified open tabs follow the disk.
// `structure`: paths created, removed or renamed. `content`: paths whose contents
// were written. `overflow`: changes were missed, so refresh everything shown.
listen("fs-change", ({ payload: { root, structure, content, overflow } }) => {
  if (!rootDir || dirKey(root) !== dirKey(rootDir)) return;
  if (structure.length || overflow) {
    // Re-list the folders that contain added / removed / renamed paths (only
    // those shown in the tree). Plain content writes leave listings alone.
    const dirs = new Set();
    if (overflow) for (const k of loadedDirs.keys()) dirs.add(k);
    for (const p of structure) dirs.add(dirKey(parentDir(p)));
    for (const k of dirs) {
      const d = loadedDirs.get(k);
      if (d) renderDir(d.path, d.container, d.depth);
    }
    markIndexStale();
  }
  const changed = new Set([...structure, ...content].map((p) => p.toLowerCase()));
  for (const t of tabs)
    if (t.kind !== "help" && (overflow || changed.has(t.path.toLowerCase()))) reloadTab(t);
});

let previewVersion = 0; // cache-buster for previews that load straight from disk

// Brings a tab up to date with the file on disk. Requests for a tab that is
// already reloading are merged into one more pass after the current one.
async function reloadTab(t) {
  if (t.reloading) { t.reloadAgain = true; return; }
  t.reloading = true;
  try {
    do {
      t.reloadAgain = false;
      await reloadOnce(t);
    } while (t.reloadAgain && tabs.includes(t));
  } finally {
    t.reloading = false;
  }
}

// The smallest single change that turns `a` into `b` (common prefix and suffix
// kept), so undo history stores only what changed, e.g. the appended lines of a log.
function minimalChange(a, b) {
  const n = Math.min(a.length, b.length);
  let start = 0;
  while (start < n && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let end = 0;
  while (end < n - start && a.charCodeAt(a.length - 1 - end) === b.charCodeAt(b.length - 1 - end)) end++;
  return { from: start, to: a.length - end, insert: b.slice(start, b.length - end) };
}

// Tabs with unsaved edits are left alone.
async function reloadOnce(t) {
  if (t.binary) {
    if (t === active && t.mode === "preview") { previewVersion++; setMode("preview"); }
    return;
  }
  if (t.dirty) {
    if (t === active) status.textContent = `${baseName(t.path)} changed on disk. Your unsaved edits are kept.`;
    return;
  }
  let text;
  try {
    text = t.kind === "note"
      ? await invoke("read_note", { root: rootDir })
      : await invoke("read_text", { path: t.path });
  } catch { return; } // deleted or unreadable: keep what the tab shows
  if (!tabs.includes(t) || t.dirty) return;
  const state = t === active ? view.state : t.state;
  const current = state.doc.toString();
  text = text.replace(/\r\n?/g, "\n"); // the editor stores line breaks as \n
  if (current === text) return;
  const tr = state.update({ changes: minimalChange(current, text) });
  if (t === active) {
    view.dispatch(tr);
    t.dirty = false; // the update listener marked it dirty
    setStatus(); renderTabs();
    if (t.mode === "preview") setMode("preview");
  } else t.state = tr.state;
}

const isMd = (p) => /\.(md|markdown)$/i.test(p);
const isSvg = (p) => /\.svg$/i.test(p);
const isBitmap = (p) => /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(p);
const isModel = (p) => /\.(gltf|glb)$/i.test(p);
const isPdf = (p) => /\.pdf$/i.test(p);
const isBinary = (p) => isBitmap(p) || isPdf(p) || /\.glb$/i.test(p); // no text view
const hasPreview = (p) => isMd(p) || isSvg(p) || isBitmap(p) || isModel(p) || isPdf(p);
let disposePreview = null, modelToken = 0;

// Opens `path` in its tab (creating one if needed).
// mode: "preview" | "raw" | undefined (= preview when the file type has one)
async function openFile(path, mode) {
  if (samePath(path, notePath())) return openNote();
  if (isBinary(path)) mode = "preview";
  const existing = tabs.find((t) => samePath(t.path, path));
  if (existing) {
    if (mode) existing.mode = mode;
    return activate(existing);
  }
  let text = "";
  if (!isBinary(path)) {
    try { text = await invoke("read_text", { path }); }
    catch (e) { status.textContent = "Cannot open: " + e; return; }
  }
  const again = tabs.find((t) => samePath(t.path, path)); // double-click race
  if (again) return activate(again);
  const t = {
    kind: "file", path, dirty: false, binary: isBinary(path),
    mode: mode ?? (hasPreview(path) ? "preview" : "raw"),
    state: EditorState.create({ doc: text, extensions: extensions() }),
  };
  // Insert next to the last tab of the same folder so groups stay together.
  const g = groupOf(t).key;
  let at = -1;
  tabs.forEach((o, i) => { if (groupOf(o)?.key === g) at = i; });
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, t);
  activate(t);
  loadLanguage(t);
}

async function loadLanguage(t) {
  const desc = !t.binary && LanguageDescription.matchFilename(languages, baseName(t.path));
  if (!desc) return;
  const support = await desc.load();
  if (!tabs.includes(t)) return;
  const effects = lang.reconfigure(support);
  if (t === active) view.dispatch({ effects });
  else t.state = t.state.update({ effects }).state;
}

// The single notebook: note.txt in the opened folder (created on first save).
async function openNote() {
  if (!rootDir) { status.textContent = "Open a folder first. The note is saved as note.txt in that folder."; return; }
  const existing = tabs.find((t) => t.kind === "note");
  if (existing) return activate(existing);
  let text;
  try { text = await invoke("read_note", { root: rootDir }); }
  catch (e) { status.textContent = "Cannot open note: " + e; return; }
  if (tabs.some((t) => t.kind === "note")) return activate(tabs.find((t) => t.kind === "note"));
  // A regular tab for note.txt may exist from before; replace it.
  const old = tabs.findIndex((t) => samePath(t.path, notePath()));
  if (old >= 0) tabs.splice(old, 1);
  const t = {
    kind: "note", path: notePath(), dirty: false, binary: false, mode: "raw",
    state: EditorState.create({ doc: text, extensions: extensions() }),
  };
  tabs.unshift(t);
  activate(t);
}

// Preview renders the editor's current text, so unsaved edits show up too.
function setMode(mode) {
  const p = active?.path;
  const preview = mode === "preview" && p && hasPreview(p);
  disposePreview?.(); disposePreview = null; modelToken++;
  previewEl.replaceChildren();
  previewEl.classList.toggle("image", !!preview && (isSvg(p) || isBitmap(p)));
  previewEl.classList.toggle("model", !!preview && isModel(p));
  previewEl.classList.toggle("pdf", !!preview && isPdf(p));
  // Previews that load from disk get a version query so a reload after an
  // external change is not served from cache (the asset protocol ignores it).
  const diskUrl = () => convertFileSrc(p) + "?v=" + previewVersion;
  if (preview && isModel(p)) {
    const token = modelToken;
    status.textContent = "Loading model… " + p;
    import("./gltf.js").then(({ showModel }) => {
      if (token !== modelToken) return; // user moved on
      disposePreview = showModel(previewEl, p, (err) => (status.textContent = "Cannot load model: " + err));
      setStatus();
    });
  } else if (preview && isMd(p)) {
    renderMarkdown(previewEl, view.state.doc.toString(), p);
  } else if (preview && isPdf(p)) {
    // WebView2's built-in PDF viewer (zoom, search, print); nothing extra is bundled.
    const frame = document.createElement("iframe");
    frame.src = diskUrl();
    frame.title = baseName(p);
    previewEl.appendChild(frame);
  } else if (preview) {
    // <img> never runs scripts inside an SVG. Bitmaps load straight from disk;
    // SVG uses the editor text so unsaved edits are visible.
    const src = isSvg(p)
      ? URL.createObjectURL(new Blob([view.state.doc.toString()], { type: "image/svg+xml" }))
      : diskUrl();
    disposePreview = showImage(previewEl, src, () => (status.textContent = "Cannot display image: " + p));
  }
  previewEl.hidden = !preview;
  $("editor").hidden = !!preview;
  if (!preview && active) view.focus();
}

// Right-click menu: every file gets "Reveal in Folder"; md/svg/gltf also get Preview / Raw.
const menu = $("ctxmenu");
function showMenu(e, path) {
  e.preventDefault();
  e.stopPropagation();
  const items = [];
  if (isMd(path) || isSvg(path) || /\.gltf$/i.test(path)) {
    items.push(["Preview", () => openFile(path, "preview")]);
    items.push(["Raw", () => openFile(path, "raw")]);
  }
  items.push(["Reveal in Folder", () =>
    invoke("reveal_in_folder", { path }).catch((err) => (status.textContent = "Reveal failed: " + err))]);
  menu.replaceChildren();
  for (const [label, run] of items) {
    const item = document.createElement("div");
    item.className = "item";
    item.textContent = label;
    item.onclick = () => { hideMenu(); run(); };
    menu.appendChild(item);
  }
  menu.hidden = false;
  menu.style.left = Math.min(e.clientX, innerWidth - menu.offsetWidth - 4) + "px";
  menu.style.top = Math.min(e.clientY, innerHeight - menu.offsetHeight - 4) + "px";
}
const hideMenu = () => (menu.hidden = true);
window.addEventListener("click", hideMenu);
window.addEventListener("blur", hideMenu);
window.addEventListener("keydown", (e) => e.key === "Escape" && hideMenu());
window.addEventListener("contextmenu", (e) => { if (!e.defaultPrevented) e.preventDefault(); hideMenu(); });

function attachFile(el, path) {
  el.onclick = () => openFile(path);
  el.addEventListener("contextmenu", (e) => showMenu(e, path));
}

async function save() {
  const t = active;
  if (!t || t.binary || t.kind === "help") return;
  const content = view.state.doc.toString();
  try {
    if (t.kind === "note") await invoke("save_note", { root: rootDir, content });
    else await invoke("write_text", { path: t.path, content });
    // Only clear dirty if nothing was typed while saving.
    if (t === active && view.state.doc.toString() === content) t.dirty = false;
    setStatus(); renderTabs();
  } catch (e) { status.textContent = "Save failed: " + e; }
}

$("note").onclick = openNote;
$("help").onclick = openHelp;

// Built-in, read-only help document (src/helper.txt, bundled into the app).
function openHelp() {
  const existing = tabs.find((t) => t.kind === "help");
  if (existing) return activate(existing);
  const t = {
    kind: "help", path: "helper.txt", dirty: false, binary: false, mode: "raw",
    state: EditorState.create({
      doc: helpText,
      extensions: [extensions(), EditorState.readOnly.of(true), EditorView.editable.of(false)],
    }),
  };
  tabs.unshift(t);
  activate(t);
}
$("open").onclick = openFolder;
$("theme").onclick = () => {
  light = !light;
  localStorage.setItem("theme", light ? "light" : "dark");
  applyTheme();
  view.dispatch({ effects: themeComp.reconfigure(editorTheme()) });
};
applyTheme();

// Drag the vertical splitter to resize the sidebar; width is remembered.
{
  const side = $("side"), vsplit = $("vsplit");
  const saved = +localStorage.getItem("sideWidth");
  if (saved) side.style.width = saved + "px";
  vsplit.addEventListener("pointerdown", (e) => {
    vsplit.setPointerCapture(e.pointerId);
    const startX = e.clientX, startW = side.offsetWidth;
    document.body.style.userSelect = "none";
    const move = (ev) => {
      const w = Math.max(120, Math.min(window.innerWidth - 200, startW + ev.clientX - startX));
      side.style.width = w + "px";
    };
    const up = () => {
      vsplit.removeEventListener("pointermove", move);
      vsplit.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      localStorage.setItem("sideWidth", side.offsetWidth);
    };
    vsplit.addEventListener("pointermove", move);
    vsplit.addEventListener("pointerup", up);
  });
}
window.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") { e.preventDefault(); searchBox.focus(); searchBox.select(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") { e.preventDefault(); openFolder(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); save(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w") { e.preventDefault(); if (active) closeTab(active); }
});
