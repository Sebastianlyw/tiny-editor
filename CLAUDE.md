# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

See also `AGENTS.md` (contributor guidelines) and `README.md` (features, limitations).

## Commands

Windows only (WebView2, stable Rust MSVC toolchain, VS Build Tools with C++). Node 20.19+ (20.x) or 22.12+.

- `npm ci` — install JS deps from the lockfile.
- `npm run dev` — runs `tauri dev`: copies decoders, starts Vite on port 5173 (`strictPort`), opens the app. Frontend hot-reloads; Rust changes rebuild and restart.
- `npm run build -- -- --locked` — release build to `src-tauri/target/release/tiny-editor.exe` (the trailing `--locked` goes to Cargo). Close the running exe first if Windows reports it is in use.
- Update the shipped binary after a verified build: `Copy-Item src-tauri\target\release\tiny-editor.exe bin\tiny-editor.exe -Force`.
- Rust-only check: `cargo check` from `src-tauri/`.

There is no JavaScript test suite, linter, or formatter. `npm test` is a placeholder that fails. A few Rust unit tests run with `cargo test` from `src-tauri/`; run a single one with `cargo test read_utf8`. Verify changes manually in `npm run dev`. For editor changes: open a folder, search for a file, edit it, save it, then reopen it. For preview or terminal changes, exercise the affected format or shell.

## Architecture

Plain JS (no framework) in `src/`, bundled by Vite into `dist/`. Rust backend in `src-tauri/src/`. They talk only through Tauri `invoke` commands and events.

**Frontend → Rust boundary.** Every backend command is registered in `generate_handler![...]` in `src-tauri/src/main.rs`. Adding a command means defining it there (or in `pty.rs`), registering it, and calling `invoke("snake_case_name", { camelCaseArgs })` from JS. Tauri maps camelCase JS args to snake_case Rust params, for example `shellKind` → `shell_kind`. Commands return `Result<T, String>`, and the JS side shows errors in `#status`. Plugin permissions are in `src-tauri/capabilities/default.json`. Only `core:default` and dialog open/ask are granted.

**Filesystem model** (`main.rs`):
- `list_dir` loads tree children lazily. `index_files` does a parallel walk with the `ignore` crate, honours `.gitignore`, and caps results at 200k. Both skip the `SKIP` list (`.git`, `node_modules`, `target`, ...).
- Search is client-side. `main.js` holds the whole relative-path index and filters it on each keystroke using `src/search.js` (query syntax: `ext:`, `in:`, `name:`, `^prefix`, `-exclude`, quoted phrases). If you change the syntax, also update the user-facing help in `src/helper.txt`, which is bundled with `?raw`.
- `read_text` rejects files over 20 MB and non-UTF-8 files. `write_text` only overwrites existing files. `save_note` is the only command that creates a file (`<root>\note.txt`).
- Local previews (images, Markdown images, models) load through the asset protocol with `convertFileSrc`. The scope starts empty in `tauri.conf.json`, and `allow_folder` adds each opened folder at runtime. Nothing outside opened folders can be loaded. CSP is disabled (`csp: null`).

**Tabs** (`main.js`): a single CodeMirror `EditorView` is shared by all tabs. Each tab keeps its own `EditorState`, and the theme and language are swapped with `Compartment`s. A tab's `kind` is `"file" | "note" | "help"`. Only `file` tabs are grouped by parent folder. `help` tabs are read-only. Binary previews (bitmaps, `.glb`) cannot be saved. Tabs that support previews switch between preview and raw text with `mode`. Language packages load on demand through `@codemirror/language-data`.

**Previews**: `markdown.js` renders with `marked` and sanitizes with DOMPurify, rewriting local image paths to asset URLs. `imageview.js` handles zoom and pan for bitmap and SVG images. PDFs open in an `<iframe>` using WebView2's built-in viewer, so nothing extra is bundled. Previews loaded from disk add a `?v=` cache-buster, which the asset protocol ignores, so they can reload after a change. `gltf.js` is loaded with `import()` only when a model is opened. It uses Draco and KTX2 decoders from `public/decoders/`. `scripts/copy-decoders.mjs` copies them there from `node_modules/three` on every dev or build run; the directory is gitignored.

**External changes** (`watch.rs`): `watch_folder` keeps one recursive `notify` watcher for the opened folder, replacing any earlier one. The OS callback drops paths inside `SKIP` folders and never blocks. It pushes into a bounded queue, and when that queue is full, or the OS reports a rescan, it sets `overflow` instead. Events are batched until there are 250 ms without changes, or 1 s at most. Each batch is sent as one `fs-change` event with payload `{ root, structure, content, overflow }`:
- `structure` holds paths that were created, removed or renamed.
- `content` holds paths that were only written.

In `main.js`, only `structure` and `overflow` re-list tree folders (`loadedDirs` records the ones shown) and mark the search index stale. `renderDir` keeps existing items, so expanded subfolders stay open. While the watcher works there is no time-based rescan. `buildIndex` runs one scan at a time and repeats it if the index went stale during the scan. Both kinds of path reload open tabs that have no unsaved edits. `reloadTab` merges overlapping requests and applies only the changed range (`minimalChange`), so undo history stays small. A reload that leaves the text unchanged does nothing, so the app's own saves are harmless.

`read_utf8_limited` (used by `read_text` and `read_note`) checks the 20 MB limit before reading and bounds the read itself. `cargo test` in `src-tauri/` runs the few Rust unit tests (in `main.rs`).

**Terminal**: `pty.rs` keeps a `PtyState` map from id to session using `portable-pty`. `pty_start` resolves the shell. For PowerShell, `find_pwsh` takes the highest major version 7 or later under `<Program Files>\PowerShell\*`, preferring stable over preview. It then tries `pwsh.exe` on PATH, then Windows PowerShell 5.1. For Bash it uses Git Bash from `Program Files`. It returns an id. Output streams back as `pty-data` events with payload `[id, text]`, and exit as `pty-exit` with payload `id`. `terminal.js` (xterm.js and the fit addon) routes these to tabs by id. `createTab(kind, closable)` builds each tab. The first PowerShell and Bash tabs are permanent. Tabs added with the + button (whose menu reuses `#ctxmenu`) can be closed. Dropping a `Session` kills the child process.

Events can arrive before `pty_start` returns, so `terminal.js` holds output for ids it doesn't know yet in `early` and replays it once the id is assigned. This is required: ConPTY's first output is a cursor-position query (`ESC[6n`), and the shell prints nothing until xterm answers it. If that query is dropped, the terminal stays blank.

**Git branch**: `git_branch` in `main.rs` finds `.git` by searching up from the opened folder. A `.git` file (`gitdir:`), as used by worktrees and submodules, is followed. It reads `HEAD` directly, with no git process. `gitbranch.js` polls it every 2 s while the window is visible, because the folder watcher skips `.git`.

**Theming**: CSS variables in `index.html` plus `solarized.js` (light editor and terminal themes). One Dark is the dark theme. Theme choice and sidebar width are persisted in `localStorage`.

## Style

JS uses 2-space indent, double quotes, and camelCase. Rust uses 4-space indent and snake_case, including Tauri command names. Keep formatting changes local to the code you touch. Commit subjects are short and imperative (e.g. `Fix Markdown image paths`).
