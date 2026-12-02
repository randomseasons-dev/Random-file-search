'use strict';
/* Login sites: saved logins (kept in Windows Credential Manager by the Rust side) and the
   search adapters that use them. Loaded before app.js; only definitions here.

   kind:
     window – searched in the site's own browser window (login, CAPTCHA and Cloudflare
              checks are done there by the person; the app never gets around them)
     http   – plain requests (search works without login)
     api    – the site's API with a username + key (filled in by the Rust side)
     token  – a key that only adds access to an existing source (sent as a login header) */

const PUBLIC_TRACKERS = ['udp://tracker.opentrackr.org:1337/announce', 'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce', 'udp://exodus.desync.com:6969/announce'];

// Russian forums read their search words in windows-1251.
function cp1251(q){
  let out = '';
  for (const ch of String(q)){
    const c = ch.codePointAt(0);
    if (c < 0x80){ out += encodeURIComponent(ch); continue; }
    let b = null;
    if (c >= 0x410 && c <= 0x44F) b = c - 0x350;
    else if (c === 0x401) b = 0xA8;
    else if (c === 0x451) b = 0xB8;
    if (b !== null) out += '%' + b.toString(16).toUpperCase();
  }
  return out;
}
function parseSizeText(s){
  if (typeof s === 'number') return s > 0 ? s : 0;
  s = String(s || '').replace(/&nbsp;| /g, ' ').trim();
  if (/^\d{4,}$/.test(s)) return +s;
  const m = s.replace(',', '.').match(/([\d.]+)\s*([KMGT]i?B|[КМГТ]Б|B|Б)/i);
  if (!m) return 0;
  const u = m[2].toUpperCase()[0];
  const mult = {K: 1024, 'К': 1024, M: 1048576, 'М': 1048576, G: 1073741824, 'Г': 1073741824, T: 1099511627776, 'Т': 1099511627776}[u] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}
function cellNum(el){
  const m = String(el ? el.textContent : '').replace(/[\s,]/g, '').match(/-?\d+/);
  return m ? +m[0] : null;
}

/* ---------- scripts run inside a site window ---------- */
// Waits up to ~8 s for result rows, spots human checks and login forms, sends JSON back.
function pageScript(extractBody){
  return `(function(){var tries=0;
function send(o){location.href='https://ifs-capture.invalid/?d='+encodeURIComponent(JSON.stringify(o));}
function T(e){return e?String(e.textContent||'').replace(/\\s+/g,' ').trim():''}
function N(s){var m=String(s==null?'':s).replace(/[\\s,]/g,'').match(/-?\\d+/);return m?+m[0]:null}
function go(){try{
if(/just a moment|attention required|checking your browser|ddos-guard|один момент/i.test(document.title)||document.querySelector('#challenge-form,#cf-wrapper,.cf-turnstile,#challenge-stage,#turnstile-wrapper'))return send({state:'challenge'});
var rows=(function(){${extractBody}})()||[];
var pw=!!document.querySelector('input[type=password]');
if(!rows.length&&!pw&&tries++<16)return setTimeout(go,500);
send({state:(!rows.length&&pw)?'login':'ok',rows:rows.slice(0,100),title:document.title});
}catch(e){send({state:'error',note:String(e)})}}
go();})();`;
}
// c.title: list of selectors tried in order (the first one that finds a link wins); c.cat: category / genre (shown, never matched)
function tableExtract(c){
  if (!Array.isArray(c.title)) c.title = [c.title];
  return `var C=${JSON.stringify(c)};var out=[];
[].forEach.call(document.querySelectorAll(C.row),function(tr){var a=null;for(var i=0;i<C.title.length&&!a;i++){var x=tr.querySelector(C.title[i]);if(x&&x.href&&T(x))a=x;}if(!a)return;
var d=C.dl?tr.querySelector(C.dl):null;var z=C.size?tr.querySelector(C.size):null;var g=C.cat?tr.querySelector(C.cat):null;
out.push({title:T(a),topic:a.href,dl:d?d.href:'',seed:N(T(C.seed?tr.querySelector(C.seed):null)),leech:N(T(C.leech?tr.querySelector(C.leech):null)),size:z?(z.getAttribute('data-ts_text')||T(z)):'',cat:g?(T(g)||g.getAttribute('alt')||g.getAttribute('title')||''):''});});
return out;`;
}

