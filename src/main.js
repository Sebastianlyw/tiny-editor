import { EditorView, basicSetup } from "codemirror";
import { EditorState, Compartment, Prec } from "@codemirror/state";
import { keymap, highlightWhitespace, highlightTrailingWhitespace } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { LanguageDescription, indentUnit } from "@codemirror/language";
import { gotoLine, highlightSelectionMatches } from "@codemirror/search";
import { autocompletion, completeAnyWord } from "@codemirror/autocomplete";
import { languages } from "@codemirror/language-data";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke, convertFileSrc, Channel } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { showImage } from "./imageview.js";
import { open, ask, message } from "@tauri-apps/plugin-dialog";
import { startTerminal, setTerminalTheme, setTerminalLinks } from "./terminal.js";
import { watchBranch } from "./gitbranch.js";
import { solarizedLight } from "./solarized.js";
import { tomorrowNightBlue } from "./tomorrowblue.js";
import { quietLight } from "./quietlight.js";
import { renderMarkdown } from "./markdown.js";
import { setIcon } from "./fileicons.js";
import { openGitGraph, closeGitGraph, isGitGraphOpen } from "./gitgraph.js";
import { blame, refreshBlame, isBlameEnabled, setBlameEnabled, onBlameStale } from "./blame.js";
import { parseQuery, isEmptyQuery, matchPath, highlightRanges, hasPathFilter, fileQuery, pathOnlyQuery, contentRanges } from "./search.js";
import { newBrowserTab, showBrowser, closeBrowser, onBrowserChange } from "./browser.js";
import { quickPick, isQuickPickOpen } from "./quickpick.js";
import { register, runCommand, openCommandPalette, menuItems, setPaletteProvider } from "./commands.js";
import { outline } from "./outline.js";
import { bookmarkExtension, bookmarkLines, loadBookmarks, clearBookmarksSpec, toggleBookmark, gotoBookmark, bookmarksChanged, stored as storedBookmarks, saveBookmarks } from "./bookmarks.js";
import { conflictExtension, conflictCount, gotoConflict } from "./conflicts.js";
import { diffView } from "./diffview.js";
import helpText from "./helper.txt?raw";

// The app fills the window and never scrolls as a whole, but the wheel or a
// focus change (e.g. the terminal's hidden textarea) can still scroll the
// document and leave a blank strip at the bottom. Undo any such scroll.
addEventListener("scroll", () => { if (scrollX || scrollY) scrollTo(0, 0); });
const previewEl = document.getElementById("preview");

// Color themes, in the order the theme button cycles through them. The
// button shows the icon of the current theme.
const THEMES = {
  dark: { label: "Dark", editor: oneDark,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></svg>' },
  light: { label: "Light", editor: solarizedLight,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="#e0a800" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="4" fill="#e0a80055"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>' },
  quiet: { label: "Quiet Light", editor: quietLight,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="#9769dc" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v2M4.9 4.9l1.4 1.4M20 12h2M19.1 4.9l-1.4 1.4M15.9 12.7a4 4 0 0 0-5.9-4.1"/><path d="M13 22H7a5 5 0 1 1 4.9-6H13a3 3 0 0 1 0 6z" fill="#9769dc33"/></svg>' },
  blue: { label: "Tomorrow Night Blue", editor: tomorrowNightBlue,
    icon: '<svg viewBox="0 0 24 24" fill="none" stroke="#6fa8ff" stroke-width="1.8" stroke-linejoin="round"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" fill="#6fa8ff55"/><path d="M17 3v4M15 5h4" stroke-linecap="round"/></svg>' },
};
const THEME_ORDER = Object.keys(THEMES);
let themeName = THEMES[localStorage.getItem("theme")] ? localStorage.getItem("theme") : "dark";
const themeComp = new Compartment();
const editorTheme = () => THEMES[themeName].editor;
const nextTheme = () => THEME_ORDER[(THEME_ORDER.indexOf(themeName) + 1) % THEME_ORDER.length];
function applyTheme() {
  for (const n of THEME_ORDER) document.documentElement.classList.toggle(n, n === themeName && n !== "dark");
  $("theme").innerHTML = THEMES[themeName].icon;
  $("theme").title = `Theme: ${THEMES[themeName].label} (click for ${THEMES[nextTheme()].label})`;
  setTerminalTheme(themeName);
}

const $ = (id) => document.getElementById(id);
const tree = $("tree"), status = $("status");
const sbPos = $("sbpos"), sbIndent = $("sbindent"), sbEol = $("sbeol"), sbConf = $("sbconflicts");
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


// Content mode: words search inside files (in Rust); filters still apply to paths.
// contentRunning: a search_content call may still be streaming hits.
let contentMode = false, contentId = 0, contentRunning = false;
const modeBtn = $("contentmode");
// Content search switches (Aa, ab, .*), remembered. Alt+C / Alt+W / Alt+R in the box.
const searchOpts = { caseSensitive: false, wholeWord: false, regex: false };
try { Object.assign(searchOpts, JSON.parse(localStorage.getItem("searchOpts")) || {}); } catch {}
const OPT_BTNS = { caseSensitive: $("optcase"), wholeWord: $("optword"), regex: $("optregex") };
function setSearchOpt(name, on) {
  searchOpts[name] = on;
  OPT_BTNS[name].classList.toggle("on", on);
  localStorage.setItem("searchOpts", JSON.stringify(searchOpts));
}
for (const [name, b] of Object.entries(OPT_BTNS)) {
  b.classList.toggle("on", searchOpts[name]);
  b.onmousedown = (e) => e.preventDefault(); // keep focus in the search box
  b.onclick = () => { setSearchOpt(name, !searchOpts[name]); runSearch(); };
}
function setContentMode(on) {
  clearTimeout(searchTimer);
  contentMode = on;
  modeBtn.classList.toggle("on", on);
  $("searchopts").hidden = !on;
  searchBox.placeholder = on ? "Search in files... (Ctrl+Shift+F)" : "Search files... (Ctrl+P)";
  runSearch();
}
modeBtn.onclick = () => { setContentMode(!contentMode); searchBox.focus(); };

searchBox.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, contentMode ? 250 : 60);
});
searchBox.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { searchBox.value = ""; runSearch(); view.focus(); }
  if (e.key === "Enter") { e.preventDefault(); results.querySelector(".item[title]")?.click(); }
  const opt = e.altKey && !e.ctrlKey && { c: "caseSensitive", w: "wholeWord", r: "regex" }[e.key.toLowerCase()];
  if (opt && contentMode) { e.preventDefault(); setSearchOpt(opt, !searchOpts[opt]); runSearch(); }
});

function runSearch() {
  let raw = searchBox.value.trim();
  // Every new search, in either mode, invalidates a running content search,
  // so its late hits cannot overwrite filename results.
  contentId++;
  if (contentRunning && (!contentMode || !raw || !rootDir)) { contentRunning = false; invoke("cancel_search"); }
  if (!raw || !rootDir) { showResults(false); return; }
  if (contentMode) return runContentSearch(raw);
  // "main.js:120" or "main.js:120:5": open at that line (and column).
  let goLine = 0, goCol = 0;
  const at = /:(\d+)(?::(\d+))?$/.exec(raw);
  if (at) { goLine = +at[1]; goCol = +(at[2] ?? 0); raw = raw.slice(0, at.index); }
  showResults(true);
  if (raw.length < 2) { results.innerHTML = '<div class="item">Type at least 2 characters</div>'; return; }
  if (indexRoot !== rootDir) { results.innerHTML = '<div class="item">Indexing...</div>'; return; }
  const q = fileQuery(parseQuery(raw));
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
    if (goLine) { const p = el.title; el.onclick = () => openAtLine(p, goLine, goCol); }
    frag.appendChild(el);
  }
  results.replaceChildren(frag);
  if (!hits.length) results.innerHTML = '<div class="item">No matching files</div>';
}

function runContentSearch(raw) {
  const id = contentId, root = rootDir;
  showResults(true);
  // Words, "phrases" and -word match lines; the other filters match paths.
  const opts = { ...searchOpts };
  const q = parseQuery(raw, { keepCase: opts.caseSensitive, regex: opts.regex });
  const { terms, exclude } = q;
  if (!terms.some((t) => t.length >= 2)) {
    invoke("cancel_search");
    results.innerHTML = '<div class="item">Type a word of at least 2 characters to search in files</div>';
    return;
  }
  // Path filters (ext:, in:, name:, ^prefix, path:, -path:) narrow the files using the index.
  let files = null;
  if (hasPathFilter(q)) {
    if (indexRoot !== root) { results.innerHTML = '<div class="item">Indexing...</div>'; if (!indexing) buildIndex(); return; }
    const pq = pathOnlyQuery(q);
    files = index.filter((_, i) => matchPath(pq, indexLower[i]) >= 0);
  }
  const base = root.replace(/[\\/]$/, "") + "\\";
  const frag = document.createDocumentFragment();
  let shown = 0, flush = 0;
  const onHits = new Channel();
  onHits.onmessage = ({ path, hits }) => {
    if (id !== contentId) return;
    const full = base + path.replaceAll("/", "\\");
    const head = document.createElement("div");
    head.className = "item hitfile"; head.textContent = path; head.title = full;
    attachFile(head, full);
    frag.appendChild(head);
    for (const h of hits) {
      const el = document.createElement("div");
      el.className = "item hitline"; el.title = full + ":" + h.line;
      const ln = document.createElement("span"); ln.className = "ln"; ln.textContent = h.line;
      el.append(ln);
      let pos = 0;
      for (const [s, e] of contentRanges(terms, h.text, opts)) {
        const mark = document.createElement("mark");
        mark.textContent = h.text.slice(s, e);
        el.append(h.text.slice(pos, s), mark);
        pos = e;
      }
      el.append(h.text.slice(pos));
      el.onclick = () => openAtLine(full, h.line);
      el.addEventListener("contextmenu", (e) => showMenu(e, full));
      frag.appendChild(el);
    }
    // Batch DOM work: one append per animation frame however fast hits arrive.
    if (!flush) flush = requestAnimationFrame(() => {
      flush = 0;
      if (id !== contentId) return;
      if (!shown) results.replaceChildren();
      shown++;
      results.appendChild(frag);
    });
  };
  results.innerHTML = '<div class="item">Searching...</div>';
  contentRunning = true;
  invoke("search_content", { id, root, terms, exclude, files, onHits, caseSensitive: opts.caseSensitive, wholeWord: opts.wholeWord, regex: opts.regex })
    .finally(() => { if (id === contentId) contentRunning = false; })
    .then((s) => requestAnimationFrame(() => {
      if (id !== contentId || s.cancelled) return;
      if (frag.childNodes.length) { if (!shown) results.replaceChildren(); results.appendChild(frag); shown++; }
      const note = document.createElement("div");
      note.className = "item";
      note.textContent = s.hits
        ? `${s.hits} matches in ${s.files} files` + (s.truncated ? " (stopped at 2000)" : "")
        : "No matches";
      if (!s.hits) results.replaceChildren();
      results.appendChild(note);
    }))
    .catch((e) => {
      if (id !== contentId) return;
      const el = document.createElement("div");
      el.className = "item"; el.textContent = "Search failed: " + e;
      results.replaceChildren(el);
    });
}

// Opens a file as text and puts the cursor on `line` (1-based) and `col` (1-based, optional).
async function openAtLine(path, line, col = 0) {
  recordNav();
  await openFile(path, isBinary(path) ? undefined : "raw");
  const [t, v] = ractive && samePath(ractive.path, path) ? [ractive, rview] : [active, view];
  if (!t || !samePath(t.path, path) || t.binary) return;
  const doc = v.state.doc;
  const l = doc.line(Math.min(Math.max(line, 1), doc.lines));
  const pos = Math.min(l.from + Math.max(col - 1, 0), l.to);
  v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  v.focus();
}

// ---------------------------------------------------------------- go to definition
// F12 or Ctrl+click on a name searches the opened folder for lines that look
// like its definition (text patterns, see definition.rs). One hit opens it;
// several open a list: the current file first, then files of the same type.
let defSeq = 0;
async function goToDefinition(v, pos, x, y) {
  const t = v === rview ? ractive : active;
  if (!t || t.kind !== "file" || t.binary) return;
  const word = v.state.wordAt(pos);
  if (!word) return;
  const name = v.state.sliceDoc(word.from, word.to);
  if (!/^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name)) return;
  const line = v.state.doc.lineAt(pos).number;
  const root = (rootDir && t.path.toLowerCase().startsWith(rootDir.replace(/[\\/]+$/, "").toLowerCase() + "\\")) ? rootDir : parentDir(t.path);
  const seq = ++defSeq;
  status.textContent = `Finding definition of ${name}...`;
  let defs;
  try { defs = await invoke("find_definitions", { root, name }); }
  catch (e) { if (seq === defSeq) status.textContent = "Go to definition: " + e; return; }
  if (seq !== defSeq) return;
  defs = defs.filter((d) => !(samePath(d.path, t.path) && d.line === line)); // not the line clicked on
  if (!defs.length) { status.textContent = `No definition found for ${name}`; return; }
  const ext = (p) => (/\.([^.\\/]+)$/.exec(p)?.[1] ?? "").toLowerCase();
  const rank = (d) => (samePath(d.path, t.path) ? 0 : ext(d.path) === ext(t.path) ? 1 : 2);
  defs.sort((a, b) => rank(a) - rank(b));
  status.textContent = `${defs.length} definition${defs.length > 1 ? "s" : ""} of ${name}`;
  if (defs.length === 1) return openAtLine(defs[0].path, defs[0].line);
  const base = root.replace(/[\\/]+$/, "");
  const rel = (p) => (p.toLowerCase().startsWith(base.toLowerCase() + "\\") ? p.slice(base.length + 1) : p);
  if (x == null) { const c = v.coordsAtPos(pos); x = c?.left ?? innerWidth / 3; y = c?.bottom ?? innerHeight / 3; }
  popupMenu(x, y, defs.slice(0, 50).map((d) => {
    const label = document.createDocumentFragment();
    const where = document.createElement("b");
    where.textContent = `${rel(d.path)}:${d.line}`;
    label.append(where, d.text);
    return [label, () => openAtLine(d.path, d.line), false, `${d.path}:${d.line}\n${d.text}`];
  }), "defs");
}

