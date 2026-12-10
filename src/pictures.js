'use strict';
/* Picture mode: searches only for pictures, checks each one live (real picture, width x height,
   file size), shows them as a thumbnail grid with a size slider, filters and a large preview.
   Loaded after app.js (uses its helpers: get, throttle, evaluate, fieldIndex, enqueue, …). */

const PIC_PROBE_BUDGET = {1: 150, 2: 300, 3: 600, 4: 1200};
const PIC_API_PAGES = {1: 1, 2: 2, 3: 4, 4: 8};
const PIC_MIN_SIDE = 64;          // smaller = spacer / icon / logo, dropped
const PIC_GRID_MAX = 400;         // cards drawn at once ("Show more" adds more)
const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg', 'tif', 'tiff', 'jfif', 'pjpeg', 'ico', 'heic']);
const PIC_SOURCES = ['ia', 'commons', 'openverse', 'nasa', 'aic', 'met'];
const PIC_ENGINES = ['bing', 'ddg', 'brave', 'mojeek'];

/* ---------------- small helpers ---------------- */
function picExtOf(u){
  try { const e = urlExt(new URL(u)); return e === 'jpeg' || e === 'jfif' || e === 'pjpeg' ? 'jpg' : e === 'tif' ? 'tiff' : e; } catch { return ''; }
}
function picKeyOf(u){
  try {
    const x = new URL(u);
    x.hash = '';
    return (x.hostname.toLowerCase().replace(/^www\./, '') + x.pathname + x.search);
  } catch { return u; }
}
function licClass(t){
  t = String(t || '').toLowerCase();
  if (!t) return 'unknown';
  if (/cc0|public ?domain|\bpdm\b|no known copyright|us government|free to use|unsplash|pexels|pixabay/.test(t)) return 'free';
  if (/\bby\b|attribution|cc-?by|by-sa|by-nc|by-nd|creative commons/.test(t)) return 'credit';
  return 'unknown';
}
const LIC_LABEL = {free: 'Free to use', credit: 'Free with credit', unknown: 'Rights reserved / unknown'};
const PIC_FMT_LABEL = {jpg: 'JPG', png: 'PNG', gif: 'GIF', webp: 'WebP', avif: 'AVIF', svg: 'SVG', bmp: 'BMP', ico: 'ICO', tiff: 'TIFF', heic: 'HEIC'};

// colour names used by the colour filter
const COLOURS = [
  ['red', '#d93636'], ['orange', '#ee8a1f'], ['yellow', '#e8cf2a'], ['green', '#3aa046'], ['teal', '#1fa5a0'],
  ['blue', '#2f6fdc'], ['purple', '#8448c8'], ['pink', '#e461a8'], ['brown', '#8b5a2b'],
  ['black', '#111111'], ['gray', '#8c8c8c'], ['white', '#f4f4f4'],
];
function colourName(r, g, b){
  const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255;
  const l = (mx + mn) / 2, d = mx - mn;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (l < 0.14) return 'black';
  if (l > 0.9 && s < 0.35) return 'white';
  if (s < 0.16) return l > 0.75 ? 'white' : l < 0.22 ? 'black' : 'gray';
  let h;
  const R = r / 255, G = g / 255, B = b / 255;
  if (mx === R) h = 60 * (((G - B) / d) % 6);
  else if (mx === G) h = 60 * ((B - R) / d + 2);
  else h = 60 * ((R - G) / d + 4);
  if (h < 0) h += 360;
  if (h < 15 || h >= 345) return l < 0.3 && s < 0.6 ? 'brown' : 'red';
  if (h < 40) return (l < 0.42 || s < 0.45) ? 'brown' : 'orange';
  if (h < 68) return l < 0.35 ? 'brown' : 'yellow';
  if (h < 165) return 'green';
  if (h < 195) return 'teal';
  if (h < 255) return 'blue';
  if (h < 290) return 'purple';
  return 'pink';
}
function hexColour(hex){
  const m = String(hex || '').match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  return m ? colourName(parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)) : null;
}

/* ---------------- run setup ---------------- */
function picInit(r){
  r.pics = new Map();
  r.picSeq = 0;
  r.picProbing = 0;
  r.picProbeBudget = PIC_PROBE_BUDGET[r.level] || 300;
  r.picOrder = [];
}

function startPictureSearch(r){
  picInit(r);
  for (const p of r.packs){
    for (const s of r.sources){
      if (PIC_ENGINES.includes(s) && ENGINES[s]){
        enqueue(r, 'engine', s, () => imageEngineSearch(r, s, p, 1));
        // the engine's normal web results: pages read for their pictures
        enqueue(r, 'engine', s, () => engineSearch(r, s, p, 1));
      } else if (PIC_APIS[s]) enqueue(r, 'api', s, () => PIC_APIS[s](r, p, 1));
    }
    for (const site of r.sites) enqueue(r, 'site', site.id, () => picSiteSearch(r, site, p, 1));
  }
}

/* ---------------- one picture found ---------------- */
// o: {url, thumb, page, pageTitle, title, alt, tags, desc, w, h, bytes, fmt, license, creator, alts, colours, near, bySearch}
function addPic(r, src, o){
  if (r.stopped || !o || !o.url) return;
  let u; try { u = new URL(o.url); } catch { return; }
  if (!/^https?:$/.test(u.protocol)) return;
  const key = picKeyOf(u.href);
  const st = r.src[src];
  r.stats.scanned++;
  if (o.w && o.h && (o.w < PIC_MIN_SIDE || o.h < PIC_MIN_SIDE)) return;
  const old = r.pics.get(key);
  if (old){
    const same = (old.src === src && old.page === (o.page || '')) || old.also.some(a => a.src === src && a.page === (o.page || ''));
    if (!same) old.also.push({src, label: SOURCES[src]?.label || src, page: o.page || '', url: u.href});
    if (!old.thumb && o.thumb) old.thumb = o.thumb;
    if (!old.w && o.w){ old.w = o.w; old.h = o.h; }
    if (!old.bytes && o.bytes) old.bytes = o.bytes;
    if (!old.license && o.license){ old.license = o.license; old.lic = licClass(o.license); }
    if (!old.creator && o.creator) old.creator = o.creator;
    scheduleRender();
    return;
  }
  const fileName = lastSegment(u.pathname);
  const title = String(o.title || '').replace(/\s+/g, ' ').trim();
  const kc = r.opts.matchCase, mode = r.mode;
  const F = {name: fieldIndex(splitExt(fileName).base, mode, kc)};
  const words = [title, o.alt, o.tags, o.desc].filter(Boolean).join(' ').slice(0, 2000);
  if (words) F.ftitle = fieldIndex(words, mode, kc);
  if (o.pageTitle) F.title = fieldIndex(o.pageTitle, mode, kc);
  F.path = fieldIndex(decodeURIComponent(u.pathname).replace(/[\/_.-]+/g, ' '), mode, kc);
  if (o.near) F.near = fieldIndex(o.near, mode, kc);
  let ev = null;
  for (const m of r.matchers[mode]){
    const e = evaluate(m, F, mode);
    if (e && (!ev || cmpEval(e, ev) < 0)) ev = e;
  }
  if (!ev){
    // the site's own search picked it, but the words are not in its text
    if (!(o.bySearch && mode === 'loose')) return;
    ev = {tierBase: 5, why: 'found by the ' + (SOURCES[src]?.label || src) + ' search (words not in its title)', allName: false, n: 1, found: 0};
  }
  const p = {
    key, url: u.href, alts: (o.alts || []).filter(a => a && a !== u.href), thumb: o.thumb || '',
    page: o.page || '', pageTitle: o.pageTitle || '', title: title || o.alt || splitExt(fileName).base || u.hostname,
    alt: o.alt || '', desc: o.desc || '', creator: o.creator || '',
    fileName, w: o.w || 0, h: o.h || 0, bytes: o.bytes || 0,
    fmt: (o.fmt || picExtOf(u.href) || '').toLowerCase().replace('jpeg', 'jpg'),
    animated: !!o.animated, license: o.license || '', lic: licClass(o.license),
    colours: o.colours || null, src, srcLabel: SOURCES[src]?.label || src,
    also: [], ev, probe: null, probing: false, gone: false, seq: ++r.picSeq,
  };
  r.pics.set(key, p);
  if (st) st.files++;
  scheduleRender();
  pumpPicProbes(r);
}

