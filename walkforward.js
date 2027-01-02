// Walk-forward and regime validation. Replays the SAME strategy code as the live bot (scanner.js / engine.js)
// on real Binance history, then asks: does each playbook keep working window after window, and in which market regimes?
// Rolling windows (default 180 days train -> 60 days test, step 30). No setting is tuned: this only measures.
// Run it from GitHub Actions (Actions tab, walkforward, Run workflow). The report goes to the log and Telegram.
const fs = require('fs');
const DAY = 864e5;
const P = {
  TRAIN: +(process.env.WF_TRAIN || 180), TEST: +(process.env.WF_TEST || 60), STEP: +(process.env.WF_STEP || 30),
  MIN_N: +(process.env.WF_MIN_N || 8),            // trades a window needs before it counts as evidence
  FEE: (+(process.env.FEE_PCT || 0.06)) / 100,    // round-trip fees + slippage, share of the entry price
  MINSCORE: +(process.env.MIN || 70), MAXDAY: +(process.env.MAX_TRADES_PER_DAY || 3),
  TZ: process.env.BT_TZ || 'Asia/Kolkata', CUT: +(process.env.CUTOFF_HOUR || 21),
  SYMS: (process.env.SYMS || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim()).filter(Boolean),
  SAME_DIR: process.env.MAX_SAME_DIR === undefined || process.env.MAX_SAME_DIR === '' ? 2 : +process.env.MAX_SAME_DIR,
};
P.DAYS = +(process.env.WF_DAYS || P.TRAIN + P.TEST + 5 * P.STEP);
const NAMES = { smc: 'Sweep + CHoCH + OB', pull: 'Trend pullback', sess: 'Session sweep', box: 'Box breakout', amd: 'Judas swing (AMD)' };

// ---------- pure helpers (unit tested) ----------
const sum = a => a.reduce((s, v) => s + v, 0);
const mean = a => a.length ? sum(a) / a.length : null;
const sd = a => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(sum(a.map(v => (v - m) ** 2)) / (a.length - 1)); };
const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

