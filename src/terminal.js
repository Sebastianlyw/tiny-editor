import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import "@xterm/xterm/css/xterm.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { solarizedLightTerm } from "./solarized.js";
import { tomorrowNightBlueTerm } from "./tomorrowblue.js";
import { quietLightTerm } from "./quietlight.js";

const darkTerm = { background: "#1e1e1e" };
const wrap = document.getElementById("termwrap");
const splitter = document.getElementById("splitter");
const tabsEl = document.getElementById("termtabs");
const host = document.getElementById("term");

let cwd = null;
let themeName = "dark";

const SHELLS = { pwsh: "PowerShell", bash: "Bash" };
const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7l5 5-5 5"/><path d="M12 18h7"/></svg>';
const opened = {}; // per-label counter: "Bash", "Bash 2", "claude", "claude 2", ...

// Each tab has its own xterm instance and PTY session. The first PowerShell and
// Bash tabs are permanent; tabs added with "+" can be closed.
const tabs = [];
let active = null;

// `agent`: an AI agent CLI (from pty_agents) to run in the PowerShell tab.
function createTab(kind, closable, agent = null) {
  const base = agent ?? SHELLS[kind];
  const n = (opened[base] = (opened[base] ?? 0) + 1);
  const label = base + (n > 1 ? " " + n : "");
  const el = document.createElement("div");
  el.className = "termpane";
  el.hidden = true;
  host.appendChild(el);
  const term = new Terminal({
    fontFamily: "Cascadia Mono, Consolas, monospace",
    fontSize: 13,
    cursorBlink: true,
    scrollback: 2000,
    theme: termTheme(),
    minimumContrastRatio: contrast(),
    // The search addon highlights all matches with the (proposed) decoration API.
    allowProposedApi: true,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon();
  term.loadAddon(search);
  term.open(el);
  term.registerLinkProvider(pathLinks(term));
  const tab = { kind, agent, label, closable, el, term, fit, search, id: 0, started: false, header: null };
  search.onDidChangeResults((r) => tab === active && showCount(r));

  term.onData((data) => tab.id && invoke("pty_write", { id: tab.id, data }));
  // Ctrl+C copies when text is selected, otherwise goes to the shell; Ctrl+V pastes.
  // Ctrl+F opens the terminal search. App shortcuts (Ctrl+Tab, ...) go to the app;
  // Ctrl+B stays in the terminal (shells and CLIs such as kiro-cli use it).
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey) return true;
    const k = e.key.toLowerCase();
    if (k === "c" && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return false;
    }
    if (k === "f" && !e.shiftKey && !e.altKey) { e.preventDefault(); openSearch(); return false; }
    if (k === "v") return false; // browser paste event -> xterm handles it
    if (k === "o" || k === "p" || k === "s" || k === "tab") return false; // leave app shortcuts alone
    if (e.shiftKey && (k === "f" || k === "t")) return false;
    return true;
  });

  const header = document.createElement("div");
  header.className = "termtab " + kind;
  header.title = agent ? `PowerShell running ${agent}` : label;
  header.innerHTML = ICON;
  const name = document.createElement("span");
  name.textContent = label;
  header.appendChild(name);
  if (closable) {
    const x = document.createElement("span");
    x.className = "close";
    x.textContent = "×";
    x.title = "Close terminal";
    x.onclick = (e) => { e.stopPropagation(); closeTab(tab); };
    header.appendChild(x);
    header.onauxclick = (e) => e.button === 1 && closeTab(tab);
  } else {
    header.appendChild(Object.assign(document.createElement("span"), { className: "spacer" }));
  }
  header.onclick = () => activate(tab);
  tabsEl.appendChild(header); // new tabs go to the right of the existing ones
  tab.header = header;
  tabs.push(tab);
  return tab;
}

function closeTab(tab) {
  if (!tab.closable) return;
  if (tab.id) kill(tab.id);
  tab.id = 0;
  tab.token = (tab.token ?? 0) + 1; // a start() still in flight kills its session
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  tab.term.dispose();
  tab.el.remove();
  tab.header.remove();
  if (tab === active) activate(tabs[Math.max(0, i - 1)]);
}