/* ---------------- live check of each picture ---------------- */
function picTier(p){
  if (p.ev.tierBase === 5) return 5;
  if (p.probe && p.probe.ok && p.ev.allName) return 1;
  return Math.max(2, p.ev.tierBase);
}
function pumpPicProbes(r){
  while (!r.stopped && r.picProbing < LANES.probe && r.stats.probed < r.picProbeBudget){
    const order = r.picOrder.length ? r.picOrder : [...r.pics.values()];
    let p = order.find(x => !x.probe && !x.probing && !x.gone);
    if (!p) p = [...r.pics.values()].find(x => !x.probe && !x.probing && !x.gone);
    if (!p) return;
    p.probing = true;
    r.picProbing++;
    enqueue(r, 'probe', p.src, async () => {
      try { await probePic(r, p); }
      finally { p.probing = false; r.picProbing--; pumpPicProbes(r); }
    });
  }
}
async function probePic(r, p){
  const tries = [p.url, ...p.alts].slice(0, 4);
  let last = null;
  for (const url of tries){
    if (r.stopped) return;
    await throttle('h:' + hostOf(url), 250, () => r.stopped);
    r.stats.probed++;
    let res;
    try { res = await invoke('probe_image', {url, referer: p.page || null}); }
    catch (e) { res = {ok: false, dead: false, note: String(e)}; }
    last = res;
    if (res.ok){
      if (url !== p.url){ p.alts = [p.url, ...p.alts.filter(a => a !== url)]; p.url = url; p.fileName = lastSegment(new URL(url).pathname); }
      p.fmt = res.fmt || p.fmt;
      if (res.w && res.h){ p.w = res.w; p.h = res.h; }
      if (res.bytes) p.bytes = res.bytes;
      p.animated = !!res.animated;
      p.probe = {ok: true, note: ''};
      if (p.w && p.h && (p.w < PIC_MIN_SIDE || p.h < PIC_MIN_SIDE)) p.gone = true;
      scheduleRender();
      return;
    }
  }
  p.probe = {ok: false, dead: !!(last && last.dead), note: (last && last.note) || 'could not check'};
  if (p.probe.dead) p.gone = true;
  scheduleRender();
}

