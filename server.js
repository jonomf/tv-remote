// TV Remote: a big-button remote on the iPad for the browser on the TV laptop.
// No installs needed: plain Node.js 22+ (uses Node's built-in fetch and WebSocket).
// It talks to Chrome/Edge through the DevTools port that "Start TV Remote.bat" opens (127.0.0.1 only),
// and serves the remote page to anything on your Wi-Fi at http://<laptop-ip>:8777
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');

const PORT = +process.env.PORT || 8777;
const CDP = 'http://127.0.0.1:' + (process.env.CDP_PORT || 9222);
const AUTO_MUTE = process.env.AUTO_MUTE !== '0';   // only the tab on the TV plays sound
const DIR = __dirname;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- DevTools connection per tab ----------
class Tab {
  constructor(t) { this.id = t.id; this.wsUrl = t.webSocketDebuggerUrl; this.n = 0; this.pend = new Map(); this.kids = new Set(); this.dead = false; this.listeners = new Set(); this.ready = this.open(); this.ready.catch(() => { this.dead = true; }); }
  open() {
    return new Promise((res, rej) => {
      const ws = new WebSocket(this.wsUrl); this.ws = ws;
      ws.onopen = async () => {
        // attach to cross-site iframes too (many sports players live in one)
        try { await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }); } catch (e) {}
        res();
      };
      ws.onerror = () => rej(new Error('ws error'));
      ws.onclose = () => { this.dead = true; for (const p of this.pend.values()) p.rej(new Error('closed')); this.pend.clear(); };
      ws.onmessage = ev => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.id && this.pend.has(m.id)) { const p = this.pend.get(m.id); this.pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); return; }
        if (m.method === 'Target.attachedToTarget') {
          const s = m.params.sessionId;
          if (m.params.targetInfo.type === 'iframe') { this.kids.add(s); this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, s).catch(() => {}); }
        }
        if (m.method === 'Target.detachedFromTarget') this.kids.delete(m.params.sessionId);
        if (m.method) for (const fn of this.listeners) fn(m);
      };
    });
  }
  send(method, params = {}, sessionId) {
    if (this.dead) return Promise.reject(new Error('closed'));
    const id = ++this.n, msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((res, rej) => {
      this.pend.set(id, { res, rej });
      try { this.ws.send(JSON.stringify(msg)); } catch (e) { this.pend.delete(id); return rej(e); }
      setTimeout(() => { if (this.pend.has(id)) { this.pend.delete(id); rej(new Error('timeout')); } }, 5000);
    });
  }
  async evalIn(expr, s, gesture) {
    const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, userGesture: !!gesture, awaitPromise: true }, s);
    return r && r.result ? r.result.value : undefined;
  }
  async evalAll(expr, gesture) { // main page + every iframe
    const out = await Promise.all([undefined, ...this.kids].map(s => this.evalIn(expr, s, gesture).then(v => ({ s, v }), () => null)));
    return out.filter(Boolean);
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

const tabs = new Map();          // id -> Tab
const thumbs = new Map();        // id -> {buf, at}
let lastTabs = [], lastPoll = 0;

async function cdp(p) { const r = await fetch(CDP + p); if (!r.ok) throw new Error('cdp ' + r.status); return r.json(); }
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };

async function listTabs() {
  const ts = (await cdp('/json/list')).filter(t => t.type === 'page' && !/^(devtools|chrome|edge|chrome-extension|about):/.test(t.url));
  const seen = new Set(ts.map(t => t.id));
  for (const t of ts) { const old = tabs.get(t.id); if (!old || old.dead) tabs.set(t.id, new Tab(t)); }
  for (const [id, tab] of tabs) if (!seen.has(id)) { tab.close(); tabs.delete(id); thumbs.delete(id); muteWant.delete(id); userMuted.delete(id); }
  return ts;
}

// Finds the biggest <video> in a frame (the game, not an ad thumbnail).
const BEST = `(()=>{let b=null,ba=0;for(const v of document.querySelectorAll('video')){if(!(v.readyState>0||v.currentSrc||v.srcObject))continue;const r=v.getBoundingClientRect();const a=Math.max(1,r.width*r.height);if(a>ba){ba=a;b=v}}return b})`;
// Ad markers players show during a break (YouTube TV / YouTube "ytp-ad", Prime "ad-timer", generic "Ad 1 of 2").
const AD_JS = `(()=>{const vis=e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'};
  for(const e of document.querySelectorAll('[class*="ytp-ad"],[class*="ad-badge"],[class*="ad-text"],[class*="ad-timer"],[class*="adBadge"],[class*="AdBadge"],[class*="ad-showing"],[class*="adTimer"]'))if(vis(e))return true;
  for(const e of document.querySelectorAll('span,div,p'))if(e.childElementCount===0&&/^(Ad|Advertisement|Sponsored)(\s*(\d+\s*of\s*\d+)|\s*[·•:]|\s*$)/i.test((e.textContent||'').trim())&&vis(e))return true;
  return false})()`;
const PROBE = `(()=>{const V=${BEST}();const r=V?V.getBoundingClientRect():null;const s=V&&V.seekable;const end=s&&s.length?s.end(s.length-1):null;
  return {vis:document.visibilityState,area:r?Math.max(1,r.width*r.height):0,paused:V?V.paused:null,muted:V?V.muted:null,fs:!!document.fullscreenElement,
    behind:V&&end!=null&&isFinite(end)?Math.max(0,end-V.currentTime):null,ad:document.visibilityState==='visible'?${AD_JS}:false}})()`;

async function probe(t) {
  const tab = tabs.get(t.id); let p = [];
  try { await tab.ready; p = await tab.evalAll(PROBE); } catch (e) {}
  const main = (p.find(x => x.s === undefined) || {}).v;
  const vids = p.filter(x => x.v && x.v.area > 0).sort((a, b) => b.v.area - a.v.area);
  const v = vids[0] ? vids[0].v : null;
  return { id: t.id, title: t.title || host(t.url), host: host(t.url), icon: t.faviconUrl || '',
    active: !!main && main.vis === 'visible', video: !!v, paused: v ? v.paused : null, muted: muteWant.has(t.id) ? muteWant.get(t.id) : (v ? v.muted : null),
    fs: p.some(x => x.v && x.v.fs), behind: v ? v.behind : null, ad: p.some(x => x.v && x.v.ad), url: t.url, game: tabGame.get(t.id) || null, thumb: (thumbs.get(t.id) || {}).at || 0, _s: vids[0] ? vids[0].s : undefined };
}