// Ctrl+click goes to the definition (as in VS Code); Alt+click adds a cursor.
// The search starts on click, after the window's click handler closed any menu.
let defClick = false;
function definitionExtensions() {
  return [
    EditorView.clickAddsSelectionRange.of((e) => e.altKey),
    keymap.of([{ key: "F12", run: (v) => (goToDefinition(v, v.state.selection.main.head), true) }]),
    EditorView.domEventHandlers({
      mousedown(e) {
        defClick = e.button === 0 && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
        return defClick; // true: no selection change
      },
      click(e, v) {
        if (!defClick) return false;
        defClick = false;
        const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
        if (pos != null) goToDefinition(v, pos, e.clientX, e.clientY);
        return true;
      },
    }),
  ];
}

// ---------------------------------------------------------------- terminal links
// Which terminal text names a file: an absolute path to a file in the opened
// folder's index (or any absolute path with an extension), a path relative to
// the opened folder, or the end of an indexed path ("apps/x/package.json"
// printed from a parent folder). Lookups go through a basename map so hover
// stays cheap on big folders.
let byName = null, byNameFor = null;
function nameMap() {
  if (byNameFor === index) return byName;
  byName = new Map();
  for (const rel of index) {
    const k = rel.slice(rel.lastIndexOf("/") + 1).toLowerCase();
    const list = byName.get(k);
    if (list) list.push(rel); else byName.set(k, [rel]);
  }
  byNameFor = index;
  return byName;
}

function resolveTermPath(text) {
  if (!indexRoot) return [];
  const root = indexRoot.replace(/[\\/]+$/, "");
  const abs = (rel) => root + "\\" + rel.replace(/\//g, "\\");
  let p = text.replace(/\\/g, "/");
  if (/^[a-z]:\//i.test(p)) {
    const base = root.replace(/\\/g, "/").toLowerCase() + "/";
    if (!p.toLowerCase().startsWith(base)) return /\.[a-z0-9]+$/i.test(p) ? [p.replace(/\//g, "\\")] : [];
    p = p.slice(base.length);
  }
  p = p.replace(/^(\.\.?\/)+/, "").replace(/^\/+/, "");
  const key = p.toLowerCase();
  const list = nameMap().get(key.slice(key.lastIndexOf("/") + 1));
  if (!list) return [];
  const exact = list.find((rel) => rel.toLowerCase() === key);
  if (exact) return [abs(exact)];
  return list.filter((rel) => rel.toLowerCase().endsWith("/" + key)).slice(0, 50).map(abs);
}

setTerminalLinks({
  resolve: resolveTermPath,
  open(paths, line, e) {
    const go = (p) => (line ? openAtLine(p, line) : openFile(p));
    if (paths.length === 1) return go(paths[0]);
    const root = (indexRoot ?? "").replace(/[\\/]+$/, "");
    // After the click: the window's click handler would close a menu opened now.
    setTimeout(() => popupMenu(e.clientX, e.clientY, paths.map((p) => [
      p.toLowerCase().startsWith(root.toLowerCase() + "\\") ? p.slice(root.length + 1) : p, () => go(p), false, p,
    ]), "defs"));
  },
});

// ---------------------------------------------------------------- tabs
// Each tab keeps its own EditorState; the single EditorView swaps between them.
// Tabs are grouped automatically by the file's parent folder (browser-style
// groups); a group with 2+ tabs gets a chip that collapses / expands it.
const tabbar = $("tabbar");
const tabs = [];
let active = null;
// Right split pane (see "right split" below). focusRight: Ctrl+S, Ctrl+W, the
// text size keys and the status bar apply to the right pane.
const rtabs = [];
let ractive = null, rview = null, focusRight = false;
const collapsed = new Set();
const GROUP_COLORS = ["#61afef", "#98c379", "#e5c07b", "#c678dd", "#56b6c2", "#e06c75", "#d19a66"];
const groupColor = new Map();

// The note lives in the app's local data folder (see read_note); known once opened.
let noteFile = null;
const notePath = () => noteFile;
const samePath = (a, b) => a?.toLowerCase() === b?.toLowerCase();
const baseName = (p) => p.split(/[\\/]/).pop();
const parentDir = (p) => p.replace(/[\\/][^\\/]*$/, "");

function groupOf(tab) {
  if (tab.kind !== "file") return null;
  const key = parentDir(tab.path).toLowerCase();
  return { key, label: baseName(parentDir(tab.path)) || parentDir(tab.path) };
}

function setStatus() {
  const t = focusRight ? ractive : active;
  status.textContent = t
    ? (t.dirty ? "● " : "") + (t.kind === "diff" ? "Compare: " + t.left + "  ↔  " + t.right : t.path) + (t.kind === "help" ? "  (read-only)" : "")
    : "No file open";
  updateStatusInfo();
}

// ---------------------------------------------------------------- editor settings
// Switches shared by all tabs and both panes, remembered in localStorage.
const SETTINGS_KEY = "editorSettings";
const settings = { wrap: false, whitespace: false, autoSave: false, trimTrailing: false, finalNewline: false };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}); } catch {}
const wrapComp = new Compartment(), wsComp = new Compartment();
const indentComp = new Compartment(), typingComp = new Compartment();
const wrapExt = () => (settings.wrap ? EditorView.lineWrapping : []);
const wsExt = () => (settings.whitespace ? [highlightWhitespace(), highlightTrailingWhitespace()] : []);
function setSetting(name, on) {
  settings[name] = on;
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  for (const v of [view, rview]) if (v) syncView(v);
}
// Brings a view's shared settings (theme, wrap, whitespace) up to date after
// a tab's state was swapped in.
function syncView(v) {
  v.dispatch({ effects: [themeComp.reconfigure(editorTheme()), wrapComp.reconfigure(wrapExt()), wsComp.reconfigure(wsExt())] });
}

// Indentation per tab: { tab: bool, size }. Detected from the first 2000
// lines: Tab when more lines start with a Tab than with spaces, otherwise the
// most common indent step (2, 4 or 8) between neighbouring lines.
const DEFAULT_INDENT = { tab: false, size: 2 };
function detectIndent(text) {
  let tabLines = 0, spaceLines = 0, prev = 0;
  const steps = { 2: 0, 4: 0, 8: 0 };
  let i = 0;
  for (const line of text.split("\n", 2000)) {
    i++;
    if (!line.trim()) continue;
    if (line[0] === "\t") { tabLines++; continue; }
    const n = /^ */.exec(line)[0].length;
    if (n) spaceLines++;
    const d = Math.abs(n - prev);
    if (d in steps) steps[d]++;
    prev = n;
  }
  if (tabLines > spaceLines) return { tab: true, size: 4 };
  const best = [2, 4, 8].reduce((a, b) => (steps[b] > steps[a] ? b : a), 2);
  return steps[best] ? { tab: false, size: best } : { ...DEFAULT_INDENT };
}
const indentExt = (ind) => [indentUnit.of(ind.tab ? "\t" : " ".repeat(ind.size)), EditorState.tabSize.of(ind.size)];

// Line endings: CRLF when the file has more \r\n than lone \n. The editor
// always works with \n; save() writes the recorded ending back.
function detectEol(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/\n/g) || []).length - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

// Markdown and plain text: no completion popup while typing (Ctrl+Space still works).
const quietTyping = (p) => isMd(p) || /\.(txt|log)$/i.test(p) || !/\.[^.\\/]+$/.test(p);
const typingExt = (p) => (p && quietTyping(p) ? autocompletion({ activateOnTyping: false }) : []);

/** A new editor state for tab `t` (path, text, indent are taken from it). */
function tabState(t, text, extra = []) {
  const ind = t.indent ?? DEFAULT_INDENT;
  return EditorState.create({ doc: text, extensions: [extensions(), indentComp.of(indentExt(ind)), typingComp.of(typingExt(t.path)), extra] });
}

const view = new EditorView({
  parent: $("editor"),
  state: EditorState.create({ extensions: extensions() }),
});

const tabOfView = (v) => (v === rview ? ractive : v === view ? active : null);
const viewOf = (t) => (t && t === active ? view : t && t === ractive ? rview : null);
const stateOf = (t) => viewOf(t)?.state ?? t.state;

function extensions() {
  return [
    Prec.high(keymap.of([
      { key: "Mod-g", run: (v) => (recordNav(), gotoLine(v)) },
      { key: "Alt-ArrowLeft", run: () => (navBack(), true) },
      { key: "Alt-ArrowRight", run: () => (navForward(), true) },
      { key: "Ctrl-F2", run: toggleBookmark },
      { key: "F2", run: (v) => (gotoBookmark(v, 1), true) },
      { key: "Shift-F2", run: (v) => (gotoBookmark(v, -1), true) },
      { key: "Shift-F12", run: (v) => (findReferences(v), true) },
    ])),
    basicSetup, themeComp.of(editorTheme()), wrapComp.of(wrapExt()), wsComp.of(wsExt()), lang.of([]),
    highlightSelectionMatches({ highlightWordAroundCursor: true }),
    EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
    bookmarkExtension(), conflictExtension(),
    blame(), definitionExtensions(),
    keymap.of([indentWithTab, { key: "Mod-s", run: () => (save(), true) }]),
    EditorView.updateListener.of((u) => {
      const t = tabOfView(u.view);
      if (!t) return;
      if (u.docChanged && !t.dirty) { t.dirty = true; setStatus(); renderTabs(); renderRightTabs(); }
      if (u.docChanged || u.selectionSet || conflictCount(u.startState) !== conflictCount(u.state)) {
        if (t === (focusRight ? ractive : active)) updateStatusInfo();
      }
      if (u.docChanged && t.mode === "side") schedulePreview(t);
      if (t.kind === "file" && (bookmarksChanged(u))) saveBookmarks(t.path, u.state);
      if (u.selectionSet || u.docChanged) saveSessionSoon();
      if (u.focusChanged && !u.view.hasFocus) autoSave(t);
    }),
  ];
}

// Tab groups in display order: note and help (keys starting with \0) first,
// then folder groups in order of their first tab.
function tabGroups() {
  const order = [];
  const byKey = new Map();
  for (const t of tabs) {
    const g = groupOf(t);
    const key = g ? g.key : "\0" + t.kind;
    if (!byKey.has(key)) { byKey.set(key, { ...g, key, tabs: [] }); order.push(key); }
    byKey.get(key).tabs.push(t);
  }
  order.sort((a, b) => (b.startsWith("\0") ? 1 : 0) - (a.startsWith("\0") ? 1 : 0));
  return order.map((k) => byKey.get(k));
}
/** Left tabs in the order the tab bar shows them. */
const displayOrder = () => tabGroups().flatMap((g) => g.tabs);

