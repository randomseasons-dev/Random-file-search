//! Picture mode: check a picture link (real image? format, width x height, animated, bytes)
//! and fetch small pictures (thumbnails) for the grid, with the page as referer so sites that
//! block "hotlinking" still answer.

use crate::{ranged_get, short_err, Http};
use serde::Serialize;
use std::time::Duration;
use tauri::State;

const HEAD: usize = 262_144;

#[derive(Serialize, Default)]
pub struct ImageProbe {
    ok: bool,
    dead: bool,
    note: String,
    /// jpg | png | gif | webp | avif | bmp | svg | ico | tiff
    fmt: String,
    w: u32,
    h: u32,
    bytes: u64,
    animated: bool,
    final_url: String,
}

fn be16(b: &[u8], i: usize) -> Option<u32> {
    Some(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32)
}
fn be32(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_be_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, *b.get(i + 3)?]))
}
fn le16(b: &[u8], i: usize) -> Option<u32> {
    Some(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?]) as u32)
}
fn le24(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_le_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, 0]))
}
fn le32(b: &[u8], i: usize) -> Option<u32> {
    Some(u32::from_le_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, *b.get(i + 3)?]))
}

fn find(h: &[u8], n: &[u8]) -> Option<usize> {
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    h.windows(n.len()).position(|w| w == n)
}

/// Format + size from the first bytes of a picture.
pub fn sniff(b: &[u8]) -> Option<(&'static str, u32, u32, bool)> {
    if b.starts_with(&[0x89, b'P', b'N', b'G']) {
        let animated = find(&b[..b.len().min(4096)], b"acTL").is_some();
        return Some(("png", be32(b, 16)?, be32(b, 20)?, animated));
    }
    if b.starts_with(b"GIF8") {
        // more than one graphic-control block = animation
        let frames = b.windows(2).filter(|w| w[0] == 0x21 && w[1] == 0xF9).take(2).count();
        return Some(("gif", le16(b, 6)?, le16(b, 8)?, frames > 1));
    }
    if b.starts_with(&[0xFF, 0xD8]) {
        // walk the JPEG segments to the first SOFn
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xFF {
                i += 1;
                continue;
            }
            let m = b[i + 1];
            if m == 0xFF {
                i += 1;
                continue;
            }
            if (0xC0..=0xCF).contains(&m) && m != 0xC4 && m != 0xC8 && m != 0xCC {
                return Some(("jpg", be16(b, i + 7)?, be16(b, i + 5)?, false));
            }
            if m == 0xD8 || m == 0x01 || (0xD0..=0xD7).contains(&m) {
                i += 2;
                continue;
            }
            let len = be16(b, i + 2)? as usize;
            i += 2 + len;
        }
        return Some(("jpg", 0, 0, false));
    }
    if b.len() >= 30 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        let kind = &b[12..16];
        return match kind {
            b"VP8 " => Some(("webp", le16(b, 26)? & 0x3FFF, le16(b, 28)? & 0x3FFF, false)),
            b"VP8L" => {
                let v = le32(b, 21)?;
                Some(("webp", (v & 0x3FFF) + 1, ((v >> 14) & 0x3FFF) + 1, false))
            }
            b"VP8X" => {
                let animated = b[20] & 0x02 != 0;
                Some(("webp", le24(b, 24)? + 1, le24(b, 27)? + 1, animated))
            }
            _ => Some(("webp", 0, 0, false)),
        };
    }
    if b.len() >= 12 && &b[4..8] == b"ftyp" && (find(&b[8..b.len().min(64)], b"avif").is_some() || find(&b[8..b.len().min(64)], b"avis").is_some()) {
        let animated = find(&b[8..b.len().min(64)], b"avis").is_some();
        // image spatial extent box
        if let Some(p) = find(&b[..b.len().min(65536)], b"ispe") {
            return Some(("avif", be32(b, p + 8)?, be32(b, p + 12)?, animated));
        }
        return Some(("avif", 0, 0, animated));
    }
    if b.starts_with(b"BM") && b.len() > 26 {
        return Some(("bmp", le32(b, 18)?, (le32(b, 22)? as i32).unsigned_abs(), false));
    }
    if b.starts_with(&[0, 0, 1, 0]) && b.len() > 8 {
        let w = if b[6] == 0 { 256 } else { b[6] as u32 };
        let h = if b[7] == 0 { 256 } else { b[7] as u32 };
        return Some(("ico", w, h, false));
    }
    if b.starts_with(b"II*\0") || b.starts_with(b"MM\0*") {
        return Some(("tiff", 0, 0, false));
    }
    let head = String::from_utf8_lossy(&b[..b.len().min(4096)]).to_lowercase();
    if head.contains("<svg") {
        let (w, h) = svg_size(&String::from_utf8_lossy(&b[..b.len().min(8192)]));
        return Some(("svg", w, h, false));
    }
    None
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let low = tag.to_lowercase();
    let p = low.find(&format!(" {name}="))?;
    let rest = &tag[p + name.len() + 2..];
    let q = rest.chars().next()?;
    if q == '"' || q == '\'' {
        rest[1..].split(q).next().map(|s| s.to_string())
    } else {
        rest.split_whitespace().next().map(|s| s.to_string())
    }
}

