//! Site windows: sites behind a login, a CAPTCHA or a Cloudflare check are used through a
//! real browser window (WebView2, its own cookies kept between runs). The person logs in
//! there and passes any check themselves; the app never tries to get around one.
//! Searches load the site's search page in that window (hidden unless a check needs the
//! person) and a small script reads the result table. The script hands its JSON back by
//! starting a navigation to https://ifs-capture.invalid/?d=..., which is caught and cancelled
//! here, so the site's pages get no access to the app's commands.

use crate::{creds, sanitize, unique_path};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{DownloadEvent, PageLoadEvent};
use tauri::{AppHandle, Emitter, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;

const CAPTURE_HOST: &str = "ifs-capture.invalid";

type DlWaiter = (PathBuf, Option<oneshot::Sender<Result<PathBuf, String>>>);

#[derive(Default)]
pub struct SiteWins {
    /// label -> script run after every page load in that window
    scripts: Mutex<HashMap<String, String>>,
    /// label -> a site_fetch waiting for the script's answer
    waiters: Mutex<HashMap<String, oneshot::Sender<String>>>,
    /// label -> a site_download waiting for its file
    downloads: Mutex<HashMap<String, DlWaiter>>,
    /// one job at a time per site window
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

fn label(site: &str) -> String {
    format!("site-{}", site.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase())
}

fn site_lock(app: &AppHandle, lb: &str) -> Arc<tokio::sync::Mutex<()>> {
    app.state::<SiteWins>().locks.lock().unwrap().entry(lb.to_string()).or_default().clone()
}

fn window(app: &AppHandle, lb: &str, url: Url, title: &str, visible: bool) -> Result<WebviewWindow, String> {
    if let Some(w) = app.get_webview_window(lb) {
        w.navigate(url).map_err(|e| e.to_string())?;
        if visible {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
        return Ok(w);
    }
    let (a1, a2, a3) = (app.clone(), app.clone(), app.clone());
    let lb1 = lb.to_string();
    let w = WebviewWindowBuilder::new(app, lb, WebviewUrl::External(url))
        .title(title)
        .inner_size(1050.0, 780.0)
        .visible(visible)
        .on_navigation(move |u| {
            if u.host_str() == Some(CAPTURE_HOST) {
                let d = u.query_pairs().find(|(k, _)| k == "d").map(|(_, v)| v.into_owned()).unwrap_or_default();
                if let Some(tx) = a1.state::<SiteWins>().waiters.lock().unwrap().remove(&lb1) {
                    let _ = tx.send(d);
                }
                return false;
            }
            true
        })
        .on_page_load(move |w, p| {
            if p.event() == PageLoadEvent::Finished {
                let js = a2.state::<SiteWins>().scripts.lock().unwrap().get(w.label()).cloned();
                if let Some(js) = js {
                    let _ = w.eval(js);
                }
            }
        })
        .on_download(move |wv, ev| {
            let st = a3.state::<SiteWins>();
            let mut g = st.downloads.lock().unwrap();
            match ev {
                DownloadEvent::Requested { destination, .. } => match g.get(wv.label()) {
                    Some((dir, _)) => {
                        let name = destination.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "download".into());
                        *destination = unique_path(dir, &sanitize(&name));
                        true
                    }
                    None => false, // only downloads the app asked for
                },
                DownloadEvent::Finished { path, success, .. } => {
                    if let Some((_, tx)) = g.get_mut(wv.label()) {
                        if let Some(tx) = tx.take() {
                            let _ = tx.send(if success { path.ok_or_else(|| "download finished without a file".to_string()) } else { Err("the download failed".into()) });
                        }
                    }
                    true
                }
                _ => true,
            }
        })
        .build()
        .map_err(|e| e.to_string())?;
    // Closing a site window only hides it (the login stays).
    let w2 = w.clone();
    w.on_window_event(move |e| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = e {
            api.prevent_close();
            let _ = w2.hide();
        }
    });
    Ok(w)
}

fn state_of(d: &str) -> String {
    serde_json::from_str::<serde_json::Value>(d).ok().and_then(|v| v["state"].as_str().map(String::from)).unwrap_or_default()
}

/// Load `url` in the site's window and return what `script` sends back (JSON text).
/// If the page shows a human check, the window is shown and the wait continues until the
/// person has passed it (or the time runs out).
#[tauri::command]
pub async fn site_fetch(app: AppHandle, site: String, url: String, script: String, title: String, timeout_secs: Option<u64>) -> Result<String, String> {
    let u = Url::parse(&url).map_err(|e| e.to_string())?;
    let lb = label(&site);
    let lock = site_lock(&app, &lb);
    let _g = lock.lock().await;
    let st = app.state::<SiteWins>();
    st.scripts.lock().unwrap().insert(lb.clone(), script);
    let (tx, mut rx) = oneshot::channel();
    st.waiters.lock().unwrap().insert(lb.clone(), tx);
    let w = match window(&app, &lb, u, &title, false) {
        Ok(w) => w,
        Err(e) => {
            st.waiters.lock().unwrap().remove(&lb);
            return Err(e);
        }
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs.unwrap_or(40));
    let mut shown = false;
    let result = loop {
        match tokio::time::timeout_at(deadline, &mut rx).await {
            Err(_) => break Err(if shown { "waited too long for the check in the site window".to_string() } else { "the site did not answer in time".to_string() }),
            Ok(Err(_)) => break Err("the site window was closed".to_string()),
            Ok(Ok(d)) => {
                if state_of(&d) == "challenge" {
                    if !shown {
                        shown = true;
                        let _ = w.show();
                        let _ = w.unminimize();
                        let _ = w.set_focus();
                        let _ = app.emit("site-needs-you", &site);
                    }
                    let (tx2, rx2) = oneshot::channel();
                    st.waiters.lock().unwrap().insert(lb.clone(), tx2);
                    rx = rx2;
                    continue;
                }
                break Ok(d);
            }
        }
    };
    st.waiters.lock().unwrap().remove(&lb);
    st.scripts.lock().unwrap().remove(&lb);
    if shown && result.is_ok() {
        let _ = w.hide();
    }
    result
}

/// Open the site's login page in a visible window, with the saved id + password filled in.
#[tauri::command]
pub async fn site_login_window(app: AppHandle, site: String, url: String, title: String, host: String, user_sel: String, pass_sel: String) -> Result<(), String> {
    let u = Url::parse(&url).map_err(|e| e.to_string())?;
    let lb = label(&site);
    let st = app.state::<SiteWins>();
    match creds::autofill_script(&site, &host, &user_sel, &pass_sel) {
        Some(js) => st.scripts.lock().unwrap().insert(lb.clone(), js),
        None => st.scripts.lock().unwrap().remove(&lb),
    };
    window(&app, &lb, u, &title, true)?;
    Ok(())
}

/// Show the site's window as it is now (to see what it shows, or log in again).
#[tauri::command]
pub async fn site_window_show(app: AppHandle, site: String) -> Result<(), String> {
    let w = app.get_webview_window(&label(&site)).ok_or("that site window is not open yet")?;
    let _ = w.show();
    let _ = w.unminimize();
    let _ = w.set_focus();
    Ok(())
}

/// Download a file through the site's window (uses the site login). `dir` = where to save;
/// empty = a temporary folder (for .torrent files that go straight to the torrent engine).
#[tauri::command]
pub async fn site_download(app: AppHandle, site: String, url: String, dir: Option<String>, title: String) -> Result<String, String> {
    let u = Url::parse(&url).map_err(|e| e.to_string())?;
    let lb = label(&site);
    let lock = site_lock(&app, &lb);
    let _g = lock.lock().await;
    let dir = match dir.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => std::env::temp_dir().join("InternetFileSearcher-torrents"),
    };
    std::fs::create_dir_all(&dir).map_err(|e| format!("folder not usable: {e}"))?;
    let st = app.state::<SiteWins>();
    let (dtx, drx) = oneshot::channel();
    st.downloads.lock().unwrap().insert(lb.clone(), (dir, Some(dtx)));
    // If a page loads instead of a download, say whether it asks for a login.
    let (ptx, prx) = oneshot::channel();
    st.waiters.lock().unwrap().insert(lb.clone(), ptx);
    st.scripts.lock().unwrap().insert(
        lb.clone(),
        format!(
            "setTimeout(function(){{location.href='https://{CAPTURE_HOST}/?d='+encodeURIComponent(JSON.stringify({{state:(/just a moment|attention required/i.test(document.title)||document.querySelector('#challenge-form,.cf-turnstile'))?'challenge':(document.querySelector('input[type=password]')?'login':'page'),title:document.title}}))}},1500);"
        ),
    );
    let res = match window(&app, &lb, u, &title, false) {
        Err(e) => Err(e),
        Ok(w) => {
            let out = tokio::select! {
                r = drx => r.unwrap_or_else(|_| Err("the download was dropped".into())),
                p = prx => {
                    let s = p.map(|d| state_of(&d)).unwrap_or_default();
                    if s == "challenge" { let _ = w.show(); let _ = w.set_focus(); }
                    Err(match s.as_str() {
                        "login" => "the site asked for a login – open Logins and press Log in for this site".to_string(),
                        "challenge" => "the site shows a check – pass it in its window, then try again".to_string(),
                        _ => "the site showed a page instead of the file".to_string(),
                    })
                }
                _ = tokio::time::sleep(Duration::from_secs(90)) => Err("the download did not start in time".to_string()),
            };
            out
        }
    };
    st.downloads.lock().unwrap().remove(&lb);
    st.waiters.lock().unwrap().remove(&lb);
    st.scripts.lock().unwrap().remove(&lb);
    res.map(|p| p.to_string_lossy().into_owned())
}