function renderTabs() {
  tabbar.replaceChildren();
  tabbar.hidden = !tabs.length;
  for (const g of tabGroups()) {
    const key = g.key;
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

function tabEl(t, color, right = false) {
  const close = right ? closeRightTab : closeTab;
  const el = document.createElement("div");
  el.className = "tab" + (t === (right ? ractive : active) ? " active" : "") + (t.kind !== "file" ? " note" : "");
  el.title = t.path;
  if (color) el.style.borderTopColor = color;
  const name = document.createElement("span");
  name.textContent = t.kind === "browser" ? (t.loading ? "⟳ " : "🌐 ") + (t.title || t.path)
    : t.kind === "diff" ? "⇄ " + t.path
    : (t.kind === "note" ? "✎ " : t.kind === "help" ? "? " : "") + baseName(t.path);
  if (t.kind === "browser") { el.classList.add("browser"); el.title = t.title + "\n" + t.path; }
  if (t.kind === "diff") el.title = t.left + "\n" + t.right;
  const x = document.createElement("span");
  x.className = "close";
  x.textContent = t.dirty ? "●" : "×";
  x.onclick = (e) => { e.stopPropagation(); close(t); };
  el.append(name, x);
  el.onclick = () => (right ? activateRight(t) : activate(t));
  el.onauxclick = (e) => e.button === 1 && close(t);
  el.addEventListener("contextmenu", (e) => showTabMenu(e, t, right));
  return el;
}

// Tab right-click menu: Close / Close Others / Close to the Right / Close All
// for the tab's pane, then the file menu (files and the note).
function showTabMenu(e, t, right) {
  e.preventDefault();
  e.stopPropagation();
  const list = right ? [...rtabs] : displayOrder();
  const i = list.indexOf(t);
  const closeList = (l) => (right ? closeRightTabs(l) : closeTabs(l));
  const items = [
    ["Close", () => (right ? closeRightTab(t) : closeTab(t)), false, "", { key: "Ctrl+W" }],
    ["Close Others", () => closeList(list.filter((o) => o !== t)), list.length < 2],
    ["Close to the Right", () => closeList(list.slice(i + 1)), i === list.length - 1],
    ["Close All", () => closeList(list)],
  ];
  if (t.kind === "file" || t.kind === "note") items.push(null, ...fileMenuItems(t.path));
  popupMenu(e.clientX, e.clientY, items);
}

// ---------------------------------------------------------------- history
// Back / forward (Alt+Left / Alt+Right, mouse side buttons). A position is
// recorded before every jump: switching files, go to definition, references,
// Ctrl+G, outline, bookmarks, terminal links, search results and Ctrl+P.
const navBackList = [], navFwdList = [];
let navigating = false;
function currentPos() {
  const t = focusRight ? ractive : active;
  const v = viewOf(t);
  if (!t || !v || t.binary || (t.kind !== "file" && t.kind !== "note")) return null;
  const head = v.state.selection.main.head, line = v.state.doc.lineAt(head);
  return { path: t.path, kind: t.kind, line: line.number, col: head - line.from + 1 };
}
const sameLine = (a, b) => a && b && samePath(a.path, b.path) && a.line === b.line;
function recordNav() {
  if (navigating) return;
  const p = currentPos();
  if (!p) return;
  if (!sameLine(navBackList[navBackList.length - 1], p)) navBackList.push(p);
  if (navBackList.length > 50) navBackList.shift();
  navFwdList.length = 0;
}
async function navGo(from, to) {
  const here = currentPos();
  while (from.length) {
    const p = from.pop();
    if (sameLine(p, here)) continue;
    navigating = true;
    try {
      if (p.kind === "note") await openNote();
      else await openAtLine(p.path, p.line, p.col);
    } finally { navigating = false; }
    const now = currentPos();
    if (!now || !samePath(now.path, p.path)) continue; // deleted file: skip this entry
    if (here) to.push(here);
    if (p.kind === "note") {
      const v = viewOf(focusRight ? ractive : active);
      const l = v.state.doc.line(Math.min(p.line, v.state.doc.lines));
      v.dispatch({ selection: { anchor: Math.min(l.from + p.col - 1, l.to) }, scrollIntoView: true });
    }
    return;
  }
  status.textContent = "No more locations.";
}
const navBack = () => navGo(navBackList, navFwdList);
const navForward = () => navGo(navFwdList, navBackList);
window.addEventListener("mouseup", (e) => {
  if (e.button === 3) { e.preventDefault(); navBack(); }
  else if (e.button === 4) { e.preventDefault(); navForward(); }
});

// Most recently used tabs per pane, for Ctrl+Tab.
const mru = [], rmru = [];
const touchMru = (list, t) => { const i = list.indexOf(t); if (i >= 0) list.splice(i, 1); if (t) list.unshift(t); if (t) { t.used = Date.now(); t.lean = false; } };

// Background tabs that are saved and unused for a while drop their undo
// history and syntax tree: the state is rebuilt from the text, keeping the
// selection, language, indentation and bookmarks. The 5 most recent tabs of
// each pane are kept as they are.
const LEAN_AFTER = 5 * 60 * 1000, KEEP_RECENT = 5;
function leanTabs() {
  const now = Date.now();
  for (const [list, order] of [[tabs, mru], [rtabs, rmru]]) {
    const recent = new Set(order.slice(0, KEEP_RECENT));
    for (const t of list) {
      if (t.lean || t.dirty || t.binary || t.kind !== "file" || t === active || t === ractive || recent.has(t)) continue;
      if (now - (t.used ?? 0) < LEAN_AFTER) continue;
      const s = t.state;
      let n = tabState(t, s.doc);
      n = n.update({ selection: s.selection, effects: lang.reconfigure(lang.get(s) ?? []) }).state;
      t.state = n.update(loadBookmarks(t.path)).state;
      t.lean = true;
    }
  }
}
setInterval(leanTabs, 60 * 1000);

// Recently closed file tabs, for Ctrl+Shift+T (at most 20).
const closedTabs = [];
function rememberClosed(t, right) {
  if (t.kind !== "file") return;
  const s = stateOf(t);
  closedTabs.push({ path: t.path, right, mode: t.mode, sel: s.selection.main.head });
  if (closedTabs.length > 20) closedTabs.shift();
}
async function reopenClosed() {
  const c = closedTabs.pop();
  if (!c) { status.textContent = "No closed tab to reopen."; return; }
  if (c.right && !tabs.some((t) => samePath(t.path, c.path))) await openRight(c.path);
  else await openFile(c.path, c.mode);
  const t = [...tabs, ...rtabs].find((o) => samePath(o.path, c.path));
  const v = viewOf(t);
  if (v && !t.binary) {
    const pos = Math.min(c.sel, v.state.doc.length);
    v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  }
}

function activate(t) {
  closeGitGraph();
  const prev = active;
  if (prev !== t) recordNav();
  if (active && !active.binary) { active.state = view.state; active.scroll = view.scrollDOM.scrollTop; }
  if (prev && prev !== t) autoSave(prev);
  active = t;
  touchMru(mru, t);
  if (t) {
    view.setState(t.state);
    syncView(view);
    const g = groupOf(t);
    if (g) collapsed.delete(g.key);
  } else {
    view.setState(EditorState.create({ extensions: extensions() }));
  }
  setMode(t?.mode ?? "raw");
  setFocusRight(false);
  if (t?.scroll) { const s = t.scroll; requestAnimationFrame(() => { if (active === t) view.scrollDOM.scrollTop = s; }); }
  renderTabs();
  highlightInSidebar(t);
  refreshBlame(view, blamePath(t));
  saveSessionSoon(0);
}

// Highlight the active file in the sidebar, expanding its folders in the tree.
let revealToken = 0;
async function highlightInSidebar(t) {
  const token = ++revealToken;
  for (const el of document.querySelectorAll("#side .item.active")) el.classList.remove("active");
  if (!t) return;
  const root = rootDir?.replace(/[\\/]$/, "");
  if (root && t.path.toLowerCase().startsWith(root.toLowerCase() + "\\")) {
    if (rootItem?.kids.hidden) {
      await rootItem.expand();
      if (token !== revealToken) return;
    }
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
  if (i < 0) return;
  rememberClosed(t, false);
  tabs.splice(i, 1);
  if (mru.includes(t)) mru.splice(mru.indexOf(t), 1);
  if (t.kind === "browser") closeBrowser(t);
  if (t === active) {
    active = null; // don't save the closing tab's state
    const g = groupOf(t)?.key;
    const next = tabs.find((o) => groupOf(o)?.key === g) ?? tabs[Math.min(i, tabs.length - 1)] ?? null;
    activate(next);
  } else { renderTabs(); saveSessionSoon(0); }
}

// Closes several tabs at once (one confirmation for all unsaved ones).
async function closeTabs(list) {
  list = [...list].filter((t) => tabs.includes(t));
  if (!list.length) return;
  const unsaved = list.filter((t) => t.dirty).length;
  if (unsaved && !(await ask(`${unsaved} file(s) have unsaved changes. Close anyway?`, { kind: "warning" }))) return;
  const wasActive = list.includes(active);
  const i = tabs.indexOf(active);
  for (const t of list) {
    if (!tabs.includes(t)) continue;
    rememberClosed(t, false);
    tabs.splice(tabs.indexOf(t), 1);
    if (mru.includes(t)) mru.splice(mru.indexOf(t), 1);
    if (t.kind === "browser") closeBrowser(t);
  }
  if (wasActive) {
    active = null; // don't save the closing tab's state
    activate(mru.find((t) => tabs.includes(t)) ?? tabs[Math.min(Math.max(i - list.length, 0), tabs.length - 1)] ?? null);
  } else { renderTabs(); saveSessionSoon(0); }
}

async function closeRightTabs(list) {
  list = [...list].filter((t) => rtabs.includes(t));
  if (!list.length) return;
  const unsaved = list.filter((t) => t.dirty).length;
  if (unsaved && !(await ask(`${unsaved} file(s) have unsaved changes. Close anyway?`, { kind: "warning" }))) return;
  const wasActive = list.includes(ractive);
  for (const t of list) {
    rememberClosed(t, true);
    rtabs.splice(rtabs.indexOf(t), 1);
    if (rmru.includes(t)) rmru.splice(rmru.indexOf(t), 1);
  }
  if (!rtabs.length) return closeRight();
  if (wasActive) { ractive = null; activateRight(rmru.find((t) => rtabs.includes(t)) ?? rtabs[0]); }
  else { renderRightTabs(); saveSessionSoon(0); }
}

async function closeAllTabs() {
  await autoSaveAll();
  const dirty = tabs.concat(rtabs).filter((t) => t.dirty).length;
  if (dirty && !(await ask(`${dirty} file(s) have unsaved changes. Discard them?`, { kind: "warning" }))) return false;
  closeRight();
  for (const t of tabs) if (t.kind === "browser") closeBrowser(t);
  tabs.length = 0; active = null; collapsed.clear(); groupColor.clear(); mru.length = 0;
  activate(null);
  return true;
}

// Ctrl+O: pick a folder, then open it.
async function openFolder() {
  const dir = await open({ directory: true });
  if (dir) await openFolderPath(dir);
}

// Opens `dir` as the folder (also used by recent folders and session restore).
// Returns false when it could not be opened or the user cancelled.
async function openFolderPath(dir, { keepTabs = false } = {}) {
  try { await invoke("allow_folder", { path: dir }); }
  catch (e) {
    forgetRecentFolder(dir);
    status.textContent = `Cannot open ${dir}: ${e}`;
    return false;
  }
  if (!keepTabs && !(await closeAllTabs())) return false;
  tree.innerHTML = "";
  document.title = "Tiny Editor - " + dir;
  rootDir = dir;
  rememberRecentFolder(dir);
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
  saveSessionSoon(0);
  await renderRoot(dir);
  setStatus();
  return true;
}

// ---------------------------------------------------------------- recent folders
const RECENT_FOLDERS = "recentFolders";
const recentFolders = () => { try { return JSON.parse(localStorage.getItem(RECENT_FOLDERS)) || []; } catch { return []; } };
function rememberRecentFolder(dir) {
  localStorage.setItem(RECENT_FOLDERS, JSON.stringify([dir, ...recentFolders().filter((d) => !samePath(d, dir))].slice(0, 10)));
}
function forgetRecentFolder(dir) {
  localStorage.setItem(RECENT_FOLDERS, JSON.stringify(recentFolders().filter((d) => !samePath(d, dir))));
}
function openRecentFolder() {
  const list = recentFolders();
  if (!list.length) { status.textContent = "No recent folders yet."; return; }
  quickPick({
    placeholder: "Open a recent folder",
    items: list.map((d) => ({ label: baseName(d.replace(/[\\/]+$/, "")) || d, detail: d, filterText: d, dir: d,
      hint: samePath(d, rootDir) ? "current" : "" })),
    selected: list.length > 1 && samePath(list[0], rootDir) ? 1 : 0,
    onPick: (it) => openFolderPath(it.dir),
  });
}

// The opened folder is the tree's top row; its contents are listed below it.
let rootItem = null;
function renderRoot(dir) {
  const el = document.createElement("div");
  el.className = "item root";
  el.title = dir;
  const kids = document.createElement("div");
  tree.replaceChildren(el, kids);
  rootItem = el;
  return setupDir(el, kids, dir, baseName(dir.replace(/[\\/]+$/, "")) || dir, 0, true);
}

// Makes `el` a folder row that lists `path` into `kids` when opened.
function setupDir(el, kids, path, name, depth, open) {
  el.classList.add("dir");
  el.kids = kids;
  el.dirPath = path;
  el.depth = depth;
  el.acts = dirActions(el);
  let loading = null;
  const load = () => (loading ??= renderDir(path, kids, depth + 1));
  const show = (on) => { kids.hidden = !on; label(el, on ? "▾ " : "▸ ", name, true, on); };
  el.expand = async () => { await load(); show(true); };
  el.onclick = async () => { await load(); show(kids.hidden); };
  show(false);
  return open ? el.expand() : Promise.resolve();
}

const svgIcon = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const NEW_FILE_ICON = svgIcon('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M12 12v6M9 15h6"/>');
const DELETE_ICON = svgIcon('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12"/><path d="M9 7V4h6v3"/>');
const NEW_FOLDER_ICON = svgIcon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 10v6M9 13h6"/>');

// New File / New Folder / Delete buttons, shown while the folder row is
// hovered. The opened folder itself cannot be deleted.
function dirActions(el) {
  const box = document.createElement("span");
  box.className = "treeacts";
  for (const [isDir, title, svg] of [[false, "New File...", NEW_FILE_ICON], [true, "New Folder...", NEW_FOLDER_ICON]]) {
    const b = document.createElement("button");
    b.className = "icon";
    b.title = title;
    b.innerHTML = svg;
    b.onclick = (e) => { e.stopPropagation(); startCreate(el, isDir); };
    box.appendChild(b);
  }
  if (el !== rootItem) {
    const b = document.createElement("button");
    b.className = "icon";
    b.title = "Delete Folder";
    b.innerHTML = DELETE_ICON;
    b.onclick = (e) => { e.stopPropagation(); deleteEntry(el.dirPath, true); };
    box.appendChild(b);
  }
  return box;
}

// Inline name box at the top of the folder's contents. Enter creates the file
// or folder, Escape cancels, and leaving the box creates it if a name was typed.
async function startCreate(dirEl, isDir) {
  tree.querySelector(".newentry")?.cancel();
  await dirEl.expand();
  const row = document.createElement("div");
  row.className = "item newentry";
  row.style.paddingLeft = 6 + (dirEl.depth + 1) * 14 + "px";
  const icon = document.createElement("span");
  icon.className = "ficon";
  setIcon(icon, "", isDir, false);
  const input = document.createElement("input");
  input.spellcheck = false;
  input.placeholder = isDir ? "Folder name" : "File name";
  row.append(isDir ? "▸ " : "  ", icon, input);
  dirEl.kids.prepend(row);
  input.focus();
  let creating = false, done = false;
  const finish = () => { done = true; row.remove(); };
  row.cancel = finish;
  input.oninput = () => { row.classList.remove("error"); setIcon(icon, input.value.trim(), isDir, false); };
  const commit = async (fromKey) => {
    const name = input.value.trim();
    if (done || creating) return;
    if (!name) return finish();
    creating = true;
    try {
      const path = await invoke("create_entry", { parent: dirEl.dirPath, name, isDir });
      finish();
      await renderDir(dirEl.dirPath, dirEl.kids, dirEl.depth + 1);
      markIndexStale();
      status.textContent = "Created " + path;
      if (!isDir) openFile(path);
    } catch (e) {
      creating = false;
      status.textContent = `Cannot create ${name}: ${e}`;
      row.classList.add("error");
      if (fromKey) input.focus();
    }
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(); }
  };
  input.onblur = () => commit(false);
}

// Renames a file. In the tree the name becomes an edit box (Enter renames,
// Escape cancels); from a tab or search result, or when the file is not shown
// in the tree, a prompt asks for the name. Open tabs follow the new path.
function renameEntry(path) {
  const old = baseName(path);
  const el = [...tree.querySelectorAll(".item:not(.dir)")].find((e) => samePath(e.title, path) && e.offsetParent);
  if (!el) {
    const name = prompt("Rename to:", old);
    if (name != null) applyRename(path, name.trim());
    return;
  }
  const icon = document.createElement("span");
  icon.className = "ficon";
  setIcon(icon, old, false, false);
  const input = document.createElement("input");
  input.spellcheck = false;
  input.value = old;
  el.classList.add("newentry");
  el.replaceChildren("  ", icon, input);
  const dot = old.lastIndexOf(".");
  input.focus();
  input.setSelectionRange(0, dot > 0 ? dot : old.length); // name without extension
  let done = false;
  const restore = () => { el.classList.remove("newentry", "error"); label(el, "  ", baseName(el.title), false, false); };
  const commit = async (fromKey) => {
    if (done) return;
    const name = input.value.trim();
    if (!name || name === old) { done = true; return restore(); }
    done = true;
    if (await applyRename(path, name)) return; // the tree refresh replaces the row
    done = false;
    el.classList.add("error");
    if (fromKey) input.focus(); else { done = true; restore(); }
  };
  input.onclick = (e) => e.stopPropagation();
  input.oninput = () => { el.classList.remove("error"); setIcon(icon, input.value.trim(), false, false); };
  input.onkeydown = (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); done = true; restore(); }
  };
  input.onblur = () => commit(false);
}

