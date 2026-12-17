// File search query syntax. See src/helper.txt for the user-facing description.
//
//   main ts          all words must appear in the path (AND)
//   "my file"        quoted phrase (may contain spaces)
//   -test            exclude paths containing "test"
//   ext:ts,tsx  *.md file extension (comma = OR)
//   in:src           a folder in the path contains "src"
//   name:main.ts     exact file name
//   ^main            file name starts with "main"
//   path:src         path contains "src" (-path:test excludes)
//
// In content search, words, "phrases" and -word apply to the lines of the
// files; ext:, *.x, in:, name:, ^x and path: still filter the file paths.

// Index paths use "/", so path filters accept "\" too. Words that search file
// contents keep their backslashes ("C:\Dev" finds that literal text).
const slashes = (s) => s.replaceAll("\\", "/");

// `opts.keepCase`: words keep their case (case-sensitive content search).
// `opts.regex`: words are regular expressions, so "^x" is not a prefix filter.
export function parseQuery(input, opts = {}) {
  const q = { terms: [], exclude: [], ext: [], folders: [], names: [], prefixes: [], paths: [], pathExclude: [] };
  const re = /(-?)(?:"([^"]*)"?|(\S+))/g;
  let m;
  while ((m = re.exec(input))) {
    const neg = m[1] === "-";
    const orig = m[2] ?? m[3];
    if (!orig) continue;
    const tok = orig.toLowerCase();
    const word = opts.keepCase ? orig : tok;
    if (neg) {
      const v = m[2] === undefined && tok.match(/^path:(.+)$/);
      if (v) q.pathExclude.push(slashes(v[1])); else q.exclude.push(word);
      continue;
    }
    if (m[2] !== undefined) { q.terms.push(word); continue; } // quoted: literal
    let v;
    if ((v = tok.match(/^ext:(.+)$/))) q.ext.push(...v[1].split(",").filter(Boolean).map((e) => e.replace(/^\./, "")));
    else if (!opts.regex && (v = tok.match(/^\*\.(.+)$/))) q.ext.push(v[1]);
    else if ((v = tok.match(/^in:(.+)$/))) q.folders.push(slashes(v[1]).replace(/^\/|\/$/g, ""));
    else if ((v = tok.match(/^name:(.+)$/))) q.names.push(v[1]);
    else if ((v = tok.match(/^path:(.+)$/))) q.paths.push(slashes(v[1]));
    else if (!opts.regex && tok.length > 1 && tok.startsWith("^")) q.prefixes.push(tok.slice(1));
    else q.terms.push(word);
  }
  return q;
}

/**
 * Content search highlight: [start, end) ranges in `line` of the words, with
 * the same options as the Rust search (JS regex syntax differs slightly, so
 * a highlight may be missing where Rust still found the line).
 */
export function contentRanges(terms, line, { caseSensitive, wholeWord, regex } = {}) {
  const ranges = [];
  for (const t of terms) {
    let src = regex ? t : t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (wholeWord) src = `\\b(?:${src})\\b`;
    let re;
    try { re = new RegExp(src, caseSensitive ? "gu" : "giu"); } catch { continue; }
    for (const m of line.matchAll(re)) {
      if (!m[0].length) continue;
      ranges.push([m.index, m.index + m[0].length]);
      if (ranges.length > 200) break;
    }
  }
  return mergeRanges(ranges);
}

/** True when no path filter at all is given (content search then walks every file). */
export const hasPathFilter = (q) =>
  q.ext.length || q.folders.length || q.names.length || q.prefixes.length || q.paths.length || q.pathExclude.length;

export const isEmptyQuery = (q) => !q.terms.length && !q.exclude.length && !hasPathFilter(q);

/** File search: words match paths, and path: / -path: are the same as plain words / -word. */
export const fileQuery = (q) => ({ ...q, terms: [...q.terms.map(slashes), ...q.paths], exclude: [...q.exclude.map(slashes), ...q.pathExclude], paths: [], pathExclude: [] });

/** Content search: only the path filters, for narrowing the files. */
export const pathOnlyQuery = (q) => ({ ...q, terms: q.paths, exclude: q.pathExclude, paths: [], pathExclude: [] });

/** [start, end) ranges of every occurrence of `terms` in the lower-cased line `s`. */
export function lineRanges(terms, s) {
  const ranges = [];
  for (const t of terms) for (let at = s.indexOf(t); at >= 0 && t; at = s.indexOf(t, at + t.length)) ranges.push([at, at + t.length]);
  return mergeRanges(ranges);
}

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
  return mergeRanges(ranges);
}

function mergeRanges(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}