// A shell's first output can arrive before pty_start has returned its id. That
// includes ConPTY's cursor-position query (ESC[6n): the shell prints nothing
// until xterm answers it, so early output is held here and replayed once the
// id is known (see start()).
const early = new Map(); // id -> [text | null (= exited)]
const dead = new Set(); // sessions we killed; their late output is dropped
const EXITED = "\r\n\x1b[90m[Process exited. Click ↻ to restart]\x1b[0m\r\n";
function deliver(id, text) {
  const tab = tabs.find((t) => t.id === id);
  if (tab) tab.term.write(text ?? EXITED);
  else if (!dead.has(id)) early.set(id, [...(early.get(id) ?? []), text]);
}
function kill(id) {
  dead.add(id);
  early.delete(id);
  invoke("pty_kill", { id });
}
listen("pty-data", ({ payload: [id, text] }) => deliver(id, text));
listen("pty-exit", ({ payload: id }) => deliver(id, null));

function doFit(tab = active) {
  if (tab.el.hidden) return;
  tab.fit.fit();
  if (tab.id) invoke("pty_resize", { id: tab.id, cols: tab.term.cols, rows: tab.term.rows });
}
new ResizeObserver(() => doFit()).observe(host);

async function start(tab) {
  if (tab.id) kill(tab.id);
  tab.id = 0;
  const token = (tab.token = (tab.token ?? 0) + 1);
  tab.started = true;
  tab.term.reset();
  doFit(tab);
  try {
    const id = await invoke("pty_start", { shellKind: tab.kind, agent: tab.agent, cwd, cols: tab.term.cols, rows: tab.term.rows });
    if (token !== tab.token) return kill(id); // restarted while this one was starting
    const held = early.get(id) ?? [];
    early.delete(id);
    tab.id = id;
    for (const text of held) tab.term.write(text ?? EXITED);
  } catch (e) {
    if (token === tab.token) tab.term.write("\x1b[31mFailed to start terminal: " + e + "\x1b[0m\r\n");
  }
}

function activate(tab) {
  active = tab;
  for (const t of tabs) {
    t.el.hidden = t !== tab;
    t.header.classList.toggle("active", t === tab);
  }
  if (!tab.started) start(tab);
  else doFit(tab);
  tab.header.scrollIntoView({ block: "nearest", inline: "nearest" });
  tab.term.focus();
  if (!sbar.hidden) {
    for (const t of tabs) if (t !== tab) t.search.clearDecorations();
    find(false, true);
  }
}

/** Restart all opened shells in a new folder. */
export function startTerminal(dir = cwd) {
  cwd = dir;
  for (const t of tabs) if (t.started || t === active) start(t);
}

const TERM_THEMES = { light: solarizedLightTerm, quiet: quietLightTerm, blue: tomorrowNightBlueTerm };
const termTheme = () => TERM_THEMES[themeName] ?? darkTerm;
// Programs pick colors for dark terminals: PSReadLine prints numbers in bright
// white, which vanishes on a light background. On light themes xterm darkens
// any text below WCAG AA contrast (4.5:1, as VS Code does).
const contrast = () => (themeName === "light" || themeName === "quiet" ? 4.5 : 1);

/** `name`: "dark" | "light" | "quiet" | "blue" (see THEMES in main.js). */
export function setTerminalTheme(name) {
  themeName = name;
  for (const t of tabs) Object.assign(t.term.options, { theme: termTheme(), minimumContrastRatio: contrast() });
}

document.getElementById("termrestart").onclick = () => start(active);

// Maximize: the terminal takes over the panes and status bar above it.
const maxBtn = document.getElementById("termmax");
const MAX_ICON = maxBtn.innerHTML;
const RESTORE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>';
maxBtn.onclick = () => {
  const on = document.getElementById("main").classList.toggle("termmax");
  maxBtn.innerHTML = on ? RESTORE_ICON : MAX_ICON;
  maxBtn.title = on ? "Restore terminal" : "Maximize terminal";
  active?.term.focus();
};

