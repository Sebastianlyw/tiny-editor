// Git graph panel: shows the commit graph of the opened folder's repository
// over the editor area, with a branch list for checkout, create and delete.
// Inspired by vscode-git-graph; written from scratch (git runs in the backend).
import { invoke } from "@tauri-apps/api/core";
import { ask } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { setIcon } from "./fileicons.js";
import { diffView } from "./diffview.js";

const ROW = 24, LANE = 14;
const COLORS = ["#4fc3f7", "#81c784", "#ffb74d", "#e57373", "#ba68c8", "#4db6ac", "#f06292", "#aed581", "#7986cb", "#ffd54f"];

const mainEl = document.getElementById("main");
const panel = document.getElementById("gitpanel");
const menu = document.getElementById("ctxmenu");
let root = null, data = null, busy = false, onChange = () => {};
// dataRoot: the repository folder that supplied `data` and `changes`. Actions
// capture it when they start (before any dialog), so a selection is always
// applied to the repository it came from. loadSeq drops late responses.
let dataRoot = null, loadSeq = 0, cancelPrompt = null;

panel.innerHTML = `
  <div class="gbar">
    <b>Git Graph</b><span class="ghead"></span><span class="gmsg"></span>
    <span style="flex:1"></span>
    <button data-act="changes">Changes</button>
    <button data-act="fetch" title="Download updates from all remotes (git fetch --all --prune)">Fetch</button>
    <button data-act="pull" title="Pull the tracked remote branch into the current branch">Pull</button>
    <button data-act="push" title="Push the current branch to its tracked remote branch (or to origin with --set-upstream)">Push</button>
    <button data-act="close" class="gclose" title="Close Git Graph">x</button>
  </div>
  <div class="gbody"><div class="gbranches"></div><div class="gbsplit" title="Drag to resize"></div><div class="gbtoggle"></div><div class="glogwrap">
    <div class="gfilter"><input class="gftext" placeholder="Filter commits: message, hash or ref" spellcheck="false">
      <select class="gfauthor" title="Filter by author"><option value="">All authors</option></select>
      <span class="gfcount"></span><button class="gfclear" title="Clear filters">x</button></div><div class="glog"></div>
    <div class="gdetail" hidden><div class="gdsplit"></div>
      <div class="gdleft"><div class="gcolsplit"></div><div class="gdinfo"></div><div class="growsplit gdisplit"></div><div class="gdfhead"></div><div class="gdfiles"></div></div>
      <div class="gddiff"></div></div></div>
    <div class="gchanges" hidden>
      <div class="gcfiles"><div class="gcolsplit"></div>
        <div class="gcpane" data-staged="1"><div class="gchead"><button data-back title="Back to the commit graph">◂ Graph</button><span class="gctitle"></span><span style="flex:1"></span>
          <button data-all>Unstage All</button><button data-sel>Unstage Selected</button></div><div class="gclist"></div></div>
        <div class="growsplit gcpsplit"></div>
        <div class="gcpane" data-staged=""><div class="gchead"><span class="gctitle"></span><span style="flex:1"></span>
          <button data-all>Stage All</button><button data-sel>Stage Selected</button></div><div class="gclist"></div></div>
      </div>
      <div class="gcdiff"><div class="gcempty">Select a file to view the diff</div></div>
      <div class="gccommit"><textarea placeholder="Commit message" spellcheck="false"></textarea>
        <div class="gcopts"><label><input type="checkbox" data-push> <span class="gcpushlabel">Push changes immediately</span></label>
          <label><input type="checkbox" data-amend> Amend latest commit</label>
          <label><input type="checkbox" data-noverify> no-verify</label><span style="flex:1"></span><button data-commit>Commit</button></div></div>
    </div></div>
  <div class="gout collapsed"><div class="gosplit"></div>
    <div class="gohead"><span class="gochev">▸</span><b>Output</b><span class="gosum"></span><span style="flex:1"></span>
      <label title="Open this panel when a git command fails"><input type="checkbox" data-oauto> Open on error</label><button data-oclear>Clear</button></div>
    <div class="golist"></div></div>
  <div class="gdialog" hidden><div><div class="gtitle"></div><input spellcheck="false">
    <div class="gbtns"><button data-ok>OK</button><button data-cancel>Cancel</button></div></div></div>`;
const q = (s) => panel.querySelector(s);
const msgEl = q(".gmsg"), headEl = q(".ghead"), branchesEl = q(".gbranches"), logEl = q(".glog");

// The branch column collapses to a thin strip on the left; the choice is remembered.
const bodyEl = q(".gbody"), branchToggle = q(".gbtoggle");
function setBranchesHidden(hidden) {
  bodyEl.classList.toggle("nobranches", hidden);
  branchToggle.textContent = hidden ? "\u203a" : "\u2039";
  branchToggle.title = hidden ? "Show branches" : "Hide branches";
  localStorage.setItem("gitBranchesHidden", hidden ? "1" : "0");
}
branchToggle.onclick = () => setBranchesHidden(!bodyEl.classList.contains("nobranches"));
setBranchesHidden(localStorage.getItem("gitBranchesHidden") === "1");

// ------------------------------------------------------------------ resizable splits
// Drags a handle; `move` gets the pointer offset from the start. `done` saves the size.
function dragSplit(handle, move, done) {
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY, start = move.begin?.();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("drag");
    const onMove = (m) => move(m.clientX - sx, m.clientY - sy, start);
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.classList.remove("drag");
      done();
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  });
}
const clamp = (v, lo, hi) => Math.min(Math.max(lo, hi), Math.max(lo, v));

// Branch column width.
{
  const saved = Number(localStorage.getItem("gitBranchesWidth"));
  if (saved) branchesEl.style.width = saved + "px";
  const move = (dx, dy, w) => { branchesEl.style.width = clamp(w + dx, 160, bodyEl.clientWidth - 300) + "px"; };
  move.begin = () => branchesEl.offsetWidth;
  dragSplit(q(".gbsplit"), move, () => localStorage.setItem("gitBranchesWidth", String(branchesEl.offsetWidth)));
}

// Left/right column split of a two-column grid (commit details, Changes).
function columnSplit(grid, left, key) {
  const saved = Number(localStorage.getItem(key));
  if (saved) grid.style.gridTemplateColumns = `${saved}px minmax(0, 1fr)`;
  const move = (dx, dy, w) => { grid.style.gridTemplateColumns = `${clamp(w + dx, 160, grid.clientWidth - 160)}px minmax(0, 1fr)`; };
  move.begin = () => left.offsetWidth;
  dragSplit(left.querySelector(".gcolsplit"), move, () => localStorage.setItem(key, String(left.offsetWidth)));
}