/* ---------------- image search of the web search engines ---------------- */
async function imageEngineSearch(r, key, pack, page){
  if (r.stopped || r.engBlocked[key]) return;
  const st = r.src[key];
  const q = r.mode === 'strict' ? '"' + pack + '"' : pack;
  const maxPages = Math.max(1, r.cfg.enginePages);
  r.stats.requests++; st.req++;
  let items = [], more = false;
  const blocked = msg => { r.engBlocked[key] = true; st.state = 'limit'; st.last = msg; };
  if (key === 'bing'){
    const res = await get('https://www.bing.com/images/async?q=' + enc(q) + '&first=' + (1 + (page - 1) * 35) + '&count=35&mmasync=1&adlt=moderate&setlang=en',
      {bucket: 'eng-bing', gap: ENGINES.bing.gap, maxBytes: 4000000, run: r});
    if (r.stopped) return;
    const doc = new DOMParser().parseFromString(res.body || '', 'text/html');
    for (const a of doc.querySelectorAll('a.iusc[m]')){
      let m; try { m = JSON.parse(a.getAttribute('m')); } catch { continue; }
      if (!m.murl) continue;
      const box = a.closest('.imgpt, li') || a.parentElement;
      const info = (box?.querySelector('.img_info .nowrap, .img_info span')?.textContent || '');
      const dm = info.match(/(\d+)\s*[x×]\s*(\d+)/);
      items.push({url: m.murl, thumb: m.turl || '', page: m.purl || '', title: stripHtml(m.t || ''), desc: stripHtml(m.desc || ''),
        w: dm ? +dm[1] : 0, h: dm ? +dm[2] : 0, fmt: (info.match(/·\s*(\w+)/) || [])[1] || '', bySearch: true});
    }
    if (isBlockPage(res, items.length)) return blocked('Bing asked for a CAPTCHA / blocked automated searches – skipped for this search.');
    if (res.status >= 400) throw httpErr(res.status);
    more = items.length >= 20;
  } else if (key === 'ddg'){
    r.ddgVqd = r.ddgVqd || {};
    let vqd = r.ddgVqd[q];
    if (!vqd){
      // DuckDuckGo's image search needs a token from its normal page first
      const home = await get('https://duckduckgo.com/?q=' + enc(q) + '&iax=images&ia=images', {bucket: 'eng-ddg', gap: ENGINES.ddg.gap, maxBytes: 2000000, run: r});
      if (r.stopped) return;
      const b = home.body || '';
      const vm = b.match(/vqd=["']?([\d-]+)["'&]/) || b.match(/vqd\s*[:=]\s*["']([\d-]+)["']/);
      if (!vm) return blocked('DuckDuckGo did not hand out an image-search token (it may be limiting automated searches).');
      vqd = r.ddgVqd[q] = vm[1];
    }
    const next = page === 1 ? 'i.js?l=us-en&o=json&q=' + enc(q) + '&f=,,,,,&p=1' : r.ddgNext?.[q];
    if (!next) return;
    const res = await get('https://duckduckgo.com/' + next + '&vqd=' + enc(vqd), {bucket: 'eng-ddg', gap: ENGINES.ddg.gap, maxBytes: 4000000, json: true, run: r, referer: 'https://duckduckgo.com/'});
    if (r.stopped) return;
    if (res.status === 403 || res.status === 429) return blocked('DuckDuckGo refused the image search (HTTP ' + res.status + ') – skipped for this search.');
    if (res.status >= 400) throw httpErr(res.status);
    let j; try { j = JSON.parse(res.body); } catch { throw new Error('bad answer from DuckDuckGo images'); }
    for (const x of j.results || [])
      items.push({url: x.image, thumb: x.thumbnail || '', page: x.url || '', title: x.title || '', w: +x.width || 0, h: +x.height || 0, bySearch: true});
    r.ddgNext = r.ddgNext || {};
    r.ddgNext[q] = j.next || '';
    more = !!j.next;
  } else if (key === 'brave'){
    const apiKey = braveKey();
    if (apiKey){
      const res = await get('https://api.search.brave.com/res/v1/images/search?q=' + enc(q) + '&count=100&safesearch=strict',
        {bucket: 'eng-braveapi', gap: 1100, json: true, run: r, maxBytes: 6000000, headers: {'X-Subscription-Token': apiKey}});
      if (r.stopped) return;
      if ([401, 403, 422, 429].includes(res.status)) return blocked('Brave API refused the image search (HTTP ' + res.status + ').');
      if (res.status >= 400) throw httpErr(res.status);
      let j; try { j = JSON.parse(res.body); } catch { throw new Error('bad answer from Brave API'); }
      for (const x of j.results || [])
        items.push({url: x.properties?.url, thumb: x.thumbnail?.src || '', page: x.url || '', title: x.title || '',
          w: +x.properties?.width || 0, h: +x.properties?.height || 0, bySearch: true});
    } else {
      const res = await get('https://search.brave.com/images?q=' + enc(q) + '&safesearch=strict', {bucket: 'eng-brave', gap: ENGINES.brave.gap, maxBytes: 5000000, run: r});
      if (r.stopped) return;
      const b = res.body || '';
      // results are written into the page code as data: properties:{url:"…"} with the title + page before it
      const un = s => s.replace(/\\u002F/g, '/').replace(/\\\//g, '/').replace(/\\"/g, '"');
      let i = 0, guard = 0;
      while ((i = b.indexOf('properties:{url:"', i)) >= 0 && guard++ < 300){
        const end = b.indexOf('"', i + 17);
        const img = un(b.slice(i + 17, end));
        const back = b.slice(Math.max(0, i - 1500), i);
        const t = [...back.matchAll(/title:"((?:[^"\\]|\\.)*)"/g)].pop();
        const pg = [...back.matchAll(/\burl:"(https?:(?:[^"\\]|\\.)*)"/g)].pop();
        const th = [...back.matchAll(/thumbnail:\{src:"((?:[^"\\]|\\.)*)"/g)].pop();
        items.push({url: img, thumb: th ? un(th[1]) : '', page: pg ? un(pg[1]) : '', title: t ? un(t[1]) : '', bySearch: true});
        i = end;
      }
      if (isBlockPage(res, items.length)) return blocked('Brave asked for a CAPTCHA / blocked automated searches – skipped for this search. A free Brave API key makes it reliable.');
      if (res.status >= 400) throw httpErr(res.status);
    }
  } else if (key === 'mojeek'){
    const res = await get('https://www.mojeek.com/search?q=' + enc(q) + '&fmt=images' + (page > 1 ? '&s=' + ((page - 1) * 30 + 1) : ''),
      {bucket: 'eng-mojeek', gap: ENGINES.mojeek.gap, maxBytes: 3000000, run: r});
    if (r.stopped) return;
    items = imagesFromHtml(res.body || '', res.final_url || 'https://www.mojeek.com/', '').filter(x => !/mojeek\./.test(hostOf(x.url)));
    for (const x of items) x.bySearch = true;
    if (isBlockPage(res, items.length)) return blocked('Mojeek blocked automated searches – skipped for this search.');
    if (res.status >= 400) throw httpErr(res.status);
    more = items.length >= 20;
  }
  st.links += items.length;
  for (const x of items) addPic(r, key, x);
  if (more && page < maxPages) enqueue(r, 'engine', key, () => imageEngineSearch(r, key, pack, page + 1));
}

/* ---------------- pictures on a web page ---------------- */
function biggestFromSrcset(ss, base){
  let best = null, bw = -1;
  for (const part of String(ss || '').split(/,\s+(?=\S)/)){
    const [u, d] = part.trim().split(/\s+/);
    if (!u) continue;
    const w = d ? (parseFloat(d) * (/x$/.test(d) ? 1000 : 1)) : 1;
    if (w > bw){ bw = w; best = u; }
  }
  try { return best ? new URL(best, base).href : ''; } catch { return ''; }
}
function imagesFromHtml(body, base, pageTitle){
  const doc = new DOMParser().parseFromString(body, 'text/html');
  const out = [], seen = new Set();
  const abs = s => { try { return s ? new URL(s.trim(), base).href : ''; } catch { return ''; } };
  const push = o => {
    if (!o.url || /^data:/i.test(o.url) || seen.has(o.url)) return;
    seen.add(o.url);
    out.push(o);
  };
  for (const m of doc.querySelectorAll('meta[property="og:image"], meta[property="og:image:url"], meta[name="twitter:image"]')){
    push({url: abs(m.getAttribute('content')), page: base, pageTitle, title: doc.querySelector('meta[property="og:title"]')?.getAttribute('content') || pageTitle,
      w: +doc.querySelector('meta[property="og:image:width"]')?.getAttribute('content') || 0,
      h: +doc.querySelector('meta[property="og:image:height"]')?.getAttribute('content') || 0});
  }
  for (const img of doc.querySelectorAll('img')){
    const src = img.getAttribute('src') || '';
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('data-lazy-src') || img.getAttribute('data-full') || img.getAttribute('data-large') || '';
    const ss = img.getAttribute('srcset') || img.getAttribute('data-srcset') || img.closest('picture')?.querySelector('source[srcset]')?.getAttribute('srcset') || '';
    let url = biggestFromSrcset(ss, base) || abs(lazy) || abs(/^data:/i.test(src) ? '' : src);
    let thumb = abs(/^data:/i.test(src) ? '' : src);
    // a link around the picture that points to a bigger picture file
    const a = img.closest('a[href]');
    const ah = a ? abs(a.getAttribute('href')) : '';
    if (ah && IMG_EXT.has(picExtOf(ah))){ thumb = thumb || url; url = ah; }
    if (!url) continue;
    const wa = +img.getAttribute('width') || 0, ha = +img.getAttribute('height') || 0;
    if (wa && ha && wa < PIC_MIN_SIDE && ha < PIC_MIN_SIDE && url === thumb) continue;
    const cap = img.closest('figure')?.querySelector('figcaption')?.textContent || '';
    push({url, thumb: thumb !== url ? thumb : '', page: base, pageTitle, title: img.getAttribute('title') || cap.trim() || '',
      alt: img.getAttribute('alt') || '', near: (img.parentElement?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)});
  }
  for (const a of doc.querySelectorAll('a[href]')){
    const h = abs(a.getAttribute('href'));
    if (!h || !IMG_EXT.has(picExtOf(h)) || a.querySelector('img')) continue;
    push({url: h, page: base, pageTitle, title: (a.textContent || a.getAttribute('title') || '').replace(/\s+/g, ' ').trim()});
  }
  return out.slice(0, 400);
}
async function picVisit(r, url, linkText){
  if (r.stopped) return;
  let u; try { u = new URL(url); } catch { return; }
  if (!/^https?:$/.test(u.protocol)) return;
  u.hash = '';
  if (r.visited.has(u.href)) return;
  r.visited.add(u.href);
  if (IMG_EXT.has(picExtOf(u.href))){ addPic(r, 'web', {url: u.href, title: linkText}); return; }
  if (!PAGE_EXT.has(urlExt(u))) return;
  const host = u.hostname;
  if (r.pagesUsed >= r.cfg.pageBudget || (r.hostPages[host] || 0) >= r.cfg.hostCap) return;
  if (!(await robotsOk(u)) || r.stopped) return;
  r.hostPages[host] = (r.hostPages[host] || 0) + 1;
  r.pagesUsed++;
  const st = r.src.web;
  r.stats.requests++; st.req++;
  let res;
  try { res = await get(u.href, {maxBytes: 1500000, gap: 1200, run: r}); }
  catch (e) { if (!r.stopped){ st.err++; st.last = e.message || String(e); } return; }
  if (r.stopped) return;
  if (res.status >= 400){ st.err++; st.last = 'HTTP ' + res.status + ' ' + host; return; }
  st.pages++; r.stats.pages++;
  if (!res.is_text || !/html|xml/.test(res.content_type || 'html')) return;
  const base = res.final_url || u.href;
  const title = ((res.body.match(/<title[^>]*>([^<]*)/i) || [])[1] || '').replace(/\s+/g, ' ').trim() || host;
  const imgs = imagesFromHtml(res.body, base, title);
  st.links += imgs.length;
  for (const x of imgs) addPic(r, 'web', x);
}

/* ---------------- free picture collections (no account) ---------------- */
async function pj(r, url, bucket, gap, src, extra = {}){
  if (r.stopped) throw new Error('stopped');
  r.stats && (r.stats.requests = (r.stats.requests || 0) + 1);
  if (r.src && r.src[src]) r.src[src].req++;
  const res = await get(url, {bucket, gap, maxBytes: 20000000, json: true, run: r.id ? r : null, ...extra});
  if (r.stopped) throw new Error('stopped');
  if (res.status === 401 || res.status === 403) throw new Error('the site refused the request (HTTP ' + res.status + ') – check the key in Logins');
  if (res.status === 429) throw new Error('the site\'s request limit was reached (HTTP 429) – try again later');
  if (res.status >= 400) throw httpErr(res.status);
  try { return JSON.parse(res.body); } catch { throw new Error('bad JSON answer'); }
}
const picPages = r => PIC_API_PAGES[r.level] || 2;

const PIC_APIS = {
  async openverse(r, pack, page){
    const q = r.mode === 'strict' ? '"' + pack + '"' : pack;
    const d = await pj(r, 'https://api.openverse.org/v1/images/?q=' + enc(q) + '&page_size=20&page=' + page, 'openverse', 1500, 'openverse');
    for (const x of d.results || []){
      const lic = x.license ? (x.license === 'cc0' || x.license === 'pdm' ? x.license.toUpperCase() : 'CC ' + x.license.toUpperCase() + ' ' + (x.license_version || '')) : '';
      addPic(r, 'openverse', {url: x.url, thumb: x.thumbnail || '', page: x.foreign_landing_url || '', title: x.title || '',
        tags: (x.tags || []).map(t => t.name).join(' '), w: +x.width || 0, h: +x.height || 0, bytes: +x.filesize || 0,
        fmt: x.filetype || '', license: lic.trim(), creator: x.creator || '', bySearch: true});
    }
    if ((d.results || []).length === 20 && page < Math.min(picPages(r), d.page_count || 1))
      enqueue(r, 'api', 'openverse', () => PIC_APIS.openverse(r, pack, page + 1));
  },
  async commons(r, pack, page, cont){
    const q = (r.mode === 'strict' ? 'intitle:"' + pack + '"' : pack) + ' filetype:bitmap|drawing';
    let url = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&generator=search&gsrnamespace=6&gsrlimit=50&gsrsearch=' + enc(q) +
      '&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=400&iiextmetadatafilter=LicenseShortName|ImageDescription|Artist|ObjectName';
    if (cont) for (const k in cont) url += '&' + enc(k) + '=' + enc(cont[k]);
    const d = await pj(r, url, 'commons', 300, 'commons');
    for (const pg of Object.values(d?.query?.pages || {})){
      const ii = pg.imageinfo?.[0];
      if (!ii || !/^image\//.test(ii.mime || '')) continue;
      const md = ii.extmetadata || {};
      addPic(r, 'commons', {url: ii.url, thumb: ii.thumburl || '', page: ii.descriptionurl || '', title: stripHtml(md.ObjectName?.value || '') || (pg.title || '').replace(/^File:/, '').replace(/\.[a-z0-9]+$/i, ''),
        desc: stripHtml(md.ImageDescription?.value || '').slice(0, 500), w: ii.width, h: ii.height, bytes: ii.size,
        license: md.LicenseShortName?.value || '', creator: stripHtml(md.Artist?.value || ''), bySearch: true});
    }
    if (d.continue && page < picPages(r)) enqueue(r, 'api', 'commons', () => PIC_APIS.commons(r, pack, page + 1, d.continue));
  },
  async ia(r, pack, page){
    const url = 'https://archive.org/advancedsearch.php?q=' + enc('(' + apiQuery(r, pack) + ') AND mediatype:image') +
      '&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=licenseurl&rows=50&page=' + page + '&sort[]=' + enc('downloads desc') + '&output=json';
    const d = await pj(r, url, 'ia', 150, 'ia');
    const docs = d?.response?.docs || [];
    for (const doc of docs){
      if (r.seenItem.has('iap:' + doc.identifier)) continue;
      r.seenItem.add('iap:' + doc.identifier);
      enqueue(r, 'api', 'ia', async () => {
        const id = doc.identifier;
        const m = await pj(r, 'https://archive.org/metadata/' + enc(id), 'ia', 150, 'ia');
        const files = (m?.files || []).filter(f => /^(JPEG|PNG|GIF|Animated GIF|WebP)$/i.test(f.format || '') && f.source !== 'derivative' || /\.(jpe?g|png|gif|webp)$/i.test(f.name || '') && f.source === 'original');
        files.sort((a, b) => (+b.size || 0) - (+a.size || 0));
        const title = Array.isArray(doc.title) ? doc.title[0] : doc.title;
        for (const f of files.slice(0, 6)){
          addPic(r, 'ia', {url: 'https://archive.org/download/' + enc(id) + '/' + f.name.split('/').map(enc).join('/'),
            thumb: files.length === 1 ? 'https://archive.org/services/img/' + enc(id) : '',
            page: 'https://archive.org/details/' + enc(id), title: (title || id) + (files.length > 1 ? ' – ' + f.name : ''),
            w: +f.width || 0, h: +f.height || 0, bytes: +f.size || 0,
            license: doc.licenseurl ? (/publicdomain|zero/.test(doc.licenseurl) ? 'Public domain' : /by/.test(doc.licenseurl) ? 'CC BY' : '') : '',
            creator: Array.isArray(doc.creator) ? doc.creator[0] : doc.creator || '', bySearch: true});
        }
      }, true);
    }
    if (docs.length === 50 && page < picPages(r)) enqueue(r, 'api', 'ia', () => PIC_APIS.ia(r, pack, page + 1));
  },
  async nasa(r, pack, page){
    const d = await pj(r, 'https://images-api.nasa.gov/search?media_type=image&page_size=50&page=' + page + '&q=' + enc(pack), 'nasa', 400, 'nasa');
    const items = d?.collection?.items || [];
    for (const it of items){
      const m = it.data?.[0], th = it.links?.find(l => l.rel === 'preview') || it.links?.[0];
      if (!m || !th?.href) continue;
      const big = th.href.replace(/~thumb\.(\w+)$/, '~orig.$1');
      addPic(r, 'nasa', {url: big, alts: [th.href.replace(/~thumb\./, '~large.'), th.href.replace(/~thumb\./, '~medium.')], thumb: th.href,
        page: 'https://images.nasa.gov/details/' + enc(m.nasa_id), title: m.title || '', desc: stripHtml(m.description || '').slice(0, 500),
        tags: (m.keywords || []).join(' '), license: 'NASA (generally free to use)', creator: m.photographer || m.center || 'NASA', bySearch: true});
    }
    if (items.length === 50 && page < picPages(r)) enqueue(r, 'api', 'nasa', () => PIC_APIS.nasa(r, pack, page + 1));
  },
  async aic(r, pack, page){
    const d = await pj(r, 'https://api.artic.edu/api/v1/artworks/search?q=' + enc(pack) + '&limit=50&page=' + page +
      '&fields=id,title,image_id,artist_display,date_display,thumbnail,is_public_domain,term_titles', 'aic', 600, 'aic');
    const iiif = d?.config?.iiif_url || 'https://www.artic.edu/iiif/2';
    for (const x of d.data || []){
      if (!x.image_id) continue;
      const base = iiif + '/' + x.image_id + '/full/';
      addPic(r, 'aic', {url: base + '1686,/0/default.jpg', alts: [base + '843,/0/default.jpg'], thumb: base + '400,/0/default.jpg',
        page: 'https://www.artic.edu/artworks/' + x.id, title: x.title || '', desc: [x.artist_display, x.date_display].filter(Boolean).join(' · '),
        tags: (x.term_titles || []).join(' '), fmt: 'jpg', license: x.is_public_domain ? 'Public domain' : '', creator: (x.artist_display || '').split('\n')[0], bySearch: true});
    }
    if ((d.data || []).length === 50 && page < picPages(r)) enqueue(r, 'api', 'aic', () => PIC_APIS.aic(r, pack, page + 1));
  },
  async met(r, pack){
    const d = await pj(r, 'https://collectionapi.metmuseum.org/public/collection/v1/search?hasImages=true&q=' + enc(pack), 'met', 150, 'met');
    const ids = (d.objectIDs || []).slice(0, 25 * picPages(r));
    for (const id of ids){
      enqueue(r, 'api', 'met', async () => {
        const o = await pj(r, 'https://collectionapi.metmuseum.org/public/collection/v1/objects/' + id, 'met', 150, 'met');
        if (!o.primaryImage) return;
        addPic(r, 'met', {url: o.primaryImage, thumb: o.primaryImageSmall || '', page: o.objectURL || '', title: o.title || '',
          desc: [o.artistDisplayName, o.objectDate, o.medium].filter(Boolean).join(' · '), tags: (o.tags || []).map(t => t.term).join(' ') + ' ' + (o.objectName || ''),
          license: o.isPublicDomain ? 'Public domain' : '', creator: o.artistDisplayName || '', bySearch: true});
      });
    }
  },
};

/* ---------------- picture sites with a login or key ---------------- */
async function picSiteSearch(r, s, pack, page){
  if (r.stopped) return;
  const st = r.src[s.id];
  if (s.kind === 'window'){
    r.stats.requests++; st.req++;
    await throttle('site-' + s.id, 2500, () => r.stopped);
    const txt = await invoke('site_fetch', {site: s.id, url: s.search(pack), script: s.script(pack), title: s.label + ' – Internet File Searcher', timeoutSecs: 60});
    if (r.stopped) return;
    let j;
    try { j = JSON.parse(txt); } catch { throw new Error('could not read the site window'); }
    if (j.state === 'login'){
      st.state = 'limit';
      st.last = 'not logged in – open Logins and press "Log in" for ' + s.label + ' (the window stays logged in afterwards).';
      return;
    }
    if (j.state === 'error') throw new Error(j.note || 'could not read the results');
    for (const x of j.rows || []) addPic(r, s.id, {...x, bySearch: true});
    return;
  }
  const res = await s.pics(r, pack, page);
  for (const x of res.items || []) addPic(r, s.id, {...x, bySearch: true});
  if (res.more && page < picPages(r)) enqueue(r, 'site', s.id, () => picSiteSearch(r, s, pack, page + 1));
}

/* ---------------- thumbnails (fetched by the app, so sites that block other pages still answer) ---------------- */
const thumbs = new Map();      // url -> {state, src, colours}
const thumbQ = [];
let thumbActive = 0;
const THUMB_KEEP = 900;
function b64Blob(b64, mime){
  const bin = atob(b64), n = bin.length, a = new Uint8Array(n);
  for (let i = 0; i < n; i++) a[i] = bin.charCodeAt(i);
  return new Blob([a], {type: mime});
}
async function coloursOf(blob){
  try {
    const bm = await createImageBitmap(blob);
    const c = new OffscreenCanvas(24, 24), g = c.getContext('2d');
    g.drawImage(bm, 0, 0, 24, 24);
    bm.close && bm.close();
    const d = g.getImageData(0, 0, 24, 24).data, cnt = {};
    let n = 0;
    for (let i = 0; i < d.length; i += 4){
      if (d[i + 3] < 128) continue;
      const k = colourName(d[i], d[i + 1], d[i + 2]);
      cnt[k] = (cnt[k] || 0) + 1; n++;
    }
    const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]);
    return top.filter((x, i) => i === 0 || x[1] >= n * 0.22).slice(0, 2).map(x => x[0]);
  } catch { return null; }
}
function wantThumb(p, runId){
  const k = p.thumb || p.url;
  const t = thumbs.get(k);
  if (t){ if (t.state === 'ok'){ thumbs.delete(k); thumbs.set(k, t); } return t; }
  const entry = {state: 'queued', src: '', colours: null};
  thumbs.set(k, entry);
  thumbQ.push({p, k, runId});
  pumpThumbs();
  return entry;
}
function pumpThumbs(){
  while (thumbActive < 6 && thumbQ.length){
    const job = thumbQ.shift();
    if (run && job.runId !== run.id && job.runId !== 'view'){ thumbs.delete(job.k); continue; }
    thumbActive++;
    loadThumb(job).finally(() => { thumbActive--; pumpThumbs(); });
  }
}
async function loadThumb({p, k}){
  const entry = thumbs.get(k);
  if (!entry) return;
  entry.state = 'loading';
  const tries = p.thumb ? [[p.thumb, 2500000], [p.url, 6000000]] : [[p.url, 6000000]];
  for (const [url, max] of tries){
    let d;
    try { d = await invoke('fetch_image', {url, referer: p.page || null, maxBytes: max}); } catch { d = null; }
    if (d && d.ok){
      const blob = b64Blob(d.data, d.mime);
      entry.src = URL.createObjectURL(blob);
      entry.state = 'ok';
      if (!p.colours) entry.colours = await coloursOf(blob);
      if (entry.colours && !p.colours) p.colours = entry.colours;
      // show it right away without redrawing the grid
      for (const el of document.querySelectorAll('.pcard[data-key="' + CSS.escape(p.key) + '"] .pimg')) el.innerHTML = '<img src="' + entry.src + '" alt="">';
      if (picFilter.colour) scheduleRender();
      trimThumbs();
      return;
    }
  }
  entry.state = 'fail';
  for (const el of document.querySelectorAll('.pcard[data-key="' + CSS.escape(p.key) + '"] .pimg')) el.innerHTML = '<span class="ph">' + html(PIC_FMT_LABEL[p.fmt] || 'no preview') + '</span>';
}
function trimThumbs(){
  if (thumbs.size <= THUMB_KEEP) return;
  for (const [k, t] of thumbs){
    if (thumbs.size <= THUMB_KEEP) break;
    if (t.state !== 'ok') continue;
    URL.revokeObjectURL(t.src);
    thumbs.delete(k);
  }
}

