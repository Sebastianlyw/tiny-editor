// Unified diff view, shared by Git Graph and "compare files".

/** Renders a unified diff from the first hunk on, with a sticky header. `empty`: text when there is no diff. */
export function diffView(title, text, empty = "No changes (whitespace or mode only).") {
  const pre = document.createElement("div");
  pre.className = "gcpre";
  const head = document.createElement("div");
  head.className = "gcdhead";
  head.textContent = title;
  pre.appendChild(head);
  const lines = text ? text.split("\n") : [empty];
  const hasHunk = lines.some((l) => l.startsWith("@@"));
  let started = !hasHunk;
  for (const line of lines.slice(0, 20000)) {
    // Skip the "diff --git / index / --- / +++" header before the first hunk.
    if (!started && !line.startsWith("@@")) continue;
    started = true;
    const el = document.createElement("div");
    el.className = line.startsWith("@@") ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "del" : "";
    el.textContent = line || " ";
    pre.appendChild(el);
  }
  return pre;
}