q(".gbar").onclick = (e) => {
  const act = e.target.closest("button")?.dataset.act;
  if (act === "close") closeGitGraph();
  else if (act === "changes") showChanges(changesEl.hidden);
  else if (act === "fetch") run("Fetching", () => invoke("git_fetch", { root }));
  else if (act === "pull") run("Pulling", () => invoke("git_pull", { root }), true);
  else if (act === "push") run("Pushing", () => invoke("git_push", { root }));
};

export const isGitGraphOpen = () => !panel.hidden;

/** Opens the panel for the repository containing `dir`. `changed` runs after a checkout. */
export function openGitGraph(dir, changed) {
  if (changed) onChange = changed;
  if (root !== dir) {
    root = dir; dataRoot = null; data = null; changes = []; diffFor = null;
    cancelPrompt?.();
    closeDetail();
    for (const p of panes) { p.selected.clear(); p.collapsed.clear(); p.anchor = null; }
    showChanges(false); logEl.replaceChildren(); clearBranches();
  }
  panel.hidden = false;
  mainEl.classList.add("git");
  load();
}

export function closeGitGraph() {
  if (panel.hidden) return;
  panel.hidden = true;
  mainEl.classList.remove("git");
  release();
}

// Frees the commit graph, branch lists, details and diffs while the panel is
// closed; opening it loads them again. The view (graph or Changes), filters
// and the Output log are kept. A running git action keeps its data.
function release() {
  if (busy) return;
  cancelPrompt?.();
  loadSeq++;
  data = null; dataRoot = null; changes = []; diffFor = null;
  closeDetail();
  logEl.replaceChildren(); clearBranches();
  for (const p of panes) { p.selected.clear(); p.anchor = null; }
  for (const el of panel.querySelectorAll(".gclist, .gddiff, .gdfiles")) el.replaceChildren();
  diffEl.innerHTML = `<div class="gcempty">Select a file to view the diff</div>`;
}

function say(text, error) {
  msgEl.textContent = text;
  msgEl.classList.toggle("err", !!error);
}

async function load() {
  if (!root) return say("Open a folder first.", true);
  const r = root, seq = ++loadSeq;
  try {
    const [graph, status] = await Promise.all([invoke("git_graph", { root: r }), invoke("git_status", { root: r }).catch(() => null)]);
    if (seq !== loadSeq) return; // a newer load, possibly of another repository, replaced this one
    data = graph; dataRoot = r;
    changes = status?.files ?? []; top = status?.top ?? r;
    say(data.commits.length >= 1000 ? "Showing the latest 1000 commits." : "");
    render(); renderOutput();
  } catch (e) {
    if (seq !== loadSeq) return;
    data = null; dataRoot = null; changes = [];
    showChanges(false); closeDetail();
    logEl.replaceChildren(); clearBranches();
    headEl.textContent = ""; renderOutput();
    say(String(e).includes("not a git repository") ? "This folder is not in a git repository." : String(e), true);
  }
}

// Runs a git action, then reloads. Only one action runs at a time.
async function run(label, action, checkout) {
  if (busy) return;
  busy = true;
  panel.classList.add("busy");
  say(label + "...");
  let error = null;
  try {
    await action();
    if (checkout) onChange();
  } catch (e) { error = String(e); }
  busy = false;
  panel.classList.remove("busy");
  if (panel.hidden) release(); else await load();
  // The full git output is in the Output panel; the bar shows the first line.
  if (error) say(error.includes("\n") ? error.slice(0, error.indexOf("\n")) + " (see Output)" : error, true);
}

// ------------------------------------------------------------------ actions
const checkout = (name, repo = dataRoot) => repo && run("Checking out " + name, () => invoke("git_checkout", { root: repo, branch: name }), true);

async function createBranch(start, fromRemote) {
  const repo = dataRoot;
  if (!repo) return;
  const suggested = fromRemote ? start.slice(start.indexOf("/") + 1) : "";
  const label = start === "HEAD" ? "New branch from HEAD" : "New branch from " + (fromRemote || isBranch(start) ? start : start.slice(0, 8));
  const name = await prompt(label, suggested);
  if (!name) return;
  run("Creating " + name, () => invoke("git_create_branch", { root: repo, name, start, track: fromRemote }), true);
}

async function deleteLocal(name) {
  const repo = dataRoot;
  if (!repo || !(await ask(`Delete local branch "${name}"?`, { kind: "warning" }))) return;
  if (busy) return;
  try { await invoke("git_delete_branch", { root: repo, name, force: false }); return load(); }
  catch (e) {
    if (!/not fully merged/i.test(String(e))) return say(String(e), true);
  }
  if (await ask(`"${name}" is not fully merged. Its unmerged commits may be lost. Force delete?`, { kind: "warning" }))
    run("Deleting " + name, () => invoke("git_delete_branch", { root: repo, name, force: true }));
}

async function deleteRemote(name) {
  const repo = dataRoot;
  if (!repo || !(await ask(`Delete "${name}" on the remote server? This affects everyone using that remote.`, { kind: "warning" }))) return;
  run("Deleting " + name, () => invoke("git_delete_remote_branch", { root: repo, remoteBranch: name }));
}

const isBranch = (n) => data?.branches.some((b) => b.name === n);
const localFor = (remote) => data.branches.find((b) => !b.remote && b.upstream === remote);

function branchMenu(e, b) {
  const items = [];
  if (b.remote) {
    const local = localFor(b.name);
    if (local) items.push([`Checkout "${local.name}"`, () => checkout(local.name)]);
    items.push(["Checkout as New Local Branch...", () => createBranch(b.name, true)]);
    items.push(["Delete Remote Branch...", () => deleteRemote(b.name)]);
  } else {
    if (b.name !== data.head) items.push(["Checkout", () => checkout(b.name)]);
    items.push(["New Branch from Here...", () => createBranch(b.name, false)]);
    // Git cannot delete the checked-out branch; show why instead of hiding the option.
    if (b.name !== data.head) items.push(["Delete Branch...", () => deleteLocal(b.name)]);
    else items.push(["Delete Branch... (switch to another branch first)", null]);
  }
  showMenu(e, items);
}

