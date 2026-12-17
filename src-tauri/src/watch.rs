use notify::event::{EventKind, ModifyKind};
use notify::{recommended_watcher, Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, TrySendError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

/// The watcher for the opened folder. Replacing it stops the previous watch.
#[derive(Default)]
pub struct WatchState(Mutex<Option<RecommendedWatcher>>);

/// A batch of changes. `structure` holds paths that were created, removed or
/// renamed (the tree and search index need them). `content` holds paths whose
/// contents changed (only open tabs care). `overflow` means changes were lost
/// or too many to list (a git checkout, an OS buffer overflow), so the UI
/// should refresh everything it shows.
#[derive(Serialize, Clone)]
struct FsChange {
    root: String,
    structure: Vec<String>,
    content: Vec<String>,
    overflow: bool,
}

/// Most paths kept per batch, and most events queued between the OS callback
/// and the batching thread. Beyond either, the batch turns into `overflow`.
const MAX_PATHS: usize = 2000;
const QUEUE: usize = 4096;

/// Paths inside skipped folders (.git, node_modules, ...) are not shown in the UI.
fn skipped(base: &Path, p: &Path) -> bool {
    let rel = p.strip_prefix(base).unwrap_or(p);
    rel.components().any(|c| crate::SKIP.contains(&c.as_os_str().to_string_lossy().as_ref()))
}

/// Changes to git state (index, HEAD, refs, ...) in `<root>/.git`. Lock files,
/// objects and logs are left out: they change together with the files that matter,
/// and leaving them out keeps git's own reads from causing refresh loops.
fn git_meta(base: &Path, p: &Path) -> bool {
    let Ok(rel) = p.strip_prefix(base) else { return false };
    let mut parts = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned());
    if parts.next().as_deref() != Some(".git") {
        return false;
    }
    let second = parts.next();
    !matches!(second.as_deref(), None | Some("objects") | Some("logs"))
        && !p.extension().is_some_and(|e| e == "lock")
}

/// Watches `root` recursively. Events are batched until things are quiet for
/// 250 ms (at most 1 s), then sent as one `fs-change` event. Changes to git
/// state send a `git-change` event (with the root) instead.
#[tauri::command]
pub fn watch_folder(app: AppHandle, state: State<'_, WatchState>, root: String) -> Result<(), String> {
    let mut slot = state.0.lock().unwrap();
    *slot = None; // drops the old watcher; its batching thread ends when the channel closes
    let base = PathBuf::from(&root);

    // The OS callback filters first and never blocks: when the queue is full it
    // only raises `lost`, and the next batch becomes a full refresh.
    let (tx, rx) = mpsc::sync_channel::<Event>(QUEUE);
    let lost = Arc::new(AtomicBool::new(false));
    let lost_cb = lost.clone();
    let git = Arc::new(AtomicBool::new(false));
    let git_cb = git.clone();
    let base_cb = base.clone();
    let mut watcher = recommended_watcher(move |res: notify::Result<Event>| {
        // Watcher errors and OS buffer overflows (Rescan) mean changes were missed:
        // wake the batching thread with an empty event so it sends a full refresh.
        let mut e = match res {
            Ok(e) => e,
            Err(_) => {
                lost_cb.store(true, Ordering::Relaxed);
                Event::new(EventKind::Other)
            }
        };
        if e.need_rescan() {
            lost_cb.store(true, Ordering::Relaxed);
        }
        if e.kind.is_access() {
            return;
        }
        let git_hit = e.paths.iter().any(|p| git_meta(&base_cb, p));
        if git_hit {
            git_cb.store(true, Ordering::Relaxed);
        }
        e.paths.retain(|p| !skipped(&base_cb, p));
        if e.paths.is_empty() && !git_hit && !lost_cb.load(Ordering::Relaxed) {
            return;
        }
        match tx.try_send(e) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => lost_cb.store(true, Ordering::Relaxed),
            Err(TrySendError::Disconnected(_)) => {}
        }
    })
    .map_err(|e| e.to_string())?;
    watcher.watch(&base, RecursiveMode::Recursive).map_err(|e| e.to_string())?;

    std::thread::spawn(move || {
        while let Ok(first) = rx.recv() {
            // path -> true if it was created, removed or renamed (not just written)
            let mut paths: HashMap<String, bool> = HashMap::new();
            let mut overflow = false;
            let mut add = |e: Event| {
                // A plain content write is Modify(Any/Data/Metadata); everything
                // else (create, remove, rename, unknown) may change listings.
                let structural = !matches!(e.kind, EventKind::Modify(k) if !matches!(k, ModifyKind::Name(_)));
                for p in e.paths {
                    if paths.len() >= MAX_PATHS {
                        overflow = true;
                        break;
                    }
                    *paths.entry(p.to_string_lossy().into_owned()).or_default() |= structural;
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
            overflow |= lost.swap(false, Ordering::Relaxed);
            if git.swap(false, Ordering::Relaxed) {
                let _ = app.emit("git-change", base.to_string_lossy().into_owned());
            }
            if paths.is_empty() && !overflow {
                continue;
            }
            let (structure, content): (Vec<_>, Vec<_>) = paths.into_iter().partition(|(_, s)| *s);
            let change = FsChange {
                root: base.to_string_lossy().into_owned(),
                structure: structure.into_iter().map(|(p, _)| p).collect(),
                content: content.into_iter().map(|(p, _)| p).collect(),
                overflow,
            };
            let _ = app.emit("fs-change", change);
        }
    });
    *slot = Some(watcher);
    Ok(())
}
