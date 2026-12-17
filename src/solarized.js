import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// Solarized Light palette
const c = {
  base03: "#002b36", base01: "#586e75", base00: "#657b83", base1: "#93a1a1",
  base2: "#eee8d5", base3: "#fdf6e3", yellow: "#b58900", orange: "#cb4b16",
  red: "#dc322f", magenta: "#d33682", violet: "#6c71c4", blue: "#268bd2",
  cyan: "#2aa198", green: "#859900",
};

const theme = EditorView.theme({
  "&": { color: c.base00, backgroundColor: c.base3 },
  ".cm-content": { caretColor: c.base01 },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: c.base01 },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: "#e3dcc6" },
  ".cm-activeLine": { backgroundColor: "#f5efdc" },
  ".cm-gutters": { backgroundColor: c.base2, color: c.base1, border: "none" },
  ".cm-activeLineGutter": { backgroundColor: "#e6dfca", color: c.base01 },
  ".cm-selectionMatch": { backgroundColor: "#e8e2b8" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "#dcd6bf", outline: `1px solid ${c.base1}` },
  ".cm-searchMatch": { backgroundColor: "#f0e3a0" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "#eed080" },
  ".cm-foldPlaceholder": { backgroundColor: c.base2, color: c.base1, border: "none" },
  ".cm-tooltip, .cm-panels": { backgroundColor: c.base2, color: c.base01 },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: c.blue, color: c.base3 },
}, { dark: false });

const highlight = HighlightStyle.define([
  { tag: t.comment, color: c.base1, fontStyle: "italic" },
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword], color: c.green },
  { tag: [t.string, t.special(t.string), t.regexp], color: c.cyan },
  { tag: [t.number, t.bool, t.null, t.atom], color: c.magenta },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: c.blue },
  { tag: [t.definition(t.variableName), t.variableName], color: c.base00 },
  { tag: [t.typeName, t.className, t.namespace], color: c.yellow },
  { tag: [t.propertyName, t.attributeName], color: c.blue },
  { tag: [t.tagName], color: c.blue },
  { tag: [t.constant(t.variableName), t.standard(t.variableName)], color: c.orange },
  { tag: [t.operator, t.punctuation], color: c.base01 },
  { tag: [t.meta, t.processingInstruction], color: c.orange },
  { tag: t.escape, color: c.red },
  { tag: t.heading, color: c.blue, fontWeight: "bold" },
  { tag: t.strong, fontWeight: "bold" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: c.violet, textDecoration: "underline" },
  { tag: t.invalid, color: c.red },
]);

export const solarizedLight = [theme, syntaxHighlighting(highlight)];

export const solarizedLightTerm = {
  background: c.base3, foreground: c.base00, cursor: c.base01, cursorAccent: c.base3,
  selectionBackground: "#e3dcc6",
  black: "#073642", red: c.red, green: c.green, yellow: c.yellow, blue: c.blue,
  magenta: c.magenta, cyan: c.cyan, white: c.base1,
  brightBlack: c.base03, brightRed: c.orange, brightGreen: c.base01, brightYellow: c.base00,
  brightBlue: "#839496", brightMagenta: c.violet, brightCyan: c.base1, brightWhite: c.base01, // base3 would equal the background
};