/* ---------------- filters ---------------- */
const picFilter = {
  size: '', minW: 0, minH: 0, orient: '', aspect: '', fmts: [], animated: false,
  minMB: 0, maxMB: 0, lic: '', colour: '', source: '', hideDup: true, checkedOnly: false,
};
let picThumbSize = 180;
let picShown = PIC_GRID_MAX;
const picSel = new Set();
const ASPECTS = {'16:9': 16 / 9, '16:10': 1.6, '4:3': 4 / 3, '3:2': 1.5, '1:1': 1, '2:3': 2 / 3, '3:4': 0.75, '9:16': 9 / 16, '21:9': 21 / 9};

function picPasses(p){
  const f = picFilter, w = p.w, h = p.h;
  if (p.gone) return false;
  if (f.checkedOnly && !(p.probe && p.probe.ok)) return false;
  if (run && run.mode === 'strict' && !(p.probe && p.probe.ok)) return false;
  if (f.size || f.minW || f.minH || f.orient || f.aspect){
    if (!w || !h) return false;
    const big = Math.max(w, h);
    if (f.size === 'icon' && big > 128) return false;
    if (f.size === 'small' && (big <= 128 || big >= 500)) return false;
    if (f.size === 'medium' && (big < 500 || big >= 1200)) return false;
    if (f.size === 'large' && big < 1200) return false;
    if (f.size === 'wall' && (w < 1920 || h < 1080) && (h < 1920 || w < 1080)) return false;
    if (f.minW && w < f.minW) return false;
    if (f.minH && h < f.minH) return false;
    const ar = w / h;
    if (f.orient === 'land' && ar <= 1.05) return false;
    if (f.orient === 'port' && ar >= 0.95) return false;
    if (f.orient === 'square' && (ar < 0.95 || ar > 1.05)) return false;
    if (f.orient === 'pano' && ar < 2 && ar > 0.5) return false;
    if (f.aspect && Math.abs(ar / ASPECTS[f.aspect] - 1) > 0.025) return false;
  }
  if (f.fmts.length){
    const fm = p.fmt || 'other';
    if (!f.fmts.includes(PIC_FMT_LABEL[fm] ? fm : 'other')) return false;
  }
  if (f.animated && !p.animated) return false;
  if (f.minMB || f.maxMB){
    if (!p.bytes) return false;
    if (f.minMB && p.bytes < f.minMB * 1048576) return false;
    if (f.maxMB && p.bytes > f.maxMB * 1048576) return false;
  }
  if (f.lic && p.lic !== f.lic) return false;
  if (f.colour){
    const c = p.colours || thumbs.get(p.thumb || p.url)?.colours;
    if (!c || !c.includes(f.colour)) return false;
  }
  if (f.source && p.src !== f.source && !p.also.some(a => a.src === f.source)) return false;
  return true;
}
function picView(r){
  const all = [...r.pics.values()];
  all.sort((a, b) => picTier(a) - picTier(b) || ((b.probe?.ok ? 1 : 0) - (a.probe?.ok ? 1 : 0)) || (b.w * b.h) - (a.w * a.h) || a.seq - b.seq);
  r.picOrder = all;
  const out = [], dups = new Map();
  for (const p of all){
    if (!picPasses(p)) continue;
    if (picFilter.hideDup && p.w && p.h && p.bytes){
      const dk = p.w + 'x' + p.h + ':' + p.bytes;
      const first = dups.get(dk);
      if (first){ if (!first.dupOf.includes(p)) first.dupOf.push(p); continue; }
      p.dupOf = [];
      dups.set(dk, p);
    } else p.dupOf = [];
    out.push(p);
  }
  return out;
}

