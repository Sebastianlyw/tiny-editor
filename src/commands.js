// Command table: every app action with its name and shortcut. The command
// palette (Ctrl+Shift+P) and the "More" menu both read it.
//
// A command: { id, label, key?, run(), checked?() -> bool, group? }.
import { quickPick } from "./quickpick.js";

const table = new Map();
const RECENT_KEY = "recentCommands";
let recent = [];
try { recent = JSON.parse(localStorage.getItem(RECENT_KEY)) || []; } catch {}

/** Adds (or replaces) commands. */
export function register(...cmds) {
  for (const c of cmds) table.set(c.id, c);
}

export const command = (id) => table.get(id);

/** Runs a command by id and remembers it for the palette's "recently used". */
export function runCommand(id) {
  const c = table.get(id);
  if (!c) return;
  recent = [id, ...recent.filter((r) => r !== id)].slice(0, 20);
  localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  c.run();
}

const labelOf = (c) => (c.checked ? (c.checked() ? "✓ " : "    ") : "") + c.label;

// Input without ">" is handed to this provider (files, ":line", "@symbol").
// It returns items with a run() function.
let provider = null;
export const setPaletteProvider = (fn) => (provider = fn);

/**
 * Ctrl+Shift+P opens with ">" (commands, recently used first). Deleting the
 * ">" searches files by name; ":120" goes to a line and "@name" to a symbol.
 */
export function openCommandPalette(prefix = ">") {
  const rank = (id) => { const i = recent.indexOf(id); return i < 0 ? 1e9 : i; };
  const all = [...table.values()].filter((c) => !c.hidden);
  const cmds = all
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c.id) - rank(b.c.id) || a.i - b.i)
    .map(({ c }) => ({ label: labelOf(c), filterText: c.label.toLowerCase(), hint: c.key ?? "", run: () => runCommand(c.id),
      detail: recent.includes(c.id) && rank(c.id) < 5 ? "recently used" : "" }));
  quickPick({
    value: typeof prefix === "string" ? prefix : ">",
    placeholder: "Search files by name. > commands, : go to line, @ go to symbol",
    items: (q) => {
      if (!q.startsWith(">") && provider) return provider(q);
      const words = q.slice(q.startsWith(">") ? 1 : 0).split(/\s+/).filter(Boolean);
      return cmds.filter((it) => words.every((w) => it.filterText.includes(w)));
    },
    onPick: (it) => it.run?.(),
  });
}
/** Menu entries for the given ids ("-" = separator), for popupMenu. */
export function menuItems(ids) {
  return ids.map((id) => {
    if (id === "-") return null;
    const c = table.get(id);
    return [c.menuLabel ?? c.label, () => runCommand(id), false, "", { checked: c.checked?.(), key: c.key }];
  });
}
