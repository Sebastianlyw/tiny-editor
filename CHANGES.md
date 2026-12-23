# Changes since 2026-12-10 morning

## Git Graph layout, terminal maximize, launch path and new icon (2026-12-23)

- **Git Graph splits can be resized** by dragging: the branch column width, the left column of commit details and of Changes, the commit info height above the changed files, and the staged / unstaged split. Each size is remembered in `localStorage`.
- **Git Graph commit filter**: a bar above the log filters the loaded commits by text (subject, hash or ref, all words must match) and by author, with a "shown of total" count and a clear button. Graph lines are hidden while a filter is active. The commit right-click menu has **Show Only Commits by ...**. Filters stay across reloads.
- **Maximize terminal**: a button in the terminal bar makes the terminal fill the main area, hiding the panes and status bar. Click again to restore.
- **Open from the command line** (Explorer "Open with"): new `launch_path` command in `src-tauri/src/main.rs`. A folder argument opens that folder instead of the last session. A file argument restores the last session and opens the file in a tab, and the file is added to the asset scope so image and 3D previews work outside the opened folder.
- **New app icon**: `src-tauri/icons/` regenerated from the new `icon.svg`. The unused Android and iOS icon sets were removed. A stale Cargo build cache had kept the old icon in the exe; `cargo clean -p tiny-editor --release` fixed it.
- The exe is 8,317,952 bytes.

## Command palette modes (2026-12-17)

- The command palette (Ctrl+Shift+P) opens with `>` and lists commands. Delete the `>` and it searches files by name, with the same matching and filters as Ctrl+P and `file.js:120[:5]`. With nothing typed it lists the open files. `:120` or `:120:5` goes to a line, `@name` lists the symbols of the current file. Ctrl+P is unchanged.

## Memory use (2026-12-17)

- **Show Memory Usage** in the command palette shows the page's JS heap, the number of tabs (and how many are slimmed) and DOM elements in the status bar.
- **Terminal scrollback** is 2000 lines per terminal (was 5000).
- **Git Graph frees its data when closed**: the commit graph, branch lists, commit details and diffs are dropped and loaded again on the next open. The Output log, filters and the chosen view stay. A git action still running when the panel closes frees the data when it ends.
- **Ctrl+B in a terminal goes to the shell** again (kiro-cli and others use it). It toggles the sidebar only outside the terminal; the Toggle Sidebar command still works everywhere.
- **Background tabs are slimmed**: a saved file tab that is not shown, not among the 5 most recent tabs of its pane and unused for 5 minutes drops its undo history and syntax tree (checked once a minute). Text, selection, scroll, language, indentation and bookmarks stay. Undo after reopening such a tab starts from that point. Tabs with unsaved changes are never slimmed.

None of this work is committed yet. The last commit is `47d03b4` (2026-12-02, "Add multiple terminal tabs and sidebar Git branch display"). Every changed or new file was last saved between 2026-12-10 11:01 and 2026-12-11 13:30. The list below covers the full uncommitted diff (`git diff` plus untracked files). A change made between Dec 2 and Dec 9 in a file that was edited again later would also show up here.

## Spec plan features (2026-12-17)

All items of `SPEC-PLAN.md`. The exe grew from 8,264,704 to 8,307,200 bytes (+41.5 KB, under the 150 KB budget). New libraries: none except `@xterm/addon-search` 0.16.0; `@codemirror/search` and `@codemirror/autocomplete` were already bundled and are now listed in `package.json`.

