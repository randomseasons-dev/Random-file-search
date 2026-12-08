//! Torrent support: read .torrent files, ask trackers for seeder counts (scrape),
//! and download torrents / magnet links inside the app (librqbit engine).

use crate::{sanitize, short_err, Cancels, Http};
use librqbit::dht::DhtPersistenceConfig;
use librqbit::{api::TorrentIdOrHash, AddTorrent, AddTorrentOptions, DhtSessionConfig, Session, SessionOptions};
use serde::Serialize;
use sha1::{Digest, Sha1};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::OnceCell;

/// Public trackers asked in addition to the torrent's own ones.
const EXTRA_TRACKERS: [&str; 6] = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.openbittorrent.com:6969/announce",
];
const MAX_TORRENT: usize = 10_000_000;

/* ---------------- bencode (just enough to read .torrent files and scrape answers) ---------------- */

enum B {
    Int(i64),
    Str(Vec<u8>),
    List(Vec<B>),
    Dict(Vec<(Vec<u8>, B)>),
}

impl B {
    fn get(&self, k: &str) -> Option<&B> {
        match self {
            B::Dict(v) => v.iter().find(|(kk, _)| kk.as_slice() == k.as_bytes()).map(|(_, b)| b),
            _ => None,
        }
    }
    fn int(&self) -> Option<i64> {
        match self {
            B::Int(i) => Some(*i),
            _ => None,
        }
    }
    fn text(&self) -> Option<String> {
        match self {
            B::Str(s) => Some(String::from_utf8_lossy(s).into_owned()),
            _ => None,
        }
    }
}

