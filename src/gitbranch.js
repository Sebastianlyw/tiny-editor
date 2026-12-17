// Shows the opened folder's git branch at the bottom of the sidebar.
// The backend reads .git/HEAD directly (no git process), so polling is cheap;
// it catches checkouts made in the terminal or in other programs. Polling
// pauses while the window is hidden.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const bar = document.getElementById("gitbar");
const nameEl = document.getElementById("gitbranch");
let root = null, shown = null, timer = 0;

async function refresh() {
  const r = root;
  if (!r) return;
  let branch = null;
  try { branch = await invoke("git_branch", { root: r }); } catch {}
  if (r !== root || branch === shown) return;
  shown = branch;
  bar.hidden = !branch;
  nameEl.textContent = branch ?? "";
  bar.title = branch ? "Git branch: " + branch : "";
}

function schedule() {
  clearInterval(timer);
  timer = root && !document.hidden ? setInterval(refresh, 2000) : 0;
}

/** Starts following the branch of `dir` (call when a folder is opened). */
export function watchBranch(dir) {
  root = dir;
  shown = undefined; // force an update even if the new folder has the same branch
  refresh();
  schedule();
}

document.addEventListener("visibilitychange", () => { schedule(); if (!document.hidden) refresh(); });
window.addEventListener("focus", refresh);
listen("git-change", refresh);