function commitMenu(e, c) {
  showMenu(e, [
    ["New Branch from This Commit...", () => createBranch(c.hash, false)],
    ["Copy Commit Hash", () => navigator.clipboard.writeText(c.hash)],
    null,
    [`Show Only Commits by ${c.author}`, () => { fAuthor.value = c.author; applyFilter(); }],
  ]);
}

function showMenu(e, items) {
  e.preventDefault();
  e.stopPropagation();
  menu.replaceChildren();
  for (const entry of items) {
    if (!entry) { const sep = document.createElement("div"); sep.className = "sep"; menu.appendChild(sep); continue; }
    const [label, act] = entry;
    const item = document.createElement("div");
    item.className = "item";
    item.textContent = label;
    if (act) item.onclick = () => { menu.hidden = true; act(); };
    else { item.classList.add("disabled"); item.onclick = (e) => e.stopPropagation(); }
    menu.appendChild(item);
  }
  menu.className = "";
  menu.hidden = false;
  menu.style.left = Math.min(e.clientX, innerWidth - menu.offsetWidth - 4) + "px";
  menu.style.top = Math.min(e.clientY, innerHeight - menu.offsetHeight - 4) + "px";
}

// Small in-panel text prompt. Resolves to the trimmed text, or null on cancel.
function prompt(title, value) {
  const dlg = q(".gdialog"), input = dlg.querySelector("input");
  dlg.querySelector(".gtitle").textContent = title;
  input.value = value;
  dlg.hidden = false;
  input.focus();
  input.select();
  return new Promise((resolve) => {
    const done = (v) => { dlg.hidden = true; dlg.onclick = input.onkeydown = cancelPrompt = null; resolve(v?.trim() || null); };
    cancelPrompt = () => done(null);
    dlg.onclick = (e) => {
      if (e.target.closest("[data-ok]")) done(input.value);
      else if (e.target.closest("[data-cancel]") || e.target === dlg) done(null);
    };
    input.onkeydown = (e) => {
      if (e.key === "Enter") done(input.value);
      else if (e.key === "Escape") { e.stopPropagation(); done(null); }
    };
  });
}

// ------------------------------------------------------------------ rendering
function render() {
  headEl.textContent = data.head === "HEAD" ? "detached HEAD" : "on " + data.head;
  renderBranches();
  renderLog();
  renderChanges();
}

// Local and remote sections, each collapsible with its own filter.
// The section state survives reloads; the lists are rebuilt from `data`.
const sections = [false, true].map((remote) => {
  const sec = document.createElement("div");
  sec.className = "gsection";
  const head = document.createElement("div");
  head.className = "gsec";
  const title = document.createElement("span");
  title.className = "gsectitle";
  const filter = document.createElement("input");
  filter.placeholder = "Search name or author";
  filter.spellcheck = false;
  const list = document.createElement("div");
  list.className = "glist";
  head.append(title, filter);
  sec.append(head, list);
  const s = { remote, sec, title, filter, list, open: true };
  title.onclick = () => { s.open = !s.open; fillSection(s); };
  filter.oninput = () => fillSection(s);
  filter.onkeydown = (e) => { if (e.key === "Escape" && filter.value) { e.stopPropagation(); filter.value = ""; fillSection(s); } };
  branchesEl.appendChild(sec);
  return s;
});

function clearBranches() {
  for (const s of sections) { s.list.replaceChildren(); s.title.textContent = (s.remote ? "Remote" : "Local"); }
}

function renderBranches() {
  for (const s of sections) fillSection(s);
}

