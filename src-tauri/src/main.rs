#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::fs;
use std::path::Path;

mod browser;
mod definition;
mod git;
mod pty;
mod search;
mod watch;

#[derive(Serialize)]
struct Entry {
    name: String,
    path: String,
    is_dir: bool,
}

const SKIP: &[&str] = &[".git", "node_modules", "target", "__pycache__", ".venv"];

/// Folders left out of the file index and content search: SKIP, plus cache
/// folders (`.cache`, `cache`, `.pytest_cache`, `.parcel-cache`, ...) and a few
/// well-known tool caches. They stay visible in the tree.
fn skip_scan(name: &str) -> bool {
    if SKIP.contains(&name) {
        return true;
    }
    let n = name.to_ascii_lowercase();
    let core = n.trim_matches(|c| c == '.' || c == '_');
    core == "cache" || core.ends_with("_cache") || core.ends_with("-cache") || core.ends_with(".cache")
        || [".next", ".nuxt", ".turbo", ".gradle", ".vs", ".angular", ".svelte-kit"].contains(&n.as_str())
}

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
        .filter_entry(|e| !skip_scan(&e.file_name().to_string_lossy()))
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

/// The file or folder passed on the command line, for example by Explorer when
/// a file is opened with Tiny Editor. A file is also added to the asset scope,
/// so image and 3D previews work outside the opened folder.
#[derive(Serialize)]
struct LaunchPath {
    path: String,
    is_dir: bool,
}

#[tauri::command]
fn launch_path(app: tauri::AppHandle) -> Option<LaunchPath> {
    use tauri::Manager;
    let arg = std::env::args_os().skip(1).find(|a| !a.to_string_lossy().starts_with('-'))?;
    let path = std::path::absolute(Path::new(&arg)).ok()?;
    let is_dir = path.is_dir();
    if !is_dir && !path.is_file() {
        return None;
    }
    if !is_dir {
        let _ = app.asset_protocol_scope().allow_file(&path);
    }
    Some(LaunchPath { path: path.to_string_lossy().into_owned(), is_dir })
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

/// The single notebook, shared by all folders:
/// `%LOCALAPPDATA%\com.tinyeditor.app\note.txt`.
fn note_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    use tauri::Manager;
    Ok(app.path().app_local_data_dir().map_err(|e| e.to_string())?.join("note.txt"))
}

#[derive(serde::Serialize)]
struct Note {
    path: String,
    text: String,
}

/// A missing note reads as "".
#[tauri::command]
fn read_note(app: tauri::AppHandle) -> Result<Note, String> {
    let p = note_path(&app)?;
    let text = if p.exists() { read_utf8_limited(&p)? } else { String::new() };
    Ok(Note { path: p.to_string_lossy().into_owned(), text })
}

/// Creates the folder and note.txt on first save.
#[tauri::command]
fn save_note(app: tauri::AppHandle, content: String) -> Result<(), String> {
    let p = note_path(&app)?;
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(p, content).map_err(|e| e.to_string())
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

/// Rejects names Windows cannot store as typed: path separators, reserved
/// characters and device names, and trailing dots or spaces (Windows drops them).
fn check_entry_name(name: &str) -> Result<(), String> {
    let bad = name.is_empty()
        || name == "."
        || name == ".."
        || name.ends_with(['.', ' '])
        || name.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c));
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str())
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.as_bytes()[3].is_ascii_digit());
    if bad || reserved {
        return Err(format!("Invalid name: {name:?}"));
    }
    Ok(())
}

/// Creates an empty file or a folder named `name` in `parent` and returns its
/// path. Fails if anything with that name already exists.
#[tauri::command]
fn create_entry(parent: String, name: String, is_dir: bool) -> Result<String, String> {
    check_entry_name(&name)?;
    let dir = Path::new(&parent);
    if !dir.is_dir() {
        return Err("Folder does not exist".into());
    }
    let path = dir.join(&name);
    let res = if is_dir {
        fs::create_dir(&path)
    } else {
        fs::OpenOptions::new().write(true).create_new(true).open(&path).map(|_| ())
    };
    res.map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("{name} already exists"),
        _ => e.to_string(),
    })?;
    Ok(path.to_string_lossy().into_owned())
}

