import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";

// Tomorrow Night Blue, as shipped with VS Code / Kiro IDE
// (extensions/theme-tomorrow-night-blue in the VS Code repository).
const c = {
  bg: "#002451", fg: "#ffffff", comment: "#7285b7", selection: "#003f8e", lineHi: "#00346e",
  widget: "#001c40", gutterFg: "#4f6a9a", gutterActive: "#949494", border: "#404f7d",
  red: "#ff9da4", orange: "#ffc58f", yellow: "#ffeead", green: "#d1f1a9",
  cyan: "#99ffff", blue: "#bbdaff", purple: "#ebbbff", invalid: "#a92049",
};

const theme = EditorView.theme({
  "&": { color: c.fg, backgroundColor: c.bg },
  ".cm-content": { caretColor: c.fg },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: c.fg },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection":
    { backgroundColor: c.selection },
  ".cm-activeLine": { backgroundColor: c.lineHi },
  ".cm-gutters": { backgroundColor: c.bg, color: c.gutterFg, border: "none" },
  ".cm-activeLineGutter": { backgroundColor: c.lineHi, color: c.gutterActive },
  ".cm-selectionMatch": { backgroundColor: "#ffffff1f" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "#ffffff26", outline: `1px solid ${c.border}` },
  ".cm-searchMatch": { backgroundColor: "#ffc58f40" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "#ffc58f80" },
  ".cm-foldPlaceholder": { backgroundColor: c.widget, color: c.comment, border: "none" },
  ".cm-tooltip, .cm-panels": { backgroundColor: c.widget, color: c.fg },
  ".cm-tooltip": { border: "1px solid #ffffff44" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "#ffffff60", color: c.fg },
}, { dark: true });

const highlight = HighlightStyle.define([
  { tag: t.comment, color: c.comment },
  { tag: [t.keyword, t.modifier, t.operatorKeyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword], color: c.purple },
  { tag: [t.string, t.special(t.string), t.inserted], color: c.green },
  { tag: [t.regexp, t.variableName, t.tagName, t.attributeName, t.deleted], color: c.red },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.constant(t.variableName), t.standard(t.variableName)], color: c.orange },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: c.blue },
  { tag: [t.definition(t.variableName)], color: c.red },
  { tag: [t.typeName, t.className, t.namespace], color: c.yellow },
  { tag: t.propertyName, color: c.fg },
  { tag: [t.operator, t.color], color: c.cyan },
  { tag: t.punctuation, color: c.fg },
  { tag: [t.meta, t.processingInstruction], color: c.blue },
  { tag: t.escape, color: c.orange },
  { tag: t.heading, color: c.green, fontWeight: "bold" },
  { tag: t.quote, color: c.orange },
  { tag: t.list, color: c.blue },
  { tag: t.strong, color: c.orange, fontWeight: "bold" },
  { tag: t.emphasis, color: c.orange, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.monospace, color: c.red },
  { tag: t.link, color: c.red, textDecoration: "underline" },
  { tag: t.invalid, color: c.invalid },
]);

export const tomorrowNightBlue = [theme, syntaxHighlighting(highlight)];

export const tomorrowNightBlueTerm = {
  background: c.bg, foreground: c.fg, cursor: c.fg, cursorAccent: c.bg,
  selectionBackground: c.selection,
  black: "#111111", red: "#ff9da4", green: "#d1f1a9", yellow: "#ffeead", blue: "#bbdaff",
  magenta: "#ebbbff", cyan: "#99ffff", white: "#cccccc",
  brightBlack: "#333333", brightRed: "#ff7882", brightGreen: "#b8f171", brightYellow: "#ffe580",
  brightBlue: "#80baff", brightMagenta: "#d778ff", brightCyan: "#78ffff", brightWhite: "#ffffff",
};
