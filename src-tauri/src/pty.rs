use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, State};

pub struct Session {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<u32, Session>>,
    next_id: Mutex<u32>,
}

fn which(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| p.is_file())
}

/// The newest installed PowerShell 7+ (pwsh.exe), falling back to Windows PowerShell 5.1.
/// Installers put pwsh in `<Program Files>\PowerShell\<major>[-preview]\`. The highest
/// major version wins, and a stable release beats a preview of the same major version.
fn find_pwsh() -> String {
    let mut best: Option<((u32, bool), PathBuf)> = None;
    for var in ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"] {
        let Some(pf) = std::env::var_os(var) else { continue };
        let Ok(dirs) = std::fs::read_dir(Path::new(&pf).join("PowerShell")) else { continue };
        for d in dirs.flatten() {
            let name = d.file_name().to_string_lossy().into_owned();
            let digits: String = name.chars().take_while(|c| c.is_ascii_digit()).collect();
            let Ok(major) = digits.parse::<u32>() else { continue };
            let exe = d.path().join("pwsh.exe");
            let key = (major, !name.contains('-'));
            if major >= 7 && exe.is_file() && best.as_ref().map_or(true, |(k, _)| key > *k) {
                best = Some((key, exe));
            }
        }
    }
    if let Some((_, exe)) = best {
        return exe.to_string_lossy().into_owned();
    }
    // Other installs (Microsoft Store, winget portable, scoop) are found on PATH.
    if let Some(exe) = which("pwsh.exe") {
        return exe.to_string_lossy().into_owned();
    }
    "powershell.exe".into()
}

/// AI agent CLIs that can be started in a new PowerShell terminal. Only these
/// fixed names are ever run, so the frontend cannot inject a command.
const AGENTS: [&str; 5] = ["kiro-cli", "copilot", "codex", "claude", "pi"];

fn on_path(name: &str) -> bool {
    ["exe", "cmd", "bat", "ps1"].iter().any(|ext| which(&format!("{name}.{ext}")).is_some())
}

/// The agent CLIs from AGENTS found on PATH, in that order.
#[tauri::command]
pub fn pty_agents() -> Vec<&'static str> {
    AGENTS.into_iter().filter(|a| on_path(a)).collect()
}

fn shell(kind: &str) -> Result<(String, Vec<&'static str>), String> {
    if kind == "bash" {
        // Git for Windows bash (no WSL distro is required).
        for p in [r"C:\Program Files\Git\bin\bash.exe", r"C:\Program Files (x86)\Git\bin\bash.exe"] {
            if Path::new(p).is_file() {
                return Ok((p.into(), vec!["--login", "-i"]));
            }
        }
        return Err(r"Git Bash not found (C:\Program Files\Git\bin\bash.exe)".into());
    }
    Ok((find_pwsh(), vec!["-NoLogo"]))
}

/// Starts a new shell ("pwsh" or "bash") in `cwd`. Returns a session id; output
/// arrives as `pty-data` events with payload `[id, text]`, and `pty-exit` with `id`.
#[tauri::command]
pub fn pty_start(
    app: AppHandle,
    state: State<'_, PtyState>,
    shell_kind: String,
    agent: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<u32, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;
    let (exe, args) = shell(&shell_kind)?;
    let mut cmd = CommandBuilder::new(exe);
    cmd.args(args);
    // Run the agent inside PowerShell; -NoExit keeps the shell open after it quits.
    if let Some(a) = agent {
        let a = AGENTS.into_iter().find(|x| *x == a).ok_or("Unknown agent CLI")?;
        if shell_kind == "bash" {
            return Err("Agent CLIs start in PowerShell only".into());
        }
        cmd.args(["-NoExit", "-Command", a]);
    }
    cmd.env("TERM", "xterm-256color");
    let dir = cwd
        .filter(|d| Path::new(d).is_dir())
        .or_else(|| std::env::var("USERPROFILE").ok());
    if let Some(d) = dir {
        cmd.cwd(d);
    }
    let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
    let writer = pair.master.take_writer().map_err(|e| e.to_string())?;

    let id = {
        let mut n = state.next_id.lock().unwrap();
        *n += 1;
        *n
    };

    std::thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    // Only emit complete UTF-8; keep a split multi-byte char for next read.
                    let valid = match std::str::from_utf8(&pending) {
                        Ok(_) => pending.len(),
                        Err(e) if e.error_len().is_none() => e.valid_up_to(),
                        Err(_) => pending.len(), // genuinely invalid bytes: emit lossy
                    };
                    let text = String::from_utf8_lossy(&pending[..valid]).into_owned();
                    pending.drain(..valid);
                    if !text.is_empty() {
                        let _ = app.emit("pty-data", (id, text));
                    }
                }
            }
        }
        let _ = app.emit("pty-exit", id);
    });

    state.sessions.lock().unwrap().insert(id, Session { writer, master: pair.master, child });
    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: u32, data: String) -> Result<(), String> {
    match state.sessions.lock().unwrap().get_mut(&id) {
        Some(s) => s.writer.write_all(data.as_bytes()).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    match state.sessions.lock().unwrap().get(&id) {
        Some(s) => s
            .master
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Ends a session (kills the shell process).
#[tauri::command]
pub fn pty_kill(state: State<'_, PtyState>, id: u32) {
    state.sessions.lock().unwrap().remove(&id);
}