// "5 minutes ago", "3 days ago", ...
function timeAgo(sec) {
  if (!sec) return "";
  const s = Math.max(0, Date.now() / 1000 - sec);
  for (const [n, unit] of [[31536000, "year"], [2592000, "month"], [604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"]]) {
    const v = Math.floor(s / n);
    if (v >= 1) return `${v} ${unit}${v > 1 ? "s" : ""} ago`;
  }
  return "just now";
}

function fillSection(s) {
  if (!data) return;
  const all = data.branches.filter((b) => b.remote === s.remote);
  // Local: newest tip first. Remote: by name (as git lists them).
  if (!s.remote) all.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
  const words = s.filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = all.filter((b) => words.every((w) => (b.name + "\n" + b.author).toLowerCase().includes(w)));
  const count = words.length ? `${shown.length}/${all.length}` : all.length;
  s.title.textContent = `${s.open ? "▾" : "▸"} ${s.remote ? "Remote" : "Local"} (${count})`;
  s.sec.classList.toggle("closed", !s.open);
  s.filter.hidden = !s.open;
  const frag = document.createDocumentFragment();
  if (s.open) for (const b of shown) {
    const current = !s.remote && b.name === data.head;
    const el = document.createElement("div");
    el.className = "item gbranch" + (current ? " active" : "");
    const top = document.createElement("div");
    const name = document.createElement("span");
    name.className = "gbname";
    name.textContent = (current ? "● " : "") + b.name;
    const meta = document.createElement("span");
    meta.className = "gbmeta";
    meta.textContent = (b.upstream ? `${b.behind}↓ ${b.ahead}↑ • ` : "") + timeAgo(b.time);
    top.append(name, meta);
    const sub = document.createElement("div");
    sub.className = "gbsub";
    sub.textContent = [b.author, b.hash, b.subject].filter(Boolean).join(" • ");
    el.append(top, sub);
    el.title = b.name + (current ? " (current branch)" : "")
      + (b.upstream ? "\nUpstream: " + b.upstream : "")
      + (b.time ? "\nLast commit: " + new Date(b.time * 1000).toLocaleString() : "")
      + "\nRight-click for actions.";
    el.oncontextmenu = (e) => branchMenu(e, b);
    frag.appendChild(el);
  }
  s.list.replaceChildren(frag);
}

// Assigns each commit a lane and records the line segments of each row.
// Lanes stay where they are until their branch line ends (no compaction).
function layout(commits) {
  const lanes = []; // hash each lane is waiting for, or null
  const rows = [];
  for (const c of commits) {
    const top = lanes.slice();
    let lane = lanes.indexOf(c.hash);
    if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; }
    // Other lanes waiting for this commit end here (branches that merge into it).
    for (let j = 0; j < lanes.length; j++) if (j !== lane && lanes[j] === c.hash) lanes[j] = null;
    lanes[lane] = c.parents[0] ?? null;
    const down = c.parents[0] ? [lane] : [];
    for (const p of c.parents.slice(1)) {
      let k = lanes.indexOf(p);
      if (k < 0) { k = lanes.indexOf(null); if (k < 0) k = lanes.length; lanes[k] = p; }
      down.push(k);
    }
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    rows.push({ lane, top, bottom: lanes.slice(), down, hash: c.hash });
  }
  return rows;
}

const x = (l) => LANE / 2 + l * LANE;
const color = (l) => COLORS[l % COLORS.length];

function rowSvg(r, width) {
  const m = ROW / 2, parts = [];
  for (let j = 0; j < r.top.length; j++) {
    const h = r.top[j];
    if (!h) continue;
    if (h === r.hash) parts.push(`<path d="M${x(j)} 0C${x(j)} ${m / 2} ${x(r.lane)} ${m / 2} ${x(r.lane)} ${m}" stroke="${color(j)}"/>`);
    else if (r.bottom[j] === h) parts.push(`<path d="M${x(j)} 0V${ROW}" stroke="${color(j)}"/>`);
  }
  for (const k of r.down) {
    const c = color(k === r.lane ? r.lane : k);
    parts.push(`<path d="M${x(r.lane)} ${m}C${x(r.lane)} ${m * 1.5} ${x(k)} ${m * 1.5} ${x(k)} ${ROW}" stroke="${c}"/>`);
  }
  parts.push(`<circle cx="${x(r.lane)}" cy="${m}" r="4" fill="${color(r.lane)}"/>`);
  return `<svg width="${width}" height="${ROW}" fill="none" stroke-width="2">${parts.join("")}</svg>`;
}

function renderLog() {
  changesBtn.textContent = `Changes (${changes.length})`;
  const rows = layout(data.commits);
  const width = LANE * Math.max(1, ...rows.map((r) => Math.max(r.top.length, r.bottom.length, r.lane + 1)));
  const locals = new Set(data.branches.filter((b) => !b.remote).map((b) => b.name));
  const remotes = new Map(data.branches.filter((b) => b.remote).map((b) => [b.name, b]));
  const frag = document.createDocumentFragment();
  if (changes.length) {
    const row = document.createElement("div");
    row.className = "grow guncommitted";
    row.textContent = `● Uncommitted changes (${changes.length})`;
    row.title = "Click to stage files and commit";
    row.dataset.uncommitted = "1";
    row.onclick = () => showChanges(true);
    frag.appendChild(row);
  }
  data.commits.forEach((c, i) => {
    const row = document.createElement("div");
    row.className = "grow";
    const graph = document.createElement("span");
    graph.className = "ggraph";
    graph.innerHTML = rowSvg(rows[i], width);
    const msg = document.createElement("span");
    msg.className = "gsubj";
    for (const ref of c.refs) {
      const isHead = ref.startsWith("HEAD -> ");
      const name = isHead ? ref.slice(8) : ref;
      if (name === "HEAD" || name.endsWith("/HEAD")) continue;
      const badge = document.createElement("span");
      badge.textContent = name.replace(/^tag: /, "");
      if (name.startsWith("tag: ")) badge.className = "gref tag";
      else if (locals.has(name)) {
        badge.className = "gref" + (isHead ? " head" : "");
        badge.title = (isHead ? "Current branch. " : "") + "Right-click for actions.";
        badge.oncontextmenu = (e) => branchMenu(e, { name, remote: false });
      } else if (remotes.has(name)) {
        badge.className = "gref remote";
        badge.title = "Right-click for options";
        badge.oncontextmenu = (e) => branchMenu(e, remotes.get(name));
      } else badge.className = "gref";
      badge.style.borderColor = color(rows[i].lane);
      msg.appendChild(badge);
    }
    msg.append(c.subject);
    const author = document.createElement("span");
    author.className = "gauth";
    author.textContent = c.author;
    const date = document.createElement("span");
    date.className = "gdate";
    date.textContent = new Date(c.time * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
    const hash = document.createElement("span");
    hash.className = "ghash";
    hash.textContent = c.hash.slice(0, 8);
    row.title = c.hash;
    row.dataset.hash = c.hash;
    row.dataset.author = c.author;
    row.dataset.text = (c.subject + "\n" + c.hash + "\n" + c.refs.join("\n")).toLowerCase();
    if (c.hash === selHash) row.classList.add("sel");
    row.append(graph, msg, author, date, hash);
    row.onclick = () => selectCommit(c.hash);
    row.oncontextmenu = (e) => commitMenu(e, c);
    frag.appendChild(row);
  });
  if (!data.commits.length) {
    const empty = document.createElement("div");
    empty.className = "gsec";
    empty.textContent = "No commits yet.";
    frag.appendChild(empty);
  }
  logEl.replaceChildren(frag);
  fillAuthors();
  applyFilter();
  // A selected commit that left the graph (amended, branch deleted) closes its details.
  if (selHash && !data.commits.some((c) => c.hash === selHash)) closeDetail();
}

// ------------------------------------------------------------------ commit filter
// Filters the loaded commits by text (subject, hash, refs) and author. While a
// filter is active the graph lines are hidden, since the shown rows are no
// longer adjacent. Filters are kept across reloads.
const fText = q(".gftext"), fAuthor = q(".gfauthor"), fCount = q(".gfcount"), fClear = q(".gfclear");

function fillAuthors() {
  const counts = new Map();
  for (const c of data.commits) counts.set(c.author, (counts.get(c.author) || 0) + 1);
  const cur = fAuthor.value;
  const opts = [new Option("All authors", "")];
  for (const a of [...counts.keys()].sort((a, b) => a.localeCompare(b))) opts.push(new Option(`${a} (${counts.get(a)})`, a));
  if (cur && !counts.has(cur)) opts.push(new Option(`${cur} (0)`, cur));
  fAuthor.replaceChildren(...opts);
  fAuthor.value = cur;
}

function applyFilter() {
  const words = fText.value.toLowerCase().split(/\s+/).filter(Boolean), author = fAuthor.value;
  const active = !!(words.length || author);
  let shown = 0, total = 0;
  for (const row of logEl.children) {
    if (row.dataset.uncommitted) { row.hidden = active; continue; }
    if (!row.dataset.hash) continue;
    total++;
    const ok = (!author || row.dataset.author === author) && words.every((w) => row.dataset.text.includes(w));
    row.hidden = !ok;
    if (ok) shown++;
  }
  logEl.classList.toggle("filtered", active);
  fCount.textContent = active ? `${shown} of ${total}` : "";
  fClear.hidden = !active;
}

let filterTimer = 0;
fText.oninput = () => { clearTimeout(filterTimer); filterTimer = setTimeout(applyFilter, 120); };
fText.onkeydown = (e) => { if (e.key === "Escape" && fText.value) { e.stopPropagation(); fText.value = ""; applyFilter(); } };
fAuthor.onchange = applyFilter;
fClear.onclick = () => { fText.value = ""; fAuthor.value = ""; applyFilter(); };
fClear.hidden = true;

// ------------------------------------------------------------------ commit details
// Clicking a commit opens its message, changed files and per-file diff below
// the graph. Commits are immutable, so reloads keep the loaded details.
const logWrap = q(".glogwrap"), detailEl = q(".gdetail"), infoEl = q(".gdinfo"), dfHead = q(".gdfhead"), dfList = q(".gdfiles"), cdiffEl = q(".gddiff");
let selHash = null, detail = null, detailSeq = 0, cdiffSeq = 0;
detailEl.style.height = (Number(localStorage.getItem("gitDetailHeight")) || 340) + "px";

function markSelected() {
  for (const r of logEl.querySelectorAll(".grow.sel")) r.classList.remove("sel");
  if (selHash) logEl.querySelector(`.grow[data-hash="${selHash}"]`)?.classList.add("sel");
}

function selectCommit(hash) {
  if (hash === selHash) return closeDetail();
  selHash = hash;
  markSelected();
  loadDetail();
}

function closeDetail() {
  selHash = null; detail = null;
  detailSeq++; cdiffSeq++;
  detailEl.hidden = true;
  markSelected();
}

async function loadDetail() {
  const seq = ++detailSeq, repo = dataRoot, hash = selHash;
  if (!repo) return;
  detailEl.hidden = false;
  infoEl.textContent = "Loading...";
  dfHead.textContent = "";
  dfList.replaceChildren();
  cdiffEl.replaceChildren();
  try {
    const d = await invoke("git_commit_detail", { root: repo, hash });
    if (seq !== detailSeq) return;
    detail = { ...d, repo };
    renderDetail();
    if (d.files.length) showCommitDiff(d.files[0]);
    else cdiffEl.innerHTML = `<div class="gcempty">No file changes in this commit</div>`;
  } catch (e) {
    if (seq === detailSeq) infoEl.textContent = String(e);
  }
}

const person = (name, email) => name + (email ? ` <${email}>` : "");
const fullDate = (sec) => new Date(sec * 1000).toLocaleString(undefined, { dateStyle: "full", timeStyle: "medium" });

function renderDetail() {
  const d = detail;
  const line = (label, ...parts) => {
    const el = document.createElement("div");
    const b = document.createElement("b");
    b.textContent = label + ": ";
    el.append(b, ...parts);
    return el;
  };
  const link = (h) => {
    const a = document.createElement("span");
    a.className = "gdlink";
    a.textContent = h.slice(0, 8);
    a.title = "Show commit " + h;
    a.onclick = () => {
      selectCommit(h);
      logEl.querySelector(`.grow[data-hash="${h}"]`)?.scrollIntoView({ block: "nearest" });
    };
    return a;
  };
  const parents = d.parents.flatMap((h, i) => (i ? [", ", link(h)] : [link(h)]));
  const msg = document.createElement("div");
  msg.className = "gdmsg";
  msg.textContent = d.message;
  infoEl.replaceChildren(
    line("Commit", d.hash),
    line("Parents", ...(parents.length ? parents : ["none"])),
    line("Author", person(d.author, d.email)),
    line("Date", fullDate(d.time)),
    line("Committer", person(d.committer, d.committerEmail) + (d.commitTime !== d.time ? ", " + fullDate(d.commitTime) : "")),
    msg,
  );
  dfHead.textContent = `${d.files.length} file${d.files.length === 1 ? "" : "s"} changed`
    + (d.parents.length > 1 ? ` (compared with first parent ${d.parents[0].slice(0, 8)})` : "");
  const frag = document.createDocumentFragment();
  for (const f of d.files.slice(0, MAX_FILES)) {
    const [, col, label] = STATUS[f.status] || [f.status, "#888", f.status];
    const row = rowBase(0, false, f.orig ? `${f.orig} → ${f.path}` : f.path, false);
    row.dataset.path = f.path;
    row.title = f.path + (f.orig ? " (renamed from " + f.orig + ")" : " (" + label + ")");
    if (f.status === "D") row.querySelector(".gcname").classList.add("deleted");
    const letter = document.createElement("span");
    letter.className = "gcstat";
    letter.textContent = f.status;
    letter.style.color = col;
    row.append(letter);
    row.onclick = () => showCommitDiff(f);
    frag.appendChild(row);
  }
  if (d.files.length > MAX_FILES) {
    const more = document.createElement("div");
    more.className = "gcmore";
    more.textContent = `... ${d.files.length - MAX_FILES} more files not shown.`;
    frag.appendChild(more);
  }
  dfList.replaceChildren(frag);
}

async function showCommitDiff(f) {
  const seq = ++cdiffSeq, d = detail;
  for (const r of dfList.children) r.classList.toggle("sel", r.dataset.path === f.path);
  let text;
  try { text = await invoke("git_commit_diff", { root: d.repo, hash: d.hash, path: f.path, orig: f.orig ?? null }); }
  catch (e) { text = String(e); }
  if (seq !== cdiffSeq || d !== detail) return;
  cdiffEl.replaceChildren(diffView(f.path + (f.orig ? "  (renamed from " + f.orig + ")" : ""), text));
  cdiffEl.scrollTop = 0;
}

q(".gdsplit").onpointerdown = (e) => {
  const startY = e.clientY, startH = detailEl.offsetHeight, split = e.currentTarget;
  split.setPointerCapture(e.pointerId);
  split.onpointermove = (m) => {
    const max = Math.max(120, logWrap.clientHeight - 60);
    detailEl.style.height = Math.min(max, Math.max(100, startH + startY - m.clientY)) + "px";
  };
  split.onpointerup = () => {
    split.onpointermove = split.onpointerup = null;
    localStorage.setItem("gitDetailHeight", String(detailEl.offsetHeight));
  };
};

columnSplit(detailEl, q(".gdleft"), "gitDetailLeftWidth");

// Height of the commit info above the changed-files list.
{
  const saved = Number(localStorage.getItem("gitDetailInfoHeight"));
  if (saved) { infoEl.style.height = saved + "px"; infoEl.style.maxHeight = "none"; }
  const move = (dx, dy, h) => {
    infoEl.style.maxHeight = "none";
    infoEl.style.height = clamp(h + dy, 30, q(".gdleft").clientHeight - 60) + "px";
  };
  move.begin = () => infoEl.offsetHeight;
  dragSplit(q(".gdisplit"), move, () => localStorage.setItem("gitDetailInfoHeight", String(infoEl.offsetHeight)));
}

// ------------------------------------------------------------------ changes
// SourceTree-style staging: staged and unstaged lists, a diff of the clicked
// file, and a commit box. Selection and the diff survive reloads.
const changesEl = q(".gchanges"), diffEl = q(".gcdiff"), msgBox = q(".gccommit textarea");
const pushBox = q("[data-push]"), amendBox = q("[data-amend]"), noVerifyBox = q("[data-noverify]"), commitBtn = q("[data-commit]");
const panes = [...panel.querySelectorAll(".gcpane")].map((el) => ({
  el, staged: !!el.dataset.staged, title: el.querySelector(".gctitle"), list: el.querySelector(".gclist"),
  all: el.querySelector("[data-all]"), sel: el.querySelector("[data-sel]"), selected: new Set(), files: [], order: [], collapsed: new Set(), anchor: null,
}));
const STATUS = { M: ["M", "#e5c07b", "Modified"], A: ["+", "#98c379", "Added"], D: ["−", "#e06c75", "Deleted"], R: ["R", "#61afef", "Renamed"],
  C: ["C", "#61afef", "Copied"], T: ["T", "#e5c07b", "Type changed"], U: ["!", "#d19a66", "Conflict"], "?": ["?", "#a37acc", "Untracked"] };
let changes = [], top = null, diffFor = null, savedMsg = "";
const MAX_FILES = 2000;
const changesBtn = q("[data-act=changes]");

columnSplit(changesEl, q(".gcfiles"), "gitChangesLeftWidth");

// Staged / unstaged list split: the staged pane gets a fixed share of the column.
{
  const [stagedEl, unstagedEl] = panes.map((p) => p.el);
  const apply = (frac) => { stagedEl.style.flex = `${frac} 1 0`; unstagedEl.style.flex = `${1 - frac} 1 0`; };
  const saved = Number(localStorage.getItem("gitStagedFrac"));
  if (saved) apply(saved);
  let frac = saved || 0.5;
  const move = (dx, dy, s) => {
    const total = s.a + s.b;
    frac = clamp((s.a + dy) / total, 60 / total, 1 - 60 / total);
    apply(frac);
  };
  move.begin = () => ({ a: stagedEl.offsetHeight, b: unstagedEl.offsetHeight });
  dragSplit(q(".gcpsplit"), move, () => localStorage.setItem("gitStagedFrac", String(frac)));
}

const isConflict = (c) => c.x === "U" || c.y === "U" || (c.x === c.y && "AD".includes(c.x));
const stagedFiles = () => changes.filter((c) => !isConflict(c) && c.x !== " " && c.x !== "?").map((c) => ({ ...c, s: c.x }));
const unstagedFiles = () => changes.filter((c) => isConflict(c) || c.y !== " ").map((c) => ({ ...c, s: isConflict(c) ? "U" : c.y }));

function showChanges(on) {
  changesEl.hidden = !on;
  logWrap.hidden = on;
  if (on) renderChanges();
}

// Builds a folder tree from the pane's files. Folders with a single subfolder
// and no files merge into one row ("src\node-22"), like VS Code.
function buildTree(files) {
  const rootNode = { name: "", path: "", dirs: new Map(), files: [] };
  for (const f of files) {
    const parts = f.path.split("/");
    let n = rootNode;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (!n.dirs.has(key)) n.dirs.set(key, { name: key, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] });
      n = n.dirs.get(key);
    }
    n.files.push(f);
  }
  const compact = (n) => {
    for (const d of n.dirs.values()) {
      let c = d;
      while (c.files.length === 0 && c.dirs.size === 1) {
        const only = [...c.dirs.values()][0];
        c = { ...only, name: c.name + "\\" + only.name };
      }
      if (c !== d) n.dirs.set(d.name, c);
      compact(c);
    }
  };
  compact(rootNode);
  return rootNode;
}

