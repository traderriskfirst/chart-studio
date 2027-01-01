// Price-action rules shared by the chart page (browser) and the tuning script (Node).
// Swings, break of structure (BOS/CHoCH), supply & demand zones, signals and a backtest.
(function (root) {
  const TF_SECONDS = { '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800 };

  function atrArr(b, n = 14) {
    const a = []; let prev = null;
    for (let i = 0; i < b.length; i++) {
      const tr = i ? Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c)) : b[i].h - b[i].l;
      prev = prev == null ? tr : (prev * (n - 1) + tr) / n;
      a.push(prev);
    }
    return a;
  }

  // Returns fn(t) -> trend (1 / -1 / 0) of the higher timeframe as known at time t
  // (only higher-timeframe candles that had already CLOSED by t count).
  function htfLookup(htfBars, htfTrendArr, htfTf) {
    const sec = TF_SECONDS[htfTf];
    return t => {
      let lo = 0, hi = htfBars.length - 1, ans = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (htfBars[m].t + sec <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
      return ans < 0 ? 0 : htfTrendArr[ans];
    };
  }

  // Walks the closed candles one by one using only what was known at each candle
  // (a swing is confirmed swingLen candles after it forms), so the backtest has no look-ahead.
  // Options: swingLen, impulse, rr, spread, useZones, useBreakout, htfFilter, minRiskAtr, maxRiskAtr,
  // stopCapAtr (a wider structural stop is pulled in to this many ATR; the signal itself is kept).
  // htfTrendAt: optional fn(time) -> bigger-timeframe trend; with htfFilter only trades in that direction.
  function analyze(b, o, htfTrendAt, tf) {
    const L = o.swingLen, atr = atrArr(b), n = b.length;
    const minR = o.minRiskAtr ?? 0.3, maxR = o.maxRiskAtr ?? 4;
    const closeSec = TF_SECONDS[tf] || 0;
    const pivots = [], zones = [], bos = [], signals = [], trendArr = new Array(n);
    let lastH = null, lastL = null, prevH = null, prevL = null, trend = 0;

    const addSignal = (k, dir, entry, sl, reason) => {
      const A = atr[k]; let risk = (entry - sl) * dir;
      if (!(risk > minR * A && risk < maxR * A)) return;
      if (risk < 2 * (o.spread || 0)) return;            // stop too tight: the spread alone would eat it
      if (o.htfFilter && htfTrendAt && htfTrendAt(b[k].t + closeSec) !== dir) return;
      if (signals.length && signals[signals.length - 1].i === k) return;
      if (o.stopCapAtr && risk > o.stopCapAtr * A) { risk = o.stopCapAtr * A; sl = entry - dir * risk; }
      signals.push({ i: k, t: b[k].t, dir, entry, sl, risk,
        tp: entry + dir * o.rr * risk, tp2: entry + dir * (o.rr + 1) * risk, reason });
    };

    for (let k = 0; k < n; k++) {
      const bar = b[k], A = atr[k];

      // 1) confirm the swing that is now L candles old
      const i = k - L;
      if (i >= L) {
        let isH = true, isL = true;
        for (let j = i - L; j <= i + L; j++) {
          if (j === i) continue;
          if (b[j].h >= b[i].h) isH = false;
          if (b[j].l <= b[i].l) isL = false;
        }
        if (isH) { const p = { i, t: b[i].t, type: 'H', p: b[i].h, label: prevH == null ? 'H' : (b[i].h > prevH ? 'HH' : 'LH'), broken: false };
                   pivots.push(p); prevH = b[i].h; lastH = p; }
        if (isL) { const p = { i, t: b[i].t, type: 'L', p: b[i].l, label: prevL == null ? 'L' : (b[i].l > prevL ? 'HL' : 'LL'), broken: false };
                   pivots.push(p); prevL = b[i].l; lastL = p; }
      }

      // 2) break of structure: a candle CLOSES beyond the last swing
      if (lastH && !lastH.broken && bar.c > lastH.p) {
        lastH.broken = true;
        const was = trend; trend = 1;
        bos.push({ i: k, fromI: lastH.i, level: lastH.p, dir: 1, kind: was === -1 ? 'CHoCH' : 'BOS' });
        if (o.useBreakout && was === 1 && lastL) addSignal(k, 1, bar.c, lastL.p - 0.1 * A, 'Break of structure up (trend continuation)');
        if (o.useChoch && was === -1 && lastL) addSignal(k, 1, bar.c, lastL.p - 0.1 * A, 'Change of character up (trend reversal)');
      }
      if (lastL && !lastL.broken && bar.c < lastL.p) {
        lastL.broken = true;
        const was = trend; trend = -1;
        bos.push({ i: k, fromI: lastL.i, level: lastL.p, dir: -1, kind: was === 1 ? 'CHoCH' : 'BOS' });
        if (o.useBreakout && was === -1 && lastH) addSignal(k, -1, bar.c, lastH.p + 0.1 * A, 'Break of structure down (trend continuation)');
        if (o.useChoch && was === 1 && lastH) addSignal(k, -1, bar.c, lastH.p + 0.1 * A, 'Change of character down (trend reversal)');
      }

      // 3) zone retests (first touch only) and invalidation
      for (const z of zones) {
        if (z.endI != null || z.i >= k) continue;
        if (z.type === 'demand') {
          if (bar.c < z.bot) { z.endI = k; continue; }
          if (bar.l <= z.top) {
            if (o.useZones && !z.used && trend === 1 && bar.c > bar.o && bar.c >= z.bot) addSignal(k, 1, bar.c, z.bot - 0.2 * A, 'Bounce from a fresh demand zone (with the trend)');
            z.used = true;
          }
        } else {
          if (bar.c > z.top) { z.endI = k; continue; }
          if (bar.h >= z.bot) {
            if (o.useZones && !z.used && trend === -1 && bar.c < bar.o && bar.c <= z.top) addSignal(k, -1, bar.c, z.top + 0.2 * A, 'Rejection from a fresh supply zone (with the trend)');
            z.used = true;
          }
        }
      }

      // 4) new zone: the base candle right before an impulse candle
      const body = Math.abs(bar.c - bar.o), range = bar.h - bar.l || 1e-9;
      if (k >= 1 && A > 0 && body > o.impulse * A && body / range > 0.55) {
        const base = b[k - 1], up = bar.c > bar.o;
        const baseImpulse = Math.abs(base.c - base.o) > o.impulse * A && (base.c > base.o) === up;
        if (!baseImpulse) {
          const z = up
            ? { type: 'demand', bot: Math.min(base.l, bar.l), top: Math.max(base.o, base.c) }
            : { type: 'supply', top: Math.max(base.h, bar.h), bot: Math.min(base.o, base.c) };
          if (z.top - z.bot < 0.15 * A) { if (up) z.top = z.bot + 0.15 * A; else z.bot = z.top - 0.15 * A; }
          const same = zones.find(x => x.endI == null && x.type === z.type && x.bot <= z.top && z.bot <= x.top);
          if (same) { same.top = Math.max(same.top, z.top); same.bot = Math.min(same.bot, z.bot); }
          else zones.push(Object.assign(z, { i: k - 1, t: base.t, endI: null, used: false }));
        }
      }
      trendArr[k] = trend;
    }
    return { pivots, zones, bos, signals, trend, trendArr, atr: atr[n - 1], lastH, lastL };
  }

  // One trade at a time, entry at the signal candle's close, stop checked first if both are hit in one candle.
  function backtest(b, signals, spread, fromI = 0, toI = b.length) {
    const byI = new Map(signals.map(s => [s.i, s]));
    const trades = []; let open = null;
    for (let k = fromI; k < toI; k++) {
      const bar = b[k];
      if (open && k > open.i) {
        const d = open.dir;
        const hitSL = d === 1 ? bar.l <= open.sl : bar.h >= open.sl;
        const hitTP = d === 1 ? bar.h >= open.tp : bar.l <= open.tp;
        if (hitSL || hitTP) {
          const exit = hitSL ? open.sl : open.tp;
          trades.push({ ...open, exitI: k, exitT: bar.t, exit, result: hitSL ? 'SL' : 'TP', r: ((exit - open.entry) * d - spread) / open.risk });
          open = null;
        }
      }
      if (!open && byI.has(k)) open = byI.get(k);
    }
    return { trades, open, stats: stats(trades.map(t => t.r)) };
  }

  function stats(rs) {
    const wins = rs.filter(r => r > 0), losses = rs.filter(r => r <= 0);
    let streak = 0, maxStreak = 0, eq = 1, peak = 1, maxDD = 0;
    for (const r of rs) {
      streak = r <= 0 ? streak + 1 : 0; maxStreak = Math.max(maxStreak, streak);
      eq *= 1 + 0.01 * r; peak = Math.max(peak, eq); maxDD = Math.max(maxDD, (peak - eq) / peak);
    }
    const sumW = wins.reduce((a, x) => a + x, 0), sumL = -losses.reduce((a, x) => a + x, 0);
    return { n: rs.length, winRate: rs.length ? wins.length / rs.length : 0, netR: sumW - sumL,
             pf: sumL ? sumW / sumL : (sumW ? Infinity : 0), avgR: rs.length ? (sumW - sumL) / rs.length : 0,
             maxStreak, eqPct: (eq - 1) * 100, maxDDPct: maxDD * 100 };
  }

  const api = { TF_SECONDS, atrArr, analyze, backtest, stats, htfLookup };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.PA = api;
})(typeof window !== 'undefined' ? window : globalThis);
