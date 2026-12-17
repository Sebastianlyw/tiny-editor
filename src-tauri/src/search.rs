//! Content search ("find in files"), using the ripgrep libraries.
//! Files are scanned in parallel on every search (no index). Hits are
//! streamed to the UI per file, and a newer search cancels the running one.

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{sinks::Lossy, BinaryDetection, MmapChoice, Searcher, SearcherBuilder};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use tauri::ipc::Channel;

const MAX_HITS: usize = 2000;
const MAX_PER_FILE: usize = 100;
const MAX_FILE: u64 = 2 * 1024 * 1024;
const MAX_LINE_CHARS: usize = 200;

/// The id of the newest search. Workers of older searches stop when it changes.
static CURRENT: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Clone)]
pub struct Hit {
    line: u64,
    /// The line, cut to some context around the first match. The UI highlights it.
    text: String,
}

/// How the words of a search match: case, whole words, or as regular expressions.
#[derive(Clone, Copy, Default)]
struct Options {
    case_sensitive: bool,
    whole_word: bool,
    regex: bool,
}

/// What a line must (not) match. Each word or phrase is compiled with the
/// search options; all `terms` must match the same line and no `exclude`.
struct Query {
    terms: Vec<regex::Regex>,
    exclude: Vec<regex::Regex>,
}

fn compile(pattern: &str, o: Options) -> Result<regex::Regex, String> {
    let mut p = if o.regex { pattern.to_string() } else { regex::escape(pattern) };
    if o.whole_word {
        p = format!(r"\b(?:{p})\b");
    }
    regex::RegexBuilder::new(&p)
        .case_insensitive(!o.case_sensitive)
        .build()
        .map_err(|e| format!("Invalid regular expression {pattern:?}: {e}"))
}

impl Query {
    fn new(terms: &[String], exclude: &[String], o: Options) -> Result<Query, String> {
        let all = |v: &[String]| v.iter().filter(|s| !s.is_empty()).map(|s| compile(s, o)).collect::<Result<Vec<_>, _>>();
        Ok(Query { terms: all(terms)?, exclude: all(exclude)? })
    }

    fn accepts(&self, line: &str) -> bool {
        self.terms.iter().all(|t| t.is_match(line)) && !self.exclude.iter().any(|t| t.is_match(line))
    }
}

#[derive(Serialize, Clone)]
pub struct FileHits {
    path: String,
    hits: Vec<Hit>,
}

#[derive(Serialize)]
pub struct Summary {
    files: usize,
    hits: usize,
    truncated: bool,
    cancelled: bool,
}

/// Finds lines under `root` that match every word in `terms` and none in
/// `exclude` (any order). By default words are case-insensitive substrings;
/// `case_sensitive`, `whole_word` and `regex` change that. With `files`
/// (relative paths, already filtered by the UI) only those are searched;
/// otherwise the folder is walked like the file index.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn search_content(
    id: u64,
    root: String,
    terms: Vec<String>,
    exclude: Vec<String>,
    files: Option<Vec<String>>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    regex: Option<bool>,
    on_hits: Channel<FileHits>,
) -> Result<Summary, String> {
    let opts = Options {
        case_sensitive: case_sensitive.unwrap_or(false),
        whole_word: whole_word.unwrap_or(false),
        regex: regex.unwrap_or(false),
    };
    let terms: Vec<String> = terms.into_iter().filter(|s| !s.is_empty()).collect();
    if terms.is_empty() {
        return Err("Type a word to search for".into());
    }
    let query = Query::new(&terms, &exclude, opts)?;
    let matcher = scan_matcher(&terms, opts)?;
    CURRENT.store(id, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || run(id, &root, query, matcher, files, on_hits))
        .await
        .map_err(|e| e.to_string())?
}