- **Unsaved changes on window close** (B1): "N files have unsaved changes" with Save All / Don't Save / Cancel. A failed save keeps the window open. With Auto Save on, files are saved without asking. F5 and Ctrl+R no longer reload the page. Capabilities gained `core:window:allow-destroy` and `dialog:allow-message`.
- **Line endings kept** (B2): each tab records CRLF or LF when opened or reloaded and saves with it. The status bar shows it; click to switch.
- **Ctrl+G go to line** (K1), with F3 still find next. Help lists the CodeMirror shortcuts that were missing (K2).
- **Command palette** (P1, `src/commands.js`, `src/quickpick.js`): Ctrl+Shift+P lists every command with its shortcut, recently used first. The same quick pick serves outline, recent folders, bookmarks, branches, compare, indentation and Ctrl+Tab. Ctrl+P no longer reacts to Ctrl+Shift+P.
- **Toolbar** (U1): Open Folder, Git Graph, New Browser Tab, Theme, Note, Command Palette and More. Blame and Help moved into More, which also has Word Wrap, Show Whitespace, Auto Save, Trim Trailing Whitespace on Save, Insert Final Newline on Save, Open Recent Folder, Compare Active File With, Show TODOs, Bookmarks and Toggle Sidebar. Menus can show check marks, shortcuts and separators. Themes can be picked by name in the palette.
- **Ctrl+B hides the sidebar** (U2), remembered; a status bar button brings it back, and Ctrl+P, Ctrl+Shift+F, Shift+F12 and Show TODOs show it.
- **Editor** (E7–E12, E6): the word under the cursor is highlighted everywhere; words of the file are offered as completions (not while typing in Markdown and text files); Alt+Z word wrap and Show Whitespace; status bar Ln/Col with selection size or cursor count, detected indentation (click to change for the tab); trim trailing whitespace and final newline on save as one undoable edit; Auto Save on blur, tab switch, window blur, folder change and close; `file.js:120[:5]` in Ctrl+P.
- **Search switches** (S1): Aa, ab and .* next to the box in content mode (Alt+C / Alt+W / Alt+R), remembered. `search_content` takes `case_sensitive`, `whole_word` and `regex`, with Rust unit tests. Show TODOs (S2) searches `TODO|FIXME|HACK|XXX` with all three on.
- **Navigation** (E3, E4, E5, E13): Alt+Left / Alt+Right and the mouse side buttons go back and forward (50 places); Shift+F12 finds references; Ctrl+Shift+O outline from the syntax tree (`src/outline.js`, regex fallback); bookmarks with Ctrl+F2 / F2 / Shift+F2, a gutter mark, a list and per-file storage (`src/bookmarks.js`).
- **Tabs and session** (T1, T2, E1, E2): tab menu with Close, Close Others, Close to the Right and Close All; Ctrl+Shift+T reopens closed tabs (20); Ctrl+Tab switches in most-recently-used order per side; the last session (folder, both sides' tabs, cursor, scroll, mode, collapsed groups, note, help) is restored, skipping missing files; Ctrl+R and right-click on the folder icon list the last 10 folders.
- **Git** (G1, G2): merge conflict blocks are colored with Accept Current / Incoming / Both above them (`src/conflicts.js`) and counted in the status bar; clicking the branch name switches branches (new `git_branches` command, shares the ref parsing with `git_graph`).
- **Terminal search** (X1): Ctrl+F in a terminal opens a search bar with Aa / ab / .*, previous / next and a match counter; all matches are highlighted in theme colors.
- **Compare files** (C1): Select for Compare / Compare with 'x' in the file menu and Compare Active File With... in the palette open a diff tab (new `diff_texts` command running `git diff --no-index`). Line endings are ignored and noted. `diffView` moved to `src/diffview.js`.
- **Markdown side by side** (M1): a Side by Side mode (file menu, palette) shows the editor and a live preview (200 ms after typing) that scroll together. Mermaid diagrams are cached by source, so unchanged diagrams do not redraw.
- Ctrl+R and Ctrl+B in a terminal stay with the shell (kiro-cli uses Ctrl+B); Ctrl+Tab, Ctrl+Shift+P/T/F/O reach the app from the terminal.

### New shortcuts

| Keys | Action |
|---|---|
| Ctrl+Shift+P | Command palette |
| Ctrl+G | Go to line (`120`, `120:5`, `+10`, `50%`) |
| Ctrl+B | Hide / show sidebar |
| Alt+Z | Word wrap |
| Alt+Left / Alt+Right, mouse side buttons | Back / forward |
| Shift+F12 | Find references |
| Ctrl+Shift+O | File outline |
| Ctrl+F2 / F2 / Shift+F2 | Toggle bookmark / next / previous |
| Ctrl+Tab / Ctrl+Shift+Tab | Switch tabs in most-recently-used order |
| Ctrl+Shift+T | Reopen closed tab |
| Ctrl+R (outside the terminal) | Recent folders |
| Ctrl+F (in a terminal) | Terminal search |
| Alt+C / Alt+W / Alt+R (search box) | Case / whole word / regex |
| Ctrl+P `file.js:120:5` | Open a file at a line and column |

Status bar items are clickable: Ln/Col opens go to line, indentation opens the indent picker, LF/CRLF switches line endings, the conflict count jumps to the next conflict, and the branch name opens the branch switcher.
## Mermaid, rename and Git refresh (2026-12-17)

- **Mermaid diagrams in Markdown preview** (`src/markdown.js`, new `mermaid` dependency). ```` ```mermaid ```` blocks render as diagrams after DOMPurify runs, with `securityLevel: "strict"`. The library loads only when a document contains a mermaid block (the exe grew by about 3 MB). Light theme uses Mermaid's `default` theme, the others use `dark`. A block with a syntax error stays as code, and its tooltip shows the error. Switching theme recolors diagrams only on the next render.
- **Rename** in the file right-click menu (new `rename_entry` command in `src-tauri/src/main.rs`). In the tree the name becomes an edit box with the name before the extension selected; from a tab or search result a prompt asks for the name. Open tabs follow the new path and language. An existing name is refused; a case-only change is allowed.
- **Collapsible branch column in Git Graph.** A thin strip between the branch lists and the graph hides or shows the Local/Remote column. The choice is remembered.
- **Git panel refresh fixes:**
  - The folder watcher (`src-tauri/src/watch.rs`) now sends a `git-change` event when the index, HEAD or refs in `.git` change, so git commands run in the terminal or other programs reload Git Graph and the sidebar branch name. Lock files, `objects/` and `logs/` are ignored.
  - File changes that arrived while a git action ran were dropped; they now refresh after the action ends.
  - The working-tree status also refreshes while the commit graph (not only the Changes view) is shown.
- **No more `index.lock: File exists` when staging.** All git commands run with `GIT_OPTIONAL_LOCKS=0`, so `git status` no longer locks the index while you stage.
- **Go to definition** (F12 or Ctrl+click; new `src-tauri/src/definition.rs`, `find_definitions` command, `regex` crate). A text search of the opened folder for lines that look like a definition of the name under the cursor: `function`/`def`/`fn`/`class`/`struct`/`const`... followed by the name, Go methods, `#define`, JS `name = (...) =>` / `name: function`, and C-family or class methods (`int name(...) {`, `async name(x) {`). Calls, comments and Markdown/JSON/text files are left out. One hit opens directly; several show a list with the current file first, then files of the same type. Alt+click now adds a cursor (Ctrl+click did before), as in VS Code. Listed in the help shortcuts.
- **Quiet Light theme** (`src/quietlight.js`), with the colors of VS Code's Quiet Light: editor syntax colors, UI colors (purple accent, green selection) and VS Code's light terminal palette. The theme button now cycles Dark → Light → Quiet Light → Tomorrow Night Blue and shows the icon of the current theme (it showed the next one before): outline moon (Dark), yellow sun (Light), purple sun behind a cloud (Quiet Light), blue moon with a star (Tomorrow Night Blue). Mermaid diagrams use the light style in it.
- **Clickable file paths in the terminal** (`src/terminal.js` link provider, resolver in `src/main.js`). Paths printed in any terminal tab are underlined on hover and open in the editor on click: absolute (`C:\x\y.ts`), relative to the opened folder (`src/main.js`), or the end of a path in the folder (`apps/x/package.json` printed from a parent folder). A line number (`:12`, `:12:5`, `(12,5)`) puts the cursor there. Only names of real files link (checked against the file index), and a path wrapped over two rows still works. When several files match, a list lets you pick.
- **Readable terminal text in light themes.** PowerShell (PSReadLine) prints numbers in bright white, which was the same color as the Solarized Light background. Bright white is now dark grey in Light and Quiet Light, Solarized's white is `base1`, and on both light themes xterm's `minimumContrastRatio` (4.5, as VS Code) darkens any other text that would be too faint.
- **Clearer borders in the dark theme.** The border and splitter color changed from `#181a1f` (darker than the panels) to `#3b4048`, so panel, tab and splitter boundaries are visible.

## Browser tabs (2026-12-11)

- New globe button at the top of the sidebar. Each click opens a browser tab in the main editor area.
- Each tab is a native child webview (`src-tauri/src/browser.rs`, `src/browser.js`), so sites that refuse iframes still load.
- Address bar with back, forward and reload buttons. You can type a full URL, a host such as `example.com` or `localhost:5173`, or search words (Google).
- Tabs show the page title. The reload icon spins while a page loads.
- Links that open a new window load in the same tab. Only `http` and `https` pages open.
- The page follows the editor area when you resize the sidebar, the terminal or the right split. It hides while another tab or the Git Graph is shown.
- Remote pages cannot call any app command, because Tauri denies IPC from remote origins and no capability grants it.
- Enabled the tauri `unstable` feature, which child webviews need.

## Git

- **Git Graph panel** (`src/gitgraph.js`, `src-tauri/src/git.rs`), opened from a new sidebar button:
  - Local and remote branch lists. Each list can be collapsed and has its own filter. Branches show their last commit, time and how far they are ahead of or behind their upstream.
  - Commit graph of the latest 1000 commits, with branch and tag labels.
  - Right-click actions: checkout, new branch (from a branch or a commit), delete branch, delete remote branch, checkout a remote branch as a new local branch, copy commit hash.
  - Fetch (`--all --prune`), pull and push.
  - Commit details: message, changed files and a diff for each file.
  - SourceTree-style changes view: staged and unstaged file trees, diff of the clicked file, stage and unstage, discard, stash, add to `.gitignore`. The commit box has amend, no-verify and commit-and-push options.
  - Output panel listing every git command that changes the repository, with its output.
- **Blame** (`src/blame.js`): a sidebar toggle shows "author, time, summary" at the end of the cursor line, GitLens-style. Blame runs on the editor text, so unsaved edits work.

## Search

- **Search in files** (Ctrl+Shift+F, or the button next to the search box). It uses the ripgrep libraries in `src-tauri/src/search.rs`. Hits stream in per file, and a new search cancels the running one. Search stops at 100 matches per file and 2000 in total, and skips binary files and files over 2 MB.
- Click a hit line to open the file at that line.
- New filters `path:word` and `-path:word`, for both file and content search.
- Cache folders (`.cache`, `*_cache`, `*-cache`, `.next`, `.nuxt`, `.turbo`, `.gradle`, `.vs`, `.angular`, `.svelte-kit`) are skipped by search but still appear in the tree.

## File tree

- Material Icon Theme file and folder icons (`src/fileicons.js`).
- When you hover a folder, buttons appear for New File, New Folder and Delete. New names are checked against Windows naming rules, and an existing file is never overwritten.
- Delete moves files and folders to the Recycle Bin, after asking. Open tabs of deleted files close.
- The opened folder now appears as the top row of the tree, with its contents listed below it. It also has the New File and New Folder buttons, but it cannot be deleted.
- Revealing the active file in the tree also expands that top row if it is collapsed.

## Editor and tabs

- **Right split**: "Open in Right Split" in the right-click menu opens a second editor pane. You can drag to resize it, and the width is remembered. Markdown can be previewed there too.
- Ctrl + `+` / `-` / `0` change the text size of the focused side's editor and Markdown preview only. The size is remembered.
- Right-click menu: new "Copy Path" item.
- Markdown links can no longer navigate the app window away, in either preview pane.

## Themes

- New **Tomorrow Night Blue** theme (`src/tomorrowblue.js`) for the editor, the UI and the terminal.
- The theme button now cycles through Dark, Light and Tomorrow Night Blue. The choice is remembered.

## Terminal

- The `+` menu lists AI agent CLIs found on PATH (`kiro-cli`, `copilot`, `codex`, `claude`, `pi`). Choosing one opens PowerShell with that agent running, and the prompt stays open after the agent quits. Only these fixed names can be run.
- Terminal colors follow all three themes.

## Note

- The note is now a single notebook shared by all folders, stored at `%LOCALAPPDATA%\com.tinyeditor.app\note.txt`. It used to be `note.txt` inside the opened folder.

## Project and docs

- `AGENTS.md`: after every code change, run `npm run build` and copy the exe into `bin/`.
- `package.json`: added a description and `"private": true`, and removed the unused `main` field.
- New Rust dependencies: `grep-searcher`, `grep-regex`, `grep-matcher` and `windows-sys` (for the Recycle Bin).
- `src/helper.txt`: new help sections for Search in Files, Git Graph, Right Split, Browser, the text-size keys and the agent CLIs.
- `bin/tiny-editor.exe` was rebuilt (6.0 MB to 6.8 MB). The latest build is from 2026-12-11 13:38.
