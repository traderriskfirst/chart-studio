// Always-on signal alerts. Run by GitHub Actions (.github/workflows/alerts.yml), not by the web page.
// Uses the page's own rules (analysis.js) and tuned settings (read from index.html), so alerts match the Trade idea box.
// It only READS prices and sends a push through ntfy.sh. It never trades.
// Secrets (GitHub > Settings > Secrets and variables > Actions): NTFY_TOPIC, CAP_ID, CAP_KEY, CAP_PW (DEMO account key).
// This repository and its logs are public: never print secrets, the topic, or account details.
const fs = require('fs');
const path = require('path');
const PA = require('./analysis.js');

// Which charts to watch
const WATCH = [
  { sym: 'XAUUSDT', name: 'GOLD', epic: 'GOLD', tf: '15m', preset: 'TUNED_GOLD', dp: 2 },
  { sym: 'BTCUSDT', name: 'BITCOIN', epic: 'BTCUSD', tf: '15m', preset: 'TUNED', dp: 0 },
];
const BARS = 3000, HTF_BARS = 1000, FRESH = 3;            // same history and freshness as the page
const HTF = { '5m': '1h', '15m': '4h', '1h': '4h', '4h': '1d' };
const RES = { '5m': 'MINUTE_5', '15m': 'MINUTE_15', '1h': 'HOUR', '4h': 'HOUR_4', '1d': 'DAY' };
const BASE = 'https://demo-api-capital.backend-capital.com/api/v1';
const STATE = process.env.STATE_FILE || path.join(__dirname, 'state', 'alerts.json');
const { NTFY_TOPIC, CAP_ID, CAP_KEY, CAP_PW } = process.env;
const TEST = process.env.TEST === 'true', DRY = process.env.DRY === 'true';

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
function grab(name) {
  const m = html.match(new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n\\});`));
  if (!m) throw new Error(`${name} not found in index.html`);
  return new Function(`return ${m[1]}`)();
}
const MARKETS = grab('MARKETS');

const get = (url, opt = {}) => fetch(url, { ...opt, signal: AbortSignal.timeout(20000) });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- prices ----------
let session = null;
async function login() {
  const r = await get(BASE + '/session', { method: 'POST', headers: { 'X-CAP-API-KEY': CAP_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: CAP_ID, password: CAP_PW, encryptedPassword: false }) });
  if (!r.ok) throw new Error(`Capital.com login failed (${r.status})`);
  session = { CST: r.headers.get('cst'), 'X-SECURITY-TOKEN': r.headers.get('x-security-token') };
}
const px = (p, k) => (p[k].bid != null ? p[k].bid : p[k].ask);
async function capital(epic, tf, total) {
  if (!session) await login();
  const sec = PA.TF_SECONDS[tf], seen = new Map();
  let to = null;
  for (let page = 0; page < 8 && seen.size < total; page++) {
    const q = to ? `&to=${new Date(to).toISOString().slice(0, 19)}` : '';
    const r = await get(`${BASE}/prices/${epic}?resolution=${RES[tf]}&max=1000${q}`, { headers: session });
    if (!r.ok) throw new Error(`Capital.com prices failed (${r.status}) for ${epic} ${tf}`);
    const rows = (await r.json()).prices || [];
    if (!rows.length) break;
    let first = Infinity;
    for (const p of rows) {
      const ms = Date.parse(p.snapshotTimeUTC + 'Z');
      first = Math.min(first, ms);
      seen.set(ms, { t: ms / 1000, o: px(p, 'openPrice'), h: px(p, 'highPrice'), l: px(p, 'lowPrice'), c: px(p, 'closePrice') });
    }
    if (to != null && first >= to) break;
    to = first - sec * 1000;
    await sleep(150);
  }
  return [...seen.values()].sort((a, b) => a.t - b.t).slice(-total);
}
// Without a Capital.com key: Binance's public data mirror (Bitcoin only, it has no gold).
async function binance(sym, tf, total) {
  let out = [], end;
  while (out.length < total) {
    const lim = Math.min(1000, total - out.length);
    const r = await get(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${lim}${end ? `&endTime=${end}` : ''}`);
    if (!r.ok) throw new Error(`Binance prices failed (${r.status}) for ${sym}`);
    const d = await r.json();
    out = d.map(k => ({ t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4] })).concat(out);
    if (d.length < lim) break;
    end = d[0][0] - 1;
  }
  return out;
}
const hasKey = !!(CAP_ID && CAP_KEY && CAP_PW);
const load = (w, tf, n) => (hasKey ? capital(w.epic, tf, n) : binance(w.sym, tf, n));

// Gold trades Sun 18:00 – Fri 17:00 New York time with a break 17:00–18:00 (same rule as the page).
const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' });
function marketClosed(sym, ms) {
  if (sym !== 'XAUUSDT') return false;
  const p = Object.fromEntries(ny.formatToParts(new Date(ms)).map(x => [x.type, x.value])), h = +p.hour, d = p.weekday;
  return d === 'Sat' || (d === 'Sun' && h < 18) || (d === 'Fri' && h >= 17) || h === 17;
}