/* ---------------- the grid ---------------- */
let picRenderAt = 0, picRenderTimer = null, picObserver = null;
function picFileName(p){
  const ext = p.fmt || picExtOf(p.url) || 'jpg';
  let base = (p.title || splitExt(p.fileName).base || 'picture').replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'picture';
  return base + '.' + (ext === 'jpeg' ? 'jpg' : ext);
}
function picTip(p){
  const parts = [p.title];
  if (p.w && p.h) parts.push(p.w + ' × ' + p.h);
  parts.push([PIC_FMT_LABEL[p.fmt] || p.fmt.toUpperCase(), p.bytes ? fmtSize(p.bytes) : '', p.animated ? 'animated' : ''].filter(Boolean).join(' · '));
  parts.push('Found on ' + p.srcLabel + (p.also.length ? ' + ' + p.also.length + ' more' : '') + ' · ' + hostOf(p.page || p.url));
  parts.push(p.probe ? (p.probe.ok ? '✓ checked: real picture' : '? not checked: ' + p.probe.note) : 'not checked yet');
  return parts.filter(Boolean).join('\n');
}
function renderPics(){
  const now = Date.now();
  if (now - picRenderAt < 400){
    if (!picRenderTimer) picRenderTimer = setTimeout(() => { picRenderTimer = null; renderPics(); }, 400 - (now - picRenderAt));
    return;
  }
  picRenderAt = now;
  const r = run, grid = $('picGrid');
  if (!r || !r.pics) return;
  const view = picView(r);
  r.visibleCount = view.length;
  const total = [...r.pics.values()].filter(p => !p.gone).length;
  $('picCount').textContent = view.length.toLocaleString() + ' shown of ' + total.toLocaleString() + ' found' +
    (picSel.size ? ' · ' + picSel.size + ' selected' : '');
  $('btnPicDl').disabled = !picSel.size;
  $('btnPicDl').textContent = 'Download selected' + (picSel.size ? ' (' + picSel.size + ')' : '');
  // source filter: the sources that found something
  const srcSel = $('pfSource');
  const have = [...new Set([...r.pics.values()].flatMap(p => [p.src, ...p.also.map(a => a.src)]))];
  const opts = '<option value="">Any source</option>' + have.map(s => `<option value="${s}"${picFilter.source === s ? ' selected' : ''}>${html(SOURCES[s]?.label || s)}</option>`).join('');
  if (srcSel.dataset.sig !== have.join(',') + '|' + picFilter.source){ srcSel.innerHTML = opts; srcSel.dataset.sig = have.join(',') + '|' + picFilter.source; }
  if (!view.length){
    grid.innerHTML = '<div class="empty">' + (!r.done ? 'Searching… no matching pictures yet.' : total ? 'No pictures match the filters.' : 'No matching pictures found.' + (r.mode !== 'loose' ? ' Try Loose mode for related results.' : '')) + '</div>';
    $('picMore').hidden = true;
    return;
  }
  const shown = view.slice(0, picShown);
  grid.innerHTML = shown.map(p => {
    const t = thumbs.get(p.thumb || p.url);
    const img = t && t.state === 'ok' ? '<img src="' + t.src + '" alt="">' : t && t.state === 'fail' ? '<span class="ph">' + html(PIC_FMT_LABEL[p.fmt] || 'no preview') + '</span>' : '<span class="ph wait"></span>';
    const tier = picTier(p);
    const d = downloads.get('pic:' + p.key);
    const mark = d ? (d.state === 'done' ? '<span class="pmark ok" title="saved">✓ saved</span>' : d.state === 'working' ? '<span class="pmark">saving…</span>' : d.state === 'failed' ? '<span class="pmark bad">failed</span>' : '') : '';
    return `<div class="pcard${picSel.has(p.key) ? ' sel' : ''}" data-key="${html(p.key)}" title="${html(picTip(p))}">
      <div class="pimg" data-act="pview" data-key="${html(p.key)}">${img}</div>
      <label class="pck"><input type="checkbox" class="psel" data-key="${html(p.key)}"${picSel.has(p.key) ? ' checked' : ''}></label>
      <span class="plv l${tier}">${tier}</span>${mark}
      <div class="pinfo"><span>${p.w && p.h ? p.w + '×' + p.h : '?×?'}</span><span>${html(PIC_FMT_LABEL[p.fmt] || p.fmt.toUpperCase() || '')}${p.bytes ? ' · ' + fmtSize(p.bytes) : ''}${p.animated ? ' · ▶' : ''}</span></div>
      <div class="pname">${html(p.title)}</div>
    </div>`;
  }).join('');
  $('picMore').hidden = view.length <= picShown;
  $('picMore').textContent = 'Show more (' + (view.length - picShown).toLocaleString() + ' more)';
  // load thumbnails only for cards on screen
  if (picObserver) picObserver.disconnect();
  picObserver = new IntersectionObserver(ents => {
    for (const e of ents){
      if (!e.isIntersecting) continue;
      const p = r.pics.get(e.target.dataset.key);
      if (p) wantThumb(p, r.id);
      picObserver.unobserve(e.target);
    }
  }, {rootMargin: '300px'});
  for (const el of grid.querySelectorAll('.pcard')){
    const t = thumbs.get((r.pics.get(el.dataset.key) || {}).thumb || (r.pics.get(el.dataset.key) || {}).url);
    if (!t || t.state === 'queued') picObserver.observe(el);
  }
}

