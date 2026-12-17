//! "Go to definition" by text search: finds lines under the opened folder that
//! look like a definition of a name (`function foo`, `def foo`, `fn foo`,
//! `class Foo`, `foo = () =>`, `int foo(...) {`, ...). No parsing, so results
//! are candidates; the UI lets the user pick when there are several.

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{sinks::Lossy, BinaryDetection, SearcherBuilder};
use regex::{Regex, RegexSet};
use serde::Serialize;
use std::path::Path;
use std::sync::{Arc, Mutex};

const MAX_DEFS: usize = 200;
const MAX_FILE: u64 = 2 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 200;

/// Prose and data files: code samples in them would only add noise.
const SKIP_EXT: &[&str] = &["md", "markdown", "txt", "log", "json", "lock", "csv", "svg", "map", "html", "htm", "xml"];

#[derive(Serialize, Clone)]
pub struct Def {
    path: String,
    line: u64,
    text: String,
}

/// Definition patterns for `name` (already checked to be a plain identifier).
fn patterns(name: &str) -> Vec<String> {
    let n = regex::escape(name);
    vec![
        // Keyword then name, optionally qualified: `function a.b.foo`, `impl`-less Rust items,
        // `def`/`defp`/`defmodule`, `class`, `struct`, `let`/`const`, `local function`, ...
        format!(
            r"\b(?:function\*?|class|interface|type|enum|struct|trait|union|fn|fun|func|def\w*|module|namespace|record|protocol|object|macro_rules!|sub|package|mod|let|const|var|val|static|my|our|alias)\s+(?:mut\s+)?(?:[\w$]+(?:\.|::|:))*{n}\b"
        ),
        // Go methods: `func (r *T) foo(`.
        format!(r"\bfunc\s*\([^)]*\)\s*{n}\s*[(\[]"),
        // C macros.
        format!(r"^\s*#\s*define\s+{n}\b"),
        // JS/TS assignments of functions and classes: `foo = function`, `foo: (a) =>`, `exports.foo = async x =>`.
        format!(r"(?:^|[^\w$.])(?:[\w$]+\.)*{n}\s*[:=]\s*(?:async\s+)?(?:function\b|class\b|\([^)]*\)\s*(?::[^=]*)?=>|[\w$]+\s*=>)"),
        // Methods and C-family functions: optional modifiers/return type, then `foo(` on a line that
        // does not end the statement (`;`). Class methods in JS have no type, which is allowed.
        format!(r"^\s*(?:[\w$<>\[\]*&,]+\s+)*[*&]*(?:[\w$]+::)?{n}\s*(?:<[^>]*>)?\s*\([^;]*$"),
    ]
}

/// First words that make pattern 5 match calls instead of definitions.
fn is_statement(text: &str) -> bool {
    const WORDS: &[&str] = &[
        "return", "new", "else", "if", "while", "for", "switch", "await", "throw", "case", "yield", "delete", "typeof", "do",
        "print", "echo", "assert", "not", "and", "or", "in", "elif", "catch", "with", "go", "defer",
    ];
    let first = text.trim_start().split(|c: char| !(c.is_alphanumeric() || c == '_')).next().unwrap_or("");
    WORDS.contains(&first)
}

fn is_comment(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("//") || t.starts_with("/*") || t.starts_with('*') || t.starts_with("--") || (t.starts_with('#') && !t[1..].trim_start().starts_with("define"))
}

/// Whether `text` defines `name`, given the compiled patterns.
fn is_definition(set: &RegexSet, text: &str) -> bool {
    if is_comment(text) {
        return false;
    }
    let hits = set.matches(text);
    // Patterns 0-3 are specific; the method pattern (4) needs the extra check.
    hits.iter().any(|i| i < 4) || (hits.matched(4) && !is_statement(text))
}

/// Lists likely definitions of `name` under `root` (absolute paths, 1-based lines).
#[tauri::command]
pub async fn find_definitions(root: String, name: String) -> Result<Vec<Def>, String> {
    let ident = Regex::new(r"^[\p{L}_$][\p{L}\p{N}_$]*$").unwrap();
    if !ident.is_match(&name) {
        return Err(format!("Not a name: {name:?}"));
    }
    tauri::async_runtime::spawn_blocking(move || run(&root, &name)).await.map_err(|e| e.to_string())?
}

fn run(root: &str, name: &str) -> Result<Vec<Def>, String> {
    use ignore::{WalkBuilder, WalkState};
    let set = RegexSet::new(patterns(name)).map_err(|e| e.to_string())?;
    // Fast scan for the whole word; each line found is then checked against the patterns.
    let matcher = RegexMatcherBuilder::new().word(true).build(&regex::escape(name)).map_err(|e| e.to_string())?;
    let found = Arc::new(Mutex::new(Vec::<Def>::new()));
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| !crate::skip_scan(&e.file_name().to_string_lossy()))
        .build_parallel()
        .run(|| {
            let (set, matcher, found) = (set.clone(), matcher.clone(), found.clone());
            let mut searcher = SearcherBuilder::new().binary_detection(BinaryDetection::quit(0)).line_number(true).build();
            Box::new(move |res| {
                let Ok(e) = res else { return WalkState::Continue };
                let path = e.path();
                if !e.file_type().is_some_and(|t| t.is_file()) || skip_file(path) {
                    return WalkState::Continue;
                }
                let mut hits = Vec::new();
                let _ = searcher.search_path(
                    &matcher,
                    path,
                    Lossy(|line, text| {
                        let text = text.trim_end_matches(['\r', '\n']);
                        if is_definition(&set, text) {
                            hits.push(Def { path: path.to_string_lossy().into_owned(), line, text: text.trim().chars().take(MAX_LINE_CHARS).collect() });
                        }
                        Ok(hits.len() < 20)
                    }),
                );
                if hits.is_empty() {
                    return WalkState::Continue;
                }
                let mut all = found.lock().unwrap();
                all.extend(hits);
                if all.len() >= MAX_DEFS { WalkState::Quit } else { WalkState::Continue }
            })
        });
    let mut defs = Arc::try_unwrap(found).map_err(|_| "search still running")?.into_inner().unwrap();
    defs.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()).then(a.line.cmp(&b.line)));
    defs.truncate(MAX_DEFS);
    Ok(defs)
}

fn skip_file(path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ext = name.rsplit('.').next().unwrap_or("");
    SKIP_EXT.contains(&ext) || name.ends_with(".min.js") || path.metadata().map_or(true, |m| m.len() > MAX_FILE)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn defines(name: &str, line: &str) -> bool {
        is_definition(&RegexSet::new(patterns(name)).unwrap(), line)
    }

    #[test]
    fn finds_definitions_in_common_languages() {
        for line in [
            "export async function foo(a, b) {",
            "def foo(self):",
            "pub(crate) fn foo<T>(x: T) -> T {",
            "class foo extends Bar {",
            "const foo = (a) => a + 1;",
            "module.exports.foo = function (x) {",
            "  foo: async (x) => {",
            "func (s *Server) foo(w http.ResponseWriter) {",
            "static int foo(char *s)",
            "void Widget::foo() {",
            "  async foo(x) {",
            "#define foo 42",
            "local function foo()",
            "function M.foo()",
        ] {
            assert!(defines("foo", line), "{line}");
        }
    }

    #[test]
    fn ignores_calls_and_comments() {
        for line in ["  foo(1, 2);", "return foo(x)", "x = foo(a,", "if (foo(x)) {", "// function foo()", "obj.foo(a) {", "# def foo():"] {
            assert!(!defines("foo", line), "{line}");
        }
    }
}
