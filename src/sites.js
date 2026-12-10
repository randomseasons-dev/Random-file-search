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

// Picture sites: like pageScript, but waits up to ~20 s (the extract returns null = not ready yet).
function picScript(extractBody){
  return `(function(){var tries=0;
function send(o){location.href='https://ifs-capture.invalid/?d='+encodeURIComponent(JSON.stringify(o));}
function go(){try{
if(/just a moment|attention required|checking your browser|ddos-guard/i.test(document.title)||document.querySelector('#challenge-form,#cf-wrapper,.cf-turnstile,#challenge-stage,#turnstile-wrapper'))return send({state:'challenge'});
var rows=(function(){${extractBody}})();
var pw=!!document.querySelector('input[type=password]');
if((!rows||!rows.length)&&tries++<40)return setTimeout(go,500);
rows=rows||[];
send({state:(!rows.length&&pw)?'login':'ok',rows:rows.slice(0,120),title:document.title});
}catch(e){send({state:'error',note:String(e)})}}
go();})();`;
}
const u_ = s => String(s || '').replace(/_/g, ' ');

/* ---------- the sites ---------- */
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
  /* ----- picture sites (Picture mode) ----- */
  {
    id: 'pixiv', label: 'Pixiv', group: 'picture', kind: 'window', needsLogin: true,
    unlock: 'Illustrations and manga art, full-size originals (safe pictures only). Searched in its own window with your account.',
    host: 'pixiv.net', signup: 'https://accounts.pixiv.net/signup',
    loginUrl: 'https://accounts.pixiv.net/login', userSel: 'input[autocomplete="username"], input[type=email], input[type=text]', passSel: 'input[type=password]',
    fields: ['Email / pixiv ID', 'Password'],
    search: q => 'https://www.pixiv.net/en/tags/' + enc(q) + '/artworks',
    script: q => picScript(`var Q=${JSON.stringify(String(q || 'test'))};
if(!window.__ifsP){window.__ifsP=1;window.__ifsR=null;
fetch('/ajax/search/artworks/'+encodeURIComponent(Q)+'?word='+encodeURIComponent(Q)+'&order=date_d&mode=safe&p=1&s_mode=s_tag&type=all&lang=en',{credentials:'include'}).then(function(r){return r.json()}).then(function(j){
var d=((j.body&&j.body.illustManga&&j.body.illustManga.data)||[]).filter(function(x){return x&&x.id&&!x.xRestrict}).slice(0,40);
return Promise.all(d.map(function(x){return fetch('/ajax/illust/'+x.id+'/pages',{credentials:'include'}).then(function(r){return r.json()}).then(function(pj){var b=(pj.body&&pj.body[0])||{};var u=b.urls||{};
return {url:u.original||u.regular||x.url,alts:[u.regular].filter(Boolean),thumb:x.url,page:'https://www.pixiv.net/en/artworks/'+x.id,title:x.title||'',tags:(x.tags||[]).join(' '),creator:x.userName||'',w:b.width||x.width||0,h:b.height||x.height||0}}).catch(function(){return null})}))
.then(function(a){window.__ifsR=a.filter(Boolean)});}).catch(function(){window.__ifsR=[]});}
return window.__ifsR;`),
  },
  {
    id: 'pinterest', label: 'Pinterest', group: 'picture', kind: 'window', needsLogin: true,
    unlock: 'Pins, opened at their original size. Searched in its own window with your account.',
    host: 'pinterest.com', signup: 'https://www.pinterest.com/',
    loginUrl: 'https://www.pinterest.com/login/', userSel: '#email, input[type=email]', passSel: '#password, input[type=password]',
    fields: ['Email', 'Password'],
    search: q => 'https://www.pinterest.com/search/pins/?q=' + enc(q),
    script: () => picScript(`var out=[],seen={};
[].forEach.call(document.querySelectorAll('img[src*="pinimg.com"]'),function(im){var s=im.getAttribute('src')||'';var m=s.match(/^(https:\\/\\/i\\.pinimg\\.com)\\/[^\\/]+\\/(.+)$/);if(!m||seen[m[2]])return;
var a=im.closest('a[href*="/pin/"]');if(!a)return;seen[m[2]]=1;
out.push({url:m[1]+'/originals/'+m[2],alts:[m[1]+'/736x/'+m[2]],thumb:m[1]+'/236x/'+m[2],page:a.href,title:im.getAttribute('alt')||''});});
return (out.length>=10||tries>12)?out:null;`),
  },
  {
    id: 'behance', label: 'Behance', group: 'picture', kind: 'window', needsLogin: true,
    unlock: 'Design and photo project pictures, at the largest size shown. Searched in its own window (an Adobe account).',
    host: 'behance.net', signup: 'https://www.behance.net/',
    loginUrl: 'https://www.behance.net/signin', userSel: 'input[type=email], #EmailPage-EmailField', passSel: 'input[type=password], #PasswordPage-PasswordField',
    fields: ['Email (Adobe account)', 'Password'],
    search: q => 'https://www.behance.net/search/images?search=' + enc(q),
    script: () => picScript(`var out=[],seen={};
[].forEach.call(document.querySelectorAll('img'),function(im){var src=im.currentSrc||im.src||'';if(!/behance\\.net/.test(src))return;var ss=im.getAttribute('srcset')||'';var best=src,bw=0;
ss.split(',').forEach(function(p){var q=p.trim().split(/\\s+/);var w=parseFloat(q[1])||0;if(q[0]&&w>bw){bw=w;best=q[0]}});
if(seen[best]||/\\/user\\/|avatar|profile/i.test(best))return;seen[best]=1;var a=im.closest('a[href*="/gallery/"]');
var fs=best.replace(/\\/project_modules\\/[^\\/]+\\//,'/project_modules/fs/');
out.push({url:fs,alts:[best.replace(/\\/project_modules\\/[^\\/]+\\//,'/project_modules/max_1200/'),best],thumb:src,page:a?a.href:location.href,title:im.getAttribute('alt')||(a?(a.getAttribute('title')||''):'')});});
return (out.length>=10||tries>12)?out:null;`),
  },
  {
    id: 'flickr', label: 'Flickr', group: 'picture', kind: 'api', needsLogin: true,
    unlock: 'Billions of photos with their licence, at the largest size the owner allows (safe search on).',
    secretHint: 'Free key: flickr.com/services/apps/create → "Apply for a non-commercial key". Only the key is needed.',
    host: 'flickr.com', signup: 'https://www.flickr.com/services/apps/create/',
    fields: ['(not needed)', 'API key'],
    pics: async (r, q, page) => {
      const d = await pj(r, 'https://api.flickr.com/services/rest/?method=flickr.photos.search&api_key={{flickr:pass}}&format=json&nojsoncallback=1&safe_search=1&content_type=1&media=photos&sort=relevance&per_page=100&page=' + page +
        '&text=' + enc(q) + '&extras=' + enc('url_o,url_k,url_h,url_l,url_c,url_q,license,owner_name,tags,description'), 'flickr', 1100, 'flickr');
      if (d.stat === 'fail') throw new Error('Flickr: ' + (d.message || 'refused'));
      const L = {0: 'All rights reserved', 1: 'CC BY-NC-SA', 2: 'CC BY-NC', 3: 'CC BY-NC-ND', 4: 'CC BY', 5: 'CC BY-SA', 6: 'CC BY-ND', 7: 'No known copyright restrictions', 8: 'US Government work', 9: 'CC0', 10: 'Public domain'};
      const items = (d.photos?.photo || []).map(x => {
        const sz = ['o', 'k', 'h', 'l', 'c'].find(k => x['url_' + k]);
        if (!sz) return null;
        return {url: x['url_' + sz], alts: ['l', 'c'].filter(k => k !== sz && x['url_' + k]).map(k => x['url_' + k]), thumb: x.url_q || '',
          page: 'https://www.flickr.com/photos/' + x.owner + '/' + x.id, title: x.title || '', tags: x.tags || '',
          desc: stripHtml(x.description?._content || '').slice(0, 400), w: +x['width_' + sz] || 0, h: +x['height_' + sz] || 0,
          license: L[x.license] || '', creator: x.ownername || ''};
      }).filter(Boolean);
      return {items, more: (d.photos?.page || 1) < (d.photos?.pages || 1)};
    },
  },
  {
    id: 'deviantart', label: 'DeviantArt', group: 'picture', kind: 'api', needsLogin: true,
    unlock: 'Digital art and photography at full size (mature content off).',
    secretHint: 'Free: deviantart.com/developers → Register your application → copy the client_id and client_secret.',
    host: 'deviantart.com', signup: 'https://www.deviantart.com/developers/apps',
    fields: ['Client ID', 'Client secret'],
    pics: async (r, q, page) => {
      const s = siteById('deviantart');
      if (!s.token || Date.now() - s.tokenAt > 50 * 60000){
        const t = await pj(r, 'https://www.deviantart.com/oauth2/token?grant_type=client_credentials&client_id={{deviantart:user}}&client_secret={{deviantart:pass}}', 'deviantart', 1500, 'deviantart');
        if (!t.access_token) throw new Error('DeviantArt refused the client id / secret');
        s.token = t.access_token; s.tokenAt = Date.now();
      }
      const d = await pj(r, 'https://www.deviantart.com/api/v1/oauth2/browse/popular?q=' + enc(q) + '&limit=24&offset=' + (page - 1) * 24 + '&mature_content=false&access_token=' + enc(s.token), 'deviantart', 1500, 'deviantart');
      const items = (d.results || []).filter(x => x.content && x.content.src && !x.is_mature).map(x => ({
        url: x.content.src, thumb: (x.thumbs || []).slice(-1)[0]?.src || x.preview?.src || '', page: x.url, title: x.title || '',
        w: +x.content.width || 0, h: +x.content.height || 0, bytes: +x.content.filesize || 0, creator: x.author?.username || ''}));
      return {items, more: !!d.has_more};
    },
  },
  {
    id: 'unsplash', label: 'Unsplash', group: 'picture', kind: 'api', needsLogin: true,
    unlock: 'High-quality free photos at full size (Unsplash licence: free to use).',
    secretHint: 'Free: unsplash.com/developers → New Application → copy the "Access Key".',
    host: 'unsplash.com', signup: 'https://unsplash.com/oauth/applications',
    fields: ['(not needed)', 'Access key'],
    pics: async (r, q, page) => {
      const d = await pj(r, 'https://api.unsplash.com/search/photos?query=' + enc(q) + '&per_page=30&page=' + page + '&content_filter=high&client_id={{unsplash:pass}}', 'unsplash', 1500, 'unsplash');
      const items = (d.results || []).map(x => ({url: x.urls?.full || x.urls?.raw, alts: [x.urls?.regular].filter(Boolean), thumb: x.urls?.small || '',
        page: x.links?.html || '', title: x.alt_description || x.description || '', desc: x.description || '',
        tags: (x.tags || []).map(t => t.title).join(' '), w: +x.width || 0, h: +x.height || 0,
        license: 'Unsplash licence (free to use)', creator: x.user?.name || '', colours: x.color ? [hexColour(x.color)].filter(Boolean) : null}));
      return {items, more: page < (d.total_pages || 1)};
    },
  },
  {
    id: 'pexels', label: 'Pexels', group: 'picture', kind: 'api', needsLogin: true,
    unlock: 'Free stock photos at original size (Pexels licence: free to use).',
    secretHint: 'Free: pexels.com/api → "Get started" → copy your API key.',
    host: 'pexels.com', signup: 'https://www.pexels.com/api/',
    fields: ['(not needed)', 'API key'],
    pics: async (r, q, page) => {
      const d = await pj(r, 'https://api.pexels.com/v1/search?query=' + enc(q) + '&per_page=80&page=' + page, 'pexels', 1200, 'pexels');
      const items = (d.photos || []).map(x => ({url: x.src?.original, alts: [x.src?.large2x].filter(Boolean), thumb: x.src?.medium || '',
        page: x.url || '', title: x.alt || '', w: +x.width || 0, h: +x.height || 0,
        license: 'Pexels licence (free to use)', creator: x.photographer || '', colours: x.avg_color ? [hexColour(x.avg_color)].filter(Boolean) : null}));
      return {items, more: !!d.next_page};
    },
  },
  {
    id: 'pixabay', label: 'Pixabay', group: 'picture', kind: 'api', needsLogin: true,
    unlock: 'Free photos, illustrations and vector art (Pixabay licence: free to use; safe search on).',
    secretHint: 'Free: log in on pixabay.com, open pixabay.com/api/docs – your key is shown there.',
    host: 'pixabay.com', signup: 'https://pixabay.com/api/docs/',
    fields: ['(not needed)', 'API key'],
    pics: async (r, q, page) => {
      const d = await pj(r, 'https://pixabay.com/api/?key={{pixabay:pass}}&q=' + enc(q.slice(0, 100)) + '&per_page=100&page=' + page + '&safesearch=true', 'pixabay', 1000, 'pixabay');
      const items = (d.hits || []).map(x => ({url: x.imageURL || x.fullHDURL || x.largeImageURL, alts: [x.largeImageURL, x.webformatURL].filter(Boolean),
        thumb: x.webformatURL || x.previewURL || '', page: x.pageURL || '', title: x.tags || '', tags: x.tags || '',
        w: +x.imageWidth || 0, h: +x.imageHeight || 0, license: 'Pixabay licence (free to use)', creator: x.user || ''}));
      return {items, more: page * 100 < (d.totalHits || 0)};
    },
  },
  {
    id: 'danbooru', label: 'Danbooru', group: 'picture', kind: 'api', needsLogin: false,
    unlock: 'Anime-style art by tag, original files. Only pictures rated "general" (safe) are searched. Works without a key; a key lifts the limits.',
    secretHint: 'Optional: danbooru.donmai.us → My Account → API Key. Your username goes in the first box.',
    host: 'danbooru.donmai.us', signup: 'https://danbooru.donmai.us/users/new',
    fields: ['Username', 'API key'],
    pics: async (r, q, page) => {
      const s = siteById('danbooru');
      const tag = q.trim().toLowerCase().replace(/\s+/g, '_');
      const auth = hasLogin(s) ? '&login={{danbooru:user}}&api_key={{danbooru:pass}}' : '';
      const d = await pj(r, 'https://danbooru.donmai.us/posts.json?limit=100&page=' + page + '&tags=' + enc(tag + ' rating:g') + auth, 'danbooru', 1000, 'danbooru');
      const items = (Array.isArray(d) ? d : []).filter(x => x.file_url && !x.is_deleted && IMG_EXT.has(String(x.file_ext || '').toLowerCase())).map(x => ({
        url: x.file_url, alts: [x.large_file_url].filter(u => u && u !== x.file_url), thumb: x.preview_file_url || '',
        page: 'https://danbooru.donmai.us/posts/' + x.id, title: u_(x.tag_string_character || x.tag_string_copyright || tag),
        tags: [u_(x.tag_string_general), u_(x.tag_string_character), u_(x.tag_string_copyright), u_(tag)].join(' '),
        w: +x.image_width || 0, h: +x.image_height || 0, bytes: +x.file_size || 0, fmt: x.file_ext, creator: u_(x.tag_string_artist)}));
      return {items, more: items.length >= 90};
    },
  },
  {
    id: 'wallhaven', label: 'Wallhaven', group: 'picture', kind: 'api', needsLogin: false,
    unlock: 'Wallpapers at full resolution, with their main colours. Only "safe" pictures are searched. Works without a key.',
    secretHint: 'Optional: wallhaven.cc → Settings → Account → API Key.',
    host: 'wallhaven.cc', signup: 'https://wallhaven.cc/settings/account',
    fields: ['(not needed)', 'API key'],
    pics: async (r, q, page) => {
      const s = siteById('wallhaven');
      const d = await pj(r, 'https://wallhaven.cc/api/v1/search?q=' + enc(q) + '&purity=100&categories=111&sorting=relevance&page=' + page + (hasLogin(s) ? '&apikey={{wallhaven:pass}}' : ''), 'wallhaven', 1400, 'wallhaven');
      const items = (d.data || []).map(x => ({url: x.path, thumb: x.thumbs?.large || x.thumbs?.small || '', page: x.url || '',
        title: 'Wallpaper ' + x.id + (x.resolution ? ' (' + x.resolution + ')' : ''), tags: q,
        w: +x.dimension_x || 0, h: +x.dimension_y || 0, bytes: +x.file_size || 0, fmt: String(x.file_type || '').replace('image/', ''),
        colours: [...new Set((x.colors || []).map(hexColour).filter(Boolean))].slice(0, 2)}));
      return {items, more: (d.meta?.current_page || 1) < (d.meta?.last_page || 1)};
    },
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
// kind: 'file' | 'torrent' | 'picture'
function activeSites(kind){
  const g = kind === 'file' ? 'data' : kind;
  return LOGIN_SITES.filter(s => s.kind !== 'token' && s.group === g && (!s.needsLogin || hasLogin(s)));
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
    const txt = await invoke('site_fetch', {site: s.id, url: s.search('test'), script: s.script('test'), title: s.label + ' – Internet File Searcher', timeoutSecs: 60});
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
  if (s.pics){
    const res = await s.pics(fake, 'cat', 1);
    return {ok: true, text: 'works – ' + res.items.length + ' pictures for "cat"'};
  }
  if (s.fetchRows){
    const rows = await s.fetchRows(fake, 'test');
    return {ok: true, text: 'works – ' + rows.length + ' results for "test"'};
  }
  return {ok: true, text: 'saved'};
}

function renderLogins(){
  const box = $('loginList');
  const groups = [['data', 'File / data sites (used in File mode)'], ['torrent', 'Torrent sites (used in Torrent mode)'], ['picture', 'Picture sites (used in Picture mode)']];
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