function makeWindows(t0, t1, train = 180, test = 60, step = 30) {
  const w = [];
  for (let s = t0; s + (train + test) * DAY <= t1 + 1; s += step * DAY)
    w.push({ trainFrom: s, trainTo: s + train * DAY, testFrom: s + train * DAY, testTo: s + (train + test) * DAY });
  return w;
}
// Trend vs range: Kaufman efficiency ratio of the last 48 hourly closes (net move / total path). >= 0.30 = trending.
// Volatility: mean true range of the last 24 hours vs the median of earlier 24-hour blocks. Needs about 5+ blocks of history.
function regimeOf(h1) {
  if (!h1 || h1.length < 48 + 24 * 5) return null;
  const c = h1.slice(-48).map(x => x.c); let path = 0;
  for (let i = 1; i < c.length; i++) path += Math.abs(c[i] - c[i - 1]);
  const er = path ? Math.abs(c[c.length - 1] - c[0]) / path : 0;
  const tr = k => { const r = h1[k], pc = h1[k - 1].c; return Math.max(r.h - r.l, Math.abs(r.h - pc), Math.abs(r.l - pc)) / r.c; };
  const block = end => mean(Array.from({ length: 24 }, (_, j) => tr(end - j)));
  const now = block(h1.length - 1), prev = [];
  for (let e = h1.length - 25; e >= 24 && prev.length < 30; e -= 24) prev.push(block(e));
  return { trend: er >= 0.30 ? 'trend' : 'range', vol: now > median(prev) ? 'high' : 'low', er };
}
function stat(list) {
  const n = list.length, nets = list.map(t => t.net), gp = sum(nets.filter(v => v > 0)), gl = -sum(nets.filter(v => v < 0));
  return { n, exp: n ? mean(nets) : null, win: n ? list.filter(t => t.net > 0).length / n : null, pf: gl ? gp / gl : gp > 0 ? Infinity : null };
}
// Per playbook: results in every test window, how consistent they are, and how much the train period flattered them.
function summarize(trades, windows, minN = 8) {
  const kinds = [...new Set(trades.map(t => t.kind))], inW = (l, a, b) => l.filter(t => t.t >= a && t.t < b);
  const rows = kinds.map(k => {
    const mine = trades.filter(t => t.kind === k);
    const per = windows.map(w => ({ train: stat(inW(mine, w.trainFrom, w.trainTo)), test: stat(inW(mine, w.testFrom, w.testTo)) }));
    const use = per.filter(p => p.test.n >= minN), te = use.map(p => p.test.exp), both = use.filter(p => p.train.n >= minN);
    const m = mean(te), s = sd(te), pos = te.length ? te.filter(v => v > 0).length / te.length : null;
    const row = { kind: k, name: NAMES[k] || k, trades: mine.length, windows: windows.length, usable: use.length, meanExp: m, sd: s, posShare: pos,
      worst: te.length ? Math.min(...te) : null, degradation: both.length ? mean(both.map(p => p.train.exp)) - mean(both.map(p => p.test.exp)) : null,
      robustness: use.length >= 3 ? m - 0.5 * s : null, per };
    row.verdict = use.length < 3 ? 'thin data' : pos >= 0.6 && m > 0 ? 'robust' : m > 0 ? 'mixed' : 'fragile';
    return row;
  }).sort((a, b) => (a.robustness === null) - (b.robustness === null) || (b.robustness || 0) - (a.robustness || 0));
  // honest "follow the best" check: in each window pick the playbook that did best in train, then look at its test result
  const picks = windows.map((w, i) => { const c = rows.filter(r => r.per[i].train.n >= minN && r.per[i].test.n >= minN).sort((a, b) => b.per[i].train.exp - a.per[i].train.exp)[0]; return c ? { kind: c.kind, test: c.per[i].test.exp } : null; }).filter(Boolean);
  return { rows, picks: { n: picks.length, meanTest: mean(picks.map(p => p.test)) } };
}
function byRegime(trades, windows) {
  const inTest = trades.filter(t => windows.some(w => t.t >= w.testFrom && t.t < w.testTo) && t.regime), out = [];
  for (const k of [...new Set(inTest.map(t => t.kind))]) for (const tr of ['trend', 'range']) for (const v of ['high', 'low']) {
    const s = stat(inTest.filter(t => t.kind === k && t.regime.trend === tr && t.regime.vol === v)); if (s.n) out.push({ kind: k, trend: tr, vol: v, ...s });
  }
  return out;
}

// ---------- report ----------
const f = (v, d = 2) => v == null || Number.isNaN(v) ? 'n/a' : (v >= 0 ? '+' : '') + v.toFixed(d);
const fr = v => v == null || Number.isNaN(v) ? 'n/a' : f(v) + 'R';
const pf = v => v === null ? 'n/a' : v === Infinity ? 'inf' : v.toFixed(2);
function report(trades, windows) {
  const S = summarize(trades, windows, P.MIN_N), R = byRegime(trades, windows), L = [];
  L.push(`Walk-forward: ${windows.length} windows of ${P.TRAIN}d train + ${P.TEST}d test, step ${P.STEP}d. R after costs. A window counts only with ${P.MIN_N}+ trades.`);
  L.push('', 'Playbooks ranked by robustness (average test R minus half the spread between windows):');
  S.rows.forEach((r, i) => L.push(`${i + 1}. ${r.name}: ${r.verdict.toUpperCase()}\n   ${r.usable}/${r.windows} usable windows, ${r.trades} trades, avg test ${fr(r.meanExp)} per trade, ${r.posShare === null ? 'n/a' : Math.round(r.posShare * 100) + '%'} of windows positive, worst ${fr(r.worst)}, train minus test ${fr(r.degradation)}, robustness ${fr(r.robustness)}`));
  L.push('', S.picks.n ? `Follow-the-best-of-train check: over ${S.picks.n} windows, the playbook that was best in train averaged ${fr(S.picks.meanTest)} in the test period.` : 'Follow-the-best-of-train check: not enough data.');
  L.push('', 'Regimes (test periods only; trend = efficiency ratio 0.30+, vol = vs recent median):');
  if (!R.length) L.push('   no trades fell inside the test windows');
  for (const k of [...new Set(R.map(r => r.kind))]) { L.push(NAMES[k] || k); R.filter(r => r.kind === k).forEach(r => L.push(`   ${r.trend}/${r.vol}-vol: n=${r.n}${r.n < P.MIN_N ? ' (small)' : ''}, ${fr(r.exp)}, win ${Math.round(r.win * 100)}%, PF ${pf(r.pf)}`)); }
  const ok = S.rows.filter(r => r.verdict === 'robust');
  L.push('', ok.length ? `Held up across windows: ${ok.map(r => r.name).join(', ')}.` : S.rows.every(r => r.verdict === 'thin data') ? 'Too few trades per window to judge any playbook. Use more days (WF_DAYS) or a lower WF_MIN_N.' : 'No playbook held up across windows. Do not trust any of them with real money yet.', 'Past results are not a promise. This only measures; it changes no setting.');
  return L.join('\n');
}