/* ---------------- large preview ---------------- */
let pvKey = null, pvBig = null;
function picDetailsHtml(p){
  const row = (k, v) => v ? `<tr><th>${html(k)}</th><td>${v}</td></tr>` : '';
  const ev = p.ev || {};
  return `<table class="kv">
    ${row('Title', html(p.title))}
    ${row('Size', p.w && p.h ? p.w.toLocaleString() + ' × ' + p.h.toLocaleString() + ' px' + (p.w && p.h ? ' (' + (p.w * p.h / 1e6).toFixed(1) + ' MP)' : '') : 'unknown')}
    ${row('File', [PIC_FMT_LABEL[p.fmt] || p.fmt.toUpperCase(), p.bytes ? fmtSize(p.bytes) : '', p.animated ? 'animated' : ''].filter(Boolean).map(html).join(' · '))}
    ${row('Checked', p.probe ? (p.probe.ok ? '<span class="chk ok">✓ real picture, link works</span>' : '<span class="chk bad">? ' + html(p.probe.note) + '</span>') : '<span class="sub">not checked yet</span>')}
    ${row('Licence', html(p.license || '') + ' <span class="tag">' + LIC_LABEL[p.lic] + '</span>')}
    ${row('By', html(p.creator))}
    ${row('Description', html((p.desc || p.alt || '').slice(0, 600)))}
    ${row('Match', html(ev.why || ''))}
    ${row('Colours', (p.colours || []).map(c => `<span class="sw" style="background:${COLOURS.find(x => x[0] === c)?.[1]}"></span>${c}`).join(' '))}
    ${row('Page', p.page ? link(p.page, p.pageTitle || p.page) : '')}
    ${row('Picture link', link(p.url, p.fileName || p.url))}
    ${row('Found on', [p.srcLabel, ...p.also.map(a => a.label)].map(html).join(', ') + (p.dupOf && p.dupOf.length ? ' · ' + p.dupOf.length + ' identical cop' + (p.dupOf.length === 1 ? 'y' : 'ies') + ' elsewhere' : ''))}
  </table>`;
}
async function openPicView(key){
  const r = run;
  const p = r?.pics?.get(key);
  if (!p) return;
  pvKey = key;
  if (pvBig){ URL.revokeObjectURL(pvBig); pvBig = null; }
  const box = $('picView');
  box.hidden = false;
  const t = thumbs.get(p.thumb || p.url);
  $('pvImg').innerHTML = t && t.state === 'ok' ? '<img src="' + t.src + '" alt="" class="lowres">' : '<span class="spin"></span>';
  $('pvInfo').innerHTML = picDetailsHtml(p);
  $('pvLoad').textContent = 'loading the full picture…';
  const d = await invoke('fetch_image', {url: p.url, referer: p.page || null, maxBytes: 30000000}).catch(e => ({ok: false, note: String(e)}));
  if (pvKey !== key) return;
  if (d.ok){
    pvBig = URL.createObjectURL(b64Blob(d.data, d.mime));
    $('pvImg').innerHTML = '<img src="' + pvBig + '" alt="">';
    $('pvLoad').textContent = '';
    const im = $('pvImg').querySelector('img');
    im.onload = () => {
      if (!p.w && im.naturalWidth){ p.w = im.naturalWidth; p.h = im.naturalHeight; $('pvInfo').innerHTML = picDetailsHtml(p); scheduleRender(); }
    };
  } else $('pvLoad').textContent = 'full picture could not be shown here: ' + (d.note || 'error');
}
function closePicView(){
  $('picView').hidden = true;
  pvKey = null;
  if (pvBig){ URL.revokeObjectURL(pvBig); pvBig = null; }
}
function stepPicView(dir){
  if (!pvKey || !run) return;
  const view = picView(run);
  const i = view.findIndex(p => p.key === pvKey);
  const n = view[i + dir];
  if (n) openPicView(n.key);
}
function picDownload(p){
  const x = {key: 'pic:' + p.key, url: p.url, name: picFileName(p), type: p.fmt || picExtOf(p.url) || '', containerUrl: p.page || '',
    others: [...p.alts.map(u => ({url: u, containerUrl: p.page || ''})), ...p.also.map(a => ({url: a.url, containerUrl: a.page || ''})),
      ...(p.dupOf || []).map(q => ({url: q.url, containerUrl: q.page || ''}))]};
  startDownload(x);
}