const filesUnder = (n) => [...n.files, ...[...n.dirs.values()].flatMap(filesUnder)];
const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

function renderChanges() {
  if (changesEl.hidden) return;
  panes[0].files = stagedFiles();
  panes[1].files = unstagedFiles();
  for (const p of panes) {
    const paths = new Set(p.files.map((f) => f.path));
    for (const s of p.selected) if (!paths.has(s)) p.selected.delete(s);
    p.title.textContent = `${p.staged ? "Staged" : "Unstaged"} files (${p.files.length})`;
    p.all.disabled = !p.files.length;
    p.sel.disabled = !p.selected.size;
    p.order = [];
    const frag = document.createDocumentFragment();
    const tree = buildTree(p.files.slice(0, MAX_FILES));
    const walk = (n, depth) => {
      for (const d of [...n.dirs.values()].sort(byName)) {
        const open = !p.collapsed.has(d.path);
        frag.appendChild(dirRow(p, d, depth, open));
        if (open) walk(d, depth + 1);
      }
      for (const f of n.files.slice().sort((a, b) => a.path.localeCompare(b.path))) frag.appendChild(fileRow(p, f, depth));
    };
    walk(tree, 0);
    if (p.files.length > MAX_FILES) {
      const more = document.createElement("div");
      more.className = "gcmore";
      more.textContent = `... ${p.files.length - MAX_FILES} more files not shown. Add build output to .gitignore, or use Stage All.`;
      frag.appendChild(more);
    }
    p.list.replaceChildren(frag);
  }
  const branch = data?.branches.find((b) => !b.remote && b.name === data.head);
  q(".gcpushlabel").textContent = branch?.upstream ? "Push changes immediately to " + branch.upstream : "Push changes immediately";
  pushBox.disabled = !branch?.upstream;
  if (pushBox.disabled) pushBox.checked = false;
  updateCommitBtn();
  // Refresh the diff, or clear it when the file left this list.
  const pane = diffFor && panes.find((p) => p.staged === diffFor.staged);
  const file = pane?.files.find((f) => f.path === diffFor.path);
  if (file) showDiff(pane, file); else clearDiff();
}

