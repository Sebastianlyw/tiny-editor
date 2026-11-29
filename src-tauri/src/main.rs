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
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// Lists every file under `root` once (relative paths, `/` separated) so the UI
/// can filter instantly per keystroke. Parallel walk; honours .gitignore.
#[tauri::command]
async fn index_files(root: String) -> Result<Vec<String>, String> {
    use ignore::{WalkBuilder, WalkState};
    use std::sync::{Arc, Mutex};
    const LIMIT: usize = 200_000;
    let out = Arc::new(Mutex::new(Vec::<String>::new()));
    let base = std::path::PathBuf::from(&root);
    WalkBuilder::new(&root)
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
                    let rel = e.path().strip_prefix(&base).unwrap_or(e.path());
                    let mut v = out.lock().unwrap();
                    if v.len() >= LIMIT {
                        return WalkState::Quit;
                    }
                    v.push(rel.to_string_lossy().replace('\\', "/"));
                }
                WalkState::Continue
            })
        });
    let mut v = Arc::try_unwrap(out).unwrap().into_inner().unwrap();
    v.sort_unstable_by_key(|s| s.to_lowercase());
    Ok(v)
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
    fs::read_to_string(&p).map_err(|e| e.to_string())
}

/// Creates note.txt on first save.
#[tauri::command]
fn save_note(root: String, content: String) -> Result<(), String> {
    fs::write(note_path(&root)?, content).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_text(path: String) -> Result<String, String> {
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("File too large (>20MB)".into());
    }
    String::from_utf8(bytes).map_err(|_| "Not a UTF-8 text file".into())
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
            list_dir, index_files, allow_folder, reveal_in_folder, read_note, save_note, read_text, write_text,
            pty::pty_start, pty::pty_write, pty::pty_resize, pty::pty_kill,
            watch::watch_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running app");
}
