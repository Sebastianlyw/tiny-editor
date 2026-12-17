// Browser tabs. Each tab owns a native child webview (src-tauri/src/browser.rs)
// that is laid over #browserview, the empty area under the address bar. The
// webview is created when its tab is first shown, hidden while another tab,
// the git graph or nothing is shown, and closed with the tab.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const HOME = "https://www.google.com/";
const $ = (id) => document.getElementById(id);
const pane = $("browser"), viewEl = $("browserview"), urlBox = $("browserurl");
const byId = new Map();
let nextId = 1, shown = null, onChange = () => {};

// Called with the tab whenever its title, address or loading state changes.
export function onBrowserChange(fn) { onChange = fn; }

export function newBrowserTab(url = HOME) {
  const t = { kind: "browser", id: nextId++, path: url, title: "New Tab", loading: false, webview: null, visible: false, closed: false };
  byId.set(t.id, t);
  return t;
}

// Shows `t`'s page in the editor area, or hides the browser when `t` is null.
export function showBrowser(t) {
  if (shown && shown !== t) setVisible(shown, false);
  shown = t;
  pane.hidden = !t;
  if (!t) return;
  urlBox.value = t.path;
  pane.classList.toggle("loading", t.loading);
  if (t.path === HOME && !t.webview) requestAnimationFrame(() => { urlBox.focus(); urlBox.select(); });
  sync();
  requestAnimationFrame(sync); // the tab bar may appear in the same update
}

export function closeBrowser(t) {
  t.closed = true;
  byId.delete(t.id);
  if (shown === t) showBrowser(null);
  t.webview?.then(() => invoke("browser_close", { id: t.id })).catch(() => {});
}

function bounds() {
  const r = viewEl.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

function setVisible(t, on) {
  if (!t.webview || t.visible === on) return;
  t.visible = on;
  t.webview.then(() => !t.closed && invoke("browser_visible", { id: t.id, visible: on })).catch(() => {});
}

// Puts the shown tab's webview over #browserview. A zero-sized area means the
// pane is hidden (e.g. by the git graph), so the webview is hidden too.
function sync() {
  const t = shown;
  if (!t) return;
  const b = bounds();
  const on = b.width > 0 && b.height > 0;
  if (!t.webview) {
    if (!on) return;
    t.visible = true;
    t.webview = invoke("browser_open", { id: t.id, url: t.path, ...b });
    t.webview.then(() => {
      if (t.closed) invoke("browser_close", { id: t.id });
      else if (shown !== t) { t.visible = true; setVisible(t, false); }
      else sync(); // the area may have moved while the webview was created
    }, (e) => { t.title = "Cannot open page"; onChange(t, String(e)); });
    return;
  }
  if (on) t.webview.then(() => !t.closed && shown === t && invoke("browser_bounds", { id: t.id, ...b })).catch(() => {});
  setVisible(t, on);
}
new ResizeObserver(sync).observe(viewEl);
addEventListener("resize", sync);

// Typed text: a full address, a host name ("example.com", "localhost:5173")
// or otherwise a web search.
function toUrl(text) {
  const s = text.trim();
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return "http://" + s;
  if (!/\s/.test(s) && /^[^/?#]+\.[a-z]{2,}(:\d+)?([/?#]|$)/i.test(s)) return "https://" + s;
  return "https://www.google.com/search?q=" + encodeURIComponent(s);
}

function navigate(text) {
  const t = shown;
  if (!t || !text.trim()) return;
  const url = toUrl(text);
  t.path = urlBox.value = url;
  onChange(t);
  if (!t.webview) return sync();
  t.webview.then(() => invoke("browser_navigate", { id: t.id, url }))
    .catch((e) => onChange(t, "Cannot open " + url + ": " + e));
}

urlBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); navigate(urlBox.value); }
  else if (e.key === "Escape") { e.preventDefault(); urlBox.value = shown?.path ?? ""; }
});
urlBox.addEventListener("focus", () => urlBox.select());

for (const action of ["back", "forward", "reload"]) {
  $("browser" + action).onclick = () => {
    const t = shown;
    t?.webview?.then(() => invoke("browser_go", { id: t.id, action })).catch(() => {});
  };
}

listen("browser", ({ payload: { id, url, title, loading } }) => {
  const t = byId.get(id);
  if (!t) return;
  if (url != null) {
    t.path = url;
    if (t === shown && document.activeElement !== urlBox) urlBox.value = url;
  }
  if (title != null) t.title = title || t.path;
  if (loading != null) {
    t.loading = loading;
    if (t === shown) pane.classList.toggle("loading", loading);
  }
  onChange(t);
});
