//! Details for one result, read only when its row is opened:
//! server headers, document properties (PDF / Office / EPUB), the files inside a zip,
//! and the description of the page where the file was found.

use crate::{decode_body, find_bytes, pdf_hex, pdf_literal, pdf_text, ranged_get, short_err, strip_tags, Http, ZIP_MAX};
use serde::Serialize;
use std::time::Duration;
use tauri::State;

const HEAD: usize = 262_144;
const TAIL: usize = 262_144;
const PAGE_MAX: usize = 1_500_000;
const MAX_ENTRIES: usize = 3000;

#[derive(Serialize, Default)]
pub struct Entry {
    path: String,
    size: u64,
}

#[derive(Serialize, Default)]
pub struct FileDetails {
    /// file part
    ok: bool,
    note: String,
    status: u16,
    final_url: String,
    content_type: String,
    size: u64,
    last_modified: String,
    server: String,
    file_name: String,
    kind: String,
    /// document properties: (label, value), in display order
    props: Vec<(String, String)>,
    /// files inside a zip archive
    entries: Vec<Entry>,
    entry_count: usize,
    /// page part
    page_title: String,
    page_desc: String,
    page_note: String,
}

fn hdr(resp: &reqwest::Response, k: reqwest::header::HeaderName) -> String {
    resp.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_string()
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() && s.is_char_boundary(i + 1) && s.is_char_boundary(i + 3) {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn disposition_name(v: &str) -> String {
    let low = v.to_lowercase();
    if let Some(p) = low.find("filename*=") {
        let raw = v[p + 10..].split(';').next().unwrap_or("").trim().trim_matches('"');
        let raw = raw.rsplit("''").next().unwrap_or(raw);
        return pct_decode(raw);
    }
    if let Some(p) = low.find("filename=") {
        return v[p + 9..].split(';').next().unwrap_or("").trim().trim_matches('"').to_string();
    }
    String::new()
}

/* ---------------- PDF ---------------- */

fn pdf_field(b: &[u8], key: &[u8]) -> String {
    let mut i = 0;
    while let Some(p) = find_bytes(&b[i..], key) {
        let mut j = i + p + key.len();
        // "/Title" must not match "/TitleX"
        if b.get(j).map(|c| c.is_ascii_alphanumeric()).unwrap_or(false) {
            i = j;
            continue;
        }
        while j < b.len() && b[j].is_ascii_whitespace() {
            j += 1;
        }
        if j < b.len() {
            let raw = if b[j] == b'(' {
                pdf_literal(&b[j + 1..])
            } else if b[j] == b'<' && b.get(j + 1) != Some(&b'<') {
                pdf_hex(&b[j + 1..])
            } else {
                None
            };
            if let Some(bytes) = raw {
                let t = pdf_text(&bytes).split_whitespace().collect::<Vec<_>>().join(" ");
                if !t.is_empty() {
                    return t.chars().take(400).collect();
                }
            }
        }
        i = i + p + key.len();
    }
    String::new()
}

/// "D:20190514123000+02'00'" -> "2019-05-14 12:30"
fn pdf_date(s: &str) -> String {
    let d: String = s.trim_start_matches("D:").chars().take_while(|c| c.is_ascii_digit()).collect();
    if d.len() < 8 {
        return s.to_string();
    }
    let mut out = format!("{}-{}-{}", &d[0..4], &d[4..6], &d[6..8]);
    if d.len() >= 12 {
        out += &format!(" {}:{}", &d[8..10], &d[10..12]);
    }
    out
}

fn pdf_pages(b: &[u8]) -> Option<u64> {
    let mut best = None;
    for pat in [&b"/Type/Pages"[..], &b"/Type /Pages"[..]] {
        let mut i = 0;
        while let Some(p) = find_bytes(&b[i..], pat) {
            let at = i + p;
            // /Count is inside the same dictionary, usually within a few hundred bytes either side
            let lo = at.saturating_sub(600);
            let hi = (at + 600).min(b.len());
            let w = &b[lo..hi];
            if let Some(c) = find_bytes(w, b"/Count") {
                let n: String = w[c + 6..].iter().skip_while(|x| x.is_ascii_whitespace()).take_while(|x| x.is_ascii_digit()).map(|&x| x as char).collect();
                if let Ok(n) = n.parse::<u64>() {
                    best = Some(best.map_or(n, |o: u64| o.max(n)));
                }
            }
            i = at + pat.len();
        }
    }
    best
}

fn pdf_props(b: &[u8], out: &mut Vec<(String, String)>) {
    let v = find_bytes(&b[..b.len().min(1024)], b"%PDF-").map(|p| String::from_utf8_lossy(&b[p + 5..(p + 8).min(b.len())]).to_string());
    for (k, label) in [("/Title", "Title"), ("/Author", "Author"), ("/Subject", "Subject"), ("/Keywords", "Keywords")] {
        let t = pdf_field(b, k.as_bytes());
        if !t.is_empty() {
            out.push((label.into(), t));
        }
    }
    if let Some(n) = pdf_pages(b) {
        out.push(("Pages".into(), n.to_string()));
    }
    let c = pdf_field(b, b"/CreationDate");
    if !c.is_empty() {
        out.push(("Created".into(), pdf_date(&c)));
    }
    let m = pdf_field(b, b"/ModDate");
    if !m.is_empty() {
        out.push(("Modified".into(), pdf_date(&m)));
    }
    for (k, label) in [("/Creator", "Made with"), ("/Producer", "PDF producer")] {
        let t = pdf_field(b, k.as_bytes());
        if !t.is_empty() {
            out.push((label.into(), t));
        }
    }
    if let Some(v) = v.filter(|v| v.chars().all(|c| c.is_ascii_digit() || c == '.')) {
        out.push(("PDF version".into(), v));
    }
}

/* ---------------- zip: Office / EPUB properties, archive contents ---------------- */

fn xml_tag(s: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let Some(p) = s.find(&open) else { return String::new() };
    let rest = &s[p..];
    // skip "<dc:titleX"
    if rest[open.len()..].chars().next().map(|c| c.is_alphanumeric()).unwrap_or(false) {
        return String::new();
    }
    let Some(gt) = rest.find('>') else { return String::new() };
    if rest[..gt].ends_with('/') {
        return String::new();
    }
    let Some(e) = rest.find(&close) else { return String::new() };
    if e < gt {
        return String::new();
    }
    strip_tags(&rest[gt + 1..e]).chars().take(1200).collect()
}

fn zip_props(b: &[u8], out: &mut Vec<(String, String)>) {
    use std::io::Read;
    let Ok(mut z) = zip::ZipArchive::new(std::io::Cursor::new(b)) else { return };
    let mut read = |name_ok: &dyn Fn(&str) -> bool| -> Option<String> {
        for i in 0..z.len() {
            let Ok(f) = z.by_index(i) else { continue };
            if !name_ok(f.name()) {
                continue;
            }
            let mut s = String::new();
            if f.take(500_000).read_to_string(&mut s).is_ok() {
                return Some(s);
            }
        }
        None
    };
    if let Some(s) = read(&|n: &str| n == "docProps/core.xml" || n.ends_with(".opf")) {
        for (t, label) in [
            ("dc:title", "Title"),
            ("dc:creator", "Author"),
            ("dc:subject", "Subject"),
            ("dc:description", "Description"),
            ("cp:keywords", "Keywords"),
            ("dc:publisher", "Publisher"),
            ("dc:language", "Language"),
            ("dc:date", "Date"),
            ("dcterms:created", "Created"),
            ("dcterms:modified", "Modified"),
            ("cp:lastModifiedBy", "Last edited by"),
        ] {
            let v = xml_tag(&s, t);
            if !v.is_empty() {
                out.push((label.into(), v));
            }
        }
    }
    if let Some(s) = read(&|n: &str| n == "docProps/app.xml") {
        for (t, label) in [("Pages", "Pages"), ("Slides", "Slides"), ("Words", "Words"), ("Application", "Made with")] {
            let v = xml_tag(&s, t);
            if !v.is_empty() && v != "0" {
                out.push((label.into(), v));
            }
        }
    }
}

fn u16le(b: &[u8], i: usize) -> Option<u64> {
    Some(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?]) as u64)
}
fn u32le(b: &[u8], i: usize) -> Option<u64> {
    Some(u32::from_le_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, *b.get(i + 3)?]) as u64)
}

