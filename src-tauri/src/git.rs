// Git graph backend: runs the git CLI in the opened folder. Every command
// takes fixed arguments plus validated names (no shell), so user input can
// never become a git option.
use serde::Serialize;
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;

const MAX_COMMITS: u32 = 1000;

#[derive(Serialize)]
pub struct Commit {
    hash: String,
    parents: Vec<String>,
    author: String,
    time: i64,
    subject: String,
    refs: Vec<String>,
}

#[derive(Serialize)]
pub struct Branch {
    name: String,
    remote: bool,
    upstream: String,
    /// Committer date of the branch tip (unix seconds).
    time: i64,
    author: String,
    hash: String,
    subject: String,
    /// Commits ahead of / behind the upstream (local branches with one).
    ahead: u32,
    behind: u32,
}

#[derive(Serialize)]
pub struct Graph {
    head: String,
    branches: Vec<Branch>,
    commits: Vec<Commit>,
}

static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Lets `git` report commands to the Git Graph output panel.
pub fn init(app: tauri::AppHandle) {
    let _ = APP.set(app);
}

const MAX_OUTPUT: usize = 64 * 1024;

/// One finished git command, sent as the "git-output" event.
#[derive(Serialize, Clone)]
struct Output {
    cwd: String,
    cmd: String,
    stdout: String,
    stderr: String,
    ok: bool,
    ms: u64,
}

/// Commands that change the repository or talk to a remote. Read-only
/// commands (log, status, diff, ...) run on every refresh and are not logged.
fn is_logged(args: &[&str]) -> bool {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if *a == "-c" {
            it.next();
        } else if !a.starts_with('-') {
            return matches!(*a, "checkout" | "branch" | "push" | "pull" | "fetch" | "commit" | "add" | "reset" | "rm" | "clean" | "stash");
        }
    }
    false
}

fn clip(mut s: String) -> String {
    if s.len() > MAX_OUTPUT {
        let mut end = MAX_OUTPUT;
        while !s.is_char_boundary(end) { end -= 1; }
        s.truncate(end);
        s.push_str("\n... (output truncated)");
    }
    s
}

fn report(root: &str, args: &[&str], stdout: &str, stderr: &str, ok: bool, start: Instant) {
    let Some(app) = APP.get() else { return };
    if !is_logged(args) {
        return;
    }
    use tauri::Emitter;
    let quote = |a: &&str| if a.is_empty() || a.contains([' ', '"', '\n', '\t']) { format!("\"{}\"", a.replace('"', "\\\"")) } else { a.to_string() };
    let cmd = std::iter::once("git".to_string()).chain(args.iter().map(quote)).collect::<Vec<_>>().join(" ");
    let _ = app.emit("git-output", Output {
        cwd: root.to_string(),
        cmd: clip(cmd),
        stdout: clip(stdout.trim_end().to_string()),
        stderr: clip(stderr.trim_end().to_string()),
        ok,
        ms: start.elapsed().as_millis() as u64,
    });
}

fn git(root: &str, args: &[&str]) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let start = Instant::now();
    let out = match Command::new("git")
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        // Read-only commands such as status must not take .git/index.lock
        // (that made a concurrent stage fail with "index.lock: File exists").
        .env("GIT_OPTIONAL_LOCKS", "0")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        Ok(out) => out,
        Err(e) => {
            let msg = format!("Cannot run git: {e}");
            report(root, args, "", &msg, false, start);
            return Err(msg);
        }
    };
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&out.stderr);
    report(root, args, &stdout, &stderr, out.status.success(), start);
    if out.status.success() {
        Ok(stdout)
    } else {
        let err = stderr.trim().to_string();
        Err(if err.is_empty() { format!("git {} failed", args[0]) } else { err })
    }
}

/// Rejects names git could read as options or that are not valid branch names.
fn check_name(root: &str, name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('-') || name.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid branch name: {name:?}"));
    }
    git(root, &["check-ref-format", "--branch", name]).map(|_| ()).map_err(|_| format!("Invalid branch name: {name:?}"))
}

fn check_rev(rev: &str) -> Result<(), String> {
    if rev.is_empty() || rev.starts_with('-') || rev.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("Invalid revision: {rev:?}"));
    }
    Ok(())
}

// Git can be slow (large repos, network), so commands run off the main thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// Parses `%(upstream:track,nobracket)`, e.g. "ahead 2, behind 1" or "gone".
fn parse_track(s: &str) -> (u32, u32) {
    let mut r = (0, 0);
    for part in s.split(", ") {
        if let Some(n) = part.strip_prefix("ahead ") { r.0 = n.parse().unwrap_or(0); }
        if let Some(n) = part.strip_prefix("behind ") { r.1 = n.parse().unwrap_or(0); }
    }
    r
}