/* ---------------- wiring ---------------- */
function readPicFilters(){
  const v = id => $(id).value;
  picFilter.size = v('pfSize');
  picFilter.minW = +v('pfMinW') || 0;
  picFilter.minH = +v('pfMinH') || 0;
  picFilter.orient = v('pfOrient');
  picFilter.aspect = v('pfAspect');
  picFilter.fmts = [...document.querySelectorAll('.pffmt:checked')].map(x => x.value);
  picFilter.animated = $('pfAnim').checked;
  picFilter.minMB = +v('pfMinMB') || 0;
  picFilter.maxMB = +v('pfMaxMB') || 0;
  picFilter.lic = v('pfLic');
  picFilter.source = v('pfSource');
  picFilter.hideDup = $('pfDup').checked;
  picFilter.checkedOnly = $('pfChecked').checked;
  picShown = PIC_GRID_MAX;
  savePicOpts();
  picRenderAt = 0;
  renderPics();
}
function savePicOpts(){
  try { localStorage.setItem('picOpts', JSON.stringify({...picFilter, source: '', thumb: picThumbSize})); } catch {}
}
function loadPicOpts(){
  try {
    const s = JSON.parse(localStorage.getItem('picOpts') || 'null');
    if (!s) return;
    Object.assign(picFilter, s, {source: ''});
    picThumbSize = +s.thumb || 180;
  } catch {}
  $('pfSize').value = picFilter.size; $('pfMinW').value = picFilter.minW || ''; $('pfMinH').value = picFilter.minH || '';
  $('pfOrient').value = picFilter.orient; $('pfAspect').value = picFilter.aspect;
  for (const c of document.querySelectorAll('.pffmt')) c.checked = picFilter.fmts.includes(c.value);
  $('pfAnim').checked = picFilter.animated; $('pfMinMB').value = picFilter.minMB || ''; $('pfMaxMB').value = picFilter.maxMB || '';
  $('pfLic').value = picFilter.lic; $('pfDup').checked = picFilter.hideDup; $('pfChecked').checked = picFilter.checkedOnly;
}
function setThumbSize(v){
  picThumbSize = Math.max(80, Math.min(400, +v || 180));
  document.documentElement.style.setProperty('--thumb', picThumbSize + 'px');
  $('picSize').value = picThumbSize;
  $('picSizeVal').textContent = picThumbSize + ' px';
}
function renderColourSwatches(){
  $('pfColours').innerHTML = '<button class="sw any' + (!picFilter.colour ? ' on' : '') + '" data-pcol="" title="Any colour">any</button>' +
    COLOURS.map(([n, c]) => `<button class="sw${picFilter.colour === n ? ' on' : ''}" data-pcol="${n}" title="${n}" style="background:${c}"></button>`).join('');
}
(function initPictures(){
  loadPicOpts();
  setThumbSize(picThumbSize);
  renderColourSwatches();
  for (const id of ['pfSize', 'pfOrient', 'pfAspect', 'pfLic', 'pfSource', 'pfAnim', 'pfDup', 'pfChecked']) $(id).addEventListener('change', readPicFilters);
  for (const id of ['pfMinW', 'pfMinH', 'pfMinMB', 'pfMaxMB']) $(id).addEventListener('input', readPicFilters);
  for (const c of document.querySelectorAll('.pffmt')) c.addEventListener('change', readPicFilters);
  $('pfReset').addEventListener('click', () => {
    Object.assign(picFilter, {size: '', minW: 0, minH: 0, orient: '', aspect: '', fmts: [], animated: false, minMB: 0, maxMB: 0, lic: '', colour: '', source: '', hideDup: true, checkedOnly: false});
    try { localStorage.setItem('picOpts', JSON.stringify({...picFilter, thumb: picThumbSize})); } catch {}
    loadPicOpts(); $('pfSource').value = ''; renderColourSwatches(); picRenderAt = 0; renderPics();
  });
  $('pfColours').addEventListener('click', e => {
    const b = e.target.closest('[data-pcol]');
    if (!b) return;
    picFilter.colour = b.dataset.pcol;
    renderColourSwatches(); savePicOpts(); picRenderAt = 0; renderPics();
  });
  $('picSize').addEventListener('input', e => { setThumbSize(e.target.value); savePicOpts(); });
  $('picMore').addEventListener('click', () => { picShown += PIC_GRID_MAX; picRenderAt = 0; renderPics(); });
  $('btnPicAll').addEventListener('click', () => { if (run && run.pics) for (const p of picView(run).slice(0, picShown)) picSel.add(p.key); picRenderAt = 0; renderPics(); });
  $('btnPicNone').addEventListener('click', () => { picSel.clear(); picRenderAt = 0; renderPics(); });
  $('btnPicDl').addEventListener('click', () => {
    if (!run || !run.pics) return;
    for (const k of picSel){ const p = run.pics.get(k); if (p) picDownload(p); }
  });
  $('picGrid').addEventListener('change', e => {
    const c = e.target.closest('input.psel');
    if (!c) return;
    if (c.checked) picSel.add(c.dataset.key); else picSel.delete(c.dataset.key);
    c.closest('.pcard')?.classList.toggle('sel', c.checked);
    $('btnPicDl').disabled = !picSel.size;
    $('btnPicDl').textContent = 'Download selected' + (picSel.size ? ' (' + picSel.size + ')' : '');
  });
  $('picGrid').addEventListener('click', e => {
    const v = e.target.closest('[data-act="pview"]');
    if (v) openPicView(v.dataset.key);
  });
  $('pvClose').addEventListener('click', closePicView);
  $('pvPrev').addEventListener('click', () => stepPicView(-1));
  $('pvNext').addEventListener('click', () => stepPicView(1));
  $('pvDl').addEventListener('click', () => { const p = run?.pics?.get(pvKey); if (p) picDownload(p); });
  $('pvPage').addEventListener('click', () => { const p = run?.pics?.get(pvKey); if (p) invoke('open_url', {url: p.page || p.url}).catch(() => {}); });
  $('picView').addEventListener('click', e => { if (e.target.id === 'picView') closePicView(); });
  document.addEventListener('keydown', e => {
    if ($('picView').hidden) return;
    if (e.key === 'Escape') closePicView();
    else if (e.key === 'ArrowLeft') stepPicView(-1);
    else if (e.key === 'ArrowRight') stepPicView(1);
  });
})();