/// The fast scan looks for the longest word only (rarest, most likely); each
/// line it finds is then checked against the whole query.
fn scan_matcher(terms: &[String], o: Options) -> Result<grep_regex::RegexMatcher, String> {
    let longest = terms.iter().max_by_key(|t| t.len()).unwrap();
    RegexMatcherBuilder::new()
        .case_insensitive(!o.case_sensitive)
        .word(o.whole_word)
        .fixed_strings(!o.regex)
        .build(longest)
        .map_err(|e| format!("Invalid regular expression {longest:?}: {e}"))
}

#[tauri::command]
pub fn cancel_search() {
    CURRENT.fetch_add(1 << 32, Ordering::SeqCst);
}

struct Shared {
    id: u64,
    hits: AtomicUsize,
    files: AtomicUsize,
    truncated: AtomicBool,
    base: PathBuf,
    out: Channel<FileHits>,
    query: Query,
}

impl Shared {
    fn stop(&self) -> bool {
        CURRENT.load(Ordering::Relaxed) != self.id || self.truncated.load(Ordering::Relaxed)
    }
}

fn run(id: u64, root: &str, query: Query, matcher: grep_regex::RegexMatcher, files: Option<Vec<String>>, out: Channel<FileHits>) -> Result<Summary, String> {
    let shared = Arc::new(Shared {
        id,
        hits: AtomicUsize::new(0),
        files: AtomicUsize::new(0),
        truncated: AtomicBool::new(false),
        base: PathBuf::from(root),
        out,
        query,
    });
    let new_searcher = || {
        SearcherBuilder::new()
            .binary_detection(BinaryDetection::quit(0))
            .line_number(true)
            // SAFETY: a file changing while mapped can only garble that file's results.
            .memory_map(unsafe { MmapChoice::auto() })
            .build()
    };

    match files {
        Some(list) => {
            // Candidates come from the UI's file index; split them over all cores.
            let next = AtomicUsize::new(0);
            let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
            std::thread::scope(|s| {
                for _ in 0..threads {
                    s.spawn(|| {
                        let mut searcher = new_searcher();
                        loop {
                            let i = next.fetch_add(1, Ordering::Relaxed);
                            if i >= list.len() || shared.stop() {
                                break;
                            }
                            let p = shared.base.join(&list[i]);
                            search_file(&mut searcher, &matcher, &p, &list[i], &shared);
                        }
                    });
                }
            });
        }
        None => {
            use ignore::{WalkBuilder, WalkState};
            WalkBuilder::new(root)
                .hidden(false)
                .require_git(false)
                .filter_entry(|e| !crate::skip_scan(&e.file_name().to_string_lossy()))
                .build_parallel()
                .run(|| {
                    let shared = shared.clone();
                    let matcher = matcher.clone();
                    let mut searcher = new_searcher();
                    Box::new(move |res| {
                        if shared.stop() {
                            return WalkState::Quit;
                        }
                        let Ok(e) = res else { return WalkState::Continue };
                        if e.file_type().is_some_and(|t| t.is_file()) {
                            let rel = e.path().strip_prefix(&shared.base).unwrap_or(e.path());
                            let rel = rel.to_string_lossy().replace('\\', "/");
                            search_file(&mut searcher, &matcher, e.path(), &rel, &shared);
                        }
                        WalkState::Continue
                    })
                });
        }
    }

    Ok(Summary {
        files: shared.files.load(Ordering::Relaxed),
        hits: shared.hits.load(Ordering::Relaxed).min(MAX_HITS),
        truncated: shared.truncated.load(Ordering::Relaxed),
        cancelled: CURRENT.load(Ordering::Relaxed) != id,
    })
}

fn search_file(searcher: &mut Searcher, matcher: &grep_regex::RegexMatcher, path: &Path, rel: &str, shared: &Shared) {
    if path.metadata().map_or(true, |m| m.len() > MAX_FILE) {
        return;
    }
    let mut hits = Vec::new();
    let _ = searcher.search_path(
        matcher,
        path,
        Lossy(|line, text| {
            if shared.stop() {
                return Ok(false);
            }
            let text = text.trim_end_matches(['\r', '\n']);
            if !shared.query.accepts(text) {
                return Ok(true);
            }
            let start = shared.query.terms[0].find(text).map_or(0, |m| m.start());
            hits.push(Hit { line, text: snippet(text, start) });
            if shared.hits.fetch_add(1, Ordering::Relaxed) + 1 >= MAX_HITS {
                shared.truncated.store(true, Ordering::Relaxed);
                return Ok(false);
            }
            Ok(hits.len() < MAX_PER_FILE)
        }),
    );
    if !hits.is_empty() && CURRENT.load(Ordering::Relaxed) == shared.id {
        shared.files.fetch_add(1, Ordering::Relaxed);
        let _ = shared.out.send(FileHits { path: rel.to_string(), hits });
    }
}