async function applyRename(path, name) {
  if (!name || name === baseName(path)) return false;
  let to;
  try { to = await invoke("rename_entry", { path, name }); }
  catch (e) { status.textContent = `Cannot rename ${baseName(path)}: ${e}`; return false; }
  for (const t of tabs.concat(rtabs)) {
    if (t.kind !== "file" || !samePath(t.path, path)) continue;
    t.path = to;
    loadLanguage(t); // the extension may have changed
  }
  renderTabs(); renderRightTabs();
  const parent = loadedDirs.get(dirKey(parentDir(path)));
  if (parent) await renderDir(parent.path, parent.container, parent.depth);
  markIndexStale();
  if (active?.kind === "file" && samePath(active.path, to)) highlightInSidebar(active);
  status.textContent = "Renamed to " + to;
  return true;
}

// Moves a file or folder to the Recycle Bin after asking, then closes its tabs
// (unsaved edits included; the question says so) and refreshes the tree.
async function deleteEntry(path, isDir) {
  const norm = (p) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const key = norm(path);
  const hit = (t) => t.kind === "file" && (norm(t.path) === key || (isDir && norm(t.path).startsWith(key + "\\")));
  const left = tabs.filter(hit), right = rtabs.filter(hit);
  const unsaved = left.concat(right).filter((t) => t.dirty).length;
  const what = (isDir ? "the folder " : "") + `"${baseName(path.replace(/[\\/]+$/, ""))}"` + (isDir ? " and everything in it" : "");
  const msg = `Move ${what} to the Recycle Bin?` + (unsaved ? `\n\n${unsaved} open file(s) have unsaved changes that will be lost.` : "");
  if (!(await ask(msg, { title: "Delete", kind: "warning" }))) return;
  try { await invoke("delete_entry", { path }); }
  catch (e) { status.textContent = `Cannot delete ${path}: ${e}`; return; }
  if (left.length) {
    const wasActive = left.includes(active);
    const i = tabs.indexOf(active);
    for (const t of left) tabs.splice(tabs.indexOf(t), 1);
    if (wasActive) { active = null; activate(tabs[Math.min(Math.max(i - left.length, 0), tabs.length - 1)] ?? null); }
    else renderTabs();
  }
  if (right.length) {
    const wasActive = right.includes(ractive);
    for (const t of right) rtabs.splice(rtabs.indexOf(t), 1);
    if (!rtabs.length) closeRight();
    else if (wasActive) { ractive = null; activateRight(rtabs[0]); }
    else renderRightTabs();
  }
  const parent = loadedDirs.get(dirKey(parentDir(path.replace(/[\\/]+$/, ""))));
  if (parent) renderDir(parent.path, parent.container, parent.depth);
  markIndexStale();
  status.textContent = "Moved to the Recycle Bin: " + path;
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
      setupDir(el, kids, e.path, e.name, depth, false);
      frag.appendChild(kids);
    } else {
      label(el, "  ", e.name, false, false);
      if (active && samePath(e.path, active.path)) el.classList.add("active");
      attachFile(el, e.path);
    }
  }
  for (const el of old.values()) if (el.kids) forgetDirs(el.title);
  // A name box being typed in stays where it is (never detached, so it keeps focus).
  const pending = container.querySelector(":scope > .newentry");
  if (pending) {
    for (const c of [...container.children]) if (c !== pending) c.remove();
    container.append(frag);
  } else container.replaceChildren(frag);
}

// Tree item text: chevron (or spacing), file-type icon, name, and for folders
// the hover actions.
function label(el, lead, name, isDir, open) {
  const icon = document.createElement("span");
  icon.className = "ficon";
  el.replaceChildren(lead, icon, name);
  if (el.acts) el.append(el.acts);
  setIcon(icon, name, isDir, open);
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
  for (const t of tabs.concat(rtabs))
    if ((t.kind === "file" || t.kind === "note") && (overflow || changed.has(t.path.toLowerCase()))) reloadTab(t);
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
    } while (t.reloadAgain && isOpen(t));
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
      ? (await invoke("read_note")).text
      : await invoke("read_text", { path: t.path });
  } catch { return; } // deleted or unreadable: keep what the tab shows
  if (!isOpen(t) || t.dirty) return;
  const v = t === active ? view : t === ractive ? rview : null; // null: tab not shown
  const state = v ? v.state : t.state;
  const current = state.doc.toString();
  t.eol = detectEol(text);
  text = text.replace(/\r\n?/g, "\n"); // the editor stores line breaks as \n
  if (current === text) return;
  const tr = state.update({ changes: minimalChange(current, text) });
  if (v) {
    v.dispatch(tr);
    t.dirty = false; // the update listener marked it dirty
    setStatus(); renderTabs(); renderRightTabs();
    if (t.mode === "preview" || t.mode === "side") (v === view ? setMode : setRightMode)(t.mode);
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
  // A file shown in the right pane is opened there (each file is in one pane only).
  const inRight = rtabs.find((t) => samePath(t.path, path));
  if (inRight) {
    if ((mode === "raw" && inRight.mode !== "side") || mode === "side" || (mode === "preview" && isMd(path))) inRight.mode = mode;
    return activateRight(inRight);
  }
  if (isBinary(path)) mode = "preview";
  const existing = tabs.find((t) => samePath(t.path, path));
  if (existing) {
    if (mode && !(mode === "raw" && existing.mode === "side")) existing.mode = mode;
    return activate(existing);
  }
  let text = "";
  if (!isBinary(path)) {
    try { text = await invoke("read_text", { path }); }
    catch (e) { status.textContent = "Cannot open: " + e; return; }
  }
  const again = tabs.find((t) => samePath(t.path, path)); // double-click race
  if (again) return activate(again);
  const againRight = rtabs.find((t) => samePath(t.path, path));
  if (againRight) return activateRight(againRight);
  activate(addFileTab(path, text, mode));
}

// Creates the tab of a file whose text was read (not activated).
function addFileTab(path, text, mode) {
  const t = {
    kind: "file", path, dirty: false, binary: isBinary(path),
    mode: mode ?? (hasPreview(path) ? "preview" : "raw"),
    eol: detectEol(text), indent: detectIndent(text),
  };
  t.state = tabState(t, text);
  t.state = t.state.update(loadBookmarks(path)).state;
  // Insert next to the last tab of the same folder so groups stay together.
  const g = groupOf(t).key;
  let at = -1;
  tabs.forEach((o, i) => { if (groupOf(o)?.key === g) at = i; });
  tabs.splice(at < 0 ? tabs.length : at + 1, 0, t);
  loadLanguage(t);
  return t;
}

async function loadLanguage(t) {
  const desc = !t.binary && LanguageDescription.matchFilename(languages, baseName(t.path));
  const reconf = (v) => {
    const effects = [typingComp.reconfigure(typingExt(t.path))];
    if (v !== undefined) effects.push(lang.reconfigure(v));
    if (t === active) view.dispatch({ effects });
    else if (t === ractive) rview.dispatch({ effects });
    else t.state = t.state.update({ effects }).state;
  };
  if (!desc) return reconf(t.binary ? undefined : []);
  const support = await desc.load();
  if (!isOpen(t)) return;
  reconf(support);
}

// The single notebook, shared by all folders: note.txt in the app's local
// data folder (created on first save).
async function openNote() {
  const existing = tabs.find((t) => t.kind === "note");
  if (existing) return activate(existing);
  let text;
  try { ({ path: noteFile, text } = await invoke("read_note")); }
  catch (e) { status.textContent = "Cannot open note: " + e; return; }
  if (tabs.some((t) => t.kind === "note")) return activate(tabs.find((t) => t.kind === "note"));
  // A regular tab for note.txt may exist from before; replace it.
  const old = tabs.findIndex((t) => samePath(t.path, notePath()));
  if (old >= 0) tabs.splice(old, 1);
  const t = { kind: "note", path: notePath(), dirty: false, binary: false, mode: "raw", eol: detectEol(text), indent: detectIndent(text) };
  t.state = tabState(t, text);
  tabs.unshift(t);
  activate(t);
}

// Preview renders the editor's current text, so unsaved edits show up too.
function setMode(mode) {
  const p = active?.path;
  const side = mode === "side" && p && isMd(p);
  const preview = (mode === "preview" || side) && p && hasPreview(p);
  disposePreview?.(); disposePreview = null; modelToken++;
  previewEl.replaceChildren();
  $("lbody").classList.toggle("side", !!side);
  previewEl.classList.toggle("diff", active?.kind === "diff");
  // A browser tab shows its page (browser.js) instead of the editor.
  const browsing = active?.kind === "browser";
  showBrowser(browsing ? active : null);
  if (browsing) { previewEl.hidden = true; $("editor").hidden = true; return; }
  if (active?.kind === "diff") { previewEl.hidden = false; $("editor").hidden = true; renderDiff(active); return; }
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
  $("editor").hidden = !!preview && !side;
  if ((!preview || side) && active) view.focus();
  if (side) requestAnimationFrame(() => syncScroll(view, previewEl, true));
}