async function state() {
  let ts; try { ts = await listTabs(); } catch (e) { return { ok: false, reason: 'browser' }; }
  const out = await Promise.all(ts.map(probe));
  lastTabs = out;
  return { ok: true, tabs: out.map(({ _s, ...t }) => t) };
}

// ---------- thumbnails of whatever is on the TV ----------
// Uses Chrome's screencast feed (what DevTools' live preview uses): it copies frames that are
// already on screen, so the TV never re-draws or blinks. Background tabs aren't drawn by Chrome,
// so they keep the last picture taken while they were on the TV.
async function capture(id) {
  const tab = tabs.get(id); if (!tab || tab.capturing || process.env.THUMBS === '0') return;
  tab.capturing = true;
  try {
    await tab.ready;
    const data = await new Promise((res, rej) => {
      const fn = m => {
        if (m.method !== 'Page.screencastFrame' || m.sessionId) return;
        clearTimeout(to); tab.listeners.delete(fn);
        tab.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }).catch(() => {});
        res(m.params.data);
      };
      const to = setTimeout(() => { tab.listeners.delete(fn); rej(new Error('no frame')); }, 3000);
      tab.listeners.add(fn);
      tab.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 560, maxHeight: 560, everyNthFrame: 1 }).catch(rej);
    });
    thumbs.set(id, { buf: Buffer.from(data, 'base64'), at: Date.now() });
  } catch (e) {
  } finally { tab.send('Page.stopScreencast').catch(() => {}); tab.capturing = false; }
}
setInterval(() => {
  if (Date.now() - lastPoll > 15000) return;   // nobody is looking at the remote
  for (const t of lastTabs) if (t.active) capture(t.id);
}, 4000);

// ---------- commands ----------
// Jump ahead n seconds (never past live), then check the player let it: some services lock their ad breaks.
const skipJs = n => `(()=>{const s=V.seekable,end=s&&s.length?s.end(s.length-1)-2:Infinity;if(V.currentTime>=end-1)return 'atlive';
  const want=Math.min(V.currentTime+${n},end);V.currentTime=want;
  return new Promise(r=>setTimeout(()=>r(V.currentTime<want-5?'locked':'ok'),1500))})()`;
const ACT = {
  toggle: `V.paused?(V.play()?.catch?.(()=>{}),'play'):(V.pause(),'pause')`,
  play: `(V.play()?.catch?.(()=>{}),'play')`,
  pause: `(V.pause(),'pause')`,
  back: `(V.currentTime=Math.max(0,V.currentTime-10),'ok')`,
  fwd: skipJs(30),          // +30s, never past live
  skipbreak: skipJs(120),   // "Skip the commercials": about one break
  live: `(()=>{const s=V.seekable;if(!s||!s.length)return 'nolive';V.currentTime=Math.max(0,s.end(s.length-1)-3);if(V.paused)V.play()?.catch?.(()=>{});return 'ok'})()`,
  mute: `(V.muted=!V.muted,V.muted?'muted':'sound')`,
  fullscreen: `document.fullscreenElement?(document.exitFullscreen(),'exit'):V.requestFullscreen().then(()=>'on',()=>'fail')`,
  fullscreenOn: `document.fullscreenElement?'on':V.requestFullscreen().then(()=>'on',()=>'fail')`,
};
const KEYS = { ' ': { code: 'Space', key: ' ', kc: 32 }, f: { code: 'KeyF', key: 'f', kc: 70 }, m: { code: 'KeyM', key: 'm', kc: 77 } };
async function key(tab, k) {
  const d = KEYS[k];
  await tab.send('Input.dispatchKeyEvent', { type: 'keyDown', key: d.key, code: d.code, windowsVirtualKeyCode: d.kc, text: d.key });
  await tab.send('Input.dispatchKeyEvent', { type: 'keyUp', key: d.key, code: d.code, windowsVirtualKeyCode: d.kc });
}

// ---------- sticky mute ----------
// Streaming players turn the sound back on by themselves (new video for an ad break, their own volume
// state), so muting once doesn't last. We remember which tabs should be silent (muteWant), re-mute the
// instant a player unmutes (volumechange listener in every frame), and re-apply every 1.5s to catch
// videos the player swaps in.
const muteWant = new Map();   // tab id -> true (keep silent) / false
const userMuted = new Set();  // tabs she muted herself with the button (stay muted when she switches back)
// In every frame we take over the media elements' muted/volume/play (main world, via Runtime.evaluate):
// while a tab should be silent, the site can still "set" muted=false or volume=1 (it reads back its own
// value, so the player doesn't fight), but the real element stays muted at volume 0. Turning sound back
// on restores exactly what the site last asked for.
const muteJs = on => `(()=>{
  if(!window.__tvrHook){window.__tvrHook=1;
    const P=HTMLMediaElement.prototype,dm=Object.getOwnPropertyDescriptor(P,'muted'),dv=Object.getOwnPropertyDescriptor(P,'volume'),play=P.play;
    const real=v=>{if(!('__tvrM' in v))v.__tvrM=dm.get.call(v);if(!('__tvrV' in v))v.__tvrV=dv.get.call(v);
      dm.set.call(v,!!window.__tvrMute||v.__tvrM);dv.set.call(v,window.__tvrMute?0:v.__tvrV)};
    Object.defineProperty(P,'muted',{configurable:true,enumerable:true,get(){return '__tvrM' in this?this.__tvrM:dm.get.call(this)},set(x){if(!('__tvrV' in this))this.__tvrV=dv.get.call(this);this.__tvrM=!!x;real(this)}});
    Object.defineProperty(P,'volume',{configurable:true,enumerable:true,get(){return '__tvrV' in this?this.__tvrV:dv.get.call(this)},set(x){if(!('__tvrM' in this))this.__tvrM=dm.get.call(this);this.__tvrV=+x;real(this)}});
    P.play=function(){if(window.__tvrMute)real(this);return play.apply(this,arguments)};
    const f=e=>{const v=e.target;if(v instanceof HTMLMediaElement&&window.__tvrMute&&(!dm.get.call(v)||dv.get.call(v)>0))real(v)};
    for(const ev of ['play','playing','loadstart','loadeddata','volumechange','timeupdate'])document.addEventListener(ev,f,true);
    window.__tvrReal=real;
    window.__tvrState=()=>[...document.querySelectorAll('video,audio')].map(v=>(dm.get.call(v)||dv.get.call(v)===0)?'silent':'SOUND');  // for testing
  }
  window.__tvrMute=${on};
  const all=[],walk=r=>{for(const e of r.querySelectorAll('*')){if(e instanceof HTMLMediaElement)all.push(e);if(e.shadowRoot)walk(e.shadowRoot)}};walk(document);
  for(const v of all)window.__tvrReal(v);
  return all.length})()`;
