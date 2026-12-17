import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// Quiet Light, as shipped with VS Code
// (extensions/theme-quietlight in the VS Code repository).
const c = {
  bg: "#f5f5f5", fg: "#333333", comment: "#aaaaaa", selection: "#c9d0d9", lineHi: "#e4f6d4",
  gutterFg: "#6d705b", gutterActive: "#9769dc", cursor: "#54494b", widget: "#f2f2f2",
  keyword: "#4b69c6", type: "#7a3e9d", constant: "#9c5d27", func: "#aa3731", string: "#448c27",
  punct: "#777777", tag: "#4b69c6", attr: "#8190a0", invalid: "#cd3131",
};

const theme = EditorView.theme({
  "&": { color: c.fg, backgroundColor: c.bg },
  ".cm-content": { caretColor: c.cursor },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: c.cursor },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: c.selection },
  ".cm-activeLine": { backgroundColor: c.lineHi },
  ".cm-gutters": { backgroundColor: c.bg, color: c.gutterFg, border: "none" },
  ".cm-activeLineGutter": { backgroundColor: c.lineHi, color: c.gutterActive },
  ".cm-selectionMatch": { backgroundColor: "#c9d0d980" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "#c9d0d9", outline: "1px solid #adafb7" },
  ".cm-searchMatch": { backgroundColor: "#edc9d899" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "#bf9cac" },
  ".cm-foldPlaceholder": { backgroundColor: c.widget, color: c.punct, border: "none" },
  ".cm-tooltip, .cm-panels": { backgroundColor: c.widget, color: c.fg },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "#c4d9b1", color: c.fg },
}, { dark: false });

const highlight = HighlightStyle.define([
  { tag: t.comment, color: c.comment, fontStyle: "italic" },
  { tag: t.docComment, color: c.string },
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword], color: c.keyword },
  { tag: [t.operator, t.punctuation], color: c.punct },
  { tag: [t.string, t.special(t.string)], color: c.string },
  { tag: t.regexp, color: c.keyword },
  { tag: t.escape, color: c.punct },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.variableName), t.standard(t.variableName)], color: c.constant },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: c.func, fontWeight: "bold" },
  { tag: [t.typeName, t.className, t.namespace], color: c.type, fontWeight: "bold" },
  { tag: [t.variableName, t.definition(t.variableName), t.self], color: c.type },
  { tag: t.propertyName, color: c.fg },
  { tag: t.tagName, color: c.tag },
  { tag: t.attributeName, color: c.attr, fontStyle: "italic" },
  { tag: [t.meta, t.processingInstruction], color: c.comment },
  { tag: t.heading, color: c.func, fontWeight: "bold" },
  { tag: t.quote, color: c.type },
  { tag: t.list, color: c.keyword },
  { tag: t.monospace, color: c.constant },
  { tag: t.strong, fontWeight: "bold", color: c.string },
  { tag: t.emphasis, fontStyle: "italic", color: c.string },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: c.keyword, textDecoration: "underline" },
  { tag: t.inserted, color: c.string },
  { tag: t.deleted, color: "#c73d20" },
  { tag: t.changed, color: c.constant },
  { tag: t.invalid, color: c.invalid },
]);

export const quietLight = [theme, syntaxHighlighting(highlight)];

// Quiet Light sets no terminal colors, so VS Code uses its light defaults.
export const quietLightTerm = {
  background: c.bg, foreground: c.fg, cursor: c.cursor, cursorAccent: c.bg, selectionBackground: c.selection,
  black: "#000000", red: "#cd3131", green: "#00bc00", yellow: "#949800", blue: "#0451a5",
  magenta: "#bc05bc", cyan: "#0598bc", white: "#555555",
  brightBlack: "#666666", brightRed: "#cd3131", brightGreen: "#14ce14", brightYellow: "#b5ba00",
  brightBlue: "#0451a5", brightMagenta: "#bc05bc", brightCyan: "#0598bc", brightWhite: "#6b6b6b",
};
