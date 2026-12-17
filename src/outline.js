// File outline (Ctrl+Shift+O): functions, classes, methods, structs and
// Markdown headings of the current file, computed only when asked for.
// It reads the editor's Lezer syntax tree; languages without one (legacy
// stream modes) fall back to definition-like regexes, as in go to definition.
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";

// Node types that are outline entries, with a kind label.
const KINDS = {
  // JavaScript / TypeScript
  FunctionDeclaration: "function", ClassDeclaration: "class", MethodDeclaration: "method",
  InterfaceDeclaration: "interface", TypeAliasDeclaration: "type", EnumDeclaration: "enum",
  NamespaceDeclaration: "namespace",
  // Python, C/C++, PHP
  FunctionDefinition: "function", ClassDefinition: "class",
  ClassSpecifier: "class", StructSpecifier: "struct", NamespaceDefinition: "namespace",
  // Rust
  FunctionItem: "fn", StructItem: "struct", EnumItem: "enum", TraitItem: "trait",
  ImplItem: "impl", ModItem: "mod", UnionItem: "union", MacroDefinition: "macro",
  // Go
  FunctionDecl: "func", MethodDecl: "method", TypeSpec: "type",
  // Java
  ConstructorDeclaration: "constructor", RecordDeclaration: "record",
};
// Child nodes that hold the declared name.
const NAMES = new Set(["VariableDefinition", "PropertyDefinition", "PrivatePropertyDefinition", "TypeDefinition",
  "VariableName", "Definition", "DefName", "FieldName", "BoundIdentifier", "TypeIdentifier", "Identifier",
  "Name", "PropertyName", "FieldIdentifier", "DestructorName", "ScopedIdentifier"]);
// Do not look for the name inside these (bodies, parameters).
const STOP = /Body|Block|List|Parameters|Statement|Expression|Arguments/;
const HEADING = /^(ATXHeading|SetextHeading)([1-6])$/;

function nameOf(state, node) {
  // C/C++: the name is inside the declarator ("int *name(...)"), not the return type.
  for (let c = node.firstChild; c; c = c.nextSibling)
    if (/Declarator$/.test(c.name)) return nameOf(state, c);
  // Breadth-first over the first levels.
  let level = [node];
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const next = [];
    for (const n of level) {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (NAMES.has(c.name)) return state.sliceDoc(c.from, c.to);
        if (!STOP.test(c.name)) next.push(c);
      }
    }
    level = next;
  }
  return null;
}

/** Outline entries of `state`: [{ label, line, depth, kind }]. */
export function outline(state) {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? syntaxTree(state);
  const out = [];
  const stack = []; // end positions of enclosing entries
  let headings = false;
  tree.iterate({
    enter(n) {
      const h = HEADING.exec(n.name);
      if (h) {
        headings = true;
        const text = state.doc.lineAt(n.from).text.replace(/^\s*#+\s*/, "").replace(/\s*#+\s*$/, "");
        out.push({ label: text || "(heading)", line: state.doc.lineAt(n.from).number, depth: +h[2] - 1, kind: "h" + h[2] });
        return false;
      }
      let kind = KINDS[n.name];
      if (!kind && n.name === "VariableDeclaration") {
        // const f = () => {} / function () {}
        const node = n.node;
        if (node.getChild("ArrowFunction") || node.getChild("FunctionExpression")) kind = "function";
      }
      if (!kind) return;
      const name = nameOf(state, n.node);
      if (!name) return;
      while (stack.length && stack[stack.length - 1] <= n.from) stack.pop();
      out.push({ label: name, line: state.doc.lineAt(n.from).number, depth: stack.length, kind });
      stack.push(n.to);
    },
  });
  if (out.length || headings) return out;
  return regexOutline(state);
}

// Definition-like lines for languages without a syntax tree.
const DEF_RE = /^\s*(?:(?:export|public|private|protected|static|async|pub(?:\([^)]*\))?|final|abstract|virtual|inline|override)\s+)*(?:function\*?|def|fn|func|class|struct|enum|trait|interface|module|sub|proc|procedure|type|impl|namespace)\s+([A-Za-z_$][\w$]*)/;

function regexOutline(state) {
  const out = [];
  const doc = state.doc;
  const max = Math.min(doc.lines, 50000);
  for (let i = 1; i <= max; i++) {
    const text = doc.line(i).text;
    const m = DEF_RE.exec(text);
    if (!m) continue;
    const indent = /^\s*/.exec(text)[0].replace(/\t/g, "    ").length;
    out.push({ label: m[1], line: i, depth: Math.min(Math.floor(indent / 4), 6), kind: "" });
  }
  return out;
}
