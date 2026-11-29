import { marked } from "marked";
import DOMPurify from "dompurify";
import { convertFileSrc } from "@tauri-apps/api/core";

marked.setOptions({ gfm: true, breaks: false });

// Sanitize: a .md file must not be able to run script, since scripts here could
// call the app's file-system commands.
export function renderMarkdown(el, text, filePath) {
  el.innerHTML = DOMPurify.sanitize(marked.parse(text), { FORBID_TAGS: ["style", "form"] });
  // Resolve relative image paths against the .md file's folder via the asset protocol.
  const dir = filePath.replace(/[\\/][^\\/]*$/, "");
  for (const img of el.querySelectorAll("img")) {
    const src = img.getAttribute("src") || "";
    if (!src || /^(https?:|data:|blob:)/i.test(src)) continue;
    const p = /^([a-z]:|[\\/])/i.test(src) ? src : dir + "\\" + src;
    img.src = convertFileSrc(normalize(decodeURI(p)));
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

// Never let a link navigate the app window away.
document.getElementById("preview").addEventListener("click", (e) => {
  const a = e.target.closest("a");
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute("href") || "";
  if (href.startsWith("#")) {
    document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
  }
});
