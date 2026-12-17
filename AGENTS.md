# Repository Guidelines

## Project Structure

Tiny Editor is a Windows desktop editor built with Tauri 2, Rust, and a Vite frontend. `index.html` contains the layout and CSS theme variables. `src/main.js` wires the file tree, tabs, and CodeMirror editor. Feature modules in `src/` handle search, Markdown, glTF previews, terminal sessions, and the Solarized theme.

`src-tauri/src/main.rs` implements filesystem commands. `src-tauri/src/pty.rs` manages terminal processes. Tauri configuration and permissions live in `src-tauri/tauri.conf.json` and `src-tauri/capabilities/`. App icons live in `src-tauri/icons/`, and `bin/` contains the prebuilt executable.

## Build and Development

Use Windows with WebView2, stable Rust with the MSVC toolchain, and Visual Studio Build Tools 2022 with Desktop development with C++. The locked Vite version requires Node.js 20.19+ on the 20.x line or 22.12+.

- `npm ci` installs JavaScript dependencies from the lockfile.
- `npm run dev` starts the desktop app, serves Vite on port 5173, and rebuilds when Rust changes.
- `npm run build` creates `src-tauri/target/release/tiny-editor.exe`.

After every code change, run `npm run build` and copy `src-tauri/target/release/tiny-editor.exe` into `bin/` (only when the build succeeds).

Both Tauri commands use `scripts/copy-decoders.mjs` to populate `public/decoders/` for offline 3D previews.

## Coding Style

Use two-space indentation, double quotes, and `camelCase` names in frontend JavaScript. Use four-space indentation and `snake_case` for Rust functions and Tauri command names. Match nearby code and keep formatting changes local. The project has no configured JavaScript linter or formatter.

## Testing

The project has no automated suite or coverage target. `npm test` is a placeholder that exits with an error. Verify affected workflows in the desktop app with `npm run dev`. For editor changes, open a sample folder, search for a file, edit it, save it, and reopen it to confirm persistence. For preview or terminal changes, exercise the affected format or shell.

## Commits and Pull Requests

Git history is unavailable in this working copy. Prefer short, imperative commit subjects such as `Fix Markdown image paths`. In pull requests, summarize the user-visible change, record manual verification steps, link related issues when available, and include screenshots for visual changes.