/// Moves a file or folder to the Recycle Bin (undoable from Explorer).
#[tauri::command]
fn delete_entry(path: String) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{SHFileOperationW, SHFILEOPSTRUCTW};
    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x4;
    const FOF_NOCONFIRMATION: u16 = 0x10;
    const FOF_ALLOWUNDO: u16 = 0x40;
    const FOF_NOERRORUI: u16 = 0x400;
    // The shell needs a full path with backslashes; never the drive root.
    let path = path.replace('/', "\\");
    let p = Path::new(&path);
    if !p.is_absolute() || p.parent().is_none() {
        return Err("Invalid path".into());
    }
    if fs::symlink_metadata(p).is_err() {
        return Err("Not found".into());
    }
    let mut from: Vec<u16> = p.as_os_str().encode_wide().collect();
    from.extend([0, 0]); // a double-NUL-terminated list of one path
    let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    op.wFunc = FO_DELETE as _;
    op.pFrom = from.as_ptr();
    op.fFlags = (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI) as _;
    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 || op.fAnyOperationsAborted != 0 {
        return Err(format!("Cannot move to the Recycle Bin (error {code:#x}); the file may be in use"));
    }
    Ok(())
}

/// Renames a file or folder inside its own folder and returns the new path.
/// Fails if another entry already has that name; a change of case only is allowed.
#[tauri::command]
fn rename_entry(path: String, name: String) -> Result<String, String> {
    check_entry_name(&name)?;
    let from = Path::new(&path);
    let parent = from.parent().ok_or("Invalid path")?;
    if fs::symlink_metadata(from).is_err() {
        return Err("Not found".into());
    }
    let to = parent.join(&name);
    let same = from.file_name().map(|n| n.to_string_lossy().to_lowercase()) == Some(name.to_lowercase());
    if !same && fs::symlink_metadata(&to).is_ok() {
        return Err(format!("{name} already exists"));
    }
    fs::rename(from, &to).map_err(|e| e.to_string())?;
    Ok(to.to_string_lossy().into_owned())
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
        .setup(|app| {
            git::init(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_dir, index_files, allow_folder, launch_path, reveal_in_folder, read_note, save_note, read_text, write_text, create_entry, rename_entry, delete_entry, git_branch,
            pty::pty_start, pty::pty_write, pty::pty_resize, pty::pty_kill, pty::pty_agents,
            watch::watch_folder, search::search_content, definition::find_definitions, search::cancel_search,
            git::git_graph, git::git_branches, git::diff_texts, git::git_checkout, git::git_create_branch, git::git_delete_branch,
            git::git_delete_remote_branch, git::git_fetch, git::git_push, git::git_pull, git::git_blame,
            git::git_status, git::git_stage, git::git_unstage, git::git_diff, git::git_commit_detail, git::git_commit_diff, git::git_last_message, git::git_commit, git::git_discard, git::git_stash, git::git_ignore,
            browser::browser_open, browser::browser_navigate, browser::browser_bounds,
            browser::browser_visible, browser::browser_go, browser::browser_close,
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
    fn create_entry_validates_and_refuses_overwrite() {
        let dir = std::env::temp_dir().join(format!("tiny-editor-create-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let parent = dir.to_string_lossy().into_owned();
        for bad in ["", "..", "a/b", "a\\b", "x:y", "con", "Nul.txt", "COM1", "trail.", "trail "] {
            assert!(create_entry(parent.clone(), bad.into(), false).is_err(), "{bad:?}");
        }
        let f = create_entry(parent.clone(), "new.txt".into(), false).unwrap();
        assert!(Path::new(&f).is_file());
        assert!(create_entry(parent.clone(), "new.txt".into(), false).unwrap_err().contains("already exists"));
        let d = create_entry(parent.clone(), "sub".into(), true).unwrap();
        assert!(Path::new(&d).is_dir());
        assert!(create_entry(parent, "console.log".into(), false).is_ok());
        let _ = fs::remove_dir_all(&dir);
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
        fs::create_dir_all(dir.join(".pytest_cache")).unwrap();
        for f in ["b.txt", "A.txt", "Sub/c.txt", "node_modules/x.js", ".pytest_cache/y.txt"] {
            fs::write(dir.join(f), "").unwrap();
        }
        assert_eq!(walk_files(&dir.to_string_lossy()), ["A.txt", "b.txt", "Sub/c.txt"]);
        let _ = fs::remove_dir_all(&dir);
    }
}