// ---------------------------------------------------------------- Markdown side by side
// Side by Side mode: the editor on the left half of the pane, its live
// preview on the right. The preview re-renders 200 ms after typing stops, and
// scrolling either side scrolls the other to the matching block (data-line
// from renderMarkdown), interpolating between blocks.
const previewTimers = new Map();
function schedulePreview(t) {
  clearTimeout(previewTimers.get(t));
  previewTimers.set(t, setTimeout(() => {
    previewTimers.delete(t);
    const v = viewOf(t);
    if (!v || t.mode !== "side") return;
    const el = v === view ? previewEl : rpreview;
    const top = el.scrollTop;
    renderMarkdown(el, v.state.doc.toString(), t.path);
    el.scrollTop = top;
  }, 200));
}

let syncUntil = 0, syncSource = null;
// Block tops in the preview: [[line, y]], y relative to the preview's content.
function previewBlocks(el) {
  const base = el.getBoundingClientRect().top - el.scrollTop;
  return [...el.querySelectorAll(":scope > .mdblock[data-line]")].map((b) => [+b.dataset.line, b.getBoundingClientRect().top - base]);
}
// fromEditor: scroll the preview to the editor's position, else the reverse.
function syncScroll(v, el, fromEditor) {
  const t = tabOfView(v);
  if (!t || t.mode !== "side" || el.hidden) return;
  const source = fromEditor ? v.scrollDOM : el;
  if (Date.now() < syncUntil && syncSource !== source) return; // our own scroll echoing back
  const blocks = previewBlocks(el);
  const doc = v.state.doc;
  const target = fromEditor ? el : v.scrollDOM;
  const ratio = () => {
    const s = source.scrollHeight - source.clientHeight;
    return s > 0 ? source.scrollTop / s : 0;
  };
  let y;
  if (fromEditor) {
    const st = v.scrollDOM.scrollTop;
    const block = v.lineBlockAtHeight(st);
    const line = doc.lineAt(block.from).number + Math.max(0, Math.min(1, (st - block.top) / (block.height || 1)));
    if (blocks.length < 2) y = ratio() * (el.scrollHeight - el.clientHeight);
    else {
      let i = blocks.findIndex(([l]) => l > line);
      if (i < 0) i = blocks.length;
      const [l0, y0] = blocks[Math.max(i - 1, 0)];
      const [l1, y1] = i < blocks.length ? blocks[i] : [doc.lines + 1, el.scrollHeight];
      y = l1 > l0 ? y0 + ((y1 - y0) * (line - l0)) / (l1 - l0) : y0;
      if (line < blocks[0][0]) y = 0;
    }
  } else {
    const top = el.scrollTop;
    let line;
    if (blocks.length < 2) line = 1 + ratio() * (doc.lines - 1);
    else {
      let i = blocks.findIndex(([, by]) => by > top);
      if (i < 0) i = blocks.length;
      const [l0, y0] = blocks[Math.max(i - 1, 0)];
      const [l1, y1] = i < blocks.length ? blocks[i] : [doc.lines + 1, el.scrollHeight];
      line = y1 > y0 ? l0 + ((l1 - l0) * (top - y0)) / (y1 - y0) : l0;
    }
    const n = Math.min(Math.max(Math.floor(line), 1), doc.lines);
    const b = v.lineBlockAt(doc.line(n).from);
    y = b.top + (line - n) * b.height;
  }
  syncSource = source;
  syncUntil = Date.now() + 100;
  target.scrollTop = y;
}
view.scrollDOM.addEventListener("scroll", () => syncScroll(view, previewEl, true));
previewEl.addEventListener("scroll", () => syncScroll(view, previewEl, false));

function toggleSideBySide() {
  const right = focusRight;
  const t = right ? ractive : active;
  if (!t || t.kind !== "file" || !isMd(t.path)) { status.textContent = "Side by Side works for Markdown files."; return; }
  t.mode = t.mode === "side" ? "raw" : "side";
  (right ? setRightMode : setMode)(t.mode);
  saveSessionSoon(0);
}

// ---------------------------------------------------------------- compare files
// A compare tab shows a unified diff of two files (open tabs use the editor
// text, others are read from disk). Both sides are compared with \n line
// endings; different line endings are noted in the header. The diff is
// recomputed every time the tab is shown.
let compareFirst = null;
async function textForCompare(path) {
  const t = tabs.concat(rtabs).find((o) => (o.kind === "file" || o.kind === "note") && samePath(o.path, path) && !o.binary);
  if (t) return { text: stateOf(t).doc.toString(), eol: t.eol ?? "\n" };
  const raw = await invoke("read_text", { path });
  return { text: raw.replace(/\r\n?/g, "\n"), eol: detectEol(raw) };
}
function compareFiles(left, right) {
  if (samePath(left, right)) { status.textContent = "Pick two different files to compare."; return; }
  const name = `${baseName(left)} ↔ ${baseName(right)}`;
  let t = tabs.find((o) => o.kind === "diff" && samePath(o.left, left) && samePath(o.right, right));
  if (!t) {
    t = { kind: "diff", path: name, left, right, dirty: false, binary: true, mode: "raw", state: EditorState.create({ extensions: extensions() }) };
    tabs.push(t);
  }
  activate(t);
}
let diffSeq = 0;
async function renderDiff(t) {
  const seq = ++diffSeq;
  previewEl.replaceChildren(Object.assign(document.createElement("div"), { className: "gcempty", textContent: "Comparing..." }));
  let a, b, diff;
  try {
    [a, b] = await Promise.all([textForCompare(t.left), textForCompare(t.right)]);
    diff = await invoke("diff_texts", { left: a.text, right: b.text });
  } catch (e) {
    if (seq === diffSeq && active === t) previewEl.replaceChildren(Object.assign(document.createElement("div"), { className: "gcempty", textContent: "Cannot compare: " + e }));
    return;
  }
  if (seq !== diffSeq || active !== t) return;
  const eolName = (e) => (e === "\r\n" ? "CRLF" : "LF");
  const eolNote = a.eol !== b.eol ? `  (line endings differ: ${eolName(a.eol)} ↔ ${eolName(b.eol)})` : "";
  const empty = a.eol !== b.eol ? "Only the line endings differ." : "The files are identical.";
  previewEl.replaceChildren(diffView(`${t.left}  ↔  ${t.right}${eolNote}`, diff, empty));
}
function compareActiveWith() {
  const t = focusRight ? ractive : active;
  if (!t || (t.kind !== "file" && t.kind !== "note") || t.binary) { status.textContent = "Open a text file first."; return; }
  if (!indexRoot) { status.textContent = "Open a folder first."; return; }
  const base = indexRoot.replace(/[\\/]+$/, "") + "\\";
  quickPick({
    placeholder: `Compare ${baseName(t.path)} with...`,
    items: (q) => {
      const words = q.split(/\s+/).filter(Boolean);
      const out = [];
      for (let i = 0; i < index.length && out.length < 300; i++)
        if (words.every((w) => indexLower[i].includes(w))) out.push({ label: index[i], path: base + index[i].replaceAll("/", "\\") });
      return out;
    },
    onPick: (it) => compareFiles(t.path, it.path),
  });
}

// Right-click menu: every file gets Copy Path, Open in Right Split and Reveal
// in Folder; md/svg/gltf also get Preview / Raw.
const menu = $("ctxmenu");
function showMenu(e, path) {
  e.preventDefault();
  e.stopPropagation();
  popupMenu(e.clientX, e.clientY, fileMenuItems(path));
}

function fileMenuItems(path) {
  const items = [];
  if (isMd(path) || isSvg(path) || /\.gltf$/i.test(path)) {
    items.push(["Preview", () => openFile(path, "preview")]);
    items.push(["Raw", () => openFile(path, "raw")]);
  }
  if (isMd(path)) items.push(["Side by Side", () => openFile(path, "side")]);
  items.push(["Copy Path", () => navigator.clipboard.writeText(path).then(
    () => (status.textContent = "Copied: " + path),
    (err) => (status.textContent = "Copy failed: " + err))]);
  // Text files only, and not when the file is already open on the left.
  const canSplit = !isBinary(path) && !samePath(path, notePath()) && !tabs.some((t) => samePath(t.path, path));
  items.push(["Open in Right Split", () => openRight(path), !canSplit]);
  items.push(["Reveal in Folder", () =>
    invoke("reveal_in_folder", { path }).catch((err) => (status.textContent = "Reveal failed: " + err))]);
  if (!isBinary(path)) {
    items.push(null, ["Select for Compare", () => { compareFirst = path; status.textContent = "Selected for compare: " + path; }]);
    if (compareFirst && !samePath(compareFirst, path)) {
      const first = compareFirst;
      items.push([`Compare with '${baseName(first)}'`, () => compareFiles(first, path), false, first]);
    }
  }
  if (!samePath(path, notePath())) {
    items.push(null, ["Rename...", () => renameEntry(path)]);
    items.push(["Delete", () => deleteEntry(path, false)]);
  }
  return items;
}

// Shows `items` as a popup menu at (x, y). An item is [label, run, disabled,
// title, { checked, key }] or null (a separator). A label is text or a DOM
// node; `checked` (true / false) shows a check column, `key` a shortcut on
// the right. `cls` styles the menu (e.g. "defs").
function popupMenu(x, y, items, cls = "") {
  menu.className = cls;
  menu.replaceChildren();
  const checks = items.some((it) => it && it[4] && it[4].checked !== undefined);
  for (const it of items) {
    if (!it) { if (menu.lastChild && !menu.lastChild.classList.contains("sep")) menu.appendChild(Object.assign(document.createElement("div"), { className: "sep" })); continue; }
    const [label, run, disabled, title, extra] = it;
    const item = document.createElement("div");
    item.className = "item";
    if (checks) {
      const c = document.createElement("span");
      c.className = "mcheck";
      c.textContent = extra?.checked ? "✓" : "";
      item.appendChild(c);
    }
    item.append(label);
    if (extra?.key) {
      const k = document.createElement("span");
      k.className = "mkey";
      k.textContent = extra.key;
      item.appendChild(k);
    }
    if (title) item.title = title;
    if (disabled) { item.classList.add("disabled"); item.onclick = (ev) => ev.stopPropagation(); }
    else item.onclick = () => { hideMenu(); run(); };
    menu.appendChild(item);
  }
  menu.hidden = false;
  menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + "px";
}
const hideMenu = () => (menu.hidden = true);
window.addEventListener("click", hideMenu);
window.addEventListener("blur", hideMenu);
window.addEventListener("keydown", (e) => e.key === "Escape" && hideMenu());
window.addEventListener("contextmenu", (e) => { if (!e.defaultPrevented) e.preventDefault(); hideMenu(); });

function attachFile(el, path) {
  el.onclick = () => { recordNav(); openFile(path); };
  el.addEventListener("contextmenu", (e) => showMenu(e, path));
}

// ---------------------------------------------------------------- saving
// Saves the focused tab (Ctrl+S).
function save() {
  const t = focusRight ? ractive : active;
  if (t) saveTab(t);
}

// Writes tab `t` to disk: optional trim of trailing whitespace and a final
// newline first (one undoable edit), then the file's own line endings.
// Returns true when saved; on failure the status bar shows the error and the
// tab stays unsaved.
async function saveTab(t) {
  if (!t || t.binary || (t.kind !== "file" && t.kind !== "note")) return true;
  const v = viewOf(t);
  let state = stateOf(t);
  const changes = [];
  if (settings.trimTrailing && !isMd(t.path)) {
    for (let i = 1; i <= state.doc.lines; i++) {
      const line = state.doc.line(i);
      const m = /[ \t]+$/.exec(line.text);
      if (m) changes.push({ from: line.from + m.index, to: line.to });
    }
  }
  if (settings.finalNewline && state.doc.length && !state.doc.sliceString(state.doc.length - 1).endsWith("\n"))
    changes.push({ from: state.doc.length, insert: "\n" });
  if (changes.length) {
    const spec = { changes, userEvent: "input.save" };
    if (v) { v.dispatch(spec); state = v.state; }
    else { state = t.state = t.state.update(spec).state; }
  }
  const doc = state.doc;
  let content = doc.toString();
  if (t.eol === "\r\n") content = content.replace(/\n/g, "\r\n");
  try {
    if (t.kind === "note") await invoke("save_note", { content });
    else await invoke("write_text", { path: t.path, content });
    // Only clear dirty if nothing was typed while saving.
    if (isOpen(t) && stateOf(t).doc === doc) t.dirty = false;
    setStatus(); renderTabs(); renderRightTabs();
    return true;
  } catch (e) {
    status.textContent = `Save failed (${baseName(t.path)}): ${e}`;
    return false;
  }
}

// Auto save (off by default): unsaved files and the note are saved when the
// editor loses focus, the tab is switched, the window loses focus, and before
// another folder opens or the window closes.
function autoSave(t) {
  if (settings.autoSave && t?.dirty && isOpen(t)) return saveTab(t);
  return Promise.resolve(true);
}
async function autoSaveAll() {
  if (!settings.autoSave) return true;
  const results = await Promise.all(tabs.concat(rtabs).filter((t) => t.dirty).map(saveTab));
  return results.every(Boolean);
}
window.addEventListener("blur", () => autoSaveAll());

