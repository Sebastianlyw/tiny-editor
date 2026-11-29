use notify::{recommended_watcher, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// The watcher for the opened folder. Replacing it stops the previous watch.
#[derive(Default)]
pub struct WatchState(Mutex<Option<RecommendedWatcher>>);

/// A batch of changed paths. `overflow` means too many changed to list
/// (e.g. a git checkout), so the UI should refresh everything it shows.
#[derive(Serialize, Clone)]
struct FsChange {
    root: String,
    paths: Vec<String>,
    overflow: bool,
}

const MAX_PATHS: usize = 2000;

/// Paths inside skipped folders (.git, node_modules, ...) are not shown in the UI.
fn skipped(base: &Path, p: &Path) -> bool {
    let rel = p.strip_prefix(base).unwrap_or(p);
    rel.components().any(|c| crate::SKIP.contains(&c.as_os_str().to_string_lossy().as_ref()))
}

/// Watches `root` recursively. Events are batched until things are quiet for
/// 250 ms (at most 1 s), then sent as one `fs-change` event.
#[tauri::command]
pub fn watch_folder(app: AppHandle, state: State<'_, WatchState>, root: String) -> Result<(), String> {
    let mut slot = state.0.lock().unwrap();
    *slot = None; // drops the old watcher; its batching thread ends when the channel closes
    let (tx, rx) = mpsc::channel::<Event>();
    let mut watcher = recommended_watcher(move |res: notify::Result<Event>| {
        if let Ok(e) = res {
            if !e.kind.is_access() {
                let _ = tx.send(e);
            }
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(Path::new(&root), RecursiveMode::Recursive).map_err(|e| e.to_string())?;

    let base = PathBuf::from(&root);
    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            let mut paths = HashSet::new();
            let mut overflow = false;
            let mut add = |e: Event| {
                for p in e.paths {
                    if skipped(&base, &p) {
                        continue;
                    }
                    if paths.len() >= MAX_PATHS {
                        overflow = true;
                    } else {
                        paths.insert(p.to_string_lossy().into_owned());
                    }
                }
            };
            add(first);
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(1) {
                match rx.recv_timeout(Duration::from_millis(250)) {
                    Ok(e) => add(e),
                    Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            if !paths.is_empty() || overflow {
                let paths = paths.into_iter().collect();
                let _ = app.emit("fs-change", FsChange { root: base.to_string_lossy().into_owned(), paths, overflow });
            }
        }
    });
    *slot = Some(watcher);
    Ok(())
}