function rowBase(depth, isDir, name, open) {
  const row = document.createElement("div");
  row.className = "item gcfile";
  row.style.paddingLeft = 6 + depth * 14 + "px";
  const chev = document.createElement("span");
  chev.className = "gcchev";
  chev.textContent = isDir ? (open ? "▾" : "▸") : "";
  const icon = document.createElement("span");
  icon.className = "ficon";
  setIcon(icon, name.split("\\").pop(), isDir, open);
  const label = document.createElement("span");
  label.className = "gcname";
  label.textContent = name;
  row.append(chev, icon, label);
  return row;
}

function stageBtn(p, paths) {
  const btn = document.createElement("button");
  btn.className = "gcbtn";
  btn.textContent = p.staged ? "−" : "+";
  btn.title = p.staged ? "Unstage" : "Stage";
  btn.onclick = (e) => { e.stopPropagation(); stage(p, paths()); };
  return btn;
}

function dirRow(p, d, depth, open) {
  const row = rowBase(depth, true, d.name, open);
  row.title = d.path;
  row.append(stageBtn(p, () => filesUnder(d).map((f) => f.path)));
  row.onclick = () => { open ? p.collapsed.add(d.path) : p.collapsed.delete(d.path); renderChanges(); };
  row.oncontextmenu = (e) => changeMenu(e, p, filesUnder(d), d.path + "/");
  return row;
}