/// Parses one value at `*i`. `info_span` receives the byte range of the top-level "info" dict.
fn bparse(b: &[u8], i: &mut usize, depth: u32, info_span: &mut Option<(usize, usize)>) -> Option<B> {
    if depth > 64 {
        return None;
    }
    match *b.get(*i)? {
        b'i' => {
            let end = *i + b[*i..].iter().position(|&c| c == b'e')?;
            let v = std::str::from_utf8(&b[*i + 1..end]).ok()?.parse().ok()?;
            *i = end + 1;
            Some(B::Int(v))
        }
        b'l' => {
            *i += 1;
            let mut v = Vec::new();
            while *b.get(*i)? != b'e' {
                v.push(bparse(b, i, depth + 1, info_span)?);
            }
            *i += 1;
            Some(B::List(v))
        }
        b'd' => {
            *i += 1;
            let mut v = Vec::new();
            while *b.get(*i)? != b'e' {
                let B::Str(k) = bparse(b, i, depth + 1, info_span)? else { return None };
                let start = *i;
                let val = bparse(b, i, depth + 1, info_span)?;
                if depth == 0 && k == b"info" {
                    *info_span = Some((start, *i));
                }
                v.push((k, val));
            }
            *i += 1;
            Some(B::Dict(v))
        }
        b'0'..=b'9' => {
            let colon = *i + b[*i..].iter().position(|&c| c == b':')?;
            let n: usize = std::str::from_utf8(&b[*i..colon]).ok()?.parse().ok()?;
            let s = colon + 1;
            let e = s.checked_add(n)?;
            if e > b.len() {
                return None;
            }
            *i = e;
            Some(B::Str(b[s..e].to_vec()))
        }
        _ => None,
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<[u8; 20]> {
    let s = s.trim();
    if s.len() != 40 {
        return None;
    }
    let mut out = [0u8; 20];
    for (k, o) in out.iter_mut().enumerate() {
        *o = u8::from_str_radix(&s[k * 2..k * 2 + 2], 16).ok()?;
    }
    Some(out)
}

#[derive(Serialize, Default)]
pub struct TorrentMeta {
    ok: bool,
    note: String,
    info_hash: String,
    name: String,
    size: u64,
    files: usize,
    trackers: Vec<String>,
}

fn read_meta(bytes: &[u8]) -> TorrentMeta {
    let mut out = TorrentMeta::default();
    let mut span = None;
    let mut i = 0;
    let Some(root) = bparse(bytes, &mut i, 0, &mut span) else {
        out.note = "not a torrent file".into();
        return out;
    };
    let (Some(info), Some((s, e))) = (root.get("info"), span) else {
        out.note = "torrent file has no info part".into();
        return out;
    };
    out.info_hash = hex(&Sha1::digest(&bytes[s..e]));
    out.name = info.get("name.utf-8").or_else(|| info.get("name")).and_then(|n| n.text()).unwrap_or_default();
    if let Some(B::List(files)) = info.get("files") {
        out.files = files.len();
        out.size = files.iter().filter_map(|f| f.get("length").and_then(|l| l.int())).map(|l| l.max(0) as u64).sum();
    } else {
        out.files = 1;
        out.size = info.get("length").and_then(|l| l.int()).unwrap_or(0).max(0) as u64;
    }
    let mut tr: Vec<String> = Vec::new();
    if let Some(a) = root.get("announce").and_then(|a| a.text()) {
        tr.push(a);
    }
    if let Some(B::List(tiers)) = root.get("announce-list") {
        for t in tiers {
            if let B::List(us) = t {
                for u in us {
                    if let Some(s) = u.text() {
                        if !tr.contains(&s) {
                            tr.push(s);
                        }
                    }
                }
            }
        }
    }
    out.trackers = tr;
    out.ok = true;
    out
}

async fn fetch_torrent(client: &reqwest::Client, url: &str, referer: &Option<String>) -> Result<Vec<u8>, String> {
    let url = &crate::creds::fill_url(url);
    let mut req = client
        .get(url)
        .timeout(Duration::from_secs(40))
        .header(reqwest::header::ACCEPT, "application/x-bittorrent,*/*");
    if let Some(r) = referer.as_ref().filter(|r| !r.is_empty()) {
        req = req.header(reqwest::header::REFERER, r.as_str());
    }
    let mut resp = req.send().await.map_err(short_err)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let mut buf = Vec::new();
    while let Some(c) = resp.chunk().await.map_err(short_err)? {
        buf.extend_from_slice(&c);
        if buf.len() > MAX_TORRENT {
            return Err("too large for a torrent file".into());
        }
    }
    if buf.first() != Some(&b'd') {
        return Err("not a torrent file (got a web page or other file)".into());
    }
    Ok(buf)
}

/// Read a .torrent file from the web: info-hash, name, size, trackers.
#[tauri::command]
pub async fn torrent_info(
    http: State<'_, Http>,
    cancels: State<'_, Cancels>,
    url: String,
    referer: Option<String>,
    run_id: Option<String>,
) -> Result<TorrentMeta, String> {
    let cancels: &Cancels = &cancels;
    let fut = async {
        match fetch_torrent(&http.0, &url, &referer).await {
            Ok(b) => read_meta(&b),
            Err(e) => TorrentMeta { note: e, ..Default::default() },
        }
    };
    crate::unless_cancelled(cancels, &run_id, fut).await.ok_or_else(|| "stopped".to_string())
}

/* ---------------- tracker scrape: how many seeders ---------------- */

#[derive(Serialize, Default)]
pub struct ScrapeResult {
    /// -1 = no tracker answered
    seeders: i64,
    leechers: i64,
    answered: usize,
}

fn tx_id() -> u32 {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(7);
    n ^ 0x5bd1_e995
}

async fn udp_scrape(tracker: &str, hash: [u8; 20]) -> Option<(i64, i64)> {
    let rest = tracker.strip_prefix("udp://")?;
    let host_port = rest.split('/').next()?;
    let addr = tokio::net::lookup_host(host_port).await.ok()?.find(|a| a.is_ipv4())?;
    let sock = tokio::net::UdpSocket::bind("0.0.0.0:0").await.ok()?;
    sock.connect(addr).await.ok()?;
    let mut buf = [0u8; 256];
    for _attempt in 0..2 {
        let tx = tx_id();
        let mut req = Vec::with_capacity(16);
        req.extend_from_slice(&0x0417_2710_1980u64.to_be_bytes());
        req.extend_from_slice(&0u32.to_be_bytes());
        req.extend_from_slice(&tx.to_be_bytes());
        sock.send(&req).await.ok()?;
        let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(3), sock.recv(&mut buf)).await else { continue };
        if n < 16 || buf[0..4] != 0u32.to_be_bytes() || buf[4..8] != tx.to_be_bytes() {
            continue;
        }
        let conn = buf[8..16].to_vec();
        let tx2 = tx.wrapping_add(1);
        let mut req2 = Vec::with_capacity(36);
        req2.extend_from_slice(&conn);
        req2.extend_from_slice(&2u32.to_be_bytes());
        req2.extend_from_slice(&tx2.to_be_bytes());
        req2.extend_from_slice(&hash);
        sock.send(&req2).await.ok()?;
        let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(3), sock.recv(&mut buf)).await else { continue };
        if n < 20 || buf[0..4] != 2u32.to_be_bytes() || buf[4..8] != tx2.to_be_bytes() {
            continue;
        }
        let rd = |o: usize| u32::from_be_bytes([buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]) as i64;
        return Some((rd(8), rd(16)));
    }
    None
}