/* ---------- the 10 sites ---------- */
const LOGIN_SITES = [
  {
    id: 'rutracker', label: 'RuTracker', group: 'torrent', kind: 'window', needsLogin: true,
    unlock: 'Search, seeders and .torrent downloads (search needs a login).',
    host: 'rutracker.org', signup: 'https://rutracker.org/forum/profile.php?mode=register',
    loginUrl: 'https://rutracker.org/forum/login.php', userSel: 'input[name=login_username]', passSel: 'input[name=login_password]',
    fields: ['Username', 'Password'],
    search: q => 'https://rutracker.org/forum/tracker.php?nm=' + cp1251(q),
    // the row has two links: the forum (genre) in td.f-name and the torrent title (a.tLink in td.t-title)
    script: () => pageScript(tableExtract({row: 'tr.hl-tr, #tor-tbl tr', title: ['a.tLink', 'td.t-title a[href*="viewtopic"]'], cat: 'td.f-name a',
      dl: 'a.tr-dl, a[href*="dl.php?t="]', seed: 'b.seedmed, .seedmed', leech: '.leechmed', size: 'td.tor-size'})),
  },
  {
    id: 'nnmclub', label: 'NNM-Club', group: 'torrent', kind: 'http', needsLogin: false,
    unlock: 'Searched even without a login (results + magnet links). A login only adds .torrent files.',
    host: 'nnmclub.to', signup: 'https://nnmclub.to/forum/profile.php?mode=register',
    loginUrl: 'https://nnmclub.to/forum/login.php', userSel: 'input[name=username]', passSel: 'input[name=password]',
    fields: ['Username', 'Password'],
    async fetchRows(r, pack){
      const res = await get('https://nnmclub.to/forum/tracker.php?nm=' + cp1251(pack), {bucket: 'site-nnmclub', gap: 2500, run: r, maxBytes: 3000000});
      if (res.status >= 400) throw httpErr(res.status);
      if (/just a moment|cf-chl/i.test(res.body.slice(0, 4000))) throw new Error('NNM-Club shows a Cloudflare check right now – try again later');
      const doc = new DOMParser().parseFromString(res.body, 'text/html');
      const base = res.final_url;
      return [...doc.querySelectorAll('tr.prow1, tr.prow2')].map(tr => {
        const a = tr.querySelector('a.topictitle');
        if (!a) return null;
        const dl = tr.querySelector('a[href^="download.php"]');
        const cat = tr.querySelector('a.gen[href*="f="]');
        const sz = [...tr.querySelectorAll('td')].find(td => /KB\/s/i.test(td.getAttribute('title') || ''));
        return {title: a.textContent.replace(/\s+/g, ' ').trim(), topic: new URL(a.getAttribute('href'), base).href,
                dl: dl ? new URL(dl.getAttribute('href'), base).href : '',
                seed: cellNum(tr.querySelector('td.seedmed')), leech: cellNum(tr.querySelector('td.leechmed')),
                size: sz ? (sz.querySelector('u')?.textContent || sz.textContent) : '', cat: cat ? cat.textContent.trim() : ''};
      }).filter(Boolean);
    },
    // the topic page shows the magnet link to everyone
    async torrentSource(d){
      const res = await get(d.topic, {bucket: 'site-nnmclub', gap: 1500, maxBytes: 3000000});
      const m = (res.body || '').match(/magnet:\?xt=urn:btih:[A-Za-z0-9]{32,40}[^"'<>\s]*/i);
      if (!m) throw new Error('no magnet link on the NNM-Club page');
      let mg = m[0].replace(/&amp;/g, '&');
      if (!/[?&]dn=/.test(mg)) mg += '&dn=' + enc(d.name);
      return mg + PUBLIC_TRACKERS.map(t => '&tr=' + enc(t)).join('');
    },
  },
  {
    id: 'kinozal', label: 'Kinozal', group: 'torrent', kind: 'window', needsLogin: true,
    unlock: '.torrent downloads (search results also show more with a login).',
    host: 'kinozal.tv', signup: 'https://kinozal.tv/signup.php',
    loginUrl: 'https://kinozal.tv/login.php', userSel: 'input[name=username]', passSel: 'input[name=password]',
    fields: ['Username', 'Password'],
    search: q => 'https://kinozal.tv/browse.php?s=' + cp1251(q),
    script: () => pageScript(tableExtract({row: 'table.t_peer tr', title: 'td.nam a', dl: '', seed: 'td.sl_s', leech: 'td.sl_p', size: 'td:nth-of-type(4)'})),
    fix(row){
      const id = (row.topic.match(/[?&]id=(\d+)/) || [])[1];
      if (id) row.dl = 'https://dl.kinozal.tv/download.php?id=' + id;
      return row;
    },
  },
  {
    id: 'filelist', label: 'FileList', group: 'torrent', kind: 'api', needsLogin: true,
    unlock: 'Search through FileList\'s official API (private tracker).',
    host: 'filelist.io', signup: 'https://filelist.io/my.php',
    fields: ['Username', 'Passkey'], secretHint: 'Your passkey is on your FileList profile page (not your password).',
    async fetchRows(r, pack){
      const url = 'https://filelist.io/api.php?username={{filelist:user}}&passkey={{filelist:pass}}&action=search-torrents&type=name&query=' + enc(pack);
      const res = await get(url, {bucket: 'site-filelist', gap: 2500, run: r, json: true});
      if (res.status === 401 || res.status === 403) throw new Error('FileList refused the username / passkey');
      if (res.status === 429) throw new Error('FileList API limit reached – try again later');
      if (res.status >= 400) throw httpErr(res.status);
      let j; try { j = JSON.parse(res.body); } catch { throw new Error('bad answer from FileList'); }
      if (!Array.isArray(j)) throw new Error('FileList: ' + (j && j.error ? j.error : 'no results list'));
      return j.map(x => ({title: x.name, topic: 'https://filelist.io/details.php?id=' + x.id, dl: x.download_link,
                          seed: x.seeders, leech: x.leechers, size: x.size, cat: x.category || ''}));
    },
    async torrentSource(d){ if (!d.dl) throw new Error('no download link'); return d.dl; },
  },
  {
    id: 'torrentleech', label: 'TorrentLeech', group: 'torrent', kind: 'window', needsLogin: true,
    unlock: 'Search + .torrent downloads (private tracker). Its login has a CAPTCHA: use "Log in".',
    host: 'torrentleech.org', signup: 'https://www.torrentleech.org/',
    loginUrl: 'https://www.torrentleech.org/user/account/login/', userSel: 'input[name=username]', passSel: 'input[name=password]',
    fields: ['Username', 'Password'],
    search: q => 'https://www.torrentleech.org/torrents/browse/list/query/' + enc(q),
    script: () => pageScript(`var t=document.body?document.body.innerText:'';var j;try{j=JSON.parse(t)}catch(e){return []}
return (j.torrentList||[]).map(function(x){return {title:x.name,topic:'https://www.torrentleech.org/torrent/'+x.fid,
dl:'https://www.torrentleech.org/download/'+x.fid+'/'+encodeURIComponent(x.filename||(x.fid+'.torrent')),seed:x.seeders,leech:x.leechers,size:String(x.size||'')}});`),
  },
  {
    id: 'iptorrents', label: 'IPTorrents', group: 'torrent', kind: 'window', needsLogin: true,
    unlock: 'Search + .torrent downloads (private tracker).',
    host: 'iptorrents.com', signup: 'https://iptorrents.com/',
    loginUrl: 'https://iptorrents.com/login.php', userSel: 'input[name=username]', passSel: 'input[name=password]',
    fields: ['Username', 'Password'],
    search: q => 'https://iptorrents.com/t?q=' + enc(q) + '&qf=',
    script: () => pageScript(tableExtract({row: '#torrents tr', title: ['a.hv', 'a[href^="/t/"]'], cat: 'td:first-child img', dl: 'a[href*="download.php"]',
      seed: 'td:nth-last-child(2)', leech: 'td:nth-last-child(1)', size: 'td:nth-last-child(4)'})),
  },
  {
    id: 'github', label: 'GitHub', group: 'data', kind: 'token', needsLogin: false,
    unlock: 'A personal access token: 5,000 requests an hour instead of 60, plus file-name search in code.',
    host: 'github.com', signup: 'https://github.com/settings/tokens',
    fields: ['Username (optional)', 'Token'], secretHint: 'Make a token at github.com → Settings → Developer settings → Tokens (no scopes needed).',
  },
  {
    id: 'huggingface', label: 'Hugging Face', group: 'data', kind: 'token', needsLogin: false,
    unlock: 'Models and datasets files are searched anyway; a token adds gated / private ones.',
    host: 'huggingface.co', signup: 'https://huggingface.co/settings/tokens',
    fields: ['Username (optional)', 'Token'], secretHint: 'A "read" token from huggingface.co → Settings → Access Tokens.',
  },
  {
    id: 'kaggle', label: 'Kaggle', group: 'data', kind: 'api', needsLogin: true,
    unlock: 'Dataset search and file downloads through the Kaggle API.',
    host: 'kaggle.com', signup: 'https://www.kaggle.com/settings',
    fields: ['Username', 'API key'], secretHint: 'kaggle.com → Settings → API → "Create New Token" gives the username and key.',
    async fetchRows(r, pack){
      const res = await get('https://www.kaggle.com/api/v1/datasets/list?search=' + enc(pack) + '&page=1', {bucket: 'site-kaggle', gap: 1200, run: r, json: true});
      if (res.status === 401 || res.status === 403) throw new Error('Kaggle refused the username / API key');
      if (res.status >= 400) throw httpErr(res.status);
      let list = [];
      try { list = JSON.parse(res.body) || []; } catch { throw new Error('bad answer from Kaggle'); }
      for (const ds of list.slice(0, 5 * r.cfg.apiPages)){
        if (r.stopped) break;
        const ref = ds.ref;
        if (!ref) continue;
        const fr = await get('https://www.kaggle.com/api/v1/datasets/list/' + ref, {bucket: 'site-kaggle', gap: 1200, run: r, json: true});
        let files = [];
        try { files = JSON.parse(fr.body).datasetFiles || []; } catch {}
        for (const f of files){
          consider(r, 'kaggle', [{name: f.name}], {url: 'https://www.kaggle.com/api/v1/datasets/download/' + ref + '/' + enc(f.name),
            container: ds.title || ref, containerUrl: 'https://www.kaggle.com/datasets/' + ref, size: f.totalBytes || 0});
        }
      }
      return [];
    },
  },
  {
    id: 'musescore', label: 'MuseScore', group: 'data', kind: 'window', needsLogin: true,
    unlock: 'Sheet-music search + PDF downloads with your account (many scores need MuseScore Pro).',
    host: 'musescore.com', signup: 'https://musescore.com/user/register',
    loginUrl: 'https://musescore.com/user/login', userSel: 'input[name=username], input[type=email]', passSel: 'input[type=password]',
    fields: ['Email / username', 'Password'],
    search: q => 'https://musescore.com/sheetmusic?text=' + enc(q),
    script: () => pageScript(`var out=[];var el=document.querySelector('.js-store');
try{var d=el?JSON.parse(el.getAttribute('data-content')):null;var sc=(d&&d.store&&d.store.page&&d.store.page.data&&d.store.page.data.scores)||[];
sc.forEach(function(x){out.push({title:x.title,topic:x.url||('https://musescore.com/score/'+x.id),dl:'https://musescore.com/score/'+x.id+'/download/pdf',type:'pdf'})});}catch(e){}
if(!out.length){[].forEach.call(document.querySelectorAll('a[href*="/scores/"]'),function(a){var m=a.href.match(/\\/scores\\/(\\d+)/);var t=T(a);
if(m&&t&&t.length>2&&!out.some(function(o){return o.topic===a.href}))out.push({title:t,topic:a.href,dl:'https://musescore.com/score/'+m[1]+'/download/pdf',type:'pdf'})});}
return out;`),
  },
];
const siteById = id => LOGIN_SITES.find(s => s.id === id);
const credInfo = {};

async function loadCreds(){
  await Promise.all(LOGIN_SITES.map(async s => {
    try { credInfo[s.id] = await invoke('cred_get', {site: s.id}); } catch { credInfo[s.id] = null; }
  }));
}
function hasLogin(s){ const c = credInfo[s.id]; return !!(c && c.has_secret); }
// Sites searched in this run: every site with a saved login (+ sites that need none).
function activeSites(torrent){
  return LOGIN_SITES.filter(s => s.kind !== 'token' && (s.group === 'torrent') === torrent && (!s.needsLogin || hasLogin(s)));
}

/* ---------- searching a site ---------- */
async function siteSearch(r, s, pack){
  if (r.stopped) return;
  const st = r.src[s.id];
  r.stats.requests++; st.req++;
  let rows;
  if (s.kind === 'window'){
    await throttle('site-' + s.id, 2500, () => r.stopped);
    const txt = await invoke('site_fetch', {site: s.id, url: s.search(pack), script: s.script(), title: s.label + ' – Internet File Searcher', timeoutSecs: 45});
    if (r.stopped) return;
    let j;
    try { j = JSON.parse(txt); } catch { throw new Error('could not read the site window'); }
    if (j.state === 'login'){
      st.state = 'limit';
      st.last = 'not logged in – open Logins and press "Log in" for ' + s.label + ' (the window stays logged in afterwards).';
      return;
    }
    if (j.state === 'error') throw new Error(j.note || 'could not read the results');
    rows = j.rows || [];
  } else {
    rows = await s.fetchRows(r, pack);
  }
  for (let row of rows){
    if (s.fix) row = s.fix(row);
    addSiteRow(r, s, row);
  }
}

function addSiteRow(r, s, row){
  if (r.stopped || !row || !row.title || !row.topic) return;
  const key = s.id + ':' + row.topic;
  if (r.seenUrl.has(key)) return;
  r.seenUrl.add(key);
  r.stats.scanned++;
  if (r.src[s.id]) r.src[s.id].files++;
  const name = String(row.title).trim();
  const type = s.group === 'torrent' ? 'torrent' : (row.type || 'pdf');
  if (s.group !== 'torrent' && r.types.length && !r.types.includes(type)) return;
  const mi = {url: row.topic, src: s.id, srcLabel: s.label, container: s.label + ' listing', containerUrl: row.topic,
              size: parseSizeText(row.size), name, type, base: name, ctx: {link: name, title: '', path: '', near: ''},
              label: '', probe: null, probing: false, site: s.id, dl: row.dl || '',
              seeders: Number.isFinite(row.seed) ? row.seed : null, leechers: Number.isFinite(row.leech) ? row.leech : null,
              cat: String(row.cat || '').replace(/\s+/g, ' ').trim().slice(0, 80)};
  if (!evalMirror(r, mi)){
    if (r.mode === 'strict') return;
    mi.forced = true; // the site's own search found it (titles are often in another language)
  }
  addMirror(r, mi);
}

/* ---------- downloads through a site ---------- */
async function startSiteTorrent(d){
  const s = siteById(d.site);
  try {
    d.status = 'getting the torrent from ' + s.label + '…';
    renderAll();
    if (s.torrentSource) return startTorrent(d, await s.torrentSource(d));
    if (!d.dl) throw new Error('no download link on that listing');
    const path = await invoke('site_download', {site: s.id, url: d.dl, dir: null, title: s.label + ' – Internet File Searcher'});
    startTorrent(d, path);
  } catch (e) {
    d.state = 'failed';
    d.status = 'failed – ' + (e.message || e);
    d.log.push('✗ ' + s.label + ' – ' + (e.message || e));
    renderAll();
  }
}
async function startSiteFile(d){
  const s = siteById(d.site);
  try {
    d.status = 'downloading through ' + s.label + '…';
    renderAll();
    const path = await invoke('site_download', {site: s.id, url: d.dl || d.url, dir: await getDlDir(), title: s.label + ' – Internet File Searcher'});
    d.state = 'done'; d.path = path; d.method = s.label + ' login'; d.status = 'saved';
    d.log.push('✓ saved through ' + s.label);
  } catch (e) {
    d.state = 'failed';
    d.status = 'failed – ' + (e.message || e);
    d.log.push('✗ ' + s.label + ' – ' + (e.message || e));
  }
  renderAll();
}

/* ---------- Logins panel ---------- */
async function testSite(s){
  if (s.kind === 'window'){
    const txt = await invoke('site_fetch', {site: s.id, url: s.search('test'), script: s.script(), title: s.label + ' – Internet File Searcher', timeoutSecs: 60});
    const j = JSON.parse(txt);
    if (j.state === 'login') return {ok: false, text: 'not logged in – press "Log in" and sign in in the window'};
    if (j.state === 'error') return {ok: false, text: j.note || 'could not read the site'};
    return {ok: true, text: 'logged in – search works (' + (j.rows || []).length + ' results for "test")'};
  }
  if (s.id === 'github'){
    const res = await get('https://api.github.com/user', {json: true});
    if (res.status === 200){ const j = JSON.parse(res.body); return {ok: true, text: 'token works – signed in as ' + j.login}; }
    return {ok: false, text: 'GitHub refused the token (HTTP ' + res.status + ')'};
  }
  if (s.id === 'huggingface'){
    const res = await get('https://huggingface.co/api/whoami-v2', {json: true});
    if (res.status === 200){ const j = JSON.parse(res.body); return {ok: true, text: 'token works – ' + (j.name || 'signed in')}; }
    return {ok: false, text: 'Hugging Face refused the token (HTTP ' + res.status + ')'};
  }
  const fake = {stopped: false, id: null, cfg: DEPTH[1], types: [], mode: 'loose', matchers: {loose: []}, seenUrl: new Set(), src: {}, stats: {}};
  if (s.id === 'kaggle'){
    const res = await get('https://www.kaggle.com/api/v1/datasets/list?search=test&page=1', {json: true});
    return res.status === 200 ? {ok: true, text: 'API key works'} : {ok: false, text: 'Kaggle refused the username / key (HTTP ' + res.status + ')'};
  }
  if (s.fetchRows){
    const rows = await s.fetchRows(fake, 'test');
    return {ok: true, text: 'works – ' + rows.length + ' results for "test"'};
  }
  return {ok: true, text: 'saved'};
}

function renderLogins(){
  const box = $('loginList');
  const groups = [['torrent', 'Torrent sites (used when Torrent is ticked)'], ['data', 'File / data sites (used when Torrent is not ticked)']];
  box.innerHTML = groups.map(([g, title]) => `<h3>${html(title)}</h3>` + LOGIN_SITES.filter(s => s.group === g).map(s => {
    const c = credInfo[s.id];
    const state = hasLogin(s) ? '<span class="chk ok">saved</span>' : s.needsLogin ? '<span class="sub">not set – not searched</span>' : '<span class="sub">optional</span>';
    return `<div class="login" data-site="${s.id}">
      <div class="lhead"><b>${html(s.label)}</b> <span class="tag">${html(s.host)}</span> ${state}
        <a class="ext small-link" data-href="${html(s.signup)}">account / key page</a></div>
      <div class="sub">${html(s.unlock)}</div>
      ${s.secretHint ? `<div class="sub">${html(s.secretHint)}</div>` : ''}
      <div class="lrow">
        <input type="text" class="luser" placeholder="${html(s.fields[0])}" value="${html(c ? c.user : '')}" autocomplete="off" spellcheck="false">
        <input type="password" class="lpass" placeholder="${html(s.fields[1])}${c && c.has_secret ? ' (saved – empty keeps it)' : ''}" autocomplete="new-password">
        <button class="small" data-lact="save">Save</button>
        ${s.kind === 'window' ? '<button class="small" data-lact="login" title="Opens the site\'s login page with your id and password filled in; you press its login button (and solve its CAPTCHA, if any).">Log in</button><button class="small" data-lact="show">Show window</button>' : ''}
        <button class="small" data-lact="test">Test</button>
        ${c ? '<button class="small" data-lact="del">Delete</button>' : ''}
      </div>
      <div class="lstatus sub"></div>
    </div>`;
  }).join('')).join('');
}

async function loginAction(btn){
  const card = btn.closest('.login');
  const s = siteById(card.dataset.site);
  const status = card.querySelector('.lstatus');
  const say = (t, cls = '') => { status.className = 'lstatus sub ' + cls; status.textContent = t; };
  const act = btn.dataset.lact;
  try {
    if (act === 'save'){
      const user = card.querySelector('.luser').value.trim();
      const secret = card.querySelector('.lpass').value;
      if (!secret && !(credInfo[s.id] && credInfo[s.id].has_secret)) return say('Type the ' + s.fields[1].toLowerCase() + ' first.', 'bad');
      await invoke('cred_set', {site: s.id, user, secret: secret || null});
      credInfo[s.id] = await invoke('cred_get', {site: s.id});
      renderLogins();
      const c2 = $('loginList').querySelector(`.login[data-site="${s.id}"] .lstatus`);
      if (c2){ c2.className = 'lstatus sub ok'; c2.textContent = 'Saved in Windows Credential Manager.' + (s.kind === 'window' ? ' Now press "Log in" once.' : ''); }
      return;
    }
    if (act === 'del'){
      await invoke('cred_delete', {site: s.id});
      credInfo[s.id] = null;
      renderLogins();
      return;
    }
    if (act === 'login'){
      await invoke('site_login_window', {site: s.id, url: s.loginUrl, title: s.label + ' login – Internet File Searcher', host: s.host, userSel: s.userSel, passSel: s.passSel});
      return say('Log in in the window that opened (your id and password are filled in). Then press Test.');
    }
    if (act === 'show'){
      await invoke('site_window_show', {site: s.id});
      return;
    }
    if (act === 'test'){
      say('testing…');
      const t = await testSite(s);
      say(t.text, t.ok ? 'ok' : 'bad');
    }
  } catch (e) {
    say(String(e.message || e), 'bad');
  }
}