function fileRow(p, f, depth) {
  const [sym, col, label] = STATUS[f.s] || [f.s, "#888", f.s];
  p.order.push(f);
  const row = rowBase(depth, false, f.path.split("/").pop(), false);
  if (p.selected.has(f.path)) row.classList.add("sel");
  if (diffFor?.path === f.path && diffFor.staged === p.staged) row.classList.add("active");
  if (f.s === "D") row.querySelector(".gcname").classList.add("deleted");
  const letter = document.createElement("span");
  letter.className = "gcstat";
  letter.textContent = f.s === "?" ? "U" : sym === "−" ? "D" : sym === "+" ? "A" : sym;
  letter.style.color = col;
  row.append(stageBtn(p, () => [f.path]), letter);
  row.title = f.path + (f.orig ? " (renamed from " + f.orig + ")" : " (" + label + ")");
  row.onclick = (e) => select(p, f, e);
  row.ondblclick = () => stage(p, [f.path]);
  row.oncontextmenu = (e) => {
    if (!p.selected.has(f.path)) select(p, f, {});
    changeMenu(e, p, p.files.filter((x) => p.selected.has(x.path)));
  };
  return row;
}

// Right-click menu for files (the selection) or a folder (`dir` is "a/b/").
function changeMenu(e, p, files, dir) {
  const paths = files.map((f) => f.path);
  const n = paths.length === 1 ? `"${paths[0].split("/").pop()}"` : paths.length + " files";
  const items = [];
  if (!p.staged) items.push(["Discard Changes", () => discard(files, n)]);
  items.push([p.staged ? "Unstage Changes" : "Stage Changes", () => stage(p, paths)]);
  items.push(["Stash Changes...", () => stash(paths)]);
  if (!p.staged) items.push(["Add to .gitignore", () => ignore(dir ? [dir] : paths)]);
  items.push(null);
  const one = dir ? dir.slice(0, -1) : paths.length === 1 ? paths[0] : null;
  items.push(["Reveal in File Explorer", one ? () => invoke("reveal_in_folder", { path: (top + "/" + one).replaceAll("/", "\\") }).catch((err) => say(String(err), true)) : null]);
  showMenu(e, items);
}

async function discard(files, n) {
  const repo = dataRoot;
  if (!repo) return;
  const untracked = files.filter((f) => f.s === "?").map((f) => f.path);
  const tracked = files.filter((f) => f.s !== "?").map((f) => f.path);
  const warn = untracked.length ? ` ${untracked.length} untracked file(s) will be deleted.` : "";
  if (!(await ask(`Discard changes in ${n}? This cannot be undone.${warn}`, { kind: "warning" }))) return;
  run("Discarding changes", () => invoke("git_discard", { root: repo, tracked, untracked }));
}

async function stash(paths) {
  const repo = dataRoot;
  if (!repo) return;
  const message = await prompt("Stash message", "WIP");
  if (!message) return;
  run("Stashing", () => invoke("git_stash", { root: repo, paths, message }));
}

function ignore(patterns) {
  const repo = dataRoot;
  if (repo) run("Adding to .gitignore", () => invoke("git_ignore", { root: repo, patterns }));
}

// The shift-click anchor is a path, so it stays valid when the list changes.
function select(p, f, e) {
  for (const o of panes) if (o !== p) { o.selected.clear(); o.anchor = null; }
  const i = p.order.findIndex((o) => o.path === f.path);
  const a = e.shiftKey && p.anchor != null ? p.order.findIndex((o) => o.path === p.anchor) : -1;
  if (a >= 0 && i >= 0) {
    if (!e.ctrlKey) p.selected.clear();
    for (let k = Math.min(a, i); k <= Math.max(a, i); k++) p.selected.add(p.order[k].path);
  } else if (e.ctrlKey) {
    p.selected.has(f.path) ? p.selected.delete(f.path) : p.selected.add(f.path);
    p.anchor = f.path;
  } else {
    p.selected = new Set([f.path]);
    p.anchor = f.path;
  }
  diffFor = { path: f.path, staged: p.staged };
  renderChanges();
}

const stage = (p, paths, repo = dataRoot) => repo && paths.length && run((p.staged ? "Unstaging " : "Staging ") + (paths.length === 1 ? paths[0] : paths.length + " files"),
  () => invoke(p.staged ? "git_unstage" : "git_stage", { root: repo, paths }));

for (const p of panes) {
  // "." covers every file in one git call, however many there are.
  p.all.onclick = () => {
    const repo = dataRoot;
    if (repo && p.files.length) run(p.staged ? "Unstaging all files" : "Staging all files",
      () => invoke(p.staged ? "git_unstage" : "git_stage", { root: repo, paths: ["."] }));
  };
  p.sel.onclick = () => stage(p, [...p.selected]);
}
q("[data-back]").onclick = () => showChanges(false);

function clearDiff() {
  diffFor = null;
  diffEl.innerHTML = `<div class="gcempty">Select a file to view the diff</div>`;
}

let diffSeq = 0;
async function showDiff(p, f) {
  const seq = ++diffSeq, repo = dataRoot;
  if (!repo) return;
  let text;
  try { text = await invoke("git_diff", { root: repo, path: f.path, staged: p.staged, untracked: f.s === "?" }); }
  catch (e) { text = String(e); }
  if (seq !== diffSeq || repo !== dataRoot) return;
  diffEl.replaceChildren(diffView(f.path + (p.staged ? "  (staged)" : ""), text));
}