fn parse_commits(text: &str) -> Vec<Commit> {
    text.split('\x1e')
        .filter_map(|rec| {
            let f: Vec<&str> = rec.trim_start_matches('\n').split('\x1f').collect();
            if f.len() < 6 {
                return None;
            }
            Some(Commit {
                hash: f[0].to_string(),
                parents: f[1].split_whitespace().map(String::from).collect(),
                author: f[2].to_string(),
                time: f[3].parse().unwrap_or(0),
                subject: f[4].to_string(),
                refs: f[5].split(", ").filter(|r| !r.is_empty()).map(String::from).collect(),
            })
        })
        .collect()
}

/// Local and remote branches from for-each-ref (remote HEAD aliases left out).
/// Non-repositories fail here.
fn list_branches(root: &str) -> Result<Vec<Branch>, String> {
    let refs = git(root, &["for-each-ref", "--format=%(refname)%1f%(upstream:short)%1f%(committerdate:unix)%1f%(authorname)%1f%(objectname:short)%1f%(upstream:track,nobracket)%1f%(contents:subject)", "refs/heads", "refs/remotes"])?;
    Ok(parse_refs(&refs))
}

fn parse_refs(refs: &str) -> Vec<Branch> {
    refs.lines()
        .filter_map(|l| {
            let mut f = l.split('\x1f');
            let (full, upstream) = (f.next()?, f.next().unwrap_or(""));
            let time = f.next().and_then(|t| t.parse().ok()).unwrap_or(0);
            let author = f.next().unwrap_or("").to_string();
            let hash = f.next().unwrap_or("").to_string();
            let (ahead, behind) = parse_track(f.next().unwrap_or(""));
            let subject = f.next().unwrap_or("").to_string();
            let (name, remote) = match full.strip_prefix("refs/heads/") {
                Some(n) => (n, false),
                None => (full.strip_prefix("refs/remotes/")?, true),
            };
            if remote && name.ends_with("/HEAD") {
                return None;
            }
            Some(Branch { name: name.to_string(), remote, upstream: upstream.to_string(), time, author, hash, subject, ahead, behind })
        })
        .collect()
}

fn current_head(root: &str) -> String {
    // symbolic-ref also works before the first commit; it fails only for a
    // detached HEAD (shown as "HEAD").
    git(root, &["symbolic-ref", "--short", "-q", "HEAD"])
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "HEAD".into())
}

#[derive(Serialize)]
pub struct Branches {
    head: String,
    branches: Vec<Branch>,
}

/// The branches without the commit graph (fast), for the branch switcher.
#[tauri::command]
pub async fn git_branches(root: String) -> Result<Branches, String> {
    blocking(move || {
        let head = current_head(&root);
        Ok(Branches { head, branches: list_branches(&root)? })
    })
    .await
}

/// Unified diff of two texts (any files, no repository needed): both are
/// written to temporary files and compared with `git diff --no-index`.
/// Returns "" when they are the same.
#[tauri::command]
pub async fn diff_texts(left: String, right: String) -> Result<String, String> {
    blocking(move || {
        use std::os::windows::process::CommandExt;
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir();
        let a = dir.join(format!("tiny-editor-diff-{}-{n}-a", std::process::id()));
        let b = dir.join(format!("tiny-editor-diff-{}-{n}-b", std::process::id()));
        let write = std::fs::write(&a, left).and_then(|_| std::fs::write(&b, right));
        let out = write.map_err(|e| format!("Cannot write temporary file: {e}")).and_then(|_| {
            Command::new("git")
                .args(["diff", "--no-index", "--no-color", "-U3", "--"])
                .arg(&a)
                .arg(&b)
                .current_dir(&dir)
                .env("GIT_TERMINAL_PROMPT", "0")
                .creation_flags(0x0800_0000)
                .output()
                .map_err(|e| format!("Cannot run git: {e}"))
        });
        let _ = std::fs::remove_file(&a);
        let _ = std::fs::remove_file(&b);
        let out = out?;
        // Exit code 1 means "the files differ", not an error.
        match out.status.code() {
            Some(0) => Ok(String::new()),
            Some(1) => Ok(cap_diff(String::from_utf8_lossy(&out.stdout).into_owned())),
            _ => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
        }
    })
    .await
}

#[tauri::command]
pub async fn git_graph(root: String) -> Result<Graph, String> {
    blocking(move || {
        let head = current_head(&root);
        let branches = list_branches(&root)?;
        let limit = format!("-n{MAX_COMMITS}");
        // An empty repository has no commits yet; show its branches only.
        let log = git(&root, &["log", "--branches", "--remotes", "--tags", "HEAD", "--date-order", &limit,
            "--format=%H%x1f%P%x1f%an%x1f%at%x1f%s%x1f%D%x1e"]).unwrap_or_default();
        Ok(Graph { head, branches, commits: parse_commits(&log) })
    })
    .await
}

#[tauri::command]
pub async fn git_checkout(root: String, branch: String) -> Result<(), String> {
    blocking(move || {
        check_name(&root, &branch)?;
        git(&root, &["checkout", &branch, "--"]).map(|_| ())
    })
    .await
}

/// Creates `name` at `start` (a commit, local branch or remote branch) and
/// checks it out. Starting from a remote branch also sets it as upstream.
#[tauri::command]
pub async fn git_create_branch(root: String, name: String, start: String, track: bool) -> Result<(), String> {
    blocking(move || {
        check_name(&root, &name)?;
        check_rev(&start)?;
        let mode = if track { "--track" } else { "--no-track" };
        git(&root, &["checkout", "-b", &name, mode, &start, "--"]).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn git_delete_branch(root: String, name: String, force: bool) -> Result<(), String> {
    blocking(move || {
        check_name(&root, &name)?;
        git(&root, &["branch", if force { "-D" } else { "-d" }, &name]).map(|_| ())
    })
    .await
}

/// `remote_branch` is "<remote>/<branch>", e.g. "origin/feature/x".
#[tauri::command]
pub async fn git_delete_remote_branch(root: String, remote_branch: String) -> Result<(), String> {
    blocking(move || {
        let remotes = git(&root, &["remote"])?;
        let (remote, name) = remotes
            .lines()
            .filter_map(|r| Some((r, remote_branch.strip_prefix(r)?.strip_prefix('/')?)))
            .max_by_key(|(r, _)| r.len())
            .ok_or_else(|| format!("No remote for {remote_branch}"))?;
        check_name(&root, name)?;
        git(&root, &["push", remote, "--delete", name]).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn git_fetch(root: String) -> Result<(), String> {
    blocking(move || git(&root, &["fetch", "--all", "--prune"]).map(|_| ())).await
}

/// The current branch and its tracked upstream as (remote, remote branch ref),
/// read from `branch.<name>.remote` / `branch.<name>.merge`.
fn current_upstream(root: &str) -> Result<(String, Option<(String, String)>), String> {
    let branch = git(root, &["symbolic-ref", "--short", "-q", "HEAD"])
        .map(|s| s.trim().to_string())
        .map_err(|_| "HEAD is detached; check out a branch first".to_string())?;
    let get = |key: &str| {
        git(root, &["config", "--get", &format!("branch.{branch}.{key}")])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let upstream = match (get("remote"), get("merge")) {
        (Some(r), Some(m)) if r != "." => Some((r, m)),
        _ => None,
    };
    Ok((branch, upstream))
}

/// Pushes the current branch to its tracked upstream, or, when it has none,
/// runs `git push --set-upstream origin <branch>`.
#[tauri::command]
pub async fn git_push(root: String) -> Result<(), String> {
    blocking(move || {
        let (branch, upstream) = current_upstream(&root)?;
        check_name(&root, &branch)?;
        match upstream {
            Some((remote, merge)) => {
                let spec = format!("HEAD:{merge}");
                git(&root, &["push", &remote, &spec]).map(|_| ())
            }
            None => git(&root, &["push", "--set-upstream", "origin", &branch]).map(|_| ()),
        }
    })
    .await
}

/// Pulls the tracked upstream into the current branch.
#[tauri::command]
pub async fn git_pull(root: String) -> Result<(), String> {
    blocking(move || {
        let (branch, upstream) = current_upstream(&root)?;
        let (remote, merge) = upstream.ok_or_else(|| format!("{branch} has no tracked remote branch; push it first"))?;
        git(&root, &["pull", "--no-edit", &remote, &merge]).map(|_| ())
    })
    .await
}

// ------------------------------------------------------------------- blame

const MAX_BLAME: usize = 2 << 20;

#[derive(Serialize, Default)]
pub struct BlameCommit {
    hash: String,
    author: String,
    time: i64,
    summary: String,
}

/// Each commit once, plus one index into `commits` per line.
#[derive(Serialize)]
pub struct Blame {
    commits: Vec<BlameCommit>,
    lines: Vec<u32>,
}

/// Runs git with `input` on stdin (not logged: blame is read-only).
fn git_stdin(root: &str, args: &[&str], input: Vec<u8>) -> Result<String, String> {
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    let mut child = Command::new("git")
        .args(args)
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        // Read-only commands such as status must not take .git/index.lock
        // (that made a concurrent stage fail with "index.lock: File exists").
        .env("GIT_OPTIONAL_LOCKS", "0")
        .creation_flags(0x0800_0000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Cannot run git: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("Cannot write to git")?;
    // Write from another thread so a full stdout pipe cannot deadlock us.
    let writer = std::thread::spawn(move || {
        let _ = stdin.write_all(&input);
    });
    let out = child.wait_with_output().map_err(|e| format!("Cannot run git: {e}"))?;
    let _ = writer.join();
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

fn parse_blame(text: &str) -> Blame {
    let mut commits: Vec<BlameCommit> = Vec::new();
    let mut index = std::collections::HashMap::new();
    let mut lines = Vec::new();
    let mut cur = None;
    for l in text.split('\n') {
        if l.starts_with('\t') {
            if let Some(i) = cur { lines.push(i); }
            continue;
        }
        let (key, val) = l.split_once(' ').unwrap_or((l, ""));
        if matches!(key.len(), 40 | 64) && key.bytes().all(|b| b.is_ascii_hexdigit()) {
            let i = *index.entry(key.to_string()).or_insert_with(|| {
                commits.push(BlameCommit { hash: key.to_string(), ..Default::default() });
                (commits.len() - 1) as u32
            });
            cur = Some(i);
        } else if let Some(i) = cur {
            let c = &mut commits[i as usize];
            match key {
                "author" => c.author = val.trim_end_matches('\r').to_string(),
                "author-time" => c.time = val.trim().parse().unwrap_or(0),
                "summary" => c.summary = val.trim_end_matches('\r').to_string(),
                _ => {}
            }
        }
    }
    Blame { commits, lines }
}

/// Blames `contents` (the editor's text, which may have unsaved edits) as the
/// file at `path`. Lines that differ from HEAD get the all-zero hash.
#[tauri::command]
pub async fn git_blame(path: String, contents: String) -> Result<Blame, String> {
    blocking(move || {
        if contents.len() > MAX_BLAME {
            return Err("File too large to blame".into());
        }
        let p = std::path::Path::new(&path);
        let dir = p.parent().and_then(|d| d.to_str()).filter(|d| !d.is_empty()).ok_or("Invalid path")?;
        let name = p.file_name().and_then(|n| n.to_str()).ok_or("Invalid path")?;
        // The editor stores \n; match the file's line endings so a CRLF file
        // is not reported as changed on every line.
        let crlf = std::fs::read(p).map(|b| b.windows(2).any(|w| w == b"\r\n")).unwrap_or(false);
        let input = if crlf { contents.replace('\n', "\r\n") } else { contents };
        let out = git_stdin(dir, &["blame", "--porcelain", "--contents", "-", "--", name], input.into_bytes())?;
        Ok(parse_blame(&out))
    })
    .await
}
// ------------------------------------------------------------ working tree

const MAX_DIFF: usize = 1 << 20;

#[derive(Serialize)]
pub struct Change {
    path: String,
    /// Index status (X) and work tree status (Y) from `git status --porcelain`.
    x: String,
    y: String,
    /// The original path of a staged rename or copy.
    #[serde(skip_serializing_if = "Option::is_none")]
    orig: Option<String>,
}

/// Parses `git status --porcelain=v1 -z`: "XY path\0", renames add "orig\0".
fn parse_status(text: &str) -> Vec<Change> {
    let mut out = Vec::new();
    let mut it = text.split('\0');
    while let Some(rec) = it.next() {
        if rec.len() < 4 {
            continue;
        }
        let (x, y) = (&rec[0..1], &rec[1..2]);
        let orig = if x == "R" || x == "C" { it.next().map(String::from) } else { None };
        out.push(Change { path: rec[3..].to_string(), x: x.to_string(), y: y.to_string(), orig });
    }
    out
}

fn status_of(top: &str) -> Result<Vec<Change>, String> {
    Ok(parse_status(&git(top, &["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z", "-uall"])?))
}

/// Paths come from `git status`, but still must stay inside the repository.
fn check_paths(paths: &[String]) -> Result<(), String> {
    for p in paths {
        let path = std::path::Path::new(p);
        if p.is_empty() || path.is_absolute() || path.components().any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::Prefix(_))) {
            return Err(format!("Invalid path: {p:?}"));
        }
    }
    if paths.is_empty() { Err("No files selected".into()) } else { Ok(()) }
}

/// Runs git with pathspecs taken literally (no globs or magic). Long path
/// lists run in batches to stay under the Windows command-line limit.
fn git_paths(root: &str, args: &[&str], paths: &[String]) -> Result<String, String> {
    // Status paths are relative to the repository root, not the opened folder.
    let top = top(root)?;
    let root = top.as_str();
    let mut out = String::new();
    for chunk in paths.chunks(200) {
        let mut all = vec!["--literal-pathspecs"];
        all.extend_from_slice(args);
        all.push("--");
        all.extend(chunk.iter().map(String::as_str));
        out.push_str(&git(root, &all)?);
    }
    Ok(out)
}

/// The repository root (the opened folder may be a subfolder).
fn top(root: &str) -> Result<String, String> {
    Ok(git(root, &["rev-parse", "--show-toplevel"])?.trim().to_string())
}

#[derive(Serialize)]
pub struct Status {
    top: String,
    files: Vec<Change>,
}

fn has_head(root: &str) -> bool {
    git(root, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok()
}

#[tauri::command]
pub async fn git_status(root: String) -> Result<Status, String> {
    blocking(move || {
        let top = top(&root)?;
        let files = status_of(&top)?;
        Ok(Status { top, files })
    })
    .await
}

#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || {
        check_paths(&paths)?;
        git_paths(&root, &["add", "-A"], &paths).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn git_unstage(root: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || {
        check_paths(&paths)?;
        // Before the first commit there is no HEAD to reset to.
        if has_head(&root) {
            let paths = with_rename_sources(&top(&root)?, paths)?;
            git_paths(&root, &["reset", "-q"], &paths)
        } else {
            git_paths(&root, &["rm", "--cached", "-r", "-q"], &paths)
        }
        .map(|_| ())
    })
    .await
}

/// Adds the original path of every staged rename among `paths`, so unstaging
/// "old -> new" restores both sides instead of leaving "old" staged as deleted.
fn with_rename_sources(top: &str, mut paths: Vec<String>) -> Result<Vec<String>, String> {
    if paths.iter().any(|p| p == ".") {
        return Ok(paths);
    }
    let wanted: std::collections::HashSet<String> = paths.iter().cloned().collect();
    for c in status_of(top)? {
        if c.x == "R" && wanted.contains(&c.path) {
            if let Some(o) = c.orig.filter(|o| !wanted.contains(o)) {
                paths.push(o);
            }
        }
    }
    check_paths(&paths)?;
    Ok(paths)
}

/// Unified diff of one file. `untracked` files are shown as all added lines.
#[tauri::command]
pub async fn git_diff(root: String, path: String, staged: bool, untracked: bool) -> Result<String, String> {
    blocking(move || {
        check_paths(std::slice::from_ref(&path))?;
        let text = if untracked {
            let full = std::path::Path::new(&top(&root)?).join(&path);
            let bytes = std::fs::read(&full).map_err(|e| format!("Cannot read {path}: {e}"))?;
            if bytes.contains(&0) {
                return Ok("Binary file".into());
            }
            let body = String::from_utf8_lossy(&bytes[..bytes.len().min(MAX_DIFF)]);
            let lines: Vec<String> = body.lines().map(|l| format!("+{l}")).collect();
            format!("new file\n@@ -0,0 +1,{} @@\n{}", lines.len(), lines.join("\n"))
        } else {
            let args: &[&str] = if staged { &["-c", "core.quotepath=false", "diff", "--cached", "--no-color", "--no-ext-diff"] } else { &["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff"] };
            git_paths(&root, args, std::slice::from_ref(&path))?
        };
        Ok(cap_diff(text))
    })
    .await
}

fn cap_diff(mut text: String) -> String {
    if text.len() > MAX_DIFF {
        let mut end = MAX_DIFF;
        while !text.is_char_boundary(end) { end -= 1; }
        text.truncate(end);
        text.push_str("\n... (diff truncated)");
    }
    text
}

/// Commit hashes come from `git log`; only full or abbreviated hex is accepted.
fn check_hash(hash: &str) -> Result<(), String> {
    if hash.len() < 4 || hash.len() > 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid commit: {hash:?}"));
    }
    Ok(())
}

#[derive(Serialize)]
pub struct CommitFile {
    path: String,
    /// One letter from `--name-status`: A, M, D, R, C or T.
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    orig: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    hash: String,
    parents: Vec<String>,
    author: String,
    email: String,
    time: i64,
    committer: String,
    committer_email: String,
    commit_time: i64,
    message: String,
    files: Vec<CommitFile>,
}

/// Parses `diff-tree --name-status -z`: "S\0path\0", renames and copies "R100\0old\0new\0".
fn parse_name_status(text: &str) -> Vec<CommitFile> {
    let mut out = Vec::new();
    let mut it = text.split('\0').filter(|s| !s.is_empty());
    while let Some(st) = it.next() {
        let status = st[..1].to_string();
        let Some(first) = it.next() else { break };
        if status == "R" || status == "C" {
            let Some(second) = it.next() else { break };
            out.push(CommitFile { path: second.to_string(), status, orig: Some(first.to_string()) });
        } else {
            out.push(CommitFile { path: first.to_string(), status, orig: None });
        }
    }
    out
}

/// The tree arguments that diff a commit against its first parent (or the
/// empty tree for a root commit). Merges are shown against the first parent.
fn commit_range(root: &str, hash: &str) -> Result<Vec<String>, String> {
    let line = git(root, &["rev-list", "--parents", "-n1", hash, "--"])?;
    let mut ids = line.split_whitespace().map(String::from);
    let full = ids.next().ok_or_else(|| format!("Unknown commit {hash}"))?;
    Ok(match ids.next() {
        Some(parent) => vec![parent, full],
        None => vec!["--root".into(), full],
    })
}

#[tauri::command]
pub async fn git_commit_detail(root: String, hash: String) -> Result<CommitDetail, String> {
    blocking(move || {
        check_hash(&hash)?;
        let top = top(&root)?;
        let info = git(&top, &["-c", "core.quotepath=false", "log", "-1", "--no-show-signature",
            "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B", &hash, "--"])?;
        let f: Vec<&str> = info.splitn(9, '\x1f').collect();
        if f.len() < 9 {
            return Err(format!("Unknown commit {hash}"));
        }
        let mut args = vec!["-c", "core.quotepath=false", "diff-tree", "-r", "-z", "-M", "--no-commit-id", "--name-status"];
        let range = commit_range(&top, &hash)?;
        args.extend(range.iter().map(String::as_str));
        let files = parse_name_status(&git(&top, &args)?);
        Ok(CommitDetail {
            hash: f[0].to_string(),
            parents: f[1].split_whitespace().map(String::from).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            time: f[4].parse().unwrap_or(0),
            committer: f[5].to_string(),
            committer_email: f[6].to_string(),
            commit_time: f[7].parse().unwrap_or(0),
            message: f[8].trim_end().to_string(),
            files,
        })
    })
    .await
}

/// Unified diff of one file in a commit (against its first parent).
#[tauri::command]
pub async fn git_commit_diff(root: String, hash: String, path: String, orig: Option<String>) -> Result<String, String> {
    blocking(move || {
        check_hash(&hash)?;
        let mut paths = vec![path];
        paths.extend(orig);
        check_paths(&paths)?;
        let range = commit_range(&root, &hash)?;
        let mut args = vec!["-c", "core.quotepath=false", "diff-tree", "-p", "-M", "--no-commit-id"];
        args.extend(range.iter().map(String::as_str));
        Ok(cap_diff(git_paths(&root, &args, &paths)?))
    })
    .await
}

/// Throws away work-tree changes: restores tracked files, deletes untracked ones.
#[tauri::command]
pub async fn git_discard(root: String, tracked: Vec<String>, untracked: Vec<String>) -> Result<(), String> {
    blocking(move || {
        if !tracked.is_empty() {
            check_paths(&tracked)?;
            git_paths(&root, &["checkout", "-q"], &tracked)?;
        }
        if !untracked.is_empty() {
            check_paths(&untracked)?;
            git_paths(&root, &["clean", "-f", "-q"], &untracked)?;
        }
        Ok(())
    })
    .await
}

/// Staged changes outside `paths`. `git stash push -- <paths>` still records
/// the whole index in the stash, so applying it would bring these back too.
fn staged_elsewhere(files: &[Change], paths: &[String]) -> Vec<String> {
    let wanted: std::collections::HashSet<&str> = paths.iter().map(String::as_str).collect();
    files
        .iter()
        .filter(|c| c.x != " " && c.x != "?" && !wanted.contains(c.path.as_str()))
        .map(|c| c.path.clone())
        .collect()
}

/// Stashes the given files (tracked and untracked), leaving the rest alone.
/// Refuses while other files have staged changes (see `staged_elsewhere`).
#[tauri::command]
pub async fn git_stash(root: String, paths: Vec<String>, message: String) -> Result<(), String> {
    blocking(move || {
        check_paths(&paths)?;
        if paths.len() > 200 {
            return Err("Select at most 200 files to stash".into());
        }
        let others = staged_elsewhere(&status_of(&top(&root)?)?, &paths);
        if let Some(first) = others.first() {
            return Err(format!(
                "Cannot stash only the selected files: {} other file(s) have staged changes (e.g. {first}), and git would put them in the stash too. Unstage them or include them in the selection.",
                others.len()
            ));
        }
        git_paths(&root, &["stash", "push", "-u", "-q", "-m", &message], &paths).map(|_| ())
    })
    .await
}

/// Appends anchored patterns ("/path", "/dir/") to the repository .gitignore.
#[tauri::command]
pub async fn git_ignore(root: String, patterns: Vec<String>) -> Result<(), String> {
    blocking(move || {
        check_paths(&patterns.iter().map(|p| p.trim_end_matches('/').to_string()).collect::<Vec<_>>())?;
        use std::io::Write;
        let file = std::path::Path::new(&top(&root)?).join(".gitignore");
        // Only a missing file counts as empty. The existing bytes are never
        // rewritten (whatever their encoding); new lines are appended.
        let old = match std::fs::read(&file) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(format!("Cannot read .gitignore: {e}")),
        };
        let mut text = String::new();
        if old.last().is_some_and(|&b| b != b'\n') {
            text.push('\n');
        }
        for p in &patterns {
            // Escape characters gitignore treats specially, so the line matches the path literally.
            let mut line = String::from("/");
            for ch in p.chars() {
                if matches!(ch, '*' | '?' | '[' | '\\' | '!' | '#') || (ch == ' ') { line.push('\\'); }
                line.push(ch);
            }
            text.push_str(&line);
            text.push('\n');
        }
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .and_then(|mut f| f.write_all(text.as_bytes()))
            .map_err(|e| format!("Cannot write .gitignore: {e}"))
    })
    .await
}

#[tauri::command]
pub async fn git_last_message(root: String) -> Result<String, String> {
    blocking(move || git(&root, &["log", "-1", "--format=%B"]).map(|s| s.trim_end().to_string())).await
}

/// Commits the staged changes, then optionally pushes the current branch.
#[tauri::command]
pub async fn git_commit(root: String, message: String, amend: bool, no_verify: bool, push: bool) -> Result<(), String> {
    blocking(move || {
        if message.trim().is_empty() {
            return Err("Enter a commit message".into());
        }
        let mut args = vec!["commit", "-q", "-m", message.as_str()];
        if amend { args.push("--amend"); }
        if no_verify { args.push("--no-verify"); }
        git(&root, &args)?;
        if push {
            git(&root, &["push"]).map_err(|e| format!("Committed, but push failed: {e}"))?;
        }
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_blame() {
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        let text = format!("{a} 1 1 2\nauthor Ann\nauthor-time 100\nsummary first\nfilename x\n\tline1\n{a} 2 2\n\tline2\n{b} 1 3 1\nauthor Bob\nauthor-time 200\nsummary second\nfilename x\n\tline3\n");
        let r = parse_blame(&text);
        assert_eq!(r.lines, vec![0, 0, 1]);
        assert_eq!(r.commits[1].author, "Bob");
        assert_eq!(r.commits[0].time, 100);
        assert_eq!(r.commits[0].summary, "first");
    }

    #[test]
    fn logs_only_changing_commands() {
        assert!(is_logged(&["push", "origin", "HEAD:refs/heads/main"]));
        assert!(is_logged(&["--literal-pathspecs", "add", "-A", "--", "a.txt"]));
        assert!(!is_logged(&["-c", "core.quotepath=false", "status", "--porcelain=v1"]));
        assert!(!is_logged(&["config", "--get", "branch.main.remote"]));
    }

    #[test]
    fn parses_status() {
        let s = parse_status("M  a.txt\0 M b c.txt\0R  new.txt\0old.txt\0?? 中文.md\0");
        let got: Vec<_> = s.iter().map(|c| (c.x.as_str(), c.y.as_str(), c.path.as_str())).collect();
        assert_eq!(got, [("M", " ", "a.txt"), (" ", "M", "b c.txt"), ("R", " ", "new.txt"), ("?", "?", "中文.md")]);
        assert_eq!(s[2].orig.as_deref(), Some("old.txt"));
        assert!(s[0].orig.is_none());
    }

    #[test]
    fn finds_staged_changes_outside_selection() {
        let s = parse_status("M  a.txt\0 M b.txt\0A  c.txt\0?? d.txt\0");
        assert_eq!(staged_elsewhere(&s, &["b.txt".into(), "a.txt".into()]), ["c.txt"]);
        assert!(staged_elsewhere(&s, &["a.txt".into(), "c.txt".into()]).is_empty());
    }

    #[test]
    fn rejects_outside_paths() {
        assert!(check_paths(&["../x".into()]).is_err());
        assert!(check_paths(&["C:\\x".into()]).is_err());
        assert!(check_paths(&["a/b.txt".into()]).is_ok());
    }

    #[test]
    fn parses_log_records() {
        let text = "a1\x1fb2 c3\x1fAnn\x1f100\x1fMerge x\x1fHEAD -> main, origin/main\x1e\nb2\x1f\x1fBob\x1f50\x1fInit\x1f\x1e\n";
        let c = parse_commits(text);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].parents, ["b2", "c3"]);
        assert_eq!(c[0].refs, ["HEAD -> main", "origin/main"]);
        assert!(c[1].parents.is_empty() && c[1].refs.is_empty());
    }

    #[test]
    fn parses_track() {
        assert_eq!(parse_track("ahead 2, behind 1"), (2, 1));
        assert_eq!(parse_track("behind 3"), (0, 3));
        assert_eq!(parse_track(""), (0, 0));
    }

    #[test]
    fn rejects_option_like_names() {
        assert!(check_rev("--upload-pack=x").is_err());
        assert!(check_rev("main").is_ok());
    }

    // Fixture tests below run the real git CLI in a temporary repository.
    fn repo(name: &str) -> (std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("tiny-editor-git-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        git(&root, &["init", "-q", "-b", "main"]).unwrap();
        git(&root, &["config", "user.name", "Test"]).unwrap();
        git(&root, &["config", "user.email", "test@example.com"]).unwrap();
        git(&root, &["config", "core.autocrlf", "false"]).unwrap();
        (dir, root)
    }

    fn commit_all(root: &str) {
        git(root, &["add", "-A"]).unwrap();
        git(root, &["commit", "-q", "-m", "init"]).unwrap();
    }

    fn short_status(root: &str) -> Vec<(String, String)> {
        status_of(root).unwrap().into_iter().map(|c| (c.x + &c.y, c.path)).collect()
    }

    fn run<T: Send + 'static>(f: impl std::future::Future<Output = Result<T, String>> + Send + 'static) -> Result<T, String> {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn graph_opens_before_first_commit() {
        let (dir, root) = repo("empty");
        let g = run(git_graph(root.clone())).unwrap();
        assert_eq!(g.head, "main");
        assert!(g.commits.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn commit_detail_lists_files_and_diffs() {
        let (dir, root) = repo("detail");
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\nfour\nfive\n").unwrap();
        std::fs::write(dir.join("b.txt"), "b\n").unwrap();
        commit_all(&root);
        let first = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let d = run(git_commit_detail(root.clone(), first.clone())).unwrap();
        let got: Vec<_> = d.files.iter().map(|f| (f.status.as_str(), f.path.as_str())).collect();
        assert_eq!(got, [("A", "a.txt"), ("A", "b.txt")]);
        assert!(d.parents.is_empty());
        assert!(run(git_commit_diff(root.clone(), first, "b.txt".into(), None)).unwrap().contains("+b"));

        git(&root, &["mv", "a.txt", "c.txt"]).unwrap();
        std::fs::write(dir.join("b.txt"), "b2\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-q", "-m", "second\n\nbody"]).unwrap();
        let second = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        let d = run(git_commit_detail(root.clone(), second.clone())).unwrap();
        assert_eq!(d.message, "second\n\nbody");
        let got: Vec<_> = d.files.iter().map(|f| (f.status.as_str(), f.path.as_str(), f.orig.as_deref())).collect();
        assert_eq!(got, [("M", "b.txt", None), ("R", "c.txt", Some("a.txt"))]);
        let diff = run(git_commit_diff(root.clone(), second.clone(), "b.txt".into(), None)).unwrap();
        assert!(diff.contains("-b\n") && diff.contains("+b2"));
        let diff = run(git_commit_diff(root.clone(), second, "c.txt".into(), Some("a.txt".into()))).unwrap();
        assert!(diff.contains("rename from a.txt"));
        assert!(run(git_commit_detail(root, "--all".into())).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unstaging_a_rename_restores_both_paths() {
        let (dir, root) = repo("rename");
        std::fs::write(dir.join("before.txt"), "same\n").unwrap();
        commit_all(&root);
        git(&root, &["mv", "before.txt", "after.txt"]).unwrap();
        assert_eq!(short_status(&root), [("R ".to_string(), "after.txt".to_string())]);
        run(git_unstage(root.clone(), vec!["after.txt".into()])).unwrap();
        let mut s = short_status(&root);
        s.sort();
        assert_eq!(s, [(" D".to_string(), "before.txt".to_string()), ("??".to_string(), "after.txt".to_string())]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ignore_appends_without_rewriting_existing_bytes() {
        let (dir, root) = repo("ignore");
        // Latin-1 "café" (not valid UTF-8), no trailing newline.
        std::fs::write(dir.join(".gitignore"), b"caf\xe9").unwrap();
        run(git_ignore(root.clone(), vec!["build/".into(), "a b.txt".into()])).unwrap();
        assert_eq!(std::fs::read(dir.join(".gitignore")).unwrap(), b"caf\xe9\n/build/\n/a\\ b.txt\n");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn stash_refuses_when_other_files_are_staged() {
        let (dir, root) = repo("stash");
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        std::fs::write(dir.join("b.txt"), "b\n").unwrap();
        commit_all(&root);
        std::fs::write(dir.join("a.txt"), "a2\n").unwrap();
        std::fs::write(dir.join("b.txt"), "b2\n").unwrap();
        git(&root, &["add", "b.txt"]).unwrap();
        let err = run(git_stash(root.clone(), vec!["a.txt".into()], "WIP".into())).unwrap_err();
        assert!(err.contains("b.txt"), "{err}");
        assert!(git(&root, &["stash", "list"]).unwrap().is_empty());
        // With nothing else staged, only the selected file is stashed.
        git(&root, &["reset", "-q"]).unwrap();
        run(git_stash(root.clone(), vec!["a.txt".into()], "WIP".into())).unwrap();
        assert_eq!(short_status(&root), [(" M".to_string(), "b.txt".to_string())]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn diff_texts_reports_changes_and_equality() {
        assert_eq!(run(diff_texts("a\nb\n".into(), "a\nb\n".into())).unwrap(), "");
        let d = run(diff_texts("a\nb\nc\n".into(), "a\nB\nc\nd\n".into())).unwrap();
        assert!(d.contains("-b\n") && d.contains("+B\n") && d.contains("+d\n"), "{d}");
    }

    #[test]
    fn branches_lists_local_and_remote() {
        let refs = "refs/heads/main\x1forigin/main\x1f100\x1fme\x1fabc\x1f\x1fmsg\n\
                    refs/remotes/origin/HEAD\x1f\x1f100\x1fme\x1fabc\x1f\x1fmsg\n\
                    refs/remotes/origin/dev\x1f\x1f90\x1fme\x1fdef\x1f\x1fdev msg\n";
        let b = parse_refs(refs);
        assert_eq!(b.len(), 2);
        assert!(!b[0].remote && b[0].name == "main" && b[0].upstream == "origin/main");
        assert!(b[1].remote && b[1].name == "origin/dev" && b[1].time == 90);
        let (dir, root) = repo("branches");
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        commit_all(&root);
        git(&root, &["branch", "feature"]).unwrap();
        let got = run(git_branches(root.clone())).unwrap();
        let names: Vec<_> = got.branches.iter().map(|b| b.name.as_str()).collect();
        assert!(names.contains(&"feature") && names.contains(&got.head.as_str()), "{names:?}");
        let _ = std::fs::remove_dir_all(dir);
    }
}
