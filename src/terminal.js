import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { solarizedLightTerm } from "./solarized.js";

const darkTerm = { background: "#1e1e1e" };
const wrap = document.getElementById("termwrap");
const splitter = document.getElementById("splitter");
const tabsEl = document.getElementById("termtabs");
const host = document.getElementById("term");

let cwd = null;
let lightTheme = false;

// One tab per shell; each has its own xterm instance and PTY session.
const tabs = [
  { kind: "pwsh", label: "PowerShell" },
  { kind: "bash", label: "Bash" },
].map((t) => {
  const el = document.createElement("div");
  el.className = "termpane";
  el.hidden = true;
  host.appendChild(el);
  const term = new Terminal({
    fontFamily: "Cascadia Mono, Consolas, monospace",
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: darkTerm,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const tab = { ...t, el, term, fit, id: 0, started: false, button: null };

  term.onData((data) => tab.id && invoke("pty_write", { id: tab.id, data }));
  // Ctrl+C copies when text is selected, otherwise goes to the shell; Ctrl+V pastes.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey) return true;
    const k = e.key.toLowerCase();
    if (k === "c" && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection());
      term.clearSelection();
      return false;
    }
    if (k === "v") return false; // browser paste event -> xterm handles it
    if (k === "o" || k === "p" || k === "s") return false; // leave app shortcuts alone
    return true;
  });

  const b = document.createElement("button");
  b.textContent = t.label;
  b.onclick = () => activate(tab);
  tabsEl.appendChild(b);
  tab.button = b;
  return tab;
});
let active = tabs[0];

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
    const id = await invoke("pty_start", { shellKind: tab.kind, cwd, cols: tab.term.cols, rows: tab.term.rows });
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
    t.button.classList.toggle("active", t === tab);
  }
  if (!tab.started) start(tab);
  else doFit(tab);
  tab.term.focus();
}

/** Restart all opened shells in a new folder. */
export function startTerminal(dir = cwd) {
  cwd = dir;
  for (const t of tabs) if (t.started || t === active) start(t);
}

export function setTerminalTheme(light) {
  lightTheme = light;
  for (const t of tabs) t.term.options.theme = light ? solarizedLightTerm : darkTerm;
}

document.getElementById("termrestart").onclick = () => start(active);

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

activate(tabs[0]);
// Bash startup is slow (~4s with typical profile scripts); warm it up in the background.
start(tabs[1]);
