// Always-on signal alerts. Run by GitHub Actions (.github/workflows/alerts.yml), not by the web page.
// Uses the page's own rules (analysis.js) and tuned settings (read from index.html), so alerts match the Trade idea box.
// It only READS prices and sends a push through ntfy.sh. It never trades.
// Secrets (GitHub > Settings > Secrets and variables > Actions): NTFY_TOPIC, and optionally EQUITY for the lot size. Prices are public, no broker login is used.
// This repository and its logs are public: never print secrets, the topic, or account details.
const fs = require('fs');
const path = require('path');
const PA = require('./analysis.js');
const extras = require('./extras.js');

// Which charts to watch: 1h was the steadiest for both in the 2026-12-28 backtest; 15m added at the user's request.
// fresh = how many candles late an alert may still be sent (GitHub's checks can be 1-2 hours apart).
const WATCH = [
  { sym: 'XAUUSDT', name: 'GOLD', tf: '15m', fresh: 3, preset: 'TUNED_GOLD', dp: 2 },
  // Bitcoin only while gold is shut for New Year 2027 (user's request); ends by itself when gold reopens. Year test: 15m 28% won, PF 1.02; 1h 62% won, PF 1.45.
  { sym: 'BTCUSDT', name: 'BITCOIN', tf: '15m', fresh: 3, preset: 'TUNED', dp: 0, until: '2027-01-03T23:00:00Z', note: 'Weak chart: in a one-year test 28% of these won and it only broke even.' },
  { sym: 'XAUUSDT', name: 'GOLD', tf: '1h', fresh: 2, preset: 'TUNED_GOLD', dp: 2 },
  { sym: 'BTCUSDT', name: 'BITCOIN', tf: '1h', fresh: 2, preset: 'TUNED', dp: 0, until: '2027-01-03T23:00:00Z' },
];
const BARS = 3000, HTF_BARS = 1000;
const HTF = { '5m': '1h', '15m': '4h', '1h': '4h', '4h': '1d' };
const STATE = process.env.STATE_FILE || path.join(__dirname, 'state', 'alerts.json');
const { NTFY_TOPIC } = process.env;
const TEST = process.env.TEST === 'true', DRY = process.env.DRY === 'true';