/// Files inside a zip, read from its central directory. `buf` holds the bytes from `buf_start` to the end of the file.
fn zip_entries(buf: &[u8], buf_start: u64, out: &mut FileDetails) -> bool {
    // end of central directory record, searched from the end
    let mut eocd = None;
    let lo = buf.len().saturating_sub(65_557);
    let mut i = buf.len().saturating_sub(22);
    loop {
        if i < lo {
            break;
        }
        if buf[i..].starts_with(&[0x50, 0x4b, 0x05, 0x06]) {
            eocd = Some(i);
            break;
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    let Some(e) = eocd else { return false };
    let (Some(count), Some(cd_off)) = (u16le(buf, e + 10), u32le(buf, e + 16)) else { return false };
    if cd_off == 0xFFFF_FFFF || cd_off < buf_start {
        return false; // zip64 or the directory is not inside what we read
    }
    let mut p = (cd_off - buf_start) as usize;
    out.entry_count = count as usize;
    let mut seen = 0usize;
    while seen < count as usize && buf.get(p..p + 4) == Some(&[0x50, 0x4b, 0x01, 0x02][..]) {
        let (Some(usize_), Some(nl), Some(el), Some(cl)) = (u32le(buf, p + 24), u16le(buf, p + 28), u16le(buf, p + 30), u16le(buf, p + 32)) else { break };
        let flags = u16le(buf, p + 8).unwrap_or(0);
        let nb = buf.get(p + 46..p + 46 + nl as usize).unwrap_or(&[]);
        let name = if flags & 0x800 != 0 {
            String::from_utf8_lossy(nb).into_owned()
        } else {
            std::str::from_utf8(nb).map(|s| s.to_string()).unwrap_or_else(|_| nb.iter().map(|&c| c as char).collect())
        };
        if !name.ends_with('/') && out.entries.len() < MAX_ENTRIES {
            out.entries.push(Entry { path: name, size: usize_ });
        }
        seen += 1;
        p += 46 + nl as usize + el as usize + cl as usize;
    }
    seen > 0
}

/* ---------------- the page where it was found ---------------- */

fn meta_content(html: &str, keys: &[&str]) -> String {
    let low = html.to_lowercase();
    let mut from = 0;
    while let Some(p) = low[from..].find("<meta") {
        let at = from + p;
        let end = low[at..].find('>').map(|e| at + e).unwrap_or(low.len());
        let tag = &html[at..end];
        let tl = &low[at..end];
        if keys.iter().any(|k| tl.contains(&format!("name=\"{k}\"")) || tl.contains(&format!("property=\"{k}\"")) || tl.contains(&format!("name='{k}'")) || tl.contains(&format!("property='{k}'"))) {
            if let Some(c) = tl.find("content=") {
                let rest = &tag[c + 8..];
                let q = rest.chars().next().unwrap_or('"');
                let v = if q == '"' || q == '\'' { rest[1..].split(q).next().unwrap_or("") } else { rest.split_whitespace().next().unwrap_or("") };
                let v = strip_tags(v);
                if !v.is_empty() {
                    return v;
                }
            }
        }
        from = end.max(at + 5);
    }
    String::new()
}

fn page_title(html: &str) -> String {
    let low = html.to_lowercase();
    let Some(p) = low.find("<title") else { return String::new() };
    let Some(gt) = low[p..].find('>') else { return String::new() };
    let s = p + gt + 1;
    let Some(e) = low[s..].find("</title>") else { return String::new() };
    strip_tags(&html[s..s + e])
}

/// Internet Archive item id from an archive.org /details/ or /download/ address.
fn ia_id(url: &str) -> Option<String> {
    let u = reqwest::Url::parse(url).ok()?;
    if !u.host_str()?.ends_with("archive.org") {
        return None;
    }
    let mut seg = u.path_segments()?;
    match seg.next()? {
        "details" | "download" => seg.next().filter(|s| !s.is_empty()).map(|s| s.to_string()),
        _ => None,
    }
}

fn json_text(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => strip_tags(s),
        serde_json::Value::Array(a) => a.iter().map(json_text).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("; "),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

async fn page_part(client: &reqwest::Client, page: &str, out: &mut FileDetails) {
    if let Some(id) = ia_id(page) {
        let api = format!("https://archive.org/metadata/{id}/metadata");
        if let Ok(r) = client.get(&api).timeout(Duration::from_secs(25)).send().await {
            if let Some(j) = r.bytes().await.ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()) {
                let m = &j["result"];
                out.page_title = json_text(&m["title"]);
                out.page_desc = json_text(&m["description"]);
                for (k, label) in [("creator", "Creator"), ("date", "Date"), ("publisher", "Publisher"), ("language", "Language"), ("subject", "Topics"), ("licenseurl", "Licence")] {
                    let v = json_text(&m[k]);
                    if !v.is_empty() {
                        out.props.push((label.into(), v.chars().take(400).collect()));
                    }
                }
                if !out.page_title.is_empty() || !out.page_desc.is_empty() {
                    return;
                }
            }
        }
    }
    let resp = client
        .get(crate::creds::fill_url(page))
        .timeout(Duration::from_secs(25))
        .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml,*/*;q=0.8")
        .header(reqwest::header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .send()
        .await;
    let mut resp = match resp {
        Ok(r) => r,
        Err(e) => {
            out.page_note = short_err(e);
            return;
        }
    };
    if !resp.status().is_success() {
        out.page_note = format!("page answered HTTP {}", resp.status().as_u16());
        return;
    }
    let ct = hdr(&resp, reqwest::header::CONTENT_TYPE).to_lowercase();
    if !(ct.contains("html") || ct.is_empty()) {
        return;
    }
    let mut body = Vec::new();
    while body.len() < PAGE_MAX {
        match resp.chunk().await {
            Ok(Some(c)) => body.extend_from_slice(&c),
            _ => break,
        }
    }
    let html = decode_body(&body, &ct);
    let og = meta_content(&html, &["og:title"]);
    out.page_title = if og.is_empty() { page_title(&html) } else { og };
    out.page_desc = meta_content(&html, &["description", "og:description", "twitter:description"]);
    out.page_title = out.page_title.chars().take(300).collect();
    out.page_desc = out.page_desc.chars().take(1500).collect();
}

/* ---------------- the command ---------------- */

async fn file_part(client: &reqwest::Client, url: &str, referer: &Option<String>, out: &mut FileDetails) {
    let mut resp = match ranged_get(client, url, referer, Some("bytes=0-262143")).await {
        Ok(r) => r,
        Err(e) => {
            out.note = short_err(e);
            return;
        }
    };
    out.status = resp.status().as_u16();
    out.final_url = resp.url().to_string();
    if !resp.status().is_success() {
        out.note = format!("HTTP {}", out.status);
        return;
    }
    out.content_type = hdr(&resp, reqwest::header::CONTENT_TYPE);
    out.last_modified = hdr(&resp, reqwest::header::LAST_MODIFIED);
    out.server = hdr(&resp, reqwest::header::SERVER);
    out.file_name = disposition_name(&hdr(&resp, reqwest::header::CONTENT_DISPOSITION));
    let partial = out.status == 206;
    let total = if partial {
        hdr(&resp, reqwest::header::CONTENT_RANGE).rsplit('/').next().and_then(|v| v.trim().parse::<u64>().ok())
    } else {
        resp.content_length()
    };
    let mut head = Vec::new();
    while head.len() < HEAD {
        match resp.chunk().await {
            Ok(Some(c)) => head.extend_from_slice(&c),
            _ => break,
        }
    }
    head.truncate(HEAD);
    drop(resp);
    let complete = match total {
        Some(t) => head.len() as u64 >= t,
        None => !partial && head.len() < HEAD,
    };
    out.size = total.unwrap_or(if complete { head.len() as u64 } else { 0 });
    out.kind = crate::sniff_kind(&head, &out.content_type.to_lowercase()).into();
    out.ok = true;
    // the end of the file: PDF info often sits there, and a zip's list of files always does
    let tail = if !complete && out.size > HEAD as u64 && (out.kind == "pdf" || out.kind == "zip") {
        match ranged_get(client, url, referer, Some(&format!("bytes=-{TAIL}"))).await {
            Ok(mut r) if r.status().as_u16() == 206 => {
                let mut t = Vec::new();
                while t.len() < TAIL {
                    match r.chunk().await {
                        Ok(Some(c)) => t.extend_from_slice(&c),
                        _ => break,
                    }
                }
                Some(t)
            }
            _ => None,
        }
    } else {
        None
    };
    match out.kind.as_str() {
        "pdf" => {
            let mut all = head.clone();
            if let Some(t) = &tail {
                all.extend_from_slice(t);
            }
            pdf_props(&all, &mut out.props);
        }
        "zip" => {
            let full = if complete {
                Some(head.clone())
            } else if out.size > 0 && out.size <= ZIP_MAX {
                match ranged_get(client, url, referer, None).await {
                    Ok(mut r) if r.status().is_success() => {
                        let mut b = Vec::new();
                        while b.len() < ZIP_MAX as usize {
                            match r.chunk().await {
                                Ok(Some(c)) => b.extend_from_slice(&c),
                                _ => break,
                            }
                        }
                        Some(b)
                    }
                    _ => None,
                }
            } else {
                None
            };
            if let Some(b) = &full {
                zip_props(b, &mut out.props);
                zip_entries(b, 0, out);
            } else if let Some(t) = &tail {
                let start = out.size.saturating_sub(t.len() as u64);
                if !zip_entries(t, start, out) {
                    out.props.push(("Contents".into(), "the list of files is too far from the end of this zip to read quickly".into()));
                }
            }
        }
        _ => {}
    }
}

/// Details for one result. `url` = the file (empty for torrents), `page` = the page where it was found.
#[tauri::command]
pub async fn file_details(http: State<'_, Http>, url: Option<String>, page: Option<String>, referer: Option<String>) -> Result<FileDetails, String> {
    let client = &http.0;
    let mut out = FileDetails::default();
    if let Some(u) = url.as_ref().filter(|u| u.starts_with("http")) {
        let u = crate::creds::fill_url(u);
        file_part(client, &u, &referer, &mut out).await;
    }
    if let Some(p) = page.as_ref().filter(|p| p.starts_with("http") && Some(*p) != url.as_ref()) {
        page_part(client, p, &mut out).await;
    }
    Ok(out)
}