// ---------------------------------------------------------------- right split
// A second, simpler pane: text files only (Markdown also as preview), one row
// of tabs, no groups. It opens with "Open in Right Split" and closes when its
// last tab is closed. Its editor exists only while the pane is open.
const leftPane = $("leftpane"), rightPane = $("rightpane"), rsplit = $("rsplit");
const rtabbar = $("rtabbar"), rpreview = $("rpreview"), reditor = $("reditor");
const isOpen = (t) => tabs.includes(t) || rtabs.includes(t);

function setFocusRight(on) {
  focusRight = !!on && !!rview;
  leftPane.classList.toggle("focused", !focusRight);
  rightPane.classList.toggle("focused", focusRight);
  setStatus();
}
leftPane.addEventListener("pointerdown", () => focusRight && setFocusRight(false), true);
leftPane.addEventListener("focusin", () => focusRight && setFocusRight(false));
rightPane.addEventListener("pointerdown", () => !focusRight && setFocusRight(true), true);
rightPane.addEventListener("focusin", () => !focusRight && setFocusRight(true));

async function openRight(path, { activate: show = true } = {}) {
  if (tabs.some((t) => samePath(t.path, path))) return;
  const existing = rtabs.find((t) => samePath(t.path, path));
  if (existing) return show ? activateRight(existing) : existing;
  let text;
  try { text = await invoke("read_text", { path }); }
  catch (e) { status.textContent = "Cannot open: " + e; return; }
  // Opened in either pane while reading.
  if (tabs.some((t) => samePath(t.path, path))) return;
  const again = rtabs.find((t) => samePath(t.path, path));
  if (again) return show ? activateRight(again) : again;
  return addRightTab(path, text, show);
}

function ensureRightView() {
  if (rview) return;
  rview = new EditorView({ parent: reditor, state: EditorState.create({ extensions: extensions() }) });
  rightPane.hidden = rsplit.hidden = false;
  $("panes").classList.add("split");
  rview.scrollDOM.addEventListener("scroll", () => syncScroll(rview, rpreview, true));
  applyZoom();
}

function addRightTab(path, text, show = true, mode) {
  ensureRightView();
  const t = {
    kind: "file", path, dirty: false, binary: false,
    mode: mode ?? (isMd(path) ? "preview" : "raw"),
    eol: detectEol(text), indent: detectIndent(text),
  };
  t.state = tabState(t, text);
  t.state = t.state.update(loadBookmarks(path)).state;
  rtabs.push(t);
  if (show) activateRight(t);
  loadLanguage(t);
  return t;
}

function activateRight(t) {
  closeGitGraph();
  if (ractive !== t) recordNav();
  if (ractive) { ractive.state = rview.state; ractive.scroll = rview.scrollDOM.scrollTop; }
  if (ractive && ractive !== t) autoSave(ractive);
  ractive = t;
  touchMru(rmru, t);
  rview.setState(t.state);
  syncView(rview);
  setRightMode(t.mode);
  setFocusRight(true);
  if (t.scroll) { const s = t.scroll; requestAnimationFrame(() => { if (ractive === t) rview.scrollDOM.scrollTop = s; }); }
  renderTabs(); renderRightTabs();
  highlightInSidebar(t);
  refreshBlame(rview, blamePath(t));
  saveSessionSoon(0);
}

function setRightMode(mode) {
  const p = ractive?.path;
  const side = mode === "side" && p && isMd(p);
  const preview = (mode === "preview" || side) && p && isMd(p);
  rpreview.replaceChildren();
  $("rbody").classList.toggle("side", !!side);
  if (preview) renderMarkdown(rpreview, rview.state.doc.toString(), p);
  rpreview.hidden = !preview;
  reditor.hidden = !!preview && !side;
  if ((!preview || side) && ractive) rview.focus();
  if (side) requestAnimationFrame(() => syncScroll(rview, rpreview, true));
}
rpreview.addEventListener("scroll", () => rview && syncScroll(rview, rpreview, false));

function renderRightTabs() {
  if (!rview) return;
  rtabbar.replaceChildren(...rtabs.map((t) => tabEl(t, null, true)));
  rtabbar.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

async function closeRightTab(t) {
  if (t.dirty && !(await ask(`${baseName(t.path)} has unsaved changes. Close anyway?`, { kind: "warning" }))) return;
  const i = rtabs.indexOf(t);
  if (i < 0) return;
  rememberClosed(t, true);
  rtabs.splice(i, 1);
  if (rmru.includes(t)) rmru.splice(rmru.indexOf(t), 1);
  if (!rtabs.length) return closeRight();
  if (t === ractive) {
    ractive = null; // don't save the closing tab's state
    activateRight(rtabs[Math.min(i, rtabs.length - 1)]);
  } else { renderRightTabs(); saveSessionSoon(0); }
}

// Closes the pane (its tabs are dropped without asking; callers ask first).
function closeRight() {
  if (!rview) return;
  rtabs.length = 0; ractive = null;
  rview.destroy(); rview = null;
  rtabbar.replaceChildren(); rpreview.replaceChildren();
  rightPane.hidden = rsplit.hidden = true;
  $("panes").classList.remove("split");
  setFocusRight(false);
  renderTabs();
  highlightInSidebar(active);
  if (active && !active.binary && active.mode !== "preview") view.focus();
}

// Drag the splitter between the panes; the right pane's width is remembered.
{
  const saved = +localStorage.getItem("rightWidth");
  if (saved) rightPane.style.width = saved + "px";
  rsplit.addEventListener("pointerdown", (e) => {
    rsplit.setPointerCapture(e.pointerId);
    const startX = e.clientX, startW = rightPane.offsetWidth, total = $("panes").offsetWidth;
    document.body.style.userSelect = "none";
    const move = (ev) => {
      const w = Math.max(150, Math.min(total - 150, startW - (ev.clientX - startX)));
      rightPane.style.width = w + "px";
    };
    const up = () => {
      rsplit.removeEventListener("pointermove", move);
      rsplit.removeEventListener("pointerup", up);
      document.body.style.userSelect = "";
      localStorage.setItem("rightWidth", rightPane.offsetWidth);
    };
    rsplit.addEventListener("pointermove", move);
    rsplit.addEventListener("pointerup", up);
  });
}

// Blame: one switch for all editors (see blame.js).
const blamePath = (t) => (t && t.kind !== "help" && !t.binary ? t.path : null);
const refreshAllBlame = () => { refreshBlame(view, blamePath(active)); if (rview) refreshBlame(rview, blamePath(ractive)); };
onBlameStale(refreshAllBlame);
function toggleBlame() {
  setBlameEnabled(!isBlameEnabled());
  status.textContent = "Blame " + (isBlameEnabled() ? "on: the cursor line shows its last commit." : "off.");
  refreshAllBlame();
}

$("note").onclick = openNote;
// Each click opens a new browser tab; its page appears in the editor area.
function openBrowserTab() {
  const t = newBrowserTab();
  t.binary = true; t.mode = "raw"; t.dirty = false;
  t.state = EditorState.create({ extensions: extensions() });
  tabs.push(t);
  activate(t);
}
$("newbrowser").onclick = openBrowserTab;
onBrowserChange((t, error) => {
  if (!tabs.includes(t)) return;
  renderTabs();
  if (error) status.textContent = error;
  else if (t === active && !focusRight) setStatus();
});
// JS heap of this page (Chromium's performance.memory), plus tab and terminal counts.
function showMemory() {
  const m = performance.memory;
  const mb = (n) => (n / 1048576).toFixed(1) + " MB";
  const all = [...tabs, ...rtabs];
  const lean = all.filter((t) => t.lean).length;
  status.textContent = (m ? `JS heap ${mb(m.usedJSHeapSize)} of ${mb(m.totalJSHeapSize)}` : "JS heap size unavailable")
    + `, ${all.length} tabs (${lean} slimmed), ${document.getElementsByTagName("*").length} elements`;
}

function toggleGitGraph() {
  if (isGitGraphOpen()) { closeGitGraph(); updateStatusInfo(); return; }
  if (!rootDir) { status.textContent = "Open a folder first to see its git graph."; return; }
  openGitGraph(rootDir, () => watchBranch(rootDir));
  updateStatusInfo();
}
$("gitgraph").onclick = toggleGitGraph;

// Built-in, read-only help document (src/helper.txt, bundled into the app).
function openHelp() {
  const existing = tabs.find((t) => t.kind === "help");
  if (existing) return activate(existing);
  const t = { kind: "help", path: "helper.txt", dirty: false, binary: false, mode: "raw", indent: DEFAULT_INDENT };
  t.state = tabState(t, helpText, [EditorState.readOnly.of(true), EditorView.editable.of(false)]);
  tabs.unshift(t);
  activate(t);
}
$("open").onclick = openFolder;
$("open").addEventListener("contextmenu", (e) => { e.preventDefault(); e.stopPropagation(); openRecentFolder(); });
function setTheme(name) {
  themeName = name;
  localStorage.setItem("theme", themeName);
  applyTheme();
  view.dispatch({ effects: themeComp.reconfigure(editorTheme()) });
  rview?.dispatch({ effects: themeComp.reconfigure(editorTheme()) });
}
$("theme").onclick = () => setTheme(nextTheme());
applyTheme();

// ---------------------------------------------------------------- sidebar
// Ctrl+B hides / shows the sidebar (remembered). While hidden, a button at
// the left of the status bar brings it back; the search features show it.
const sideEl = $("side"), vsplitEl = $("vsplit"), sideBtn = $("sbside");
function setSidebar(show) {
  sideEl.hidden = vsplitEl.hidden = !show;
  sideBtn.hidden = show;
  localStorage.setItem("sidebarHidden", show ? "0" : "1");
}
const showSidebar = () => sideEl.hidden && setSidebar(true);
sideBtn.onclick = () => setSidebar(true);
setSidebar(localStorage.getItem("sidebarHidden") !== "1");

// ---------------------------------------------------------------- status bar info
// Ln / Col (click: go to line), indentation (click: change), line endings
// (click: toggle) and merge conflicts (click: next). Text tabs only.
function focusedText() {
  const t = focusRight ? ractive : active;
  const v = viewOf(t);
  if (!t || !v || t.binary || isGitGraphOpen() || (t.kind !== "file" && t.kind !== "note" && t.kind !== "help")) return [null, null];
  if (!focusRight && t.mode === "preview" && hasPreview(t.path)) return [null, null];
  if (focusRight && t.mode === "preview" && isMd(t.path)) return [null, null];
  return [t, v];
}
function updateStatusInfo() {
  if (!sbPos) return;
  const [t, v] = focusedText();
  for (const el of [sbPos, sbIndent, sbEol]) el.hidden = !t;
  if (!t) { sbConf.hidden = true; return; }
  const s = v.state, sel = s.selection;
  const head = sel.main.head, line = s.doc.lineAt(head);
  if (sel.ranges.length > 1) sbPos.textContent = `${sel.ranges.length} selections`;
  else {
    const n = sel.main.to - sel.main.from;
    sbPos.textContent = `Ln ${line.number}, Col ${head - line.from + 1}` + (n ? ` (${n} selected)` : "");
  }
  const ind = t.indent ?? DEFAULT_INDENT;
  sbIndent.textContent = ind.tab ? `Tab Size: ${ind.size}` : `Spaces: ${ind.size}`;
  sbEol.textContent = t.eol === "\r\n" ? "CRLF" : "LF";
  sbEol.hidden = t.kind === "help";
  const c = conflictCount(s);
  sbConf.hidden = !c;
  sbConf.textContent = `${c} conflict${c > 1 ? "s" : ""}`;
}
sbPos.onclick = () => { const [, v] = focusedText(); if (v) { recordNav(); gotoLine(v); } };
sbEol.onclick = toggleEol;
sbIndent.onclick = pickIndent;
sbConf.onclick = () => nextConflict(1);

function setIndent(t, ind) {
  t.indent = ind;
  const effects = indentComp.reconfigure(indentExt(ind));
  const v = viewOf(t);
  if (v) v.dispatch({ effects }); else t.state = t.state.update({ effects }).state;
  updateStatusInfo();
}
function pickIndent() {
  const [t, v] = focusedText();
  if (!t) return;
  const cur = t.indent ?? DEFAULT_INDENT;
  const items = [
    ...[2, 4, 8].map((n) => ({ label: `Indent Using Spaces: ${n}`, ind: { tab: false, size: n }, hint: !cur.tab && cur.size === n ? "current" : "" })),
    ...[2, 4, 8].map((n) => ({ label: `Indent Using Tabs (Tab Size ${n})`, ind: { tab: true, size: n }, hint: cur.tab && cur.size === n ? "current" : "" })),
    { label: "Detect Indentation from Content", detect: true },
  ];
  quickPick({ items, placeholder: "Indentation for this tab", onPick: (it) => {
    setIndent(t, it.detect ? detectIndent(stateOf(t).doc.toString()) : it.ind);
    viewOf(t)?.focus();
  } });
  void v;
}
function toggleEol() {
  const [t] = focusedText();
  if (!t || t.kind === "help") return;
  t.eol = t.eol === "\r\n" ? "\n" : "\r\n";
  if (!t.dirty) { t.dirty = true; renderTabs(); renderRightTabs(); }
  setStatus();
}
function nextConflict(dir) {
  const [, v] = focusedText();
  if (!v || !gotoConflict(v, dir)) status.textContent = "No merge conflicts in this file.";
}

// ---------------------------------------------------------------- navigation features
// Shift+F12: content search for the whole word under the cursor (case-sensitive).
function findReferences(v) {
  const word = v.state.wordAt(v.state.selection.main.head);
  const sel = v.state.selection.main;
  const text = sel.empty ? (word ? v.state.sliceDoc(word.from, word.to) : "") : v.state.sliceDoc(sel.from, sel.to);
  if (!text || text.includes("\n")) { status.textContent = "Put the cursor on a word to find its references."; return; }
  recordNav();
  setSearchOpt("caseSensitive", true);
  setSearchOpt("wholeWord", true);
  setSearchOpt("regex", false);
  contentSearchFor(/\s/.test(text) ? `"${text}"` : text);
}
function contentSearchFor(query) {
  showSidebar();
  searchBox.value = query;
  setContentMode(true);
  searchBox.focus();
}
function showTodos() {
  for (const o of ["caseSensitive", "wholeWord", "regex"]) setSearchOpt(o, true);
  contentSearchFor("TODO|FIXME|HACK|XXX");
}

// Ctrl+Shift+O: symbols of the current file.
function openOutline() {
  const [t, v] = focusedText();
  if (!t) { status.textContent = "Open a text file to see its outline."; return; }
  const items = outline(v.state).map((o) => ({ label: o.label, detail: `${o.kind}  :${o.line}`, hint: "", indent: o.depth, line: o.line, filterText: o.label }));
  const cur = v.state.doc.lineAt(v.state.selection.main.head).number;
  let sel = 0;
  items.forEach((it, i) => { if (it.line <= cur) sel = i; });
  quickPick({ items, selected: sel, placeholder: `Go to symbol in ${baseName(t.path)}`, emptyText: "No symbols found",
    onPick: (it) => {
      recordNav();
      const pos = v.state.doc.line(it.line).from;
      v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 60 }) });
      v.focus();
    } });
}