// ---------------------------------------------------------------- search
// Ctrl+F in a terminal opens a search bar over its top right corner. All
// matches in the scrollback are highlighted; Enter / Shift+Enter step through
// them, Escape closes the bar and returns focus to the terminal.
const sbar = document.getElementById("termsearch");
const sinput = sbar.querySelector("input");
const scount = sbar.querySelector(".tscount");
const sopts = { caseSensitive: false, wholeWord: false, regex: false };
try { Object.assign(sopts, JSON.parse(localStorage.getItem("termSearch")) || {}); } catch {}
// Match colors per theme: [all matches, current match, overview ruler].
const SEARCH_COLORS = {
  dark: ["#623315", "#a8ac94", "#d18616"],
  light: ["#eee8d5", "#b58900", "#b58900"],
  quiet: ["#edc9d8", "#c4a000", "#c4a000"],
  blue: ["#5f4a00", "#d3a520", "#d3a520"],
};
function searchOptions(incremental) {
  const [match, activeMatch, ruler] = SEARCH_COLORS[themeName] ?? SEARCH_COLORS.dark;
  return { ...sopts, incremental, decorations: {
    matchBackground: match, matchOverviewRuler: ruler, activeMatchBackground: activeMatch,
    activeMatchBorder: "#ffffff", activeMatchColorOverviewRuler: ruler } };
}
function showCount({ resultIndex, resultCount }) {
  scount.textContent = !sinput.value ? "" : resultCount ? `${resultIndex >= 0 ? resultIndex + 1 : "?"}/${resultCount}${resultCount >= 1000 ? "+" : ""}` : "No results";
}
function find(back, incremental = false) {
  const t = active;
  if (!t || !sinput.value) { t?.search.clearDecorations(); scount.textContent = ""; return; }
  try {
    if (back) t.search.findPrevious(sinput.value, searchOptions(false));
    else t.search.findNext(sinput.value, searchOptions(incremental));
  } catch { scount.textContent = "Invalid pattern"; }
}
function openSearch() {
  sbar.hidden = false;
  const sel = active?.term.getSelection();
  if (sel && !sel.includes("\n")) sinput.value = sel;
  sinput.focus();
  sinput.select();
  if (sinput.value) find(false, true);
}
function closeSearch() {
  sbar.hidden = true;
  for (const t of tabs) t.search.clearDecorations();
  scount.textContent = "";
  active?.term.focus();
}
for (const b of sbar.querySelectorAll("[data-opt]")) {
  b.classList.toggle("on", sopts[b.dataset.opt]);
  b.onmousedown = (e) => e.preventDefault();
  b.onclick = () => {
    sopts[b.dataset.opt] = !sopts[b.dataset.opt];
    b.classList.toggle("on", sopts[b.dataset.opt]);
    localStorage.setItem("termSearch", JSON.stringify(sopts));
    find(false, true);
  };
}
sbar.querySelector("[data-prev]").onclick = () => find(true);
sbar.querySelector("[data-next]").onclick = () => find(false);
sbar.querySelector("[data-close]").onclick = closeSearch;
sinput.addEventListener("input", () => find(false, true));
sinput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); find(e.shiftKey); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSearch(); }
  else if (e.altKey && ["c", "w", "r"].includes(e.key.toLowerCase())) {
    e.preventDefault();
    sbar.querySelector(`[data-opt="${{ c: "caseSensitive", w: "wholeWord", r: "regex" }[e.key.toLowerCase()]}"]`).click();
  }
});

// ---------------------------------------------------------------- file links
// File paths printed in the terminal ("src/main.js", "C:\x\y.ts:42",
// "a/b.rs(10,5)") become links; a click opens them in the editor. main.js
// decides which text names a real file (setTerminalLinks), so prose with a
// slash or a dot stays plain text.
let links = { resolve: () => [], open: () => {} };
/** `resolve(text)` -> absolute paths; `open(paths, line, event)` opens one (or offers a choice). */
export function setTerminalLinks(l) { links = l; }

