// File search query syntax. See src/helper.txt for the user-facing description.
//
//   main ts          all words must appear in the path (AND)
//   "my file"        quoted phrase (may contain spaces)
//   -test            exclude paths containing "test"
//   ext:ts,tsx  *.md file extension (comma = OR)
//   in:src           a folder in the path contains "src"
//   name:main.ts     exact file name
//   ^main            file name starts with "main"

export function parseQuery(input) {
  const q = { terms: [], exclude: [], ext: [], folders: [], names: [], prefixes: [] };
  const re = /(-?)(?:"([^"]*)"?|(\S+))/g;
  let m;
  while ((m = re.exec(input.toLowerCase().replaceAll("\\", "/")))) {
    const neg = m[1] === "-";
    const tok = m[2] ?? m[3];
    if (!tok) continue;
    if (neg) { q.exclude.push(tok); continue; }
    if (m[2] !== undefined) { q.terms.push(tok); continue; } // quoted: literal
    let v;
    if ((v = tok.match(/^ext:(.+)$/))) q.ext.push(...v[1].split(",").filter(Boolean).map((e) => e.replace(/^\./, "")));
    else if ((v = tok.match(/^\*\.(.+)$/))) q.ext.push(v[1]);
    else if ((v = tok.match(/^in:(.+)$/))) q.folders.push(v[1].replace(/^\/|\/$/g, ""));
    else if ((v = tok.match(/^name:(.+)$/))) q.names.push(v[1]);
    else if (tok.length > 1 && tok.startsWith("^")) q.prefixes.push(tok.slice(1));
    else q.terms.push(tok);
  }
  return q;
}

export const isEmptyQuery = (q) =>
  !q.terms.length && !q.exclude.length && !q.ext.length && !q.folders.length && !q.names.length && !q.prefixes.length;

/** Returns -1 for no match, 0 = strong (all words in the file name), 1 = path match. */
export function matchPath(q, p) {
  const slash = p.lastIndexOf("/");
  const name = p.slice(slash + 1);
  for (const t of q.exclude) if (p.includes(t)) return -1;
  for (const t of q.terms) if (!p.includes(t)) return -1;
  if (q.names.length && !q.names.includes(name)) return -1;
  for (const t of q.prefixes) if (!name.startsWith(t)) return -1;
  if (q.ext.length) {
    const dot = name.lastIndexOf(".");
    if (dot < 0 || !q.ext.includes(name.slice(dot + 1))) return -1;
  }
  if (q.folders.length) {
    const dir = slash < 0 ? "" : p.slice(0, slash);
    for (const f of q.folders) {
      const ok = f.includes("/") ? ("/" + dir + "/").includes("/" + f + "/") || dir.includes(f)
                                 : dir.split("/").some((seg) => seg.includes(f));
      if (!ok) return -1;
    }
  }
  return q.terms.every((t) => name.includes(t)) ? 0 : 1;
}

/** [start, end) ranges to highlight in lower-cased path `p`. */
export function highlightRanges(q, p) {
  const nameStart = p.lastIndexOf("/") + 1;
  const ranges = [];
  const add = (t, from = 0) => {
    if (!t) return;
    let at = p.indexOf(t, Math.max(from, nameStart));
    if (at < 0) at = p.indexOf(t, from);
    if (at >= 0) ranges.push([at, at + t.length]);
  };
  q.terms.forEach((t) => add(t));
  q.prefixes.forEach((t) => p.startsWith(t, nameStart) && ranges.push([nameStart, nameStart + t.length]));
  q.names.forEach(() => ranges.push([nameStart, p.length]));
  q.ext.forEach((e) => p.endsWith("." + e) && ranges.push([p.length - e.length - 1, p.length]));
  if (q.folders.length) for (const f of q.folders) {
    const at = p.lastIndexOf(f, nameStart - 1);
    if (at >= 0 && at < nameStart) ranges.push([at, at + f.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}
