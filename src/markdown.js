import { marked } from "marked";
import DOMPurify from "dompurify";
import { convertFileSrc } from "@tauri-apps/api/core";

marked.setOptions({ gfm: true, breaks: false });

// Sanitize: a .md file must not be able to run script, since scripts here could
// call the app's file-system commands.
// Each top-level block is wrapped in <div class="mdblock" data-line="N"> (N:
// its first source line, 1-based) so the side-by-side view can sync scrolling.
export function renderMarkdown(el, text, filePath) {
  const tokens = marked.lexer(text);
  let line = 1, html = "";
  for (const tok of tokens) {
    if (tok.type !== "space") {
      const one = [tok];
      one.links = tokens.links;
      html += `<div class="mdblock" data-line="${line}">${marked.parser(one)}</div>`;
    }
    line += (tok.raw.match(/\n/g) || []).length;
  }
  el.innerHTML = DOMPurify.sanitize(html, { FORBID_TAGS: ["style", "form"] });
  // Resolve relative image paths against the .md file's folder via the asset protocol.
  const dir = filePath.replace(/[\\/][^\\/]*$/, "");
  for (const img of el.querySelectorAll("img")) {
    const src = img.getAttribute("src") || "";
    if (!src || /^(https?:|data:|blob:)/i.test(src)) continue;
    const p = /^([a-z]:|[\\/])/i.test(src) ? src : dir + "\\" + src;
    img.src = convertFileSrc(normalize(decodeURI(p)));
  }
  renderMermaid(el);
}

// Mermaid is large, so it loads only when a document contains a mermaid block.
let mermaidLib = null;
let mermaidTheme = "";
let mermaidSeq = 0;
// Rendered diagrams by theme + source, so a live re-render does not redraw
// (or flicker) diagrams that did not change. At most 50 entries.
const mermaidCache = new Map();

async function renderMermaid(el) {
  const blocks = el.querySelectorAll("pre > code.language-mermaid");
  if (!blocks.length) return;
  const token = (el._mermaidToken = {});
  const cls = document.documentElement.classList;
  const theme = (cls.contains("light") || cls.contains("quiet")) ? "default" : "dark";
  const pending = [];
  for (const code of blocks) {
    const svg = mermaidCache.get(theme + "\0" + code.textContent);
    if (svg == null) { pending.push(code); continue; }
    const div = document.createElement("div");
    div.className = "mermaid";
    div.innerHTML = svg;
    code.parentElement.replaceWith(div);
  }
  if (!pending.length) return;
  if (!mermaidLib) mermaidLib = (await import("mermaid")).default;
  if (theme !== mermaidTheme) {
    mermaidTheme = theme;
    // "strict" makes Mermaid sanitize labels and disables click handlers.
    mermaidLib.initialize({ startOnLoad: false, securityLevel: "strict", theme });
  }
  for (const code of pending) {
    if (el._mermaidToken !== token) return; // a newer render replaced this content
    const pre = code.parentElement;
    const div = document.createElement("div");
    div.className = "mermaid";
    try {
      const { svg } = await mermaidLib.render("mermaid-" + ++mermaidSeq, code.textContent);
      const key = theme + "\0" + code.textContent;
      mermaidCache.delete(key);
      mermaidCache.set(key, svg);
      if (mermaidCache.size > 50) mermaidCache.delete(mermaidCache.keys().next().value);
      if (el._mermaidToken !== token) return;
      div.innerHTML = svg;
      pre.replaceWith(div);
    } catch (err) {
      document.getElementById("dmermaid-" + mermaidSeq)?.remove();
      pre.title = "Mermaid: " + (err?.message || err);
    }
  }
}

function normalize(p) {
  const out = [];
  for (const part of p.split(/[\\/]+/)) {
    if (part === "..") out.pop();
    else if (part !== ".") out.push(part);
  }
  return out.join("\\");
}

// Never let a link navigate the app window away (both preview panes).
document.addEventListener("click", (e) => {
  const a = e.target.closest(".preview a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") || "";
  if (href.startsWith("#")) {
    document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
  }
});