// ---------- signal (same steps as the page's Trade idea box) ----------
function latestSignal(w, bars, hbars, now) {
  const closed = (list, tf) => list.filter(b => b.t + PA.TF_SECONDS[tf] <= now);
  const b = closed(bars, w.tf), hb = closed(hbars, HTF[w.tf]);
  if (b.length < 100) throw new Error(`Not enough candles for ${w.name}`);
  const o = { ...grab(w.preset)[w.tf], spread: MARKETS[w.sym].spread };
  const hr = PA.analyze(hb, { ...o, useZones: false, useBreakout: false, htfFilter: false }, null, HTF[w.tf]);
  const res = PA.analyze(b, o, PA.htfLookup(hb, hr.trendArr, HTF[w.tf]), w.tf);
  const info = { trend: res.trend, htf: hr.trend, last: b[b.length - 1], live: bars[bars.length - 1].c, sig: null };
  const s = res.signals[res.signals.length - 1];
  if (!s || b.length - 1 - s.i > FRESH) return info;
  // skip it if SL or TP1 was already reached, including in the candle still forming
  const later = bars.filter(x => x.t > s.t);
  if (later.some(x => (s.dir === 1 ? x.l <= s.sl || x.h >= s.tp : x.h >= s.sl || x.l <= s.tp))) return info;
  info.sig = s;
  return info;
}

// ---------- push ----------
async function push(title, message, tags, priority = 4) {
  if (DRY) { console.log(`[dry run] ${title}\n${message}`); return; }
  const r = await get('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: NTFY_TOPIC, title, message, tags, priority, click: 'https://traderriskfirst.github.io/chart-studio/' }) });
  if (!r.ok) throw new Error(`ntfy refused the message (${r.status})`);
}

function readState() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) { return {}; } }
function writeState(s) { fs.mkdirSync(path.dirname(STATE), { recursive: true }); fs.writeFileSync(STATE, JSON.stringify(s)); }

(async () => {
  if (!NTFY_TOPIC && !DRY) {
    console.log('Not set up yet: the NTFY_TOPIC secret is missing.');
    if (TEST) process.exitCode = 1;
    return;
  }
  const state = readState(), errors = [], report = [];
  state.sent ||= {}; state.checked ||= {};
  for (const w of WATCH) {
    const id = `${w.sym}-${w.tf}`, sec = PA.TF_SECONDS[w.tf], now = Date.now() / 1000;
    const candle = Math.floor(now / sec) * sec;                       // start of the candle forming now
    if (!hasKey && w.sym === 'XAUUSDT') { report.push(`${w.name}: needs the Capital.com key`); console.log(`${id}: skipped, no Capital.com key`); continue; }
    if (!TEST && !DRY && state.checked[id] === candle) { console.log(`${id}: no new candle`); continue; }
    if (!TEST && !DRY && marketClosed(w.sym, now * 1000)) { console.log(`${id}: market closed`); continue; }
    try {
      const bars = await load(w, w.tf, BARS), hbars = await load(w, HTF[w.tf], HTF_BARS);
      const r = latestSignal(w, bars, hbars, now), s = r.sig, f = p => p.toLocaleString('en-US', { minimumFractionDigits: w.dp, maximumFractionDigits: w.dp });
      const T = t => (t === 1 ? 'up' : t === -1 ? 'down' : 'unclear');
      console.log(`${id}: ${bars.length} candles, ${w.tf} ${T(r.trend)}, ${HTF[w.tf]} ${T(r.htf)}, ${s ? (s.dir === 1 ? 'BUY' : 'SELL') : 'WAIT'}`);
      report.push(`${w.name} ${f(r.live)}: ${s ? (s.dir === 1 ? 'BUY' : 'SELL') : 'WAIT'} (${w.tf} ${T(r.trend)}, ${HTF[w.tf]} ${T(r.htf)})`);
      if (s && state.sent[id] !== s.t) {
        const mins = Math.max(0, Math.round((now - s.t - sec) / 60)), side = s.dir === 1 ? 'BUY' : 'SELL';
        await push(`${side} ${w.name} ~${f(s.entry)}`,
          `SL ${f(s.sl)} | TP1 ${f(s.tp)} | TP2 ${f(s.tp2)}\nPrice now ${f(r.live)} | signal ${mins} min ago (${w.tf})\n${s.reason}` +
          `${r.htf && r.htf !== s.dir ? `\nAgainst the ${HTF[w.tf]} trend: smaller size or skip.` : ''}\nOnly if price is still near the entry. Practise on demo.`,
          [s.dir === 1 ? 'green_circle' : 'red_circle'], 5);
        state.sent[id] = s.t;
      }
      state.checked[id] = candle;                                     // only after success, so a failure is retried
    } catch (e) { errors.push(e.message); console.log(`${id}: ${e.message}`); }
  }
  if (TEST) {
    await push('Chart Studio alerts: test', [...report, ...errors.map(e => 'Problem: ' + e)].join('\n'), ['white_check_mark'], 4);
    if (errors.length) process.exitCode = 1;
  } else if (errors.length && !DRY) {
    // tell the phone about a breakage at most twice a day, and only when it lasts
    state.fails = (state.fails || 0) + 1;
    if (state.fails >= 3 && Date.now() - (state.warned || 0) > 12 * 3600e3) {
      await push('Chart Studio alerts are not working', [...new Set(errors)].join('\n') + '\nSignals may be missed until this is fixed.', ['warning'], 4);
      state.warned = Date.now();
    }
  } else if (!errors.length) state.fails = 0;
  if (!DRY) writeState(state);
})().catch(e => { console.log('Alert run failed: ' + e.message); process.exitCode = 1; });