// Command palette without ">": files by name (as Ctrl+P, with "file:line"),
// ":line[:col]" in the focused editor and "@name" for its outline.
function jumpInView(v, line, col = 0) {
  recordNav();
  const doc = v.state.doc;
  const l = doc.line(Math.min(Math.max(line, 1), doc.lines));
  const pos = Math.min(l.from + Math.max(col - 1, 0), l.to);
  v.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  v.focus();
}
const noop = () => {};
setPaletteProvider((q) => {
  if (q.startsWith(":") || q.startsWith("@")) {
    const [t, v] = focusedText();
    if (!t) return [{ label: "Open a text file first", run: noop }];
    if (q.startsWith(":")) {
      const m = /^:\s*(\d+)(?::(\d+))?$/.exec(q), n = v.state.doc.lines;
      if (!m) return [{ label: `Type a line number between 1 and ${n}`, run: noop }];
      return [{ label: `Go to line ${m[1]}` + (m[2] ? `, column ${m[2]}` : ""), run: () => jumpInView(v, +m[1], +(m[2] ?? 0)) }];
    }
    const words = q.slice(1).split(/\s+/).filter(Boolean);
    return outline(v.state)
      .filter((o) => words.every((w) => o.label.toLowerCase().includes(w)))
      .map((o) => ({ label: o.label, detail: `${o.kind}  :${o.line}`, indent: words.length ? 0 : o.depth, run: () => jumpInView(v, o.line) }));
  }
  if (!rootDir) return [{ label: "Open a folder first", run: noop }];
  let raw = q, goLine = 0, goCol = 0;
  const at = /:(\d+)(?::(\d+))?$/.exec(raw);
  if (at) { goLine = +at[1]; goCol = +(at[2] ?? 0); raw = raw.slice(0, at.index); }
  const base = rootDir.replace(/[\\/]+$/, "") + "\\";
  const open = (path) => () => (goLine ? openAtLine(path, goLine, goCol) : (recordNav(), openFile(path)));
  if (!raw) {
    // Empty: the open files, most recently used first.
    return [...new Set(mru.concat(rmru, tabs, rtabs))]
      .filter((t) => t.kind === "file")
      .map((t) => ({ label: baseName(t.path), detail: t.path.startsWith(base) ? t.path.slice(base.length) : t.path, hint: "open", run: open(t.path) }));
  }
  if (indexRoot !== rootDir) { buildIndex(); return [{ label: "Indexing files... type again in a moment", run: noop }]; }
  const fq = fileQuery(parseQuery(raw));
  if (isEmptyQuery(fq)) return [];
  const strong = [], weak = [];
  for (let i = 0; i < indexLower.length && strong.length < 100; i++) {
    const r = matchPath(fq, indexLower[i]);
    if (r === 0) strong.push(i);
    else if (r === 1 && weak.length < 100) weak.push(i);
  }
  return strong.concat(weak).slice(0, 100).map((i) => {
    const rel = index[i], cut = rel.lastIndexOf("/");
    return { label: rel.slice(cut + 1), detail: cut < 0 ? "" : rel.slice(0, cut).replaceAll("/", "\\"), run: open(base + rel.replaceAll("/", "\\")) };
  });
});
// Bookmarks of all files: open tabs use their live state, others the saved lines.
async function listBookmarks() {
  const all = storedBookmarks();
  const items = [];
  const seen = new Set();
  for (const t of tabs.concat(rtabs)) {
    if (t.kind !== "file" || t.binary) continue;
    const s = stateOf(t);
    seen.add(t.path.toLowerCase());
    for (const l of bookmarkLines(s)) items.push({ path: t.path, line: l, text: s.doc.line(l).text.trim() });
  }
  for (const [key, { path, lines }] of Object.entries(all))
    if (!seen.has(key)) for (const l of lines) items.push({ path, line: l, text: "" });
  if (!items.length) { status.textContent = "No bookmarks. Ctrl+F2 adds one on the cursor line."; return; }
  const root = (rootDir ?? "").replace(/[\\/]+$/, "").toLowerCase();
  const rel = (p) => (root && p.toLowerCase().startsWith(root + "\\") ? p.slice(root.length + 1) : p);
  quickPick({
    placeholder: "Go to bookmark",
    items: items.map((b) => ({ label: `${rel(b.path)}:${b.line}`, detail: b.text, filterText: `${rel(b.path)}:${b.line} ${b.text}`, ...b })),
    onPick: (b) => openAtLine(b.path, b.line),
  });
}
function clearBookmarksInFile() {
  const [t, v] = focusedText();
  if (!t || t.kind !== "file") return;
  v.dispatch(clearBookmarksSpec());
  status.textContent = "Bookmarks cleared in " + baseName(t.path);
}

// ---------------------------------------------------------------- branch switcher
// Clicking the branch name at the bottom of the sidebar lists local branches
// (latest commit first) and remote branches without a local tracking branch.
$("gitbar").onclick = pickBranch;
$("gitbar").style.cursor = "pointer";
async function pickBranch() {
  const root = rootDir;
  if (!root) return;
  let data;
  try { data = await invoke("git_branches", { root }); }
  catch (e) { status.textContent = "Cannot list branches: " + e; return; }
  if (root !== rootDir) return;
  const local = data.branches.filter((b) => !b.remote).sort((a, b) => b.time - a.time);
  const tracked = new Set(local.map((b) => b.upstream).filter(Boolean));
  const localNames = new Set(local.map((b) => b.name));
  const remote = data.branches.filter((b) => b.remote && !tracked.has(b.name)).sort((a, b) => b.time - a.time);
  const items = [
    ...local.map((b) => ({ label: (b.name === data.head ? "● " : "   ") + b.name, filterText: b.name, detail: b.subject, hint: b.name === data.head ? "current" : "", b })),
    ...remote.map((b) => ({ label: "   " + b.name, filterText: b.name, detail: b.subject, hint: "remote", b })),
  ];
  quickPick({ items, placeholder: `Switch branch (current: ${data.head})`, onPick: async ({ b }) => {
    if (!b.remote && b.name === data.head) return;
    const name = b.remote ? b.name.slice(b.name.indexOf("/") + 1) : b.name;
    status.textContent = `Switching to ${name}...`;
    try {
      if (!b.remote || localNames.has(name)) await invoke("git_checkout", { root, branch: name });
      else await invoke("git_create_branch", { root, name, start: b.name, track: true });
      status.textContent = `Switched to ${name}` + (tabs.concat(rtabs).some((t) => t.dirty) ? ". Tabs with unsaved edits kept their text and may differ from the files on disk." : ".");
    } catch (e) {
      status.textContent = `Checkout failed: ${String(e).split("\n")[0]} (see Git Graph > Output)`;
    }
    watchBranch(root);
  } });
}

// ---------------------------------------------------------------- Ctrl+Tab
// Hold Ctrl and press Tab to step through the pane's tabs, most recently used
// first; releasing Ctrl switches. A quick Ctrl+Tab returns to the previous tab.
let tabSwitch = null;
function startTabSwitch(back) {
  const right = focusRight;
  const list = (right ? rmru : mru).filter((t) => (right ? rtabs : tabs).includes(t));
  for (const t of right ? rtabs : tabs) if (!list.includes(t)) list.push(t);
  if (list.length < 2) return;
  const label = (t) => t.kind === "browser" ? t.title || t.path : t.kind === "diff" ? t.path : baseName(t.path);
  const items = list.map((t) => ({ label: label(t), detail: t.kind === "file" ? parentDir(t.path) : "", hint: t.dirty ? "●" : "", t }));
  tabSwitch = quickPick({ items, noInput: true, selected: back ? list.length - 1 : 1,
    onPick: (it) => { tabSwitch = null; if (right) activateRight(it.t); else activate(it.t); },
    onCancel: () => (tabSwitch = null) });
}
window.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && e.ctrlKey && !e.altKey) {
    e.preventDefault(); e.stopPropagation();
    if (tabSwitch) tabSwitch.move(e.shiftKey ? -1 : 1);
    else startTabSwitch(e.shiftKey);
  } else if (tabSwitch && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); tabSwitch.cancel(); tabSwitch = null; }
  else if (tabSwitch && (e.key === "ArrowDown" || e.key === "ArrowUp")) { e.preventDefault(); e.stopPropagation(); tabSwitch.move(e.key === "ArrowDown" ? 1 : -1); }
}, true);
window.addEventListener("keyup", (e) => { if (tabSwitch && e.key === "Control") { const s = tabSwitch; tabSwitch = null; s.accept(); } }, true);
window.addEventListener("blur", () => { if (tabSwitch) { tabSwitch.cancel(); tabSwitch = null; } });