fn svg_size(s: &str) -> (u32, u32) {
    let Some(p) = s.to_lowercase().find("<svg") else { return (0, 0) };
    let tag = &s[p..s[p..].find('>').map(|e| p + e).unwrap_or(s.len())];
    let num = |v: Option<String>| v.and_then(|v| v.trim().trim_end_matches("px").parse::<f64>().ok()).map(|f| f as u32);
    if let (Some(w), Some(h)) = (num(attr(tag, "width")), num(attr(tag, "height"))) {
        return (w, h);
    }
    if let Some(vb) = attr(tag, "viewbox") {
        let n: Vec<f64> = vb.split([' ', ',']).filter_map(|x| x.parse().ok()).collect();
        if n.len() == 4 {
            return (n[2] as u32, n[3] as u32);
        }
    }
    (0, 0)
}

/// Is this link a real picture, and what are its format, size and dimensions?
#[tauri::command]
pub async fn probe_image(http: State<'_, Http>, url: String, referer: Option<String>) -> Result<ImageProbe, String> {
    let mut out = ImageProbe::default();
    let url = crate::creds::fill_url(&url);
    let mut resp = match tokio::time::timeout(Duration::from_secs(30), ranged_get(&http.0, &url, &referer, Some("bytes=0-262143"))).await {
        Err(_) => {
            out.note = "no answer (timed out)".into();
            return Ok(out);
        }
        Ok(Err(e)) => {
            out.dead = e.is_connect();
            out.note = short_err(e);
            return Ok(out);
        }
        Ok(Ok(r)) => r,
    };
    let status = resp.status().as_u16();
    out.final_url = resp.url().to_string();
    if matches!(status, 404 | 410) {
        out.dead = true;
        out.note = format!("HTTP {status} (picture is gone)");
        return Ok(out);
    }
    if !resp.status().is_success() {
        out.note = format!("HTTP {status}");
        return Ok(out);
    }
    let partial = status == 206;
    let total = if partial {
        resp.headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit('/').next())
            .and_then(|v| v.trim().parse::<u64>().ok())
    } else {
        resp.content_length()
    };
    let mut head = Vec::new();
    while head.len() < HEAD {
        match tokio::time::timeout(Duration::from_secs(20), resp.chunk()).await {
            Ok(Ok(Some(c))) => head.extend_from_slice(&c),
            _ => break,
        }
    }
    drop(resp);
    let complete = match total {
        Some(t) => head.len() as u64 >= t,
        None => !partial && head.len() < HEAD,
    };
    out.bytes = total.unwrap_or(if complete { head.len() as u64 } else { 0 });
    match sniff(&head) {
        Some((fmt, w, h, animated)) => {
            out.ok = true;
            out.fmt = fmt.into();
            out.w = w;
            out.h = h;
            out.animated = animated;
        }
        None => {
            let t = String::from_utf8_lossy(&head[..head.len().min(1024)]).to_lowercase();
            out.note = if t.contains("<html") || t.contains("<!doctype") { "a web page, not a picture".into() } else { "not a picture".into() };
            // a web page instead of the picture usually means the link no longer works
            out.dead = t.contains("<html") || t.contains("<!doctype");
        }
    }
    Ok(out)
}

#[derive(Serialize, Default)]
pub struct ImageData {
    ok: bool,
    note: String,
    mime: String,
    /// base64 of the picture
    data: String,
}

/// Fetch a (small) picture for the grid or the preview, sent back as base64.
#[tauri::command]
pub async fn fetch_image(http: State<'_, Http>, url: String, referer: Option<String>, max_bytes: Option<usize>) -> Result<ImageData, String> {
    let max = max_bytes.unwrap_or(4_000_000).clamp(10_000, 40_000_000);
    let url = crate::creds::fill_url(&url);
    let resp = tokio::time::timeout(Duration::from_secs(30), ranged_get(&http.0, &url, &referer, None)).await;
    let mut resp = match resp {
        Err(_) => return Ok(ImageData { note: "no answer (timed out)".into(), ..Default::default() }),
        Ok(Err(e)) => return Ok(ImageData { note: short_err(e), ..Default::default() }),
        Ok(Ok(r)) => r,
    };
    if !resp.status().is_success() {
        return Ok(ImageData { note: format!("HTTP {}", resp.status().as_u16()), ..Default::default() });
    }
    if resp.content_length().map(|l| l as usize > max).unwrap_or(false) {
        return Ok(ImageData { note: "too large for a preview".into(), ..Default::default() });
    }
    let mut b = Vec::new();
    loop {
        match tokio::time::timeout(Duration::from_secs(30), resp.chunk()).await {
            Ok(Ok(Some(c))) => {
                b.extend_from_slice(&c);
                if b.len() > max {
                    return Ok(ImageData { note: "too large for a preview".into(), ..Default::default() });
                }
            }
            Ok(Ok(None)) => break,
            _ => return Ok(ImageData { note: "download stopped".into(), ..Default::default() }),
        }
    }
    let Some((fmt, _, _, _)) = sniff(&b) else {
        return Ok(ImageData { note: "not a picture".into(), ..Default::default() });
    };
    let mime = match fmt {
        "jpg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        f => return Ok(ImageData { ok: true, mime: format!("image/{f}"), data: crate::creds::b64(&b), note: String::new() }),
    };
    Ok(ImageData { ok: true, mime: mime.into(), data: crate::creds::b64(&b), note: String::new() })
}