async function applyMute(id) {
  const tab = tabs.get(id); if (!tab || tab.dead) return;
  await tab.ready; await tab.evalAll(muteJs(!!muteWant.get(id)));
}
setInterval(async () => {
  if (![...muteWant.values()].some(Boolean)) return;
  await listTabs().catch(() => {});   // reconnect to tabs whose connection dropped, even with the remote closed
  for (const [id, on] of muteWant) if (on) applyMute(id).catch(() => {});
}, 1500);

async function doCmd(cmd, id) {
  if (cmd === 'volup' || cmd === 'voldown') return volume(cmd === 'volup' ? 175 : 174, 5);
  await state();
  const t = id ? lastTabs.find(x => x.id === id) : lastTabs.find(x => x.active);
  if (!t) return 'notab';
  const tab = tabs.get(t.id);
  if (cmd === 'mute') {
    const on = !(muteWant.has(t.id) ? muteWant.get(t.id) : !!t.muted);
    muteWant.set(t.id, on); on ? userMuted.add(t.id) : userMuted.delete(t.id);
    await applyMute(t.id).catch(() => {});
    if (!on && t.video) await tab.evalIn(`(()=>{const V=${BEST}();if(V)V.muted=false;return 1})()`, t._s, true).catch(() => {});  // the site may have started it muted
    return on ? 'muted' : 'sound';
  }
  if (!t.video) { // no video we can reach: press the key a person would press
    if (cmd === 'toggle') { await key(tab, ' '); return 'key'; }
    if (cmd === 'fullscreen') { await key(tab, 'f'); return 'key'; }
    return 'novideo';
  }
  const r = await tab.evalIn(`(()=>{const V=${BEST}();if(!V)return 'novideo';return ${ACT[cmd]}})()`, t._s, true);
  if (r === 'fail' && cmd.startsWith('fullscreen')) { await key(tab, 'f'); return 'key'; }
  return r;
}

async function switchTo(id) {
  const st = await state(); if (!st.ok) throw new Error('browser');
  const cur = lastTabs.find(t => t.active), wasFs = !!(cur && cur.fs);
  const tab = tabs.get(id); if (!tab) throw new Error('notab');
  await tab.ready;
  try { await tab.send('Page.bringToFront'); } catch (e) { await fetch(CDP + '/json/activate/' + id); }
  if (AUTO_MUTE) for (const t of lastTabs) {
    muteWant.set(t.id, t.id !== id || userMuted.has(t.id));
    applyMute(t.id).catch(() => {});
  }
  if (wasFs) { await sleep(900); await doCmd('fullscreenOn', id).catch(() => {}); }
  setTimeout(() => capture(id), 1500);
  return 'ok';
}

