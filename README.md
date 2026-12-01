# Tiny Editor

A lightweight Windows desktop text editor built with Tauri 2, CodeMirror 6, and Rust. Run `bin/tiny-editor.exe` directly on Windows 10/11 with the WebView2 Runtime installed.

## Features

- Browse folders with a file tree that loads subfolders on demand.
- Search file names and paths, including filters documented in the in-app Help.
- Edit UTF-8 text with automatic syntax highlighting and multiple tabs. Tabs from the same folder group automatically and can be collapsed.
- Keep a notebook in the current folder's `note.txt`, created when first saved.
- Preview Markdown with local images, SVG, and common bitmap formats. Images can be zoomed with the mouse wheel, panned by dragging, and toggled between Fit and 100% with a double-click.
- View PDF files in the built-in WebView2 PDF viewer.
- Follow external changes: files added, removed, or renamed in the opened folder appear in the tree and search, and open tabs without unsaved edits reload.
- View glTF and GLB models with Draco, KTX2/Basis, and Meshopt support. Drag with the left mouse button to rotate, right-drag to pan, and scroll to zoom.
- Open PowerShell and Git Bash in the integrated terminal, add more terminal tabs with the + button, resize its pane, and restart sessions.
- See the opened folder's git branch at the bottom of the sidebar.
- Switch between One Dark and Solarized Light themes. Theme and sidebar width are remembered.
- Use file context menus to reveal files in Explorer or switch supported previews to raw text.

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl+O | Open a folder |
| Ctrl+P | Focus file search |
| Ctrl+S | Save the current file |
| Ctrl+W | Close the current tab |
| Ctrl+C in terminal | Copy selected text or interrupt the command |
| Ctrl+V in terminal | Paste |

In search, Enter opens the first result and Escape clears the query. Middle-click closes a tab.

## Development Setup

Use Windows with the following tools installed.

| Tool | Requirement |
| --- | --- |
| Node.js and npm | Node 20.19+ on the 20.x line, or 22.12+ as required by the locked Vite dependency |
| Rust | Stable MSVC toolchain installed through rustup |
| Microsoft C++ build tools | MSVC x64/x86 compiler and Windows SDK, available through Visual Studio's Desktop development with C++ workload |
| WebView2 Runtime | Required to display the desktop interface |
| Git for Windows | Provides Git Bash for the terminal tab |
| PowerShell 7 | Preferred terminal shell, with Windows PowerShell as a fallback |

Install JavaScript dependencies from the repository root using the committed lockfile.

```powershell
npm ci
npm run dev
```

Development mode starts Vite on port 5173 and opens the Tauri desktop window. Frontend changes refresh the interface. Rust changes rebuild and restart the app.

## Production Build

```powershell
npm run build -- -- --locked
```

The trailing Cargo argument enforces `src-tauri/Cargo.lock`. The executable is written to `src-tauri/target/release/tiny-editor.exe`. Close that executable before rebuilding if Windows reports it is in use.

Both development and production builds run `scripts/copy-decoders.mjs`, copying the installed three.js Draco and Basis decoders into `public/decoders/` for offline previews.

To update the distributable after verifying a build, run

```powershell
Copy-Item src-tauri\target\release\tiny-editor.exe bin\tiny-editor.exe -Force
```

Keep `package-lock.json` and `src-tauri/Cargo.lock` committed. Generated dependencies and build output are excluded through `.gitignore`.

## Project Structure

```text
bin/tiny-editor.exe         Prebuilt Windows executable
index.html                  Layout and theme CSS
src/main.js                 File tree, tabs, editor, and UI coordination
src/search.js               Search parsing and matching
src/terminal.js             xterm.js terminal interface and terminal tabs
src/gitbranch.js            Git branch display in the sidebar
src/markdown.js             Markdown rendering and sanitization
src/imageview.js            Zoomable image preview
src/gltf.js                 Lazy-loaded three.js model preview
src/solarized.js            Editor and terminal light themes
src/helper.txt              In-app help
scripts/copy-decoders.mjs   Offline decoder asset preparation
src-tauri/src/main.rs       Filesystem and system commands
src-tauri/src/pty.rs        Terminal process management
src-tauri/src/watch.rs      Opened-folder change watching
src-tauri/tauri.conf.json   Desktop configuration
src-tauri/capabilities/    Tauri permissions
```

The frontend runs in WebView2 and communicates with Rust through Tauri commands and events. Rust handles filesystem access, parallel file indexing using the `ignore` crate, and terminal sessions using `portable-pty`, and folder watching using `notify`. Syntax language packages and 3D rendering code load on demand. Release builds enable size optimization, LTO, and symbol stripping.

## Verification

There is currently no automated test suite. `npm test` is a placeholder that exits with an error. Build the app and manually exercise affected workflows, including opening folders, searching, editing and saving files, switching tabs, previews, and terminal sessions. See [AGENTS.md](AGENTS.md) for contributor guidance.

## Security and Limitations

Markdown output is sanitized with DOMPurify. SVG previews use image elements, and preview links are prevented from navigating the app window. Local preview assets are scoped to opened folders, which remain allowed until the app exits. Content Security Policy is currently disabled.

The app supports Windows and UTF-8 text files up to 20 MB. External Markdown links are blocked, while in-page anchors work. Normal text saves require an existing file, while notebook saves can create `note.txt`. Image, PDF, and GLB previews are excluded from text saving.
