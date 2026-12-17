//! Browser tabs. Each tab is a child webview of the main window that the
//! frontend (src/browser.js) lays over the editor area and moves, resizes,
//! shows and hides. Pages are remote, so Tauri denies them every command
//! (no capability grants remote access); only the main webview drives them.

use serde::Serialize;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewUrl};

/// Sent to the main webview as the "browser" event when a page starts or
/// finishes loading, or its title changes.
#[derive(Clone, Serialize)]
struct Change {
    id: u32,
    url: Option<String>,
    title: Option<String>,
    loading: Option<bool>,
}

fn label(id: u32) -> String {
    format!("browser-{id}")
}

/// Only web pages are opened; file:, custom protocols and app links are refused.
fn is_web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn web_url(s: &str) -> Result<Url, String> {
    let url = Url::parse(s).map_err(|e| e.to_string())?;
    if is_web(&url) {
        Ok(url)
    } else {
        Err(format!("Only http and https addresses can be opened: {s}"))
    }
}

fn emit(app: &AppHandle, change: Change) {
    let _ = app.emit_to("main", "browser", change);
}

fn webview(app: &AppHandle, id: u32) -> Result<Webview, String> {
    app.get_webview(&label(id)).ok_or_else(|| "Browser tab is closed".to_string())
}

// Webviews are created and changed on the main thread, so these commands are
// async: a sync command already runs there and would wait on itself.
#[tauri::command]
pub async fn browser_open(app: AppHandle, id: u32, url: String, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let url = web_url(&url)?;
    let window = app.get_window("main").ok_or("No main window")?;
    let (on_new, on_load, on_title) = (app.clone(), app.clone(), app.clone());
    let builder = WebviewBuilder::new(label(id), WebviewUrl::External(url))
        .on_navigation(|url| is_web(url) || url.scheme() == "about")
        // Links that open a new window (target="_blank", window.open) load in this tab.
        .on_new_window(move |url, _| {
            if is_web(&url) {
                if let Some(w) = on_new.get_webview(&label(id)) {
                    let _ = w.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |_, p| {
            let loading = matches!(p.event(), PageLoadEvent::Started);
            emit(&on_load, Change { id, url: Some(p.url().to_string()), title: None, loading: Some(loading) });
        })
        .on_document_title_changed(move |_, title| {
            emit(&on_title, Change { id, url: None, title: Some(title), loading: None });
        });
    window
        .add_child(builder, LogicalPosition::new(x, y), LogicalSize::new(width.max(1.0), height.max(1.0)))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn browser_navigate(app: AppHandle, id: u32, url: String) -> Result<(), String> {
    webview(&app, id)?.navigate(web_url(&url)?).map_err(|e| e.to_string())
}

/// Moves and resizes the tab's webview (logical pixels, relative to the window).
#[tauri::command]
pub async fn browser_bounds(app: AppHandle, id: u32, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
    let w = webview(&app, id)?;
    w.set_position(LogicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    w.set_size(LogicalSize::new(width.max(1.0), height.max(1.0))).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_visible(app: AppHandle, id: u32, visible: bool) -> Result<(), String> {
    let w = webview(&app, id)?;
    if visible { w.show() } else { w.hide() }.map_err(|e| e.to_string())
}

/// `action`: "back", "forward" or "reload".
#[tauri::command]
pub async fn browser_go(app: AppHandle, id: u32, action: String) -> Result<(), String> {
    let w = webview(&app, id)?;
    match action.as_str() {
        "back" => w.eval("history.back()"),
        "forward" => w.eval("history.forward()"),
        "reload" => w.reload(),
        _ => return Err(format!("Unknown action: {action}")),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_close(app: AppHandle, id: u32) -> Result<(), String> {
    match app.get_webview(&label(id)) {
        Some(w) => w.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}
