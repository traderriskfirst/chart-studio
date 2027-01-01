// Extra chart reading: liquidity sweeps, fair value gaps (FVG) and the OTE / 50% retracement of the current leg.
// Information only: the signals come from analysis.js and never use anything in this file.
// Like analysis.js, it walks the closed candles one by one using only what was known at each candle.
(function (root) {
  const FVG_MIN_ATR = 0.25;   // smaller gaps are noise

  // b: closed candles, pivots: swings from PA.analyze, L: swing length, atr: PA.atrArr(b), sec: candle length in seconds
  function extras(b, pivots, L, atr, sec) {
    const sweeps = [], fvgs = [], confirmed = new Map();
    for (const p of pivots) { const k = p.i + L; if (!confirmed.has(k)) confirmed.set(k, []); confirmed.get(k).push(p); }
    let H = null, Lo = null, trend = 0, leg = null;   // H / Lo: the last swing with its broken / swept state
    for (let k = 0; k < b.length; k++) {
      const c = b[k];
      for (const p of confirmed.get(k) || []) {
        const s = { i: p.i, p: p.p, broken: false, swept: false };
        if (p.type === 'H') H = s; else Lo = s;
      }

      // sweep: the wick takes the last swing but the candle closes back inside (marked once per swing)
      if (H && !H.broken && !H.swept && c.h > H.p && c.c < H.p) { H.swept = true; sweeps.push({ i: k, fromI: H.i, level: H.p, side: 'high' }); }
      if (Lo && !Lo.broken && !Lo.swept && c.l < Lo.p && c.c > Lo.p) { Lo.swept = true; sweeps.push({ i: k, fromI: Lo.i, level: Lo.p, side: 'low' }); }

      // the current leg: from the swing before the break to the furthest price since
      if (trend === 1 && leg) leg.hi = Math.max(leg.hi, c.h);
      if (trend === -1 && leg) leg.lo = Math.min(leg.lo, c.l);
      if (H && !H.broken && c.c > H.p) { H.broken = true; trend = 1; leg = Lo ? { dir: 1, lo: Lo.p, hi: c.h, i: Lo.i } : null; }
      if (Lo && !Lo.broken && c.c < Lo.p) { Lo.broken = true; trend = -1; leg = H ? { dir: -1, hi: H.p, lo: c.l, i: H.i } : null; }

      // fair value gaps: ended once price has traded through the whole gap
      for (const g of fvgs) if (g.endI == null && (g.dir === 1 ? c.l <= g.bot : c.h >= g.top)) g.endI = k;
      if (k >= 2 && c.t - b[k - 2].t === 2 * sec) {   // three candles in a row, so a weekend gap is not counted
        const a = b[k - 2], min = FVG_MIN_ATR * atr[k];
        if (c.l - a.h > 0 && c.l - a.h >= min) fvgs.push({ i: k - 2, dir: 1, top: c.l, bot: a.h, endI: null });
        if (a.l - c.h > 0 && a.l - c.h >= min) fvgs.push({ i: k - 2, dir: -1, top: a.l, bot: c.h, endI: null });
      }
    }
    if (leg) {
      const r = leg.hi - leg.lo, at = x => leg.dir === 1 ? leg.hi - r * x : leg.lo + r * x;
      leg.half = at(0.5);
      leg.oteTop = Math.max(at(0.62), at(0.79)); leg.oteBot = Math.min(at(0.62), at(0.79));
    }
    return { sweeps, fvgs, leg, trend };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = extras; else root.extras = extras;
})(typeof window !== 'undefined' ? window : globalThis);