function updateCommitBtn() {
  commitBtn.disabled = busy || !msgBox.value.trim() || (!panes[0].files.length && !amendBox.checked);
}
msgBox.oninput = updateCommitBtn;
msgBox.onkeydown = (e) => { if (e.key === "Enter" && e.ctrlKey && !commitBtn.disabled) commitBtn.click(); };

amendBox.onchange = async () => {
  if (amendBox.checked) {
    savedMsg = msgBox.value;
    const repo = dataRoot;
    try {
      if (repo && !msgBox.value.trim()) {
        const last = await invoke("git_last_message", { root: repo });
        if (repo === dataRoot && amendBox.checked && !msgBox.value.trim()) msgBox.value = last;
      }
    } catch {}
  } else msgBox.value = savedMsg;
  updateCommitBtn();
};

commitBtn.onclick = async () => {
  const message = msgBox.value, amend = amendBox.checked, noVerify = noVerifyBox.checked, push = pushBox.checked, repo = dataRoot;
  if (!repo) return;
  if (amend && !(await ask("Replace the latest commit? Do not amend a commit that is already pushed.", { kind: "warning" }))) return;
  let ok = false;
  await run(push ? "Committing and pushing" : "Committing", async () => {
    try { await invoke("git_commit", { root: repo, message, amend, noVerify, push }); ok = true; }
    catch (e) { if (String(e).startsWith("Committed")) ok = true; throw e; }
  });
  if (ok) { msgBox.value = savedMsg = ""; amendBox.checked = false; updateCommitBtn(); }
};

// Refresh the working-tree status when files change on disk, and reload
// everything when git state changes (commands run in the terminal or in other
// programs). While an action runs, the refresh waits for it to finish.
let statusTimer = 0, gitTimer = 0;
function refreshStatus() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(async () => {
    const repo = dataRoot, seq = loadSeq;
    if (!repo || panel.hidden) return;
    if (busy) return refreshStatus();
    try {
      const s = await invoke("git_status", { root: repo });
      if (repo !== dataRoot || seq !== loadSeq) return; // another load or repository replaced the data
      changes = s.files; top = s.top; renderChanges(); renderLog();
    } catch {}
  }, 300);
}
function reloadSoon() {
  clearTimeout(gitTimer);
  gitTimer = setTimeout(() => {
    if (panel.hidden) return;
    if (busy) return reloadSoon();
    clearTimeout(statusTimer); // load() also reads the status
    load();
  }, 300);
}
listen("fs-change", () => { if (!panel.hidden) refreshStatus(); });
listen("git-change", () => { if (!panel.hidden) reloadSoon(); });

window.addEventListener("focus", () => { if (!panel.hidden && !busy) load(); });

// ------------------------------------------------------------------ output
// Every repository-changing git command (see is_logged in git.rs) arrives as
// a "git-output" event. Entries stay in memory for this session and are
// shown for the repository they ran in.
const MAX_LOG = 2000;
const outEl = q(".gout"), outList = q(".golist"), outSum = q(".gosum"), outChev = q(".gochev"), autoBox = q("[data-oauto]");
let logs = [];
const norm = (p) => (p || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const isMine = (e) => { const c = norm(e.cwd); return !!root && (c === norm(root) || c === norm(top)); };

autoBox.checked = localStorage.getItem("gitOutAuto") !== "0";
autoBox.onchange = () => localStorage.setItem("gitOutAuto", autoBox.checked ? "1" : "0");
outList.style.height = (Number(localStorage.getItem("gitOutHeight")) || 180) + "px";

function setOutOpen(open) {
  outEl.classList.toggle("collapsed", !open);
  outChev.textContent = open ? "▾" : "▸";
  if (open) outList.scrollTop = outList.scrollHeight;
}

q(".gohead").onclick = (e) => {
  if (e.target.closest("button, label")) return;
  setOutOpen(outEl.classList.contains("collapsed"));
};
q("[data-oclear]").onclick = () => { logs = logs.filter((e) => !isMine(e)); renderOutput(); };

q(".gosplit").onpointerdown = (e) => {
  const startY = e.clientY, startH = outList.offsetHeight, split = e.currentTarget;
  split.setPointerCapture(e.pointerId);
  split.onpointermove = (m) => {
    const max = Math.max(60, panel.clientHeight - 160);
    outList.style.height = Math.min(max, Math.max(40, startH + startY - m.clientY)) + "px";
  };
  split.onpointerup = () => {
    split.onpointermove = split.onpointerup = null;
    localStorage.setItem("gitOutHeight", String(outList.offsetHeight));
  };
};

function entryEl(e) {
  const el = document.createElement("div");
  el.className = "goentry" + (e.ok ? "" : " err");
  const head = document.createElement("div");
  head.className = "gocmd";
  const time = document.createElement("span");
  time.className = "gotime";
  time.textContent = new Date(e.time).toLocaleTimeString([], { hour12: false });
  const cmd = document.createElement("span");
  cmd.className = "gocmdtext";
  cmd.textContent = e.cmd;
  const stat = document.createElement("span");
  stat.className = "gostat";
  stat.textContent = (e.ok ? "✓ " : "✗ ") + (e.ms < 1000 ? e.ms + " ms" : (e.ms / 1000).toFixed(1) + " s");
  head.append(time, cmd, stat);
  el.append(head);
  const text = [e.stdout, e.stderr].filter(Boolean).join("\n");
  if (text) {
    const pre = document.createElement("pre");
    pre.textContent = text;
    el.append(pre);
  }
  return el;
}

function updateSummary() {
  const last = logs.findLast(isMine);
  outSum.textContent = last ? (last.ok ? "✓ " : "✗ ") + last.cmd : "";
  outSum.classList.toggle("err", !!last && !last.ok);
}

function renderOutput() {
  outList.replaceChildren(...logs.filter(isMine).map(entryEl));
  outList.scrollTop = outList.scrollHeight;
  updateSummary();
}

listen("git-output", ({ payload }) => {
  const e = { ...payload, time: Date.now() };
  logs.push(e);
  if (logs.length > MAX_LOG) logs.splice(0, logs.length - MAX_LOG);
  if (!isMine(e)) return;
  const atEnd = outList.scrollHeight - outList.scrollTop - outList.clientHeight < 20;
  outList.append(entryEl(e));
  while (outList.childElementCount > MAX_LOG) outList.firstElementChild.remove();
  if (atEnd) outList.scrollTop = outList.scrollHeight;
  updateSummary();
  if (!e.ok && autoBox.checked && !panel.hidden) setOutOpen(true);
});