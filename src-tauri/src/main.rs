#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs;
use std::path::Path;

mod pty;
mod watch;

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    is_dir: bool,
}

const SKIP: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv"];

#[tauri::command]
fn list_dir(path: String) -> Result<Vec<Entry>, String> {
    let mut out: Vec<Entry> = fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if SKIP.contains(&name.as_str()) {
                return None;
            }
            let is_dir = e.file_type().ok()?.is_dir();
            Some(Entry { path: e.path().to_string_lossy().into_owned(), name, is_dir })
        })
        .collect();
    // Folders first, then case-insensitive by name (lower-cased once per entry).
    out.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
    Ok(out)
}

/// Lists every file under `root` once (relative paths, `/` separated) so the UI
/// can filter instantly per keystroke. Parallel walk; honours .gitignore.
#[tauri::command]
async fn index_files(root: String) -> Result<Vec<String>, String> {
    // The walk blocks, so keep it off the async runtime's worker threads.
    tauri::async_runtime::spawn_blocking(move || walk_files(&root))
        .await
        .map_err(|e| e.to_string())
}

fn walk_files(root: &str) -> Vec<String> {
    use ignore::{WalkBuilder, WalkState};
    use std::sync::{Arc, Mutex};
    const LIMIT: usize = 200_000;
    let out = Arc::new(Mutex::new(Vec::<String>::new()));
    let base = std::path::PathBuf::from(root);
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .filter_entry(|e| !SKIP.contains(&e.file_name().to_string_lossy().as_ref()))
        .build_parallel()
        .run(|| {
            let out = out.clone();
            let base = base.clone();
            Box::new(move |res| {
                let Ok(e) = res else { return WalkState::Continue };
                if e.file_type().is_some_and(|t| t.is_file()) {
                    // Build the string before taking the lock; only the push is shared.
                    let rel = e.path().strip_prefix(&base).unwrap_or(e.path());
                    let rel = rel.to_string_lossy().replace('\\', "/");
                    let mut v = out.lock().unwrap();
                    if v.len() >= LIMIT {
                        return WalkState::Quit;
                    }
                    v.push(rel);
                }
                WalkState::Continue
            })
        });
    let mut v = Arc::try_unwrap(out).unwrap().into_inner().unwrap();
    // Lower-case each path once instead of on every comparison.
    v.sort_by_cached_key(|s| s.to_lowercase());
    v
}

/// Lets the webview load files (images) from the opened folder via the asset protocol.
/// The scope starts empty, so nothing outside opened folders is reachable.
#[tauri::command]
fn allow_folder(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use tauri::Manager;
    if !Path::new(&path).is_dir() {
        return Err("Not a folder".into());
    }
    app.asset_protocol_scope().allow_directory(&path, true).map_err(|e| e.to_string())
}

/// Opens Explorer with the file selected.
#[tauri::command]
fn reveal_in_folder(path: String) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let p = Path::new(&path);
    if !p.exists() {
        return Err("File does not exist".into());
    }
    // raw_arg: explorer needs `/select,"path"` unescaped as one argument.
    std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{}\"", p.display()))
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// The single notebook lives at `<root>\note.txt`. Missing file reads as "".
fn note_path(root: &str) -> Result<std::path::PathBuf, String> {
    let r = Path::new(root);
    if !r.is_dir() {
        return Err("Folder does not exist".into());
    }
    Ok(r.join("note.txt"))
}

#[tauri::command]
fn read_note(root: String) -> Result<String, String> {
    let p = note_path(&root)?;
    if !p.exists() {
        return Ok(String::new());
    }
    read_utf8_limited(&p)
}

/// Creates note.txt on first save.
#[tauri::command]
fn save_note(root: String, content: String) -> Result<(), String> {
    fs::write(note_path(&root)?, content).map_err(|e| e.to_string())
}

const MAX_TEXT: u64 = 20 * 1024 * 1024;

/// Reads a UTF-8 file of at most MAX_TEXT bytes. The size is checked before
/// reading, and the read itself is bounded, so a huge file (or one that grows
/// while being read) never gets loaded into memory.
fn read_utf8_limited(path: &Path) -> Result<String, String> {
    use std::io::Read;
    let too_large = || "File too large (>20MB)".to_string();
    let file = fs::File::open(path).map_err(|e| e.to_string())?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if len > MAX_TEXT {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(MAX_TEXT + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_TEXT {
        return Err(too_large());
    }
    String::from_utf8(bytes).map_err(|_| "Not a UTF-8 text file".into())
}

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    read_utf8_limited(Path::new(&path))
}

/// The current git branch of the repository containing `root` (searching up
/// from it), read straight from HEAD without running git. A detached HEAD is
/// shown as a short commit hash. `None` when `root` is not inside a repository.
#[tauri::command]
fn git_branch(root: String) -> Option<String> {
    let start = Path::new(&root);
    let dot_git = start.ancestors().map(|d| d.join(".git")).find(|p| p.exists())?;
    // Worktrees and submodules have a `.git` file: "gitdir: <path>".
    let git_dir = if dot_git.is_file() {
        let text = fs::read_to_string(&dot_git).ok()?;
        let target = text.trim().strip_prefix("gitdir:")?.trim();
        dot_git.parent()?.join(target)
    } else {
        dot_git
    };
    let head = fs::read_to_string(git_dir.join("HEAD")).ok()?;
    let head = head.trim();
    match head.strip_prefix("ref:") {
        Some(r) => {
            let r = r.trim();
            Some(r.strip_prefix("refs/heads/").unwrap_or(r).to_string())
        }
        None => Some(format!("{} (detached)", head.get(..7)?)),
    }
}

#[tauri::command]
fn write_text(path: String, content: String) -> Result<(), String> {
    if !Path::new(&path).is_file() {
        return Err("File does not exist".into());
    }
    fs::write(&path, content).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::PtyState::default())
        .manage(watch::WatchState::default())
        .invoke_handler(tauri::generate_handler![
            list_dir, index_files, allow_folder, reveal_in_folder, read_note, save_note, read_text, write_text, git_branch,
            pty::pty_start, pty::pty_write, pty::pty_resize, pty::pty_kill,
            watch::watch_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running app");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("tiny-editor-test-{}-{name}", std::process::id()));
        fs::write(&p, bytes).unwrap();
        p
    }

    #[test]
    fn read_utf8_limited_checks_size_and_encoding() {
        let ok = temp_file("ok.txt", "héllo\r\n".as_bytes());
        assert_eq!(read_utf8_limited(&ok).unwrap(), "héllo\r\n");

        let at_limit = temp_file("limit.txt", &vec![b'a'; MAX_TEXT as usize]);
        assert_eq!(read_utf8_limited(&at_limit).unwrap().len(), MAX_TEXT as usize);

        let over = temp_file("over.txt", &vec![b'a'; MAX_TEXT as usize + 1]);
        assert!(read_utf8_limited(&over).unwrap_err().contains("too large"));

        let bad = temp_file("bad.txt", &[0xff, 0xfe, 0x00]);
        assert!(read_utf8_limited(&bad).unwrap_err().contains("UTF-8"));

        for p in [ok, at_limit, over, bad] {
            let _ = fs::remove_file(p);
        }
    }

    #[test]
    fn git_branch_reads_head() {
        let dir = std::env::temp_dir().join(format!("tiny-editor-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::create_dir_all(dir.join("sub/deeper")).unwrap();
        let root = |p: &str| dir.join(p).to_string_lossy().into_owned();

        fs::write(dir.join(".git/HEAD"), "ref: refs/heads/feature/x\n").unwrap();
        assert_eq!(git_branch(root("sub/deeper")).as_deref(), Some("feature/x"));

        fs::write(dir.join(".git/HEAD"), "0123456789abcdef0123456789abcdef01234567\n").unwrap();
        assert_eq!(git_branch(root("")).as_deref(), Some("0123456 (detached)"));

        // A worktree: `.git` is a file pointing at the real git dir.
        fs::create_dir_all(dir.join("wt-git")).unwrap();
        fs::write(dir.join("wt-git/HEAD"), "ref: refs/heads/wt\n").unwrap();
        fs::write(dir.join("sub/.git"), "gitdir: ../wt-git\n").unwrap();
        assert_eq!(git_branch(root("sub/deeper")).as_deref(), Some("wt"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn walk_files_sorts_case_insensitively_and_skips() {
        let dir = std::env::temp_dir().join(format!("tiny-editor-walk-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("Sub")).unwrap();
        fs::create_dir_all(dir.join("node_modules")).unwrap();
        for f in ["b.txt", "A.txt", "Sub/c.txt", "node_modules/x.js"] {
            fs::write(dir.join(f), "").unwrap();
        }
        assert_eq!(walk_files(&dir.to_string_lossy()), ["A.txt", "b.txt", "Sub/c.txt"]);
        let _ = fs::remove_dir_all(&dir);
    }
}