// ---------------------------------------------------------------- session
// The opened folder, both panes' tabs (cursor, scroll, mode), the active tabs
// and collapsed groups are saved in localStorage and restored at startup.
// Browser and compare tabs are not restored. Unsaved edits are not kept.
const SESSION_KEY = "session";
let sessionTimer = 0, restoring = false;
function saveSessionSoon(ms = 1000) {
  if (restoring) return;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(saveSession, ms);
}
function tabEntry(t) {
  if (t.kind !== "file" && t.kind !== "note" && t.kind !== "help") return null;
  const v = viewOf(t);
  const s = stateOf(t);
  return { kind: t.kind, path: t.path, mode: t.mode, anchor: s.selection.main.anchor, head: s.selection.main.head,
    scroll: v ? v.scrollDOM.scrollTop : t.scroll ?? 0, indent: t.indent };
}
function saveSession() {
  clearTimeout(sessionTimer);
  if (restoring) return;
  const left = tabs.map(tabEntry).filter(Boolean), right = rtabs.map(tabEntry).filter(Boolean);
  const s = {
    root: rootDir, left, right,
    active: active ? left.findIndex((e) => samePath(e.path, active.path)) : -1,
    ractive: ractive ? right.findIndex((e) => samePath(e.path, ractive.path)) : -1,
    collapsed: [...collapsed], focusRight,
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
}
async function restoreSession() {
  let s;
  try { s = JSON.parse(localStorage.getItem(SESSION_KEY)); } catch {}
  if (!s?.root) return;
  restoring = true;
  let skipped = 0;
  try {
    if (!(await openFolderPath(s.root, { keepTabs: true }))) return;
    const read = (e) => (e.kind === "file" && !isBinary(e.path) ? invoke("read_text", { path: e.path }) : Promise.resolve(""));
    const left = (s.left ?? []).slice(0, 50), right = (s.right ?? []).slice(0, Math.max(0, 50 - (s.left ?? []).length));
    const texts = await Promise.allSettled([...left, ...right].map(read));
    const made = new Map();
    for (const [i, e] of left.entries()) {
      const r = texts[i];
      if (e.kind === "note") { await openNote(); made.set(e, tabs.find((t) => t.kind === "note")); continue; }
      if (e.kind === "help") { openHelp(); made.set(e, tabs.find((t) => t.kind === "help")); continue; }
      if (r.status !== "fulfilled") { skipped++; continue; }
      made.set(e, addFileTab(e.path, r.value, e.mode));
    }
    for (const [j, e] of right.entries()) {
      const r = texts[left.length + j];
      if (e.kind !== "file" || r.status !== "fulfilled" || tabs.some((t) => samePath(t.path, e.path))) { if (r.status !== "fulfilled") skipped++; continue; }
      made.set(e, addRightTab(e.path, r.value, false, e.mode));
    }
    for (const [e, t] of made) {
      if (!t) continue;
      if (e.indent) {
        t.indent = e.indent;
        t.state = t.state.update({ effects: indentComp.reconfigure(indentExt(e.indent)) }).state;
      }
      const len = t.state.doc.length;
      t.state = t.state.update({ selection: { anchor: Math.min(e.anchor ?? 0, len), head: Math.min(e.head ?? 0, len) } }).state;
      t.scroll = e.scroll;
    }
    for (const k of s.collapsed ?? []) collapsed.add(k);
    const la = made.get(left[s.active]) ?? tabs[0] ?? null;
    activate(la);
    if (la) collapsed.delete(groupOf(la)?.key);
    if (rtabs.length) activateRight(made.get(right[s.ractive]) ?? rtabs[0]);
    setFocusRight(!!s.focusRight && !!rview);
    mru.length = 0; if (la) mru.push(la);
    navBackList.length = navFwdList.length = 0;
  } finally {
    restoring = false;
  }
  renderTabs();
  if (skipped) status.textContent = `${skipped} file(s) from the last session no longer exist and were skipped.`;
  saveSession();
}

// ---------------------------------------------------------------- closing the window
// With unsaved tabs: Save All / Don't Save / Cancel (auto save: just save).
let closing = false;
getCurrentWindow().onCloseRequested(async (e) => {
  e.preventDefault();
  if (closing) return;
  closing = true;
  try {
    saveSession();
    const dirty = tabs.concat(rtabs).filter((t) => t.dirty && (t.kind === "file" || t.kind === "note"));
    if (dirty.length) {
      let choice = "Save All";
      if (!settings.autoSave) {
        choice = await message(`${dirty.length} file${dirty.length > 1 ? "s have" : " has"} unsaved changes.`,
          { title: "Tiny Editor", kind: "warning", buttons: { yes: "Save All", no: "Don't Save", cancel: "Cancel" } });
      }
      if (choice === "Cancel" || !choice) return;
      if (choice === "Save All") {
        const ok = (await Promise.all(dirty.map(saveTab))).every(Boolean);
        if (!ok) return; // the status bar shows the error
      }
    }
    await getCurrentWindow().destroy();
  } finally {
    closing = false;
  }
});

// ---------------------------------------------------------------- commands
const settingCmd = (id, label, name, key, after) => ({
  id, label, key, checked: () => settings[name],
  run: () => { setSetting(name, !settings[name]); status.textContent = `${label}: ${settings[name] ? "on" : "off"}`; after?.(); },
});
const withView = (fn) => () => { const [, v] = focusedText(); if (v) fn(v); else status.textContent = "Open a text file first."; };
register(
  { id: "palette", label: "Show All Commands", key: "Ctrl+Shift+P", run: openCommandPalette, hidden: true },
  { id: "file.openFolder", label: "Open Folder...", key: "Ctrl+O", run: openFolder },
  { id: "file.recentFolder", label: "Open Recent Folder...", key: "Ctrl+R", run: openRecentFolder },
  { id: "file.save", label: "Save", key: "Ctrl+S", run: save },
  { id: "file.saveAll", label: "Save All", run: () => Promise.all(tabs.concat(rtabs).filter((t) => t.dirty).map(saveTab)) },
  { id: "file.compare", label: "Compare Active File With...", run: compareActiveWith },
  { id: "tab.close", label: "Close Tab", key: "Ctrl+W", run: () => (focusRight ? ractive && closeRightTab(ractive) : active && closeTab(active)) },
  { id: "tab.closeOthers", label: "Close Other Tabs", run: () => (focusRight ? closeRightTabs(rtabs.filter((t) => t !== ractive)) : closeTabs(tabs.filter((t) => t !== active))) },
  { id: "tab.closeAll", label: "Close All Tabs", run: () => (focusRight ? closeRightTabs(rtabs) : closeTabs(tabs)) },
  { id: "tab.reopen", label: "Reopen Closed Tab", key: "Ctrl+Shift+T", run: reopenClosed },
  { id: "tab.switch", label: "Switch Tab (Most Recently Used)", key: "Ctrl+Tab", run: () => startTabSwitchSticky() },
  { id: "view.gitGraph", label: "Git Graph", run: toggleGitGraph, checked: isGitGraphOpen },
  { id: "help.memory", label: "Show Memory Usage", run: showMemory },
  { id: "view.blame", label: "Blame", run: toggleBlame, checked: isBlameEnabled },
  { id: "view.browser", label: "New Browser Tab", run: openBrowserTab },
  { id: "view.note", label: "Open Note", run: openNote },
  { id: "view.help", label: "Help", key: "", run: openHelp },
  { id: "view.sidebar", label: "Toggle Sidebar", key: "Ctrl+B", run: () => setSidebar(sideEl.hidden) },
  ...THEME_ORDER.map((n) => ({ id: "theme." + n, label: "Theme: " + THEMES[n].label, run: () => setTheme(n), checked: () => themeName === n })),
  settingCmd("view.wrap", "Word Wrap", "wrap", "Alt+Z"),
  settingCmd("view.whitespace", "Show Whitespace", "whitespace"),
  settingCmd("file.autoSave", "Auto Save", "autoSave", "", () => settings.autoSave && autoSaveAll()),
  settingCmd("file.trim", "Trim Trailing Whitespace on Save", "trimTrailing"),
  settingCmd("file.finalNewline", "Insert Final Newline on Save", "finalNewline"),
  { id: "edit.gotoLine", label: "Go to Line...", key: "Ctrl+G", run: withView((v) => { recordNav(); gotoLine(v); }) },
  { id: "edit.outline", label: "Go to Symbol in File...", key: "Ctrl+Shift+O", run: openOutline },
  { id: "edit.definition", label: "Go to Definition", key: "F12", run: withView((v) => goToDefinition(v, v.state.selection.main.head)) },
  { id: "edit.references", label: "Find References", key: "Shift+F12", run: withView(findReferences) },
  { id: "nav.back", label: "Go Back", key: "Alt+←", run: navBack },
  { id: "nav.forward", label: "Go Forward", key: "Alt+→", run: navForward },
  { id: "bookmark.toggle", label: "Toggle Bookmark", key: "Ctrl+F2", run: withView(toggleBookmark) },
  { id: "bookmark.next", label: "Next Bookmark", key: "F2", run: withView((v) => gotoBookmark(v, 1)) },
  { id: "bookmark.prev", label: "Previous Bookmark", key: "Shift+F2", run: withView((v) => gotoBookmark(v, -1)) },
  { id: "bookmark.list", label: "Bookmarks...", run: listBookmarks },
  { id: "bookmark.clear", label: "Clear Bookmarks in File", run: clearBookmarksInFile },
  { id: "search.files", label: "Search Files", key: "Ctrl+P", run: () => focusSearch(false) },
  { id: "search.content", label: "Search in Files", key: "Ctrl+Shift+F", run: () => focusSearch(true) },
  { id: "search.todos", label: "Show TODOs", run: showTodos },
  { id: "editor.indent", label: "Change Indentation...", run: pickIndent },
  { id: "editor.eol", label: "Change Line Endings (LF / CRLF)", run: toggleEol },
  { id: "conflict.next", label: "Next Conflict", run: () => nextConflict(1) },
  { id: "conflict.prev", label: "Previous Conflict", run: () => nextConflict(-1) },
  { id: "markdown.side", label: "Markdown: Open Preview to the Side", run: toggleSideBySide },
  { id: "git.branch", label: "Git: Switch Branch...", run: pickBranch },
);
// From the palette there is no Ctrl to release: the list stays until Enter.
function startTabSwitchSticky() {
  const right = focusRight;
  const list = (right ? rmru : mru).filter((t) => (right ? rtabs : tabs).includes(t));
  for (const t of right ? rtabs : tabs) if (!list.includes(t)) list.push(t);
  quickPick({ items: list.map((t) => ({ label: t.kind === "browser" ? t.title || t.path : t.kind === "diff" ? t.path : baseName(t.path), detail: t.kind === "file" ? parentDir(t.path) : "", t })),
    selected: 1, placeholder: "Switch to tab", onPick: (it) => (right ? activateRight(it.t) : activate(it.t)) });
}
function focusSearch(content) {
  showSidebar();
  if (contentMode !== content) setContentMode(content);
  searchBox.focus();
  searchBox.select();
}

// The "More" menu: secondary switches and actions, grouped.
$("palette").onclick = () => openCommandPalette();
$("more").onclick = (e) => {
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  popupMenu(r.left, r.bottom + 2, menuItems([
    "view.blame", "view.wrap", "view.whitespace", "file.autoSave", "file.trim", "file.finalNewline", "-",
    "file.recentFolder", "file.compare", "search.todos", "bookmark.list", "view.sidebar", "-",
    "view.help",
  ]));
};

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
// Ctrl + / Ctrl - / Ctrl 0 change the text size of the file view only (editor
// and Markdown preview) of the focused pane; the sidebar, tabs and terminal
// keep their size. The browser page zoom for these keys is suppressed. With an
// image showing on the left, the keys zoom the image instead.
const editorBaseSize = parseFloat(getComputedStyle($("editor")).fontSize) || 13;
const previewBaseSize = parseFloat(getComputedStyle($("preview")).fontSize) || 14;
const ZOOM_KEYS = { left: "fileZoom", right: "fileZoomRight" };
const clampZoom = (z) => Math.round(Math.min(3, Math.max(0.5, z)) * 10) / 10;
const zoom = {
  left: clampZoom(Number(localStorage.getItem(ZOOM_KEYS.left)) || 1),
  right: clampZoom(Number(localStorage.getItem(ZOOM_KEYS.right)) || 1),
};
function applyZoom() {
  $("editor").style.fontSize = editorBaseSize * zoom.left + "px";
  $("preview").style.fontSize = previewBaseSize * zoom.left + "px";
  reditor.style.fontSize = editorBaseSize * zoom.right + "px";
  rpreview.style.fontSize = previewBaseSize * zoom.right + "px";
  view.requestMeasure();
  rview?.requestMeasure();
}
function setFileZoom(z) {
  const side = focusRight ? "right" : "left";
  zoom[side] = clampZoom(z);
  localStorage.setItem(ZOOM_KEYS[side], zoom[side]);
  applyZoom();
}
const fileZoom = () => zoom[focusRight ? "right" : "left"];
applyZoom();

window.addEventListener("keydown", (e) => {
  // An image preview has its own zoom for these keys (imageview.js).
  const imageShown = !focusRight && !$("preview").hidden && $("preview").querySelector(".zoombar");
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !imageShown) {
    if (e.key === "=" || e.key === "+") { e.preventDefault(); setFileZoom(fileZoom() + 0.1); return; }
    if (e.key === "-" || e.key === "_") { e.preventDefault(); setFileZoom(fileZoom() - 0.1); return; }
    if (e.key === "0" && !e.shiftKey) { e.preventDefault(); setFileZoom(1); return; }
  }
  const ctrl = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  // F5 / Ctrl+R would reload the page and lose unsaved edits.
  if (e.key === "F5" || (ctrl && k === "r")) { e.preventDefault(); if (ctrl && !e.shiftKey && !e.altKey) openRecentFolder(); return; }
  if (ctrl && e.shiftKey && k === "p") { e.preventDefault(); openCommandPalette(); return; }
  if (ctrl && !e.shiftKey && !e.altKey && k === "p") { e.preventDefault(); focusSearch(false); return; }
  if (ctrl && e.shiftKey && k === "f") { e.preventDefault(); focusSearch(true); return; }
  if (ctrl && e.shiftKey && k === "o") { e.preventDefault(); openOutline(); return; }
  if (ctrl && e.shiftKey && k === "t") { e.preventDefault(); reopenClosed(); return; }
  if (ctrl && !e.shiftKey && !e.altKey && k === "b" && !e.target.closest?.(".xterm")) { e.preventDefault(); setSidebar(sideEl.hidden); return; }
  if (e.altKey && !ctrl && !e.shiftKey && k === "z") { e.preventDefault(); runCommand("view.wrap"); return; }
  if (e.altKey && !ctrl && !e.shiftKey && !e.defaultPrevented && (e.key === "ArrowLeft" || e.key === "ArrowRight") && !isQuickPickOpen()
    && !(document.activeElement instanceof HTMLInputElement) && !document.activeElement?.closest?.(".xterm")) {
    e.preventDefault();
    if (e.key === "ArrowLeft") navBack(); else navForward();
    return;
  }
  if (ctrl && !e.shiftKey && k === "o") { e.preventDefault(); openFolder(); }
  if (ctrl && k === "s") { e.preventDefault(); save(); }
  if (ctrl && k === "w") { e.preventDefault(); if (focusRight) { if (ractive) closeRightTab(ractive); } else if (active) closeTab(active); }
});

startup();

// A file or folder given on the command line (Explorer "Open with") wins over
// the last session: a folder replaces it, a file opens in a tab on top of it.
async function startup() {
  let launch = null;
  try { launch = await invoke("launch_path"); } catch {}
  if (launch?.is_dir) return void (await openFolderPath(launch.path));
  await restoreSession();
  if (launch) await openFile(launch.path);
}
