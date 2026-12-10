//! Saved logins (id + password / key / token) per site, kept in Windows Credential Manager
//! (encrypted for the Windows user). The page script never gets a password back: it only
//! learns the id and whether a secret is saved. Secrets are used here, in Rust:
//!   - as login headers for API sites (GitHub, Hugging Face, Kaggle),
//!   - in URLs through placeholders like {{filelist:user}} / {{filelist:pass}},
//!   - to fill a site's login form in its login window.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;

const SERVICE: &str = "Internet File Searcher";

static CACHE: Mutex<Option<HashMap<String, Option<(String, String)>>>> = Mutex::new(None);

fn clean_site(site: &str) -> String {
    site.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase()
}

fn entry(site: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &format!("site:{}", clean_site(site))).map_err(|e| e.to_string())
}

/// (id, secret) for a site, if saved.
pub fn load(site: &str) -> Option<(String, String)> {
    let site = clean_site(site);
    {
        let g = CACHE.lock().unwrap();
        if let Some(Some(v)) = g.as_ref().map(|m| m.get(&site)) {
            return v.clone();
        }
    }
    let v = entry(&site).ok().and_then(|e| e.get_password().ok()).and_then(|s| {
        let j: serde_json::Value = serde_json::from_str(&s).ok()?;
        Some((j["u"].as_str().unwrap_or("").to_string(), j["s"].as_str().unwrap_or("").to_string()))
    });
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(site, v.clone());
    v
}

#[derive(Serialize)]
pub struct CredInfo {
    user: String,
    has_secret: bool,
}

#[tauri::command]
pub fn cred_get(site: String) -> Option<CredInfo> {
    load(&site).map(|(u, s)| CredInfo { user: u, has_secret: !s.is_empty() })
}

/// Save a login. `secret` = None keeps the saved one (only the id changes).
#[tauri::command]
pub fn cred_set(site: String, user: String, secret: Option<String>) -> Result<(), String> {
    let site = clean_site(&site);
    let secret = match secret.filter(|s| !s.is_empty()) {
        Some(s) => s,
        None => load(&site).map(|(_, s)| s).unwrap_or_default(),
    };
    let json = serde_json::json!({"u": user.trim(), "s": secret}).to_string();
    entry(&site)?.set_password(&json).map_err(|e| format!("could not save in Windows Credential Manager: {e}"))?;
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(site, Some((user.trim().to_string(), secret)));
    Ok(())
}

#[tauri::command]
pub fn cred_delete(site: String) -> Result<(), String> {
    let site = clean_site(&site);
    if let Ok(e) = entry(&site) {
        let _ = e.delete_credential();
    }
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(site, None);
    Ok(())
}

pub fn b64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn host_of(url: &str) -> String {
    url.split("://").nth(1).unwrap_or("").split(['/', '?', '#']).next().unwrap_or("").split(':').next().unwrap_or("").to_lowercase()
}

/// Login headers added automatically for API sites that have a saved key.
pub fn auth_headers(url: &str) -> Vec<(String, String)> {
    let h = host_of(url);
    let mut out = Vec::new();
    if h == "api.github.com" {
        if let Some((_, s)) = load("github").filter(|(_, s)| !s.is_empty()) {
            out.push(("Authorization".into(), format!("Bearer {s}")));
        }
    } else if h == "huggingface.co" || h.ends_with(".huggingface.co") {
        if let Some((_, s)) = load("huggingface").filter(|(_, s)| !s.is_empty()) {
            out.push(("Authorization".into(), format!("Bearer {s}")));
        }
    } else if h == "api.pexels.com" {
        if let Some((_, s)) = load("pexels").filter(|(_, s)| !s.is_empty()) {
            out.push(("Authorization".into(), s));
        }
    } else if (h == "www.kaggle.com" || h == "kaggle.com") && url.contains("/api/") {
        if let Some((u, s)) = load("kaggle").filter(|(_, s)| !s.is_empty()) {
            out.push(("Authorization".into(), format!("Basic {}", b64(format!("{u}:{s}").as_bytes()))));
        }
    }
    out
}

fn pct(s: &str) -> String {
    s.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Replace {{site:user}} / {{site:pass}} in a URL with the saved values (URL-encoded).
pub fn fill_url(url: &str) -> String {
    if !url.contains("{{") {
        return url.to_string();
    }
    let mut out = url.to_string();
    while let Some(a) = out.find("{{") {
        let Some(b) = out[a..].find("}}").map(|b| a + b) else { break };
        let key = out[a + 2..b].to_string();
        let val = match key.split_once(':') {
            Some((site, "user")) => load(site).map(|(u, _)| u).unwrap_or_default(),
            Some((site, "pass")) => load(site).map(|(_, s)| s).unwrap_or_default(),
            _ => String::new(),
        };
        out.replace_range(a..b + 2, &pct(&val));
    }
    out
}

/// Script that fills a site's login form with the saved id + password (only on that site's
/// own pages); the user then clicks the site's login button (and solves its CAPTCHA, if any).
pub fn autofill_script(site: &str, host: &str, user_sel: &str, pass_sel: &str) -> Option<String> {
    let (u, s) = load(site)?;
    let j = |v: &str| serde_json::to_string(v).unwrap_or_else(|_| "\"\"".into());
    Some(format!(
        "(function(){{try{{var H={host};var h=location.hostname;if(h!==H&&!h.endsWith('.'+H))return;\
var f=function(sel,v){{var e=document.querySelector(sel);if(e&&!e.value&&v){{e.focus();e.value=v;\
e.dispatchEvent(new Event('input',{{bubbles:true}}));e.dispatchEvent(new Event('change',{{bubbles:true}}));}}}};\
f({us},{u});f({ps},{s});}}catch(e){{}}}})();",
        host = j(host),
        us = j(user_sel),
        ps = j(pass_sel),
        u = j(&u),
        s = j(&s)
    ))
}