async fn http_scrape(client: &reqwest::Client, tracker: &str, hash: [u8; 20]) -> Option<(i64, i64)> {
    let (base, query) = match tracker.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (tracker, None),
    };
    let slash = base.rfind('/')?;
    let last = &base[slash + 1..];
    if !last.starts_with("announce") {
        return None; // tracker does not support scrape
    }
    let mut url = format!("{}/scrape{}", &base[..slash], &last["announce".len()..]);
    let enc: String = hash.iter().map(|b| format!("%{b:02X}")).collect();
    match query {
        Some(q) => url = format!("{url}?{q}&info_hash={enc}"),
        None => url = format!("{url}?info_hash={enc}"),
    }
    let resp = client.get(&url).timeout(Duration::from_secs(6)).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.bytes().await.ok()?;
    let mut i = 0;
    let root = bparse(&body, &mut i, 0, &mut None)?;
    let B::Dict(files) = root.get("files")? else { return None };
    let f = files.iter().find(|(k, _)| k.as_slice() == hash).map(|(_, b)| b)?;
    Some((f.get("complete")?.int()?, f.get("incomplete").and_then(|x| x.int()).unwrap_or(0)))
}

/// Ask the torrent's trackers (plus a few big public ones) how many seeders it has; the
/// highest answer wins. `info_hash` is 40 hex characters.
#[tauri::command]
pub async fn torrent_scrape(
    http: State<'_, Http>,
    cancels: State<'_, Cancels>,
    info_hash: String,
    trackers: Vec<String>,
    run_id: Option<String>,
) -> Result<ScrapeResult, String> {
    let hash = unhex(&info_hash).ok_or("bad info-hash")?;
    let mut list: Vec<String> = Vec::new();
    for t in trackers.iter().map(|s| s.trim().to_string()).chain(EXTRA_TRACKERS.iter().map(|s| s.to_string())) {
        if (t.starts_with("udp://") || t.starts_with("http://") || t.starts_with("https://")) && !list.contains(&t) {
            list.push(t);
        }
        if list.len() >= 12 {
            break;
        }
    }
    let client = http.0.clone();
    let cancels: &Cancels = &cancels;
    let fut = async move {
        let mut set = tokio::task::JoinSet::new();
        for t in list {
            let c = client.clone();
            set.spawn(async move {
                let r = if t.starts_with("udp://") { udp_scrape(&t, hash).await } else { http_scrape(&c, &t, hash).await };
                r
            });
        }
        let mut out = ScrapeResult { seeders: -1, leechers: -1, answered: 0 };
        let deadline = tokio::time::Instant::now() + Duration::from_secs(9);
        loop {
            match tokio::time::timeout_at(deadline, set.join_next()).await {
                Ok(Some(Ok(Some((s, l))))) => {
                    out.answered += 1;
                    if s > out.seeders {
                        out.seeders = s;
                        out.leechers = l;
                    }
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        set.abort_all();
        out
    };
    crate::unless_cancelled(cancels, &run_id, fut).await.ok_or_else(|| "stopped".to_string())
}

/* ---------------- in-app torrent downloads ---------------- */

static ENGINE: OnceCell<Arc<Session>> = OnceCell::const_new();

#[derive(Default)]
struct Job {
    tid: Option<usize>,
    cancel: bool,
}

pub struct TorrentJobs(Mutex<HashMap<String, Job>>);
impl TorrentJobs {
    pub fn new() -> Self {
        TorrentJobs(Mutex::new(HashMap::new()))
    }
}

#[derive(Serialize, Clone, Default)]
struct TProgress {
    job: String,
    /// "metadata" | "downloading" | "done" | "failed" | "cancelled"
    phase: String,
    name: String,
    got: u64,
    total: u64,
    speed_mbps: f64,
    peers: u32,
    path: String,
    error: String,
}

async fn engine(app: &AppHandle) -> Result<&'static Arc<Session>, String> {
    ENGINE
        .get_or_try_init(|| async {
            let base = app.path().app_data_dir().unwrap_or_else(|_| std::env::temp_dir().join("InternetFileSearcher"));
            let dir = base.join("torrent");
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let opts = SessionOptions {
                dht: Some(DhtSessionConfig {
                    persistence: Some(DhtPersistenceConfig {
                        dump_interval: None,
                        config_filename: Some(dir.join("dht.json")),
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            };
            Session::new_with_opts(dir, opts).await.map_err(|e| format!("torrent engine failed to start: {e}"))
        })
        .await
}

fn emit(app: &AppHandle, p: &TProgress) {
    let _ = app.emit("torrent-progress", p.clone());
}

fn cancelled(app: &AppHandle, job: &str) -> bool {
    let jobs = app.state::<TorrentJobs>();
    let g = jobs.0.lock().unwrap();
    g.get(job).map(|j| j.cancel).unwrap_or(true)
}

/// Start downloading a torrent (magnet link or .torrent URL) into `dir`. Progress arrives as
/// "torrent-progress" events. Seeding stops when the download is complete.
#[tauri::command]
pub async fn torrent_start(
    app: AppHandle,
    http: State<'_, Http>,
    jobs: State<'_, TorrentJobs>,
    job: String,
    source: String,
    referer: Option<String>,
    dir: String,
    name: Option<String>,
    only_files: Option<Vec<usize>>,
) -> Result<(), String> {
    jobs.0.lock().unwrap().insert(job.clone(), Job::default());
    let only_files = only_files.filter(|v| !v.is_empty());
    let client = http.0.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut p = TProgress { job: job.clone(), phase: "metadata".into(), name: name.clone().unwrap_or_default(), ..Default::default() };
        emit(&app2, &p);
        if let Err(e) = run_torrent(&app2, &client, &job, &source, &referer, &dir, only_files, &mut p).await {
            p.phase = if cancelled(&app2, &job) { "cancelled".into() } else { "failed".into() };
            p.error = e;
            emit(&app2, &p);
        }
        app2.state::<TorrentJobs>().0.lock().unwrap().remove(&job);
    });
    Ok(())
}

async fn run_torrent(
    app: &AppHandle,
    client: &reqwest::Client,
    job: &str,
    source: &str,
    referer: &Option<String>,
    dir: &str,
    only_files: Option<Vec<usize>>,
    p: &mut TProgress,
) -> Result<(), String> {
    let session = engine(app).await?;
    let base = PathBuf::from(dir);
    std::fs::create_dir_all(&base).map_err(|e| format!("download folder not usable: {e}"))?;
    let (add, out_dir) = if source.starts_with("magnet:") {
        let folder = base.join(sanitize(if p.name.is_empty() { "torrent download" } else { &p.name }));
        (AddTorrent::from_url(source.to_string()), folder)
    } else {
        // a .torrent URL, or a .torrent file already saved by a site window
        let bytes = if std::path::Path::new(source).is_file() {
            std::fs::read(source).map_err(|e| e.to_string())?
        } else {
            fetch_torrent(client, source, referer).await?
        };
        let meta = read_meta(&bytes);
        if !meta.ok {
            return Err(meta.note);
        }
        if !meta.name.is_empty() {
            p.name = meta.name.clone();
        }
        p.total = meta.size;
        let folder = if meta.files > 1 { base.join(sanitize(&meta.name)) } else { base.clone() };
        (AddTorrent::from_bytes(bytes), folder)
    };
    if cancelled(app, job) {
        return Err("cancelled".into());
    }
    emit(app, p);
    let picked = only_files.clone();
    let opts = AddTorrentOptions {
        overwrite: true,
        output_folder: Some(out_dir.to_string_lossy().into_owned()),
        only_files,
        ..Default::default()
    };
    // Getting a magnet's file list from peers can take a while; Cancel stops the wait.
    let add_fut = session.add_torrent(add, Some(opts));
    tokio::pin!(add_fut);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(240);
    let added = loop {
        tokio::select! {
            r = &mut add_fut => break r.map_err(|e| e.to_string())?,
            _ = tokio::time::sleep(Duration::from_millis(300)) => {
                if cancelled(app, job) { return Err("cancelled".into()); }
                if tokio::time::Instant::now() > deadline {
                    return Err("no peers sent the torrent's file list within 4 minutes (too few seeders)".into());
                }
            }
        }
    };
    let handle = added.into_handle().ok_or("torrent could not be started")?;
    let tid = handle.id();
    if let Some(j) = app.state::<TorrentJobs>().0.lock().unwrap().get_mut(job) {
        j.tid = Some(tid);
    }
    if let Some(n) = handle.name() {
        p.name = n;
    }
    let files: Vec<String> = handle
        .with_metadata(|m| m.file_infos.iter().map(|f| f.relative_filename.to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    // the files being downloaded: all, or the ones picked
    let wanted: Vec<&String> = match &picked {
        Some(ix) => ix.iter().filter_map(|&i| files.get(i)).collect(),
        None => files.iter().collect(),
    };
    p.path = if wanted.len() == 1 { out_dir.join(wanted[0]).to_string_lossy().into_owned() } else { out_dir.to_string_lossy().into_owned() };
    p.phase = "downloading".into();
    loop {
        if cancelled(app, job) {
            let _ = session.delete(TorrentIdOrHash::Id(tid), false).await;
            return Err("cancelled (the part already downloaded is kept)".into());
        }
        let st = handle.stats();
        p.got = st.progress_bytes;
        p.total = st.total_bytes;
        let (sp, peers) = st.live.as_ref().map(|l| (l.download_speed.mbps, l.snapshot.peer_stats.live)).unwrap_or((0.0, 0));
        p.speed_mbps = sp;
        p.peers = peers;
        if let Some(e) = &st.error {
            let _ = session.delete(TorrentIdOrHash::Id(tid), false).await;
            return Err(e.clone());
        }
        if st.finished {
            // Done: stop sharing, keep the files.
            let _ = session.delete(TorrentIdOrHash::Id(tid), false).await;
            p.phase = "done".into();
            p.got = p.total;
            emit(app, p);
            return Ok(());
        }
        emit(app, p);
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[tauri::command]
pub fn torrent_cancel(jobs: State<'_, TorrentJobs>, job: String) {
    if let Some(j) = jobs.0.lock().unwrap().get_mut(&job) {
        j.cancel = true;
    }
}

/* ---------------- details: the file list inside a torrent ---------------- */

#[derive(Serialize, Default)]
pub struct TorFile {
    /// the file's number in the torrent (padding files are skipped in the list, not in the numbering)
    index: usize,
    path: String,
    size: u64,
}

#[derive(Serialize, Default)]
pub struct TorrentDetails {
    ok: bool,
    note: String,
    info_hash: String,
    name: String,
    size: u64,
    file_count: usize,
    /// at most MAX_LIST entries, biggest first is NOT applied: torrent order
    files: Vec<TorFile>,
    piece_len: u64,
    pieces: u64,
    private: bool,
    created_by: String,
    created: i64,
    comment: String,
    source: String,
    trackers: Vec<String>,
    web_seeds: Vec<String>,
    /// the torrent saved on disk, so a download can start from it without asking peers again
    file: String,
}

const MAX_LIST: usize = 3000;

fn path_of(f: &B) -> String {
    let p = f.get("path.utf-8").or_else(|| f.get("path"));
    match p {
        Some(B::List(parts)) => parts.iter().filter_map(|x| x.text()).collect::<Vec<_>>().join("/"),
        _ => String::new(),
    }
}

fn read_details(bytes: &[u8]) -> TorrentDetails {
    let m = read_meta(bytes);
    let mut out = TorrentDetails { ok: m.ok, note: m.note, info_hash: m.info_hash, name: m.name, size: m.size, file_count: m.files, trackers: m.trackers, ..Default::default() };
    if !out.ok {
        return out;
    }
    let mut span = None;
    let mut i = 0;
    let Some(root) = bparse(bytes, &mut i, 0, &mut span) else { return out };
    let Some(info) = root.get("info") else { return out };
    if let Some(B::List(files)) = info.get("files") {
        for (index, f) in files.iter().enumerate() {
            if out.files.len() >= MAX_LIST {
                break;
            }
            let p = path_of(f);
            // BEP 47 padding files are not real content
            if p.contains(".____padding_file") || matches!(f.get("attr").and_then(|a| a.text()), Some(a) if a.contains('p')) {
                continue;
            }
            out.files.push(TorFile { index, path: p, size: f.get("length").and_then(|l| l.int()).unwrap_or(0).max(0) as u64 });
        }
    } else {
        out.files.push(TorFile { index: 0, path: out.name.clone(), size: out.size });
    }
    out.piece_len = info.get("piece length").and_then(|v| v.int()).unwrap_or(0).max(0) as u64;
    if let Some(B::Str(p)) = info.get("pieces") {
        out.pieces = (p.len() / 20) as u64;
    }
    out.private = info.get("private").and_then(|v| v.int()) == Some(1);
    out.source = info.get("source").and_then(|v| v.text()).unwrap_or_default();
    out.created_by = root.get("created by").and_then(|v| v.text()).unwrap_or_default();
    out.created = root.get("creation date").and_then(|v| v.int()).unwrap_or(0);
    out.comment = root.get("comment.utf-8").or_else(|| root.get("comment")).and_then(|v| v.text()).unwrap_or_default();
    match root.get("url-list") {
        Some(B::List(l)) => out.web_seeds = l.iter().filter_map(|x| x.text()).collect(),
        Some(b) => out.web_seeds = b.text().into_iter().filter(|s| !s.is_empty()).collect(),
        None => {}
    }
    out
}

/// Everything inside a torrent: a .torrent URL, a saved .torrent file, or a magnet link
/// (its file list is asked from peers / DHT, up to `timeout_secs`).
#[tauri::command]
pub async fn torrent_details(
    app: AppHandle,
    http: State<'_, Http>,
    source: String,
    referer: Option<String>,
    timeout_secs: Option<u64>,
) -> Result<TorrentDetails, String> {
    let bytes: Vec<u8> = if source.starts_with("magnet:") {
        let session = engine(&app).await?;
        let opts = AddTorrentOptions { list_only: true, ..Default::default() };
        let secs = timeout_secs.unwrap_or(45).clamp(5, 240);
        match tokio::time::timeout(Duration::from_secs(secs), session.add_torrent(AddTorrent::from_url(source.clone()), Some(opts))).await {
            Err(_) => return Err(format!("no peers sent the file list within {secs} s (too few seeders)")),
            Ok(Err(e)) => return Err(e.to_string()),
            Ok(Ok(librqbit::AddTorrentResponse::ListOnly(l))) => l.torrent_bytes.to_vec(),
            Ok(Ok(_)) => return Err("could not read the file list".into()),
        }
    } else if std::path::Path::new(&source).is_file() {
        std::fs::read(&source).map_err(|e| e.to_string())?
    } else {
        fetch_torrent(&http.0, &source, &referer).await?
    };
    let mut d = read_details(&bytes);
    if d.ok {
        let dir = std::env::temp_dir().join("InternetFileSearcher-torrents");
        let path = dir.join(format!("{}.torrent", d.info_hash));
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, &bytes).is_ok() {
            d.file = path.to_string_lossy().into_owned();
        }
    }
    Ok(d)
}