const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
function grab(name) {
  const m = html.match(new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n\\});`));
  if (!m) throw new Error(`${name} not found in index.html`);
  return new Function(`return ${m[1]}`)();
}
const MARKETS = grab('MARKETS');

const get = (url, opt = {}) => fetch(url, { ...opt, signal: AbortSignal.timeout(20000) });
const START = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- prices (public, no key) ----------
const j = async (url, name) => { const r = await get(url); if (!r.ok) throw new Error(`${name} prices failed (${r.status})`); return r.json(); };
async function binance(sym, tf, total) {                 // Bitcoin: Binance's public data mirror
  let out = [], end;
  while (out.length < total) {
    const lim = Math.min(1000, total - out.length);
    const d = await j(`https://data-api.binance.vision/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${lim}${end ? `&endTime=${end}` : ''}`, 'Binance');
    out = d.map(k => ({ t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4] })).concat(out);
    if (d.length < lim) break;
    end = d[0][0] - 1;
  }
  return out;
}
async function okxGold(tf, total) {                      // Gold: OKX XAU contract, 100-300 candles per request
  const seen = new Map(), bar = tf.replace('h', 'H').replace('d', 'Dutc');
  let after = '';
  while (seen.size < total) {
    const d = (await j(`https://www.okx.com/api/v5/market/${after ? 'history-candles' : 'candles'}?instId=XAU-USDT-SWAP&bar=${bar}&limit=${after ? 100 : 300}${after}`, 'OKX')).data || [];
    if (!d.length) break;
    for (const k of d) seen.set(+k[0], { t: k[0] / 1000, o: +k[1], h: +k[2], l: +k[3], c: +k[4] });
    after = `&after=${d[d.length - 1][0]}`;
    await sleep(120);
  }
  return [...seen.values()].sort((x, y) => x.t - y.t).slice(-total);
}
async function gateGold(tf, total) {                     // backup for gold
  const sec = PA.TF_SECONDS[tf] || 60, seen = new Map();
  let to = Math.floor(Date.now() / 1000);
  while (seen.size < total) {
    const d = await j(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=XAU_USDT&interval=${tf}&from=${to - 999 * sec}&to=${to}`, 'Gate');
    if (!d.length) break;
    for (const k of d) seen.set(k.t, { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c });
    to = d[0].t - sec;
  }
  return [...seen.values()].sort((x, y) => x.t - y.t).slice(-total);
}
async function load(w, tf, n, src) {
  if (w.sym !== 'XAUUSDT') return binance(w.sym, tf, n);
  const b = await (src === 'Gate' ? gateGold : okxGold)(tf, n);
  return b.filter(x => !marketClosed(w.sym, x.t * 1000));   // the page drops closed-hour gold candles too
}
async function loadBoth(w) {                              // both timeframes always come from the same source
  const from = async src => [await load(w, w.tf, BARS, src), await load(w, HTF[w.tf], HTF_BARS, src), src];
  try { return await from('OKX'); }
  catch (e) { if (w.sym !== 'XAUUSDT') throw e; console.log(`${w.name}: ${e.message}, using the backup source`); return from('Gate'); }
}
// Gold trades Sun 18:00 – Fri 17:00 New York time with a break 17:00–18:00 (same rule as the page).
// The trading day starts at 18:00 the evening before, so +6 h gives its date; 1 January and 25 December have no trading.
const ny = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', hourCycle: 'h23' });
function marketClosed(sym, ms) {
  if (sym !== 'XAUUSDT') return false;
  const parts = at => Object.fromEntries(ny.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const p = parts(ms), s = parts(ms + 6 * 3600e3), h = +p.hour, d = p.weekday;
  if ((s.month === '1' && s.day === '1') || (s.month === '12' && s.day === '25')) return true;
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
  if (!s || b.length - 1 - s.i > w.fresh) return info;
  // skip it if SL or TP1 was already reached, including in the candle still forming
  const later = bars.filter(x => x.t > s.t);
  if (later.some(x => (s.dir === 1 ? x.l <= s.sl || x.h >= s.tp : x.h >= s.sl || x.l <= s.tp))) return info;
  info.sig = s;
  if (w.sym === extras.LESSON.sym && w.tf === extras.LESSON.tf) {   // lesson from past losses: a warning, the alert is still sent
    try { info.gap = extras.gapInWay(extras(b, res.pivots, o.swingLen, PA.atrArr(b), PA.TF_SECONDS[w.tf]).fvgs, s); }
    catch (e) { console.log('lesson check failed: ' + e.message); }
  }
  return info;
}

// ---------- 1-day trend (gold: a warning only, the alert is always sent) ----------
// Share of gold signals won in the one-year test (2026): [with the 1-day trend, against it]. On 15m this held for every way of
// building the daily candles (6 tried). On 1h it did not (too few trades, and it reversed with other swing settings), so 1h only shows the trend.
const DAY_TEST = { '15m': [58, 48] };
async function dayLine(w, s, src, now) {
  if (w.sym !== 'XAUUSDT') return { against: false, line: '' };
  try {
    const days = (await load(w, '1d', 450, src)).filter(x => x.t + 86400 <= now);
    if (days.length < 60) throw new Error('not enough days');
    const t = PA.analyze(days, { swingLen: grab(w.preset)[w.tf].swingLen, impulse: 1.3, rr: 1, spread: 0 }, null, '1d').trend, r = DAY_TEST[w.tf];
    const name = t === 1 ? 'UP' : t === -1 ? 'DOWN' : 'unclear';
    if (!t || t === s.dir || !r) return { against: false, line: `\n1-day trend: ${name}${t === s.dir ? ', same way as this signal' : ''}` };
    return { against: true, line: `⚠️ AGAINST THE 1-DAY TREND (${name}): better to skip this one. In a one-year test ${r[1]}% of these won and they lost money overall. With the trend, ${r[0]}% won.\n` };
  } catch (e) { console.log('1-day trend check failed: ' + e.message); return { against: false, line: '\n1-day trend: could not be checked' }; }
}

// ---------- buyers and sellers inside the signal candle (information only, never blocks an alert) ----------
async function flowLine(w, s) {
  if (w.sym !== 'XAUUSDT') return '';
  try {
    const d = (await j(`https://www.okx.com/api/v5/rubik/stat/taker-volume-contract?instId=XAU-USDT-SWAP&period=${w.tf.replace('h', 'H')}&unit=0&begin=${s.t * 1000 - 1}&end=${s.t * 1000 + 1}`, 'OKX')).data || [];
    const x = d.find(q => +q[0] === s.t * 1000), sell = x ? +x[1] : 0, buy = x ? +x[2] : 0;
    if (!(sell + buy > 0)) return '';
    const pb = Math.round(100 * buy / (sell + buy)), mine = s.dir === 1 ? pb : 100 - pb;
    return `\nInside the candle: ${pb}% buyers, ${100 - pb}% sellers (${mine >= 55 ? 'supports this signal' : mine >= 50 ? 'weak support' : 'against this signal'})`;
  } catch (e) { return ''; }
}

// ---------- trade size (same sum as the page's Trade size box) ----------
// EQUITY is an optional secret the user edits when their balance changes. It goes only into the push, never into the log.
const RISK_PCT = 1, LOT_UNITS = { XAUUSDT: 100, BTCUSDT: 1 };   // units in 1.00 lot (100 oz gold, 1 bitcoin)
function readEquity(raw) {                               // null = not set, NaN = can't be read (so never guess)
  const t = (raw || '').trim().replace(/^\$\s*/, '');
  if (!t) return null;
  return /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(t) && +t.replace(/,/g, '') > 0 ? +t.replace(/,/g, '') : NaN;
}
const EQUITY = readEquity(process.env.EQUITY);
const usd = x => '$' + x.toFixed(2);
function sizeLine(s, spread, units) {
  const perLot = (s.risk + spread) * units, min = 0.01 * perLot;
  if (EQUITY === null) return { title: '', line: `Loss at 0.01 lot: about ${usd(min)}` };
  if (Number.isNaN(EQUITY)) return { title: '', line: `Loss at 0.01 lot: about ${usd(min)}\n⚠️ Your saved equity can't be read. Save it as a plain number, like 1000` };
  const budget = EQUITY * RISK_PCT / 100, lots = Math.floor(budget / perLot * 100 + 1e-9) / 100;
  return lots >= 0.01
    ? { title: ` | ${lots.toFixed(2)} lot`, line: `YOUR SIZE: ${lots.toFixed(2)} lot max, about ${usd(lots * perLot)} loss if SL hits` }
    : { title: ' | SKIP: too big', line: `⛔ SKIP: even 0.01 lot could lose about ${usd(min)} (${(100 * min / EQUITY).toFixed(1)}% of your equity). Your limit is ${usd(budget)}` };
}

// ---------- move SL to break-even ----------
// After an alert is sent, its trade is followed until the SL or TP2 is touched. One message goes out when the profit
// reaches BE_AT x the SL distance: half way to TP1, or 40% for gold 1h. The user chose half way for gold 15m (2027-01-02),
// preferring fewer losses: in the one-year test at TP1 it made +9.0R, 0.8 made +14.8R and never moving +12.0R.
const BE_AT = { 'XAUUSDT-15m': 0.5, 'XAUUSDT-1h': 0.8, 'BTCUSDT-15m': 1.5, 'BTCUSDT-1h': 0.5 }, FOLLOW_DAYS = 5;
const beLevel = t => t.entry + t.dir * BE_AT[`${t.sym}-${t.tf}`] * t.risk;
// Walks the candles after t.seen in order. Returns 'end' (SL or TP2 touched first), 'move' or null, and updates t.
function follow(t, bars, now) {
  for (const x of bars) {
    if (x.t < t.seen) continue;
    if (t.dir === 1 ? x.l <= t.sl : x.h >= t.sl) return 'end';
    const best = t.dir === 1 ? x.h : x.l;
    if ((best - beLevel(t)) * t.dir >= 0) t.touched = true;
    if ((best - t.tp) * t.dir >= 0) t.tp1 = true;
    if (!t.touched) continue;
    if ((best - t.tp2) * t.dir >= 0) return 'end';
  }
  if (bars.length) t.seen = Math.max(t.seen, bars[bars.length - 1].t);     // the forming candle is read again next time
  if (now - t.from > FOLLOW_DAYS * 86400) return 'end';
  // price must still be well in profit, otherwise a stop at the entry would be hit at once
  return t.touched && bars.length && (bars[bars.length - 1].c - t.entry) * t.dir >= 0.4 * t.risk ? 'move' : null;
}
async function followTrades(state, errors) {
  const left = [];
  for (const t of state.open) {
    const w = WATCH.find(x => x.sym === t.sym && x.tf === t.tf), now = Date.now() / 1000;
    if (!w) continue;
    if (marketClosed(t.sym, now * 1000)) { left.push(t); continue; }
    try {
      const bars = await load(w, now - t.seen < 290 * 60 ? '1m' : '15m', 300, t.src), got = follow(t, bars, now);
      if (got === 'move') {
        const f = p => p.toLocaleString('en-US', { minimumFractionDigits: w.dp, maximumFractionDigits: w.dp });
        const live = bars[bars.length - 1].c, up = (live - t.entry) * t.dir, side = t.dir === 1 ? 'BUY' : 'SELL', toGo = (t.tp - live) * t.dir;
        await push(`MOVE SL to break-even: ${w.name} ${w.tf} ${side}`,
          `In profit by ${f(up)} points. Price now ${f(live)}\nMove your SL to YOUR entry price (the signal's was ${f(t.entry)}). If price turns back, you get out at about zero.\n` +
          `${t.tp1 || toGo <= 0 ? `TP1 ${f(t.tp)} was reached: take the profit, or hold for TP2 ${f(t.tp2)}` : `TP1 ${f(t.tp)} is ${f(toGo)} away, TP2 ${f(t.tp2)}`}\nOnly if you took this trade. A sudden jump can still close it a little below zero.`,
          ['shield'], 5, `${t.sym}-${t.tf}`);
        console.log(`${t.sym}-${t.tf}: break-even message sent`);
      } else if (got === 'end') console.log(`${t.sym}-${t.tf}: trade finished, no longer followed`);
      else left.push(t);
    } catch (e) { left.push(t); errors.push(e.message); console.log(`following ${t.sym}-${t.tf}: ${e.message}`); }
  }
  state.open = left;
}

// ---------- push ----------
async function push(title, message, tags, priority = 4, view = '') {
  if (DRY) { console.log(`[dry run] ${title}\n${message}`); return; }
  const r = await get('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: NTFY_TOPIC, title, message, tags, priority, click: 'https://traderriskfirst.github.io/chart-studio/' + (view && '?view=' + view) }) });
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
  const state = readState(), report = [];
  let errors = [];
  state.sent ||= {}; state.checked ||= {}; state.open ||= [];
  const pass = async () => { for (const w of WATCH) {
    if (w.until && Date.now() >= Date.parse(w.until)) continue;
    const id = `${w.sym}-${w.tf}`, sec = PA.TF_SECONDS[w.tf], now = Date.now() / 1000;
    const candle = Math.floor(now / sec) * sec;                       // start of the candle forming now
    if (!TEST && !DRY && (state.checked[id] === candle || now - candle < 15)) continue;   // nothing new, or the candle closed only just now
    if (!TEST && !DRY && marketClosed(w.sym, now * 1000)) { console.log(`${id}: market closed`); continue; }
    try {
      const [bars, hbars, src] = await loadBoth(w);
      const r = latestSignal(w, bars, hbars, now), s = r.sig, f = p => p.toLocaleString('en-US', { minimumFractionDigits: w.dp, maximumFractionDigits: w.dp });
      const T = t => (t === 1 ? 'up' : t === -1 ? 'down' : 'unclear');
      console.log(`${id}: ${bars.length} candles, ${w.tf} ${T(r.trend)}, ${HTF[w.tf]} ${T(r.htf)}, ${s ? (s.dir === 1 ? 'BUY' : 'SELL') : 'WAIT'}`);
      report.push(`${w.name} ${f(r.live)}: ${s ? (s.dir === 1 ? 'BUY' : 'SELL') : 'WAIT'} (${w.tf} ${T(r.trend)}, ${HTF[w.tf]} ${T(r.htf)})`);
      if (s && state.sent[id] !== s.t) {
        const mins = Math.max(0, Math.round((now - s.t - sec) / 60)), side = s.dir === 1 ? 'BUY' : 'SELL';
        const gold = w.sym === 'XAUUSDT', size = sizeLine(s, MARKETS[w.sym].spread, LOT_UNITS[w.sym]), wide = s.risk > 30 && gold ? '\n⚠️ WIDE STOP' : '';
        const lesson = r.gap ? `⚠️ LESSON: unfilled price gap ${f(r.gap.bot)}-${f(r.gap.top)} between entry and SL. In a one-year test ${extras.LESSON.withGap}% of these won, the others ${extras.LESSON.without}%. Better to skip.\n` : '';
        const day = await dayLine(w, s, src, now);
        await push(`${r.gap || day.against ? '⚠️ ' : ''}${side} ${w.name} ${w.tf} ~${f(s.entry)}${size.title}`,
          `${day.against ? day.line : ''}${lesson}${size.line}\nSL ${f(s.sl)} | TP1 ${f(s.tp)} | TP2 ${f(s.tp2)}\nFrom YOUR entry: SL ${f(Math.abs(s.entry - s.sl))} away, TP1 ${f(Math.abs(s.tp - s.entry))} away, TP2 ${f(Math.abs(s.tp2 - s.entry))} away${wide}\nPrice now ${f(r.live)} | signal ${mins} min ago (${w.tf})\n${s.reason}${day.against ? '' : day.line}${await flowLine(w, s)}` +
          `${r.htf && r.htf !== s.dir ? `\nAgainst the ${HTF[w.tf]} trend: smaller size or skip.` : ''}${w.note ? '\n' + w.note : ''}\nAt about ${f(beLevel({ ...s, sym: w.sym, tf: w.tf }))} you get a message to move SL to break-even.\nOnly if price is still near the entry. Practise on demo.`,
          [s.dir === 1 ? 'green_circle' : 'red_circle'], 5, id);   // tap opens this market and timeframe
        state.sent[id] = s.t;
        state.open.push({ sym: w.sym, tf: w.tf, src, dir: s.dir, entry: s.entry, sl: s.sl, tp: s.tp, tp2: s.tp2, risk: s.risk, from: now, seen: Math.floor(now / 60) * 60 });
      }
      state.checked[id] = candle;                                     // only after success, so a failure is retried
    } catch (e) { errors.push(e.message); console.log(`${id}: ${e.message}`); }
  } };
  await pass();
  if (!DRY) {
    await followTrades(state, errors);
    // While a trade is open, stay and look once a minute until the next timer run; new candles are still checked.
    const until = START + 13 * 60e3;
    while (!TEST && state.open.length && state.open.some(t => !marketClosed(t.sym, Date.now())) && Date.now() + 60e3 < until) {
      writeState(state); await sleep(60e3);
      errors = [];                                                    // only the newest look decides whether something is broken
      await pass(); await followTrades(state, errors);
    }
  }
  if (TEST) {
    await push('Chart Studio alerts: test', [...report, EQUITY === null ? 'Lot size: off (no equity saved yet)' : Number.isNaN(EQUITY) ? 'Lot size: your saved equity can\'t be read. Save a plain number, like 1000' : `Lot size: on, risking up to ${usd(EQUITY * RISK_PCT / 100)} per trade (${RISK_PCT}%)`, ...errors.map(e => 'Problem: ' + e)].join('\n'), ['white_check_mark'], 4);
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