/// Keeps up to 40 characters before the match at byte `start` (leading
/// indentation dropped) and cuts the result to MAX_LINE_CHARS.
fn snippet(text: &str, start: usize) -> String {
    const CONTEXT: usize = 40;
    let before = text[..start].trim_start();
    let skip = before.chars().count().saturating_sub(CONTEXT);
    let from = start - before.len(); // `before` is a suffix of text[..start]
    let mut s = if skip > 0 { "…".to_string() } else { String::new() };
    s.extend(text[from..].chars().skip(skip).take(MAX_LINE_CHARS));
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snippet_keeps_context_before_match() {
        assert_eq!(snippet("    let foo = bar;", 8), "let foo = bar;");
        let long = "x".repeat(100) + "hit";
        assert_eq!(snippet(&long, 100), "…".to_string() + &"x".repeat(40) + "hit");
    }

    fn query(terms: &[&str], exclude: &[&str], o: Options) -> Query {
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        Query::new(&v(terms), &v(exclude), o).unwrap()
    }

    #[test]
    fn query_needs_all_terms_and_no_excluded() {
        let q = query(&["foo", "bar"], &["test"], Options::default());
        assert!(q.accepts("bar = foo"));
        assert!(q.accepts("BAR = Foo"));
        assert!(!q.accepts("foo only"));
        assert!(!q.accepts("foo bar test"));
    }

    #[test]
    fn case_sensitive_option() {
        let o = Options { case_sensitive: true, ..Default::default() };
        assert!(query(&["Foo"], &[], o).accepts("let Foo = 1"));
        assert!(!query(&["Foo"], &[], o).accepts("let foo = 1"));
        let m = scan_matcher(&["Foo".into()], o).unwrap();
        use grep_matcher::Matcher;
        assert!(m.find(b"foo").unwrap().is_none());
        assert!(m.find(b"Foo").unwrap().is_some());
    }

    #[test]
    fn whole_word_option() {
        let o = Options { whole_word: true, ..Default::default() };
        assert!(query(&["use"], &[], o).accepts("use std::fs;"));
        assert!(!query(&["use"], &[], o).accepts("let user = 1;"));
        let m = scan_matcher(&["use".into()], o).unwrap();
        use grep_matcher::Matcher;
        assert!(m.find(b"user").unwrap().is_none());
        assert!(m.find(b"a use b").unwrap().is_some());
    }

    #[test]
    fn regex_option() {
        let o = Options { regex: true, ..Default::default() };
        assert!(query(&[r"fn\s+\w+"], &[], o).accepts("pub fn main() {"));
        assert!(!query(&[r"fn\s+\w+"], &[], o).accepts("fn(x)"));
        // Without the option the pattern is literal text.
        assert!(!query(&[r"fn\s+\w+"], &[], Options::default()).accepts("pub fn main() {"));
        assert!(query(&["a.c"], &[], Options::default()).accepts("x a.c"));
        assert!(!query(&["a.c"], &[], Options::default()).accepts("abc"));
        assert!(Query::new(&["(".into()], &[], o).is_err());
        assert!(scan_matcher(&["(".into()], o).is_err());
        let all = Options { case_sensitive: true, whole_word: true, regex: true };
        let todo = query(&["TODO|FIXME"], &[], all);
        assert!(todo.accepts("// TODO: x") && todo.accepts("FIXME later"));
        assert!(!todo.accepts("todo") && !todo.accepts("TODOS"));
    }
}