// A path candidate: a drive path or a run of path characters, then an optional
// line (":12", ":12:5", "(12,5)"). Quotes, brackets and spaces end a path.
const PATH_RE = /([A-Za-z]:[\\/][^\s"'`<>|*?()\[\]{},;:]*|[^\s"'`<>|*?()\[\]{},;:]+)(?::(\d+)(?::\d+)?|\((\d+)(?:,\s*\d+)?\))?/g;

function pathLinks(term) {
  return {
    provideLinks(y, callback) {
      const buf = term.buffer.active;
      // A long path may wrap: join the whole logical line, then map offsets back to cells.
      let first = y - 1;
      while (first > 0 && buf.getLine(first)?.isWrapped) first--;
      let last = y - 1;
      while (buf.getLine(last + 1)?.isWrapped) last++;
      let text = "";
      for (let i = first; i <= last; i++) text += buf.getLine(i).translateToString(i === last);
      const cols = term.cols;
      const cell = (o) => ({ x: (o % cols) + 1, y: first + 1 + Math.floor(o / cols) });
      const found = [];
      for (const m of text.matchAll(PATH_RE)) {
        // Trailing sentence punctuation is not part of the path.
        const raw = m[1].replace(/[.,]+$/, "");
        if (!raw || !/[\\/.]/.test(raw)) continue;
        const startOff = m.index, endOff = m.index + (raw === m[1] ? m[0].length : raw.length) - 1;
        const from = cell(startOff), to = cell(endOff);
        if (to.y < y || from.y > y) continue; // not on the row asked about
        const paths = links.resolve(raw);
        if (!paths.length) continue;
        const line = raw === m[1] ? Number(m[2] || m[3]) || 0 : 0;
        found.push({
          range: { start: from, end: to },
          text: m[0],
          decorations: { underline: true, pointerCursor: true },
          activate: (e) => links.open(paths, line, e),
        });
      }
      callback(found.length ? found : undefined);
    },
  };
}

// AI agent CLIs found on PATH when the app started (see pty_agents).
let agents = [];
invoke("pty_agents").then((a) => (agents = a)).catch(() => {});

// "+" opens a small menu (the app's shared context menu) to pick the shell.
const menu = document.getElementById("ctxmenu");
document.getElementById("termadd").onclick = (e) => {
  e.stopPropagation(); // the window click handler would close the menu at once
  menu.replaceChildren();
  const add = (text, kind, agent) => {
    const item = document.createElement("div");
    item.className = "item";
    item.textContent = text;
    item.onclick = () => { menu.hidden = true; activate(createTab(kind, true, agent)); };
    menu.appendChild(item);
  };
  for (const [kind, label] of Object.entries(SHELLS)) add("New " + label, kind, null);
  for (const agent of agents) add(`New PowerShell with ${agent}`, "pwsh", agent);
  menu.className = "";
  menu.hidden = false;
  // Open upwards from the button, right-aligned (the terminal sits at the bottom).
  const r = e.currentTarget.getBoundingClientRect();
  menu.style.left = Math.max(4, r.right - menu.offsetWidth) + "px";
  menu.style.top = Math.max(4, r.top - menu.offsetHeight - 4) + "px";
};

// Drag the splitter to resize.
splitter.addEventListener("pointerdown", (e) => {
  splitter.setPointerCapture(e.pointerId);
  const startY = e.clientY, startH = wrap.offsetHeight;
  const move = (ev) => {
    const max = wrap.parentElement.clientHeight - 100;
    wrap.style.height = Math.max(80, Math.min(max, startH - (ev.clientY - startY))) + "px";
  };
  const up = () => { splitter.removeEventListener("pointermove", move); splitter.removeEventListener("pointerup", up); };
  splitter.addEventListener("pointermove", move);
  splitter.addEventListener("pointerup", up);
});

const pwsh = createTab("pwsh", false);
const bash = createTab("bash", false);
activate(pwsh);
// Bash startup is slow (~4s with typical profile scripts); warm it up in the background.
start(bash);