// ---------- data and replay (same strategy code as the live bot) ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HOSTS = ['data-api.binance.vision', 'api.binance.com', 'api.binance.us'], STEPMS = { '1m': 6e4, '15m': 9e5, '1h': 36e5 };
async function get(path) {
  const errs = [];
  for (let a = 0; a < 5; a++) { for (const h of HOSTS) { try { const r = await fetch(`https://${h}${path}`); if (!r.ok) throw new Error(`${h} HTTP ${r.status}`); return await r.json(); } catch (e) { errs.push(e.message); } } await sleep((a + 1) * 2500); }
  throw new Error('Binance data download failed: ' + [...new Set(errs)].slice(0, 4).join('; '));
}
async function range(sym, iv, start, end, conc = 1) {
  const starts = []; for (let t = start; t < end; t += STEPMS[iv] * 1000) starts.push(t);
  const parts = []; let i = 0, done = 0;
  await Promise.all(Array.from({ length: conc }, async () => { while (i < starts.length) { const j = i++; parts[j] = (await get(`/api/v3/klines?symbol=${sym}&interval=${iv}&startTime=${starts[j]}&limit=1000`)).map(x => [x[0], +x[1], +x[2], +x[3], +x[4], +x[5]]); if (++done % 50 === 0) console.log(`  ${sym} ${iv}: ${done}/${starts.length}`); await sleep(200); } }));
  const out = []; let last = -1; for (const p of parts) for (const x of p) if (x[0] > last && x[0] < end) { out.push(x); last = x[0]; }
  return out;
}
async function download() {
  const end = Math.floor(Date.now() / 36e5) * 36e5, tStart = end - P.DAYS * DAY, warm = tStart - 16 * DAY, data = { tStart, end };
  for (const sym of P.SYMS) { console.log('downloading', sym); data[sym] = { m15: await range(sym, '15m', warm, end), h1: await range(sym, '1h', warm, end), m1: await range(sym, '1m', tStart, end, 2) }; }
  return data;
}
const localHour = ms => parseInt(new Intl.DateTimeFormat('en-CA', { timeZone: P.TZ, hour: '2-digit', hour12: false }).formatToParts(new Date(ms)).find(p => p.type === 'hour').value, 10) % 24;
function replay(data, m, vp) {
  const S = {}, TFMS = 9e5, trades = [], perDay = new Map(), book = [];
  for (const sym of P.SYMS) { const d = data[sym]; S[sym] = { c: d.m15.map(a => ({ t: a[0], o: a[1], h: a[2], l: a[3], c: a[4], v: a[5] })), h1: d.h1.map(a => ({ t: a[0], o: a[1], h: a[2], l: a[3], c: a[4] })), m1: d.m1.map(a => ({ t: a[0], h: a[2], l: a[3] })), hp: 0, mp: 0, seen: new Set() }; }
  const base = S[P.SYMS[0]].c; let i0 = 300; while (i0 < base.length && base[i0].t < data.tStart) i0++;
  for (let i = i0; i < base.length; i++) {
    const now = base[i].t + TFMS, day = m.tradingDay(now, P.TZ), hr = localHour(now), open = hr >= 5 && hr < P.CUT;
    for (const sym of P.SYMS) {
      const s = S[sym]; if (!s.c[i] || s.c[i].t !== base[i].t) continue;
      while (s.hp < s.h1.length && s.h1[s.hp].t + 36e5 <= now) s.hp++;
      while (s.mp < s.m1.length && s.m1[s.mp].t < now) s.mp++;
      if (!open || (perDay.get(day) || 0) >= P.MAXDAY) continue;
      const px = s.c[i].c, all = s.c.slice(i - 299, i + 1).concat([{ t: now, o: px, h: px, l: px, c: px }]), h1 = s.h1.slice(Math.max(0, s.hp - 250), s.hp);
      const x = m.analyze(all, new Date(now), h1, P.TZ).sig; if (!x || !x.live || x.sc < P.MINSCORE) continue;
      if (vp && m.vpOk && !m.vpOk(all, x, true)) continue; // volume check on
      const id = `${sym}|${x.dir}|${x.t}`; if (s.seen.has(id)) continue;
      if (P.SAME_DIR > 0 && book.filter(b => b.dir === x.dir && b.from <= now && now < b.to).length >= P.SAME_DIR) continue;
      s.seen.add(id);
      const o = { id, sym, dir: x.dir, en: x.en, sl: x.sl, tp: x.tp, rr: Math.abs(x.tp - x.en) / Math.abs(x.en - x.sl), created: now, tf: '15m', st: 'PENDING' }; perDay.set(day, (perDay.get(day) || 0) + 1);
      m.evalOrder(o, s.m1.slice(s.mp, s.mp + 20000));
      const done = o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE';
      book.push({ dir: o.dir, from: now, to: o.closeT || Infinity });
      if (done && Number.isFinite(o.r)) { const r0 = Math.abs(o.en - (o.sl0 !== undefined ? o.sl0 : o.sl)), cost = P.FEE * o.en / r0; trades.push({ sym, kind: x.kind || 'smc', t: now, r: o.r, net: o.r - cost, regime: regimeOf(h1) }); }
    }
  }
  return trades;
}
async function main() {
  const data = process.env.WF_DATA && fs.existsSync(process.env.WF_DATA) ? JSON.parse(fs.readFileSync(process.env.WF_DATA, 'utf8')) : await download();
  const scn = require('./scanner.js'), trades = replay(data, scn), tradesVP = process.env.WF_VP === 'off' ? null : replay(data, scn, true), windows = makeWindows(data.tStart, data.end, P.TRAIN, P.TEST, P.STEP);
  console.log(`${trades.length} trades replayed.`);
  const d10 = ms => new Date(ms).toISOString().slice(0, 10), mon = {}; trades.forEach(t => { const k = d10(t.t).slice(0, 7); mon[k] = (mon[k] || 0) + 1; });
  const diag = ['', 'Data check:', ...P.SYMS.map(sy => `  ${sy}: 15m ${data[sy].m15.length} candles ${data[sy].m15.length ? d10(data[sy].m15[0][0]) + ' to ' + d10(data[sy].m15[data[sy].m15.length - 1][0]) : 'none'}, 1m ${data[sy].m1.length} candles ${data[sy].m1.length ? d10(data[sy].m1[0][0]) + ' to ' + d10(data[sy].m1[data[sy].m1.length - 1][0]) : 'none'}`),
    `  Trades by month: ${Object.keys(mon).sort().map(k => k + ' ' + mon[k]).join(', ') || 'none'}`].join('\n');
  const text = (windows.length ? report(trades, windows) : `Not enough history for one ${P.TRAIN}+${P.TEST} day window (have ${P.DAYS} days). Raise WF_DAYS.`) + diag;
  console.log('\n' + text);
  const vpText = tradesVP && windows.length ? 'SAME TEST WITH THE VOLUME CHECK ON (entry needs volume and the busiest price close by)\n' + report(tradesVP, windows) : '';
  if (vpText) console.log('\n' + vpText);
  const TG = process.env.TG_TOKEN, CHAT = process.env.TG_CHAT;
  if (TG && CHAT) for (const t of [text, vpText].filter(Boolean)) { try { const r = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text: t.slice(0, 3900) }) }); console.log(r.ok ? 'Sent to Telegram.' : `Telegram error ${r.status}`); } catch (e) { console.log('Telegram failed', e.message); } }
}
module.exports = { makeWindows, regimeOf, stat, summarize, byRegime, report, replay };
if (require.main === module) main().catch(e => { console.log('fatal', e.message); process.exit(1); });