function volume(vk, n) { // Windows system volume (the same as the keyboard volume keys)
  if (process.platform !== 'win32') return 'novolume';
  spawn('powershell', ['-NoProfile', '-Command', `$w=New-Object -ComObject WScript.Shell;1..${n}|%{$w.SendKeys([char]${vk})}`], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
  return 'ok';
}

// ---------- scores (ESPN's public scoreboard feed, no account needed) ----------
const LEAGUES = (process.env.LEAGUES || 'basketball/nba,football/nfl,hockey/nhl').split(',').map(x => x.trim()).filter(Boolean);
const FAVS = (process.env.FAVS || 'Celtics,Knicks,Warriors,Patriots').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
let scoreCache = { at: 0, data: null };
async function scores() {
  if (scoreCache.data && Date.now() - scoreCache.at < 12000) return scoreCache.data;
  const games = [];
  await Promise.all(LEAGUES.map(async lg => {
    try {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${lg}/scoreboard`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return;
      const j = await r.json();
      const league = (j.leagues && j.leagues[0] && j.leagues[0].abbreviation) || lg.split('/')[1].toUpperCase();
      for (const e of j.events || []) {
        const c = (e.competitions || [])[0] || {}, st = (e.status || c.status || {}), ty = st.type || {};
        const team = side => {
          const x = (c.competitors || []).find(k => k.homeAway === side) || {}, t = x.team || {};
          return { abbr: t.abbreviation || '', name: t.shortDisplayName || t.name || '', full: t.displayName || '', logo: t.logo || '', score: x.score ?? '' };
        };
        const away = team('away'), home = team('home');
        for (const t of [away, home]) t.fav = FAVS.some(f => (t.name + ' ' + t.full).toLowerCase().includes(f));
        const channels = [];
        for (const g of c.geoBroadcasts || []) { const n = g.media && (g.media.shortName || g.media.name); if (n && (!g.type || g.type.shortName !== 'Radio')) channels.push({ name: n, market: (g.market && g.market.type || '').toLowerCase() }); }
        for (const b of c.broadcasts || []) for (const n of b.names || []) if (!channels.some(x => x.name === n)) channels.push({ name: n, market: (b.market || '').toLowerCase() });
        games.push({ id: lg + ':' + e.id, league, sport: lg.split('/')[0], date: e.date, state: ty.state || 'pre',
          detail: ty.shortDetail || '', period: st.period || 0, clock: st.displayClock || '', away, home,
          channels, fav: [away, home].some(t => FAVS.some(f => (t.name + ' ' + t.full).toLowerCase().includes(f))) });
      }
    } catch (e) {}
  }));
  scoreCache = { at: Date.now(), data: { ok: games.length > 0, games } };
  return scoreCache.data;
}

// ---------- the score at her point in the game (when she's watching behind live) ----------
// ESPN's play-by-play has each play's real time (wallclock) and the score after it. Her video is `behind`
// seconds behind the live edge, and the live edge itself runs LIVE_LAG (~45 s) behind real time, so she's
// seeing the game as of now - behind - LIVE_LAG. Show the last play before that.
const LIVE_LAG = +process.env.LIVE_LAG || 45;
const plays = new Map();   // game id -> { at, list: [{t, away, home, period, clock, text}] }
async function playList(gameId) {
  const c = plays.get(gameId); if (c && Date.now() - c.at < 20000) return c.list;
  const [lg, ev] = gameId.split(':');
  const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/${lg}/summary?event=${ev}`, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('summary ' + r.status);
  const out = [], seen = new Set();
  (function walk(o) {   // plays live in different places per sport (plays[], drives.previous[].plays[], ...)
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    if (o.wallclock && o.awayScore != null && o.homeScore != null) {
      const k = o.id || o.wallclock + o.text; if (!seen.has(k)) { seen.add(k);
        out.push({ t: Date.parse(o.wallclock), away: +o.awayScore, home: +o.homeScore, period: (o.period && o.period.number) || 0,
          clock: (o.clock && o.clock.displayValue) || '', text: String(o.text || o.type && o.type.text || '') }); }
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v);
  })(await r.json());
  out.sort((a, b) => a.t - b.t);
  plays.set(gameId, { at: Date.now(), list: out });
  return out;
}
async function replayScore(gameId, behind) {
  const list = await playList(gameId);
  const when = Date.now() - (behind + LIVE_LAG) * 1000;
  let last = null; for (const p of list) { if (p.t <= when) last = p; else break; }
  if (!list.length) return { ok: false };
  if (!last) return { ok: true, started: false };
  const brk = /halftime|end of (the )?half/i.test(last.text) ? 'half' : /end (of )?(the )?(\w+ )?(quarter|period)|end quarter/i.test(last.text) ? 'end' : '';
  return { ok: true, started: true, away: last.away, home: last.home, period: last.period, clock: last.clock, brk };
}

// ---------- "Watch your team" links (saved once by Jono on /setup) ----------
const WATCH_FILE = path.join(DIR, 'watch.json');
function loadWatch() { try { const w = JSON.parse(fs.readFileSync(WATCH_FILE, 'utf8')); return { channels: w.channels || {}, teams: w.teams || {} }; } catch (e) { return { channels: {}, teams: {} }; } }
function saveWatch(w) { fs.writeFileSync(WATCH_FILE, JSON.stringify(w, null, 2)); }
const tabGame = new Map(); // tab id -> game id (tabs opened by a Watch button)

// Which service has this game. Order: a channel link Jono saved on /setup (goes straight there),
// then YouTube TV (if the game's channel is one YouTube TV carries), then Prime Video.
// YouTube TV / Prime have no "open this game" link, so for those the remote opens the service and finds
// the game on the page by team name (findGame). Extra YouTube TV channels: YTTV_EXTRA=CH1,CH2
const norm = x => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const YTTV = new Set(['ABC', 'CBS', 'NBC', 'FOX', 'ESPN', 'ESPN2', 'ESPNU', 'ESPNEWS', 'NFLNETWORK', 'NFLNET', 'NFLN',
  'TNT', 'TBS', 'TRUTV', 'NBATV', 'FS1', 'FS2', 'USA', 'USANET', 'USANETWORK', 'CBSSN', 'CBSSPORTSNETWORK', 'NHLNETWORK', 'NHLN',
  'MLBNETWORK', 'MLBN', 'BTN', 'BIGTENNETWORK', 'SECN', 'SECNETWORK', 'ACCN', 'ACCNETWORK', 'GOLF', 'NBCSBA', 'NBCSPORTSBAYAREA',
  'NBCSBAYAREA', 'KNBR', 'KPIX', 'KGO', 'KTVU', 'KNTV', ...(process.env.YTTV_EXTRA || '').split(',').map(norm).filter(Boolean)]);
const isPrime = n => /PRIME|AMAZON/.test(norm(n));
const PRIME_FALLBACK = (process.env.PRIME_FALLBACK ?? 'NBA').split(',').map(norm).filter(Boolean);
function linkFor(g, w) {
  const order = [...g.channels].sort((a, b) => (a.market === 'national' ? 0 : 1) - (b.market === 'national' ? 0 : 1));
  for (const ch of order) if (w.channels[ch.name]) return { url: w.channels[ch.name], via: ch.name, service: 'saved' };
  for (const t of [g.away, g.home]) if (w.teams[t.name]) return { url: w.teams[t.name], via: t.name, service: 'saved' };
  const yt = order.find(ch => YTTV.has(norm(ch.name)));
  if (yt) return { url: process.env.YTTV_URL || 'https://tv.youtube.com/live', via: yt.name, service: 'YouTube TV', find: true };
  const pv = order.find(ch => isPrime(ch.name));
  const fav = g.home.fav ? g.home : g.away;
  const prime = via => ({ url: (process.env.PRIME_URL || 'https://www.amazon.com/s?i=instant-video&k=') + encodeURIComponent(fav.full || fav.name), via, service: 'Prime Video', find: true });
  if (pv) return prime(pv.name);
  // ESPN lists only TV channels (e.g. the team's local MNMT), not NBA League Pass on Prime Video, which carries
  // out-of-market games. So games in these leagues shown only on local team channels go to Prime Video.
  // Only when every listed channel is a team's local channel: national games (Peacock, NBA TV...) aren't on League Pass.
  if (PRIME_FALLBACK.includes(norm(g.league)) && !order.some(ch => ch.market === 'national' || ch.market === '')) return prime('Prime Video');
  return null;
}

// On a YouTube TV / Prime Video page: find the game by team names and open it, then press Watch/Play if
// a details page needs it. Returns when a video is playing ('ok'), or 'notfound' after ~30s.
async function findGame(tabId, g) {
  const pre = g.state === 'pre';
  const names = JSON.stringify([g.away.name, g.home.name].map(x => x.toLowerCase()));
  const expr = `(()=>{const N=${names};
    const txt=e=>((e.innerText||'')+' '+(e.getAttribute('aria-label')||'')+' '+(e.getAttribute('title')||'')).toLowerCase();
    const vids=[...document.querySelectorAll('video')].filter(v=>v.readyState>0&&!v.paused);
    if(vids.length) return 'playing';
    // a details page (Prime): press its Watch / Play button
    if(/\\/(detail|dp)\\//.test(location.pathname)) for(const b of document.querySelectorAll('a,button,[role=button]')){const t=txt(b);if(/\\b(watch live|watch now|play|resume|watch)\\b/.test(t)&&t.length<60&&b.offsetParent){if(!b.dataset.tvr){b.dataset.tvr=1;b.click();return 'pressed'}}}
    if(${pre}&&/\\/(detail|dp|watch)\\//.test(location.pathname)) return 'ready';   // not started yet: its page is open, that's it
    // otherwise look for the game: both teams first, then any tile naming one of them
    const cands=[...document.querySelectorAll('a[href],[role=link],[role=button],button,ytu-tile-renderer,[tabindex]')].filter(e=>e.offsetParent);
    for(const need of [2,1]){
      let best=null,bl=1e9;
      for(const e of cands){const t=txt(e);const hit=N.filter(n=>t.includes(n)).length;if(hit>=need&&t.length<bl){best=e;bl=t.length}}
      if(best){if(best.href&&/\\/(watch|detail|dp)\\//.test(best.href)){location.href=best.href}else best.click();return 'opened'}
    }
    return 'looking'})()`;
  for (let i = 0; i < 15; i++) {
    await sleep(2000);
    const tab = tabs.get(tabId); if (!tab || tab.dead) { await listTabs(); continue; }
    const r = await tab.evalIn(expr, undefined, true).catch(() => 'looking');
    if (r === 'playing') return 'ok';
    if (r === 'ready') return 'waiting';
  }
  return 'notfound';
}
async function teamGames() {
  const sc = await scores(), w = loadWatch();
  const games = (sc.games || []).filter(g => g.fav && g.state !== 'post').map(g => ({ ...g, link: linkFor(g, w) }));
  games.sort((a, b) => ({ in: 0, pre: 1 }[a.state] - { in: 0, pre: 1 }[b.state]) || new Date(a.date) - new Date(b.date));
  return { ok: true, games };
}
// Jump to the live edge, or back to the game's start time (as far as the stream's rewind window allows).
// Retries while the player loads. Returns 'ok', 'earliest' (couldn't go back that far) or 'novideo'.
async function seekGame(tabId, mode, gameDate) {
  const ago = mode === 'start' ? Math.max(0, (Date.now() - Date.parse(gameDate)) / 1000) : 0;
  const expr = `(()=>{const s=V.seekable;if(!s||!s.length)return 'wait';const end=s.end(s.length-1),st=s.start(0);if(!isFinite(end)||end<=0)return 'wait';const want=end-${mode === 'start' ? ago : 3};V.currentTime=Math.max(st,want);if(V.paused)V.play()?.catch?.(()=>{});return want<st?'earliest':'ok'})()`;
  for (let i = 0; i < 12; i++) {
    await state();
    const t = lastTabs.find(x => x.id === tabId);
    if (t && t.video) {
      const r = await tabs.get(tabId).evalIn(`(()=>{const V=${BEST}();if(!V)return 'wait';return ${expr}})()`, t._s, true).catch(() => 'wait');
      if (r && r !== 'wait') return r;
    }
    await sleep(2000);
  }
  return 'novideo';
}

async function watchGame(id, mode) {
  const g = (await teamGames()).games.find(x => x.id === id);
  if (!g || !g.link) return 'nolink';
  const st = await state(); if (!st.ok) throw new Error('browser');
  // already open? (opened by a Watch button, the saved link's page, or a tab whose title names both teams)
  const same = u => { try { const a = new URL(u), b = new URL(g.link.url); return a.host === b.host && a.pathname === b.pathname; } catch (e) { return false; } };
  const both = t => [g.away.name, g.home.name].every(n => n && new RegExp('\\b' + n + '\\b', 'i').test(t.title || ''));
  const open = lastTabs.find(t => tabGame.get(t.id) === g.id || both(t) || (g.link.service === 'saved' && same(t.url)));
  let tabId, found = 'ok';
  if (open) { tabId = open.id; tabGame.set(tabId, g.id); await switchTo(tabId); }
  else {
    const cur = lastTabs.find(t => t.active), wasFs = !!(cur && cur.fs);
    const r = await fetch(CDP + '/json/new?' + encodeURI(g.link.url), { method: 'PUT' });
    tabId = (await r.json()).id;
    tabGame.set(tabId, g.id);
    await sleep(1500); await listTabs();
    await switchTo(tabId);
    if (g.link.find) found = await findGame(tabId, g);
    if (wasFs && found === 'ok') (async () => { for (const ms of [2000, 4000, 6000]) { await sleep(ms); if ((await doCmd('fullscreenOn', tabId).catch(() => '')) === 'on') break; } })();
  }
  if (found !== 'ok') return found;
  if (mode === 'start' || mode === 'live') return seekGame(tabId, mode, g.date);
  return 'ok';
}

// ---------- other TV computers (each server announces itself on the Wi-Fi) ----------
// UDP broadcast on DISCOVERY_PORT; computers heard are remembered in known.json so the remote can show
// "turned off" ones too. Online status is double-checked over HTTP (/api/ping), which also covers
// networks that drop broadcasts. PEERS=name1,name2 adds computers by name if discovery can't see them.
const dgram = require('dgram'), crypto = require('crypto');
const SETTINGS_FILE = path.join(DIR, 'settings.json'), KNOWN_FILE = path.join(DIR, 'known.json');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const settings = readJson(SETTINGS_FILE, {});
if (!settings.id) { settings.id = crypto.randomUUID(); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); }
const ME = () => ({ app: 'tv-remote', id: settings.id, name: settings.name || os.hostname(), host: os.hostname().toLowerCase() + '.local', port: PORT,
  roku: roku.ip ? { name: rokuLabel(), online: Date.now() - roku.seen < 40000 } : null });
const known = readJson(KNOWN_FILE, {});          // id -> {name, host, port, ip, seen}
const online = new Map();                         // id -> last time it answered
const saveKnown = () => { try { fs.writeFileSync(KNOWN_FILE, JSON.stringify(known, null, 2)); } catch (e) {} };
function remember(p, ip) {
  if (!p || p.app !== 'tv-remote' || !p.id || p.id === settings.id) return;
  const old = known[p.id], changed = !old || old.name !== p.name || old.host !== p.host || old.port !== p.port || old.ip !== ip;
  known[p.id] = { name: String(p.name).slice(0, 60), host: String(p.host), port: +p.port || 8777, ip, seen: Date.now(), roku: p.roku && p.roku.name ? { name: String(p.roku.name).slice(0, 60), online: !!p.roku.online } : null };
  online.set(p.id, Date.now());
  if (changed) saveKnown();
}
const DISC_PORT = +process.env.DISCOVERY_PORT || 8778;
const disc = dgram.createSocket({ type: 'udp4', reuseAddr: true });
function bcastAddrs() {
  const out = new Set(['255.255.255.255']);
  for (const a of Object.values(os.networkInterfaces()).flat()) {
    if (!a || a.family !== 'IPv4' || a.internal || !a.netmask) continue;
    const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number);
    out.add(ip.map((x, i) => (x & m[i]) | (~m[i] & 255)).join('.'));
  }
  return [...out];
}
function announce(hello) {
  const b = Buffer.from(JSON.stringify({ ...ME(), hello: !!hello }));
  for (const addr of bcastAddrs()) disc.send(b, DISC_PORT, addr, () => {});
}
disc.on('message', (m, r) => { let p; try { p = JSON.parse(m); } catch (e) { return; } remember(p, r.address); if (p.hello && p.id !== settings.id) announce(false); });
disc.on('error', e => console.log('  (Finding other TV computers is off: ' + e.message + ')'));
disc.bind(DISC_PORT, () => { try { disc.setBroadcast(true); } catch (e) {} announce(true); setInterval(() => announce(false), 5000); });

async function ping(host, port) {
  const r = await fetch(`http://${host}:${port}/api/ping`, { signal: AbortSignal.timeout(2500) });
  return r.json();
}
async function checkPeers() {
  for (const n of (process.env.PEERS || '').split(',').map(x => x.trim()).filter(Boolean)) {
    const host = n.includes('.') ? n : n.toLowerCase() + '.local';
    try { const p = await ping(host, PORT); remember(p, host); } catch (e) {}
  }
  await Promise.all(Object.entries(known).map(async ([id, k]) => {
    for (const h of [k.host, k.ip]) { try { const p = await ping(h, k.port); if (p.id === id) { remember(p, k.ip); return; } } catch (e) {} }
  }));
}
setInterval(checkPeers, 15000); setTimeout(checkPeers, 2000);
function servers() {
  const me = ME(), now = Date.now();
  const lan = Object.values(os.networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal);
  const list = [{ id: me.id, name: me.name, url: `http://${me.host}:${me.port}`, ip: lan ? `http://${lan.address}:${me.port}` : undefined, online: true, here: true }];
  if (me.roku) list.push({ id: me.id + ':roku', name: me.roku.name, url: list[0].url + '/roku', ip: list[0].ip && list[0].ip + '/roku', online: me.roku.online, here: false, roku: true });
  for (const [id, k] of Object.entries(known)) {
    const on = now - (online.get(id) || 0) < 20000;
    list.push({ id, name: k.name, url: `http://${k.host}:${k.port}`, ip: `http://${k.ip}:${k.port}`, online: on, here: false });
    if (k.roku) list.push({ id: id + ':roku', name: k.roku.name, url: `http://${k.host}:${k.port}/roku`, ip: `http://${k.ip}:${k.port}/roku`, online: on && k.roku.online, here: false, roku: true });
  }
  // the same Roku can be seen by two computers: list it once
  return list.filter((x, i) => !x.roku || list.findIndex(y => y.roku && y.name === x.name) === i);
}

// ---------- Roku (External Control Protocol: HTTP on port 8060) ----------
// Found by SSDP ("roku:ecp"), or set by IP on /setup / ROKU env. On the Roku, Settings > System > Advanced
// system settings > Control by mobile apps must be "Enabled" (Roku OS 14.1+), or key presses get refused.
// Her remote talks to it through this server at /roku/api/* (the "Roku" choice in her TV switcher).
const roku = { ip: process.env.ROKU || settings.roku || null, name: null, seen: 0, apps: [], appsAt: 0, game: null };
function ssdp() {
  if (process.env.ROKU || settings.roku) return;
  const sk = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHost: 239.255.255.250:1900\r\nMan: "ssdp:discover"\r\nST: roku:ecp\r\nMX: 2\r\n\r\n');
  sk.on('message', m => { const loc = /LOCATION:\s*http:\/\/([\d.]+):8060/i.exec(String(m)); if (loc && !settings.roku && roku.ip !== loc[1]) { roku.name = null; roku.ip = loc[1]; rokuHello(); } });
  sk.on('error', () => {});
  sk.bind(0, () => { try { sk.send(msg, 1900, '239.255.255.250'); } catch (e) {} setTimeout(() => { try { sk.close(); } catch (e) {} }, 4000); });
}
ssdp(); setInterval(ssdp, 60000);
async function ecp(p, method = 'GET') {
  if (!roku.ip) throw new Error('noroku');
  const r = await fetch(`http://${roku.ip}:8060/${p}`, { method, body: method === 'POST' ? '' : undefined, signal: AbortSignal.timeout(3000) });
  if (r.status === 403) { if (method === 'POST') roku.blocked = true; throw new Error('blocked'); }
  if (method === 'POST') roku.blocked = false;   // "Control by mobile apps" isn't Enabled on the Roku
  if (!r.ok) throw new Error('roku ' + r.status);
  roku.seen = Date.now(); return r;
}
const xmlTags = (t, tag) => [...t.matchAll(new RegExp(`<${tag}((?:\\s[^>]*)?)>([^<]*)</${tag}>`, 'g'))].map(m => ({
  attrs: Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], a[2]])),
  text: m[2].replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').trim() }));
async function rokuInfo() {
  if (roku.name) return;
  const t = await (await ecp('query/device-info')).text();
  roku.name = ((/<user-device-name>([^<]+)</.exec(t) || /<friendly-model-name>([^<]+)</.exec(t) || [])[1] || 'Roku').trim();
}
const rokuHello = () => { if (roku.ip) rokuInfo().then(() => ecp('query/active-app')).catch(() => {}); };
setInterval(rokuHello, 15000); setTimeout(rokuHello, 500);
async function rokuApps() {
  if (roku.apps.length && Date.now() - roku.appsAt < 300000) return roku.apps;
  roku.apps = xmlTags(await (await ecp('query/apps')).text(), 'app').map(a => ({ id: a.attrs.id, name: a.text }));
  roku.appsAt = Date.now(); return roku.apps;
}
const ROKU_APPS = (process.env.ROKU_APPS || 'YouTube TV,Prime Video,Peacock,ESPN,Netflix,YouTube').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const rokuLabel = () => settings.rokuName || 'Roku' + (roku.name && !/^roku/i.test(roku.name) ? ' (' + roku.name + ')' : '');
async function rokuState() {
  try {
    await rokuInfo();
    const [aa, mp, apps] = await Promise.all([ecp('query/active-app').then(r => r.text()), ecp('query/media-player').then(r => r.text()).catch(() => ''), rokuApps()]);
    const a = xmlTags(aa, 'app')[0], pl = /<player[^>]*state="(\w+)"/.exec(mp);
    const list = ROKU_APPS.map(n => apps.find(x => x.name.toLowerCase() === n) || apps.find(x => x.name.toLowerCase().startsWith(n))).filter((x, i, l) => x && l.indexOf(x) === i);
    const app = a && a.attrs.id ? { id: a.attrs.id, name: a.text } : { id: 'home', name: 'Roku home screen' };
    if (roku.game && roku.game.app !== app.id) roku.game = null;   // she changed apps: no longer that game
    // Not started with a Watch button (Roku remote, or the app was already on): if exactly one of her teams'
    // live games is on this app's service (YouTube TV / Prime Video), that's the game on the TV.
    let game = roku.game ? roku.game.id : null;
    if (!game && app.id !== 'home') {
      const live = (await teamGames().catch(() => ({ games: [] }))).games.filter(g => g.state === 'in' && g.link);
      const svc = g => (g.link.service === 'saved' ? 'YouTube TV' : g.link.service).toLowerCase();
      const here = live.filter(g => app.name.toLowerCase().startsWith(svc(g)));
      if (here.length === 1) game = here[0].id;
    }
    return { ok: true, kind: 'roku', name: rokuLabel(), app, apps: list, playing: pl ? pl[1] === 'play' : null, player: pl ? pl[1] : null, game };
  } catch (e) { return { ok: false, kind: 'roku', reason: !roku.ip ? 'noroku' : e.message === 'blocked' ? 'blocked' : 'roku' }; }
}
const RKEY = { toggle: 'Play', back: 'InstantReplay', mute: 'VolumeMute', volup: 'VolumeUp', voldown: 'VolumeDown',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', ok: 'Select', goback: 'Back', home: 'Home', rev: 'Rev', fwd: 'Fwd' };
async function rokuDo(cmd) {
  if (!RKEY[cmd]) return 'nokey';
  if (cmd === 'fwd') {   // Roku has no "jump 30 s": fast-forward for a moment, then Play (ROKU_FWD_MS tunes how long)
    try { await ecp('keypress/Fwd', 'POST'); await sleep(+process.env.ROKU_FWD_MS || 2500); await ecp('keypress/Play', 'POST'); }
    catch (e) { if (e.message === 'blocked') return 'blocked'; throw e; }
    return 'ok';
  }
  const n = cmd === 'volup' || cmd === 'voldown' ? 3 : 1;      // volume: a few steps per tap, like the laptop
  try { for (let i = 0; i < n; i++) await ecp('keypress/' + RKEY[cmd], 'POST'); }
  catch (e) { if (e.message === 'blocked') return 'blocked'; throw e; }
  return cmd === 'toggle' ? 'roku' : 'ok';
}
async function rokuLaunch(id) { roku.game = null; await ecp('launch/' + encodeURIComponent(id), 'POST'); return 'ok'; }
async function rokuWatch(id) {
  const g = (await teamGames()).games.find(x => x.id === id);
  if (!g || !g.link) return 'nolink';
  const apps = await rokuApps();
  const svc = g.link.service === 'saved' ? 'YouTube TV' : g.link.service;   // saved links are YouTube TV channels
  const app = apps.find(a => a.name.toLowerCase() === svc.toLowerCase()) || apps.find(a => a.name.toLowerCase().startsWith(svc.toLowerCase()));
  if (!app) return 'noapp';
  // A saved YouTube TV channel link (tv.youtube.com/watch/ID) opens that channel directly: Roku deep link
  const yid = ytId(g.link.url);
  if (yid && /youtube tv/i.test(app.name)) {
    await ecp(`launch/${app.id}?contentId=${encodeURIComponent(yid)}&mediaType=live`, 'POST');
    roku.game = { id: g.id, app: app.id };
    return 'channel';
  }
  await ecp('launch/' + app.id, 'POST');
  roku.game = { id: g.id, app: app.id };
  return 'opened';
}
const ytId = u => { const m = /tv\.youtube\.com\/watch\/([\w-]+)/.exec(u || ''); return m && m[1]; };
async function rokuTryLink(url) {   // /setup "Try it on the Roku"
  const id = ytId(url); if (!id) return 'notyt';
  const app = (await rokuApps()).find(a => /^youtube tv/i.test(a.name)); if (!app) return 'noapp';
  await ecp(`launch/${app.id}?contentId=${encodeURIComponent(id)}&mediaType=live`, 'POST');
  return 'sent';
}

// ---------- web server ----------
const FILES = { '/': ['remote.html', 'text/html; charset=utf-8'], '/index.html': ['remote.html', 'text/html; charset=utf-8'],
  '/setup': ['setup.html', 'text/html; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'], '/icon.png': ['icon.png', 'image/png'] };
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS }); res.end(JSON.stringify(o)); };
const body = req => new Promise(r => { let s = ''; req.on('data', c => s += c); req.on('end', () => { try { r(JSON.parse(s || '{}')); } catch (e) { r({}); } }); });

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (u.pathname.startsWith('/roku/api/')) {          // her remote's "Roku" choice
      const p = u.pathname.slice(5);
      if (p === '/api/ping') return json(res, 200, { ...ME(), id: settings.id + ':roku' });
      if (p === '/api/state') { lastPoll = Date.now(); return json(res, 200, await rokuState()); }
      if (req.method === 'POST' && p === '/api/do') { const b = await body(req); return json(res, 200, { ok: true, r: await rokuDo(String(b.cmd)) }); }
      if (req.method === 'POST' && p === '/api/switch') { const b = await body(req); return json(res, 200, { ok: true, r: await rokuLaunch(String(b.id)) }); }
      if (req.method === 'POST' && p === '/api/watch') { const b = await body(req); return json(res, 200, { ok: true, r: await rokuWatch(String(b.id)) }); }
      if (p.startsWith('/api/icon/')) {
        const r = await ecp('query/icon/' + encodeURIComponent(decodeURIComponent(p.slice(10)))).catch(() => null);
        if (!r) { res.writeHead(404, CORS); return res.end(); }
        res.writeHead(200, { 'content-type': r.headers.get('content-type') || 'image/png', 'cache-control': 'max-age=86400', ...CORS });
        return res.end(Buffer.from(await r.arrayBuffer()));
      }
      u.pathname = p;                                    // scores, teams, servers: same as for the browser
    }
    if (u.pathname === '/api/ping') return json(res, 200, ME());
    if (u.pathname === '/api/servers') return json(res, 200, { servers: servers() });
    if (req.method === 'POST' && u.pathname === '/api/roku') {      // /setup: Roku IP (if it isn't found) and its name
      const b = await body(req);
      if ('ip' in b) { settings.roku = String(b.ip || '').trim() || undefined; roku.ip = settings.roku || null; roku.name = null; roku.apps = []; if (!roku.ip) ssdp(); }
      if ('name' in b) settings.rokuName = String(b.name || '').trim().slice(0, 60) || undefined;
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); announce(false);
      return json(res, 200, { ok: true, state: await rokuState() });
    }
    if (req.method === 'POST' && u.pathname === '/api/roku/trylink') { const b = await body(req); return json(res, 200, { ok: true, r: await rokuTryLink(String(b.url || '')).catch(e => e.message) }); }
    if (req.method === 'POST' && u.pathname === '/api/roku/rewindtest') {   // /setup: does the app's position follow a rewind?
      const pos = async () => { const t = Date.now(); const m = /<position>(\d+)\s*ms/.exec(await (await ecp('query/media-player')).text()); return m ? { t, p: +m[1] } : null; };
      const a = await pos().catch(() => null); if (!a) return json(res, 200, { ok: false, why: 'no position' });
      await ecp('keypress/InstantReplay', 'POST').catch(() => {});
      await sleep(4000);
      const b = await pos().catch(() => null); if (!b) return json(res, 200, { ok: false, why: 'no position after' });
      const real = (b.t - a.t) / 1000, moved = (b.p - a.p) / 1000;
      return json(res, 200, { ok: true, real: +real.toFixed(1), moved: +moved.toFixed(1), jump: +(moved - real).toFixed(1) });
    }
    if (u.pathname === '/api/roku/player') {   // /setup diagnostic: exactly what the Roku says about what's playing
      const out = {};
      for (const q of ['active-app', 'media-player']) out[q] = await ecp('query/' + q).then(r => r.text()).catch(e => 'error: ' + e.message);
      return json(res, 200, out);
    }
    if (u.pathname === '/api/roku') return json(res, 200, { ip: roku.ip, set: !!settings.roku, name: rokuLabel(), blocked: !!roku.blocked, state: await rokuState() });
    if (req.method === 'POST' && u.pathname === '/api/name') {
      const b = await body(req); settings.name = String(b.name || '').trim().slice(0, 60) || undefined;
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2)); announce(false); return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && u.pathname === '/api/forget') { const b = await body(req); delete known[b.id]; online.delete(b.id); saveKnown(); return json(res, 200, { ok: true }); }
    if (req.method === 'GET' && FILES[u.pathname]) {
      const [f, type] = FILES[u.pathname];
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      return fs.createReadStream(path.join(DIR, f)).pipe(res);
    }
    if (u.pathname === '/api/scores') return json(res, 200, await scores());
    if (u.pathname === '/api/replay') return json(res, 200, await replayScore(String(u.searchParams.get('game')), +u.searchParams.get('behind') || 0).catch(() => ({ ok: false })));
    if (u.pathname === '/api/teams') return json(res, 200, await teamGames());
    if (req.method === 'POST' && u.pathname === '/api/watch') { const b = await body(req); return json(res, 200, { ok: true, r: await watchGame(String(b.id), b.mode) }); }
    if (req.method === 'GET' && u.pathname === '/api/setup') { const w = loadWatch(); await state(); const a = lastTabs.find(t => t.active); return json(res, 200, { ...w, tv: a ? { title: a.title, url: a.url } : null }); }
    if (req.method === 'POST' && u.pathname === '/api/setup') {
      const b = await body(req), w = loadWatch(), kind = b.kind === 'teams' ? 'teams' : 'channels';
      if (!b.key) return json(res, 400, { ok: false });
      if (b.remove) delete w[kind][b.key];
      else { await state(); const a = lastTabs.find(t => t.active); const url = b.url || (a && a.url); if (!url) return json(res, 400, { ok: false, error: 'nothing on the TV' }); w[kind][b.key] = url; }
      saveWatch(w); scoreCache.at = 0; return json(res, 200, { ok: true });
    }
    if (u.pathname === '/api/state') { lastPoll = Date.now(); return json(res, 200, await state()); }
    if (u.pathname.startsWith('/api/thumb/')) {
      const t = thumbs.get(decodeURIComponent(u.pathname.slice(11)));
      if (!t) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=3600', ...CORS }); return res.end(t.buf);
    }
    if (req.method === 'POST' && u.pathname === '/api/switch') { const b = await body(req); return json(res, 200, { ok: true, r: await switchTo(String(b.id)) }); }
    if (req.method === 'POST' && u.pathname === '/api/do') {
      const b = await body(req);
      if (!ACT[b.cmd] && b.cmd !== 'volup' && b.cmd !== 'voldown') return json(res, 400, { ok: false });
      return json(res, 200, { ok: true, r: await doCmd(b.cmd) });
    }
    res.writeHead(404); res.end('not found');
  } catch (e) { json(res, 500, { ok: false, error: String(e.message || e) }); }
}).listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
  console.log('\n  TV Remote is running.');
  console.log('  On the iPad, open Safari and go to:\n');
  console.log('     http://' + os.hostname().toLowerCase() + '.local:' + PORT + '   (try this first: it stays the same)');
  for (const ip of ips) console.log('     http://' + ip + ':' + PORT + '   (this one can change)');
  console.log('\n  Then Share > Add to Home Screen. Leave this window open (minimise it is fine).\n');
});
