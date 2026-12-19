// Backtest: replays the bot's strategy on real Binance history and compares settings.
// Run it from GitHub Actions (Actions tab, backtest, Run workflow). It sends the result to Telegram.
// It tests the SAME code as scanner.js, with 1-minute candles for exact fills, fees and slippage included.
const fs = require('fs'), cp = require('child_process');

const DAYS = +(process.env.BT_DAYS || 60);
const SYMS = (process.env.SYMS || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim()).filter(Boolean);
const TF = process.env.BT_TF || '15m';
const TFMS = { '5m': 3e5, '15m': 9e5, '1h': 36e5 }[TF] || 9e5;
const FEE = (+(process.env.FEE_PCT || 0.06)) / 100;     // round-trip fees + slippage, as a share of the entry price
const MINSCORE = +(process.env.MIN || 70);
const MAXDAY = +(process.env.MAX_TRADES_PER_DAY || 3);
const TZ = process.env.BT_TZ || 'Asia/Kolkata';
const CUT = +(process.env.CUTOFF_HOUR || 21);
const DATA = process.env.BT_DATA || '/tmp/bt-data.json';
const HOSTS = ['data-api.binance.vision', 'api.binance.com', 'api.binance.us'];
const STEP = { '1m': 6e4, '15m': 9e5, '5m': 3e5, '1h': 36e5 };

// ---------- data ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(path) {
  const errs = [];
  for (let attempt = 0; attempt < 5; attempt++) {          // retry with a growing pause: Binance sometimes says "slow down"
    for (const h of HOSTS) {
      try {
        const r = await fetch(`https://${h}${path}`);
        if (!r.ok) throw new Error(`${h} HTTP ${r.status}`);
        return await r.json();
      } catch (e) { errs.push(e.message); }
    }
    await sleep((attempt + 1) * 2500);
  }
  throw new Error('Binance data download failed: ' + [...new Set(errs)].slice(0, 4).join('; '));
}
async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const j = i++; out[j] = await fn(items[j]); } }));
  return out;
}
async function range(sym, interval, start, end, conc) {
  const chunk = STEP[interval] * 1000, starts = [];
  for (let t = start; t < end; t += chunk) starts.push(t);
  let done = 0;
  const parts = await pool(starts, conc || 1, async t => {
    const rows = (await get(`/api/v3/klines?symbol=${sym}&interval=${interval}&startTime=${t}&limit=1000`)).map(x => [x[0], +x[1], +x[2], +x[3], +x[4]]);
    if (++done % 25 === 0) console.log(`  ${sym} ${interval}: ${done}/${starts.length} requests`);
    await sleep(200);                                        // be gentle with the API (stays well under Binance limits)
    return rows;
  });
  const out = []; let last = -1;
  for (const p of parts) for (const x of p) if (x[0] > last && x[0] < end) { out.push(x); last = x[0]; }
  return out;
}
async function download() {
  const end = Math.floor(Date.now() / 36e5) * 36e5;           // last full hour
  const tStart = end - DAYS * 864e5, warm = tStart - 16 * 864e5;
  const data = { tStart, end, tf: TF };
  for (const sym of SYMS) {
    console.log('downloading', sym, '...');
    data[sym] = {
      m15: await range(sym, TF, warm, end),
      h1: await range(sym, '1h', warm, end),
      m1: await range(sym, '1m', tStart, end, 2)
    };
    console.log(`  ${sym}: ${data[sym].m15.length} x ${TF}, ${data[sym].h1.length} x 1h, ${data[sym].m1.length} x 1m`);
  }
  fs.writeFileSync(DATA, JSON.stringify(data));
}

// ---------- replay (runs in a child process so each setting loads scanner.js with its own switches) ----------
function localHour(ms) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hour: '2-digit', hour12: false }).formatToParts(new Date(ms));
  return parseInt(f.find(p => p.type === 'hour').value, 10) % 24;
}
function child() {
  const m = require('./scanner.js');
  const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const S = {};
  for (const sym of SYMS) {
    const d = data[sym];
    S[sym] = { c: d.m15.map(a => ({ t: a[0], o: a[1], h: a[2], l: a[3], c: a[4] })), h1: d.h1.map(a => ({ t: a[0], o: a[1], h: a[2], l: a[3], c: a[4] })),
      m1: d.m1.map(a => ({ t: a[0], h: a[2], l: a[3] })), hp: 0, mp: 0, seen: new Set() };
  }
  const base = S[SYMS[0]].c, trades = [], perDay = new Map(), seedOrders = [];
  const capRaw = process.env.MAX_SAME_DIR, CAP = capRaw === undefined || capRaw === '' ? 2 : +capRaw, book = []; // same-direction cap across coins, like the live bot (0 = off)
  let cancelled = 0, unresolved = 0;
  let i0 = 300; while (i0 < base.length && base[i0].t < data.tStart) i0++;
  for (let i = i0; i < base.length; i++) {
    const now = base[i].t + TFMS;
    const day = m.tradingDay(now, TZ), hr = localHour(now);
    const open = hr >= 5 && hr < CUT;
    for (const sym of SYMS) {
      const s = S[sym];
      if (!s.c[i] || s.c[i].t !== base[i].t) continue;
      while (s.hp < s.h1.length && s.h1[s.hp].t + 36e5 <= now) s.hp++;
      while (s.mp < s.m1.length && s.m1[s.mp].t < now) s.mp++;
      if (!open || (perDay.get(day) || 0) >= MAXDAY) continue;      // same gates as the live bot
      const px = s.c[i].c, all = s.c.slice(i - 299, i + 1).concat([{ t: now, o: px, h: px, l: px, c: px }]);
      const res = m.analyze(all, new Date(now), s.h1.slice(Math.max(0, s.hp - 250), s.hp), TZ), x = res.sig;
      if (!x || !x.live || x.sc < MINSCORE) continue;
      const id = `${sym}|${x.dir}|${x.t}`;
      if (s.seen.has(id)) continue;
      if (CAP > 0 && book.filter(b => b.dir === x.dir && b.from <= now && now < b.to).length >= CAP) continue; // risk desk: retried next candle
      s.seen.add(id);
      const o = { id, sym, dir: x.dir, en: x.en, sl: x.sl, tp: x.tp, rr: Math.abs(x.tp - x.en) / Math.abs(x.en - x.sl), created: now, tf: TF, st: 'PENDING' };
      perDay.set(day, (perDay.get(day) || 0) + 1);
      m.evalOrder(o, s.m1.slice(s.mp, s.mp + 20000));
      book.push({ dir: o.dir, from: now, to: (o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE' || o.st === 'CANCELLED') && o.closeT ? o.closeT : Infinity });
      if (o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE') {
        const r0 = Math.abs(o.en - (o.sl0 !== undefined ? o.sl0 : o.sl));       // original risk, even if the stop moved to breakeven
        const cost = (FEE * o.en) / r0, net = o.r - cost;   // costs expressed in R
        trades.push({ sym, dir: o.dir, t: now, win: o.st === 'WIN', r: o.r, net, cost, stop: r0 / o.en });
        if (o.st !== 'BE') seedOrders.push({ sym, dir: o.dir, kind: x.kind && x.kind !== 'smc' ? x.kind : undefined, sc: x.sc, rr: Math.round(o.rr * 100) / 100, st: o.st, closeT: o.closeT || now });
      } else if (o.st === 'CANCELLED') cancelled++; else unresolved++;
    }
  }
  if (process.env.SEED_OUT) fs.writeFileSync(process.env.SEED_OUT, JSON.stringify({ made: data.end, days: DAYS, tf: TF, orders: seedOrders }));
  console.log('@@RESULT@@' + JSON.stringify(stats(trades, data.tStart, data.end, DAYS, cancelled, unresolved)));
}
function stats(trades, t0, t1, days, cancelled, unresolved) {
  const n = trades.length, sum = a => a.reduce((x, y) => x + y, 0);
  if (!n) return { n: 0, cancelled, unresolved };
  const nets = trades.map(t => t.net), gp = sum(nets.filter(v => v > 0)), gl = -sum(nets.filter(v => v < 0));
  let cum = 0, peak = 0, dd = 0, st = 0, ms = 0;
  for (const t of trades) { cum += t.net; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); if (t.win) st = 0; else { st++; ms = Math.max(ms, st); } }
  const mean = sum(nets) / n, sd = n > 1 ? Math.sqrt(sum(nets.map(v => (v - mean) ** 2)) / (n - 1)) : 0, tScore = sd ? mean / (sd / Math.sqrt(n)) : 0;
  const mid = (t0 + t1) / 2, a = trades.filter(t => t.t < mid), b = trades.filter(t => t.t >= mid);
  const avg = x => x.length ? sum(x.map(t => t.net)) / x.length : null;
  const coins = {}; for (const t of trades) (coins[t.sym] = coins[t.sym] || []).push(t.net);
  return { n, gross: sum(trades.map(t => t.r)) / n, cost: sum(trades.map(t => t.cost)) / n, stop: 100 * sum(trades.map(t => t.stop)) / n, win: 100 * trades.filter(t => t.win).length / n, avgR: sum(nets) / n, pf: gl ? gp / gl : 99, totalR: sum(nets), maxDD: dd, streak: ms, tScore, perDay: n / days,
    firstHalf: { n: a.length, avgR: avg(a) }, secondHalf: { n: b.length, avgR: avg(b) },
    coins: Object.fromEntries(Object.entries(coins).map(([k, v]) => [k, { n: v.length, avgR: sum(v) / v.length }])), cancelled, unresolved };
}

// ---------- compare settings ----------
// The first seven rows are the original comparison. They run on the OLD book (old scoring, no same-direction cap, no new gates)
// so their numbers stay reproducible. The last three rows each switch on one new tool against that baseline.
const OLD = { LEGACY_SCORE: '1', PLAYBOOKS: 'smc', MAX_SAME_DIR: '0', HTF_ONLY: 'off', DAILY_LOSS_R: '', MAX_HEAT_R: '', BE_AT_R: '', NEWS_BLACKOUT: '' };
const CONFIGS = [
  { name: 'Current: key levels only, ADX 20+', env: {} },
  { name: 'Levels off, ADX 25+, 3R target', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '25', MIN_RR: '3' } },
  { name: 'Same + stop at least 0.3% of price', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '25', MIN_RR: '3', MIN_STOP_PCT: '0.3' } },
  { name: 'Same + stop at least 0.5% of price', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '25', MIN_RR: '3', MIN_STOP_PCT: '0.5' } },
  { name: 'Same + stop 0.5%+, 4R target', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '25', MIN_RR: '4', MIN_STOP_PCT: '0.5' } },
  { name: 'Stop 0.5%+, ADX 30+, 3R target', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '30', MIN_RR: '3', MIN_STOP_PCT: '0.5' } },
  { name: 'Stop 0.5%+, 3R, killzones only', env: { REQUIRE_LEVEL: 'off', ADX_MIN: '25', MIN_RR: '3', MIN_STOP_PCT: '0.5', KILLZONE_ONLY: 'on' } }
].map(c => ({ ...c, env: { ...OLD, ...c.env } })).concat([
  { name: 'Baseline + premium/discount score', env: { ...OLD, PD_ONLY: '1' } },
  { name: 'Baseline + same-direction cap 2', env: { ...OLD, MAX_SAME_DIR: '2' } },
  { name: 'Baseline + breakeven at 1R', env: { ...OLD, BE_AT_R: '1' } },
  { name: 'Baseline + trend pullback setups', env: { ...OLD, PLAYBOOKS: 'smc,pull' } },
  { name: 'Baseline + Asia sweep (London) setups', env: { ...OLD, PLAYBOOKS: 'smc,sess' } },
  { name: 'Baseline + box breakout setups', env: { ...OLD, PLAYBOOKS: 'smc,box' } },
  { name: 'Baseline + all extra setup types', env: { ...OLD, PLAYBOOKS: 'smc,pull,sess,box' } }
]);
function runChild(cfg) {
  return new Promise(res => {
    const p = cp.spawn(process.execPath, [__filename, '--child'], { env: { ...process.env, ...cfg.env, BT_DATA: DATA } });
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', () => { const m = out.match(/@@RESULT@@(.*)/); res(m ? JSON.parse(m[1]) : { error: (err || out).slice(0, 200) }); });
  });
}
const f = (v, d = 2) => v == null ? 'n/a' : (v >= 0 ? '+' : '') + v.toFixed(d);
async function seedMain() { // node backtest.js --seed : build seed-trades.json for the bot's self-learning from the live settings
  const out = process.env.SEED_FILE || 'seed-trades.json';
  console.log(`Learning seed: ${SYMS.join(', ')} on ${TF}, last ${DAYS} days`);
  if (!fs.existsSync(DATA) || process.env.BT_REFRESH) await download();
  const r = await runChild({ name: 'seed', env: { SEED_OUT: out } });
  if (r.error) throw new Error('seed run failed: ' + r.error);
  const seed = JSON.parse(fs.readFileSync(out, 'utf8')), E = require('./engine.js').create({}), L = E.autoLearn(seed.orders, null, Date.now(), { minN: +(process.env.LEARN_MIN_N || 20) });
  const text = `Learning seed built: ${seed.orders.length} won or lost trades from the last ${seed.days} days.\n` + (L.blocks.length
    ? 'The bot will avoid: ' + L.blocks.map(b => `${E.learnLabel(b.key)} (${b.n} trades, ${Math.round(b.winRate * 100)}% wins, needed ${Math.round(b.be * 100)}%)`).join('; ') + '.'
    : 'No group has lost clearly enough to block yet. The bot keeps taking every setup and keeps learning from live trades.');
  console.log(text);
  const TG = process.env.TG_TOKEN, CHAT = process.env.TG_CHAT;
  if (TG && CHAT) { try { await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text }) }); } catch (e) { console.log('Telegram failed', e.message); } }
}
async function main() {
  if (process.argv.includes('--child')) return child();
  if (process.argv.includes('--seed')) return seedMain();
  console.log(`Backtest: ${SYMS.join(', ')} on ${TF}, last ${DAYS} days, cost ${(FEE * 100).toFixed(2)}% per trade, max ${MAXDAY} trades/day`);
  if (!fs.existsSync(DATA) || process.env.BT_REFRESH) await download();
  const list = CONFIGS.slice(0, +(process.env.BT_LIMIT || CONFIGS.length));
  const results = await pool(list, 2, async cfg => ({ cfg, r: await runChild(cfg) }));
  const lines = [], good = [];
  results.forEach(({ cfg, r }, k) => {
    if (r.error) { lines.push(`${k + 1}. ${cfg.name}: failed (${r.error})`); return; }
    if (!r.n) { lines.push(`${k + 1}. ${cfg.name}: 0 trades`); return; }
    lines.push(`${k + 1}. ${cfg.name}\n   ${r.n} trades (${r.perDay.toFixed(2)}/day), win ${r.win.toFixed(0)}%, avg ${f(r.avgR)}R/trade, PF ${r.pf.toFixed(2)}, total ${f(r.totalR, 1)}R, worst drop ${r.maxDD.toFixed(1)}R\n   1st half ${f(r.firstHalf.avgR)}${r.firstHalf.n ? 'R' : ''} (${r.firstHalf.n} trades), 2nd half ${f(r.secondHalf.avgR)}${r.secondHalf.n ? 'R' : ''} (${r.secondHalf.n} trades)\n   before costs ${f(r.gross)}R, costs take ${r.cost.toFixed(2)}R per trade, average stop ${r.stop.toFixed(2)}% of price\n   luck check: ${r.n < 10 ? 'too few trades to judge' : 't-score ' + r.tScore.toFixed(1) + ' (2 or more = unlikely to be luck)'}`);
    if (r.n >= 40 && r.avgR > 0 && r.pf >= 1.2 && r.tScore >= 1.5 && r.firstHalf.avgR > 0 && r.secondHalf.avgR > 0) good.push({ cfg, r });
  });
  good.sort((a, b) => b.r.avgR - a.r.avgR);
  const verdict = good.length
    ? `Promising (40+ trades, profit factor 1.2+, t-score 1.5+, profitable in both halves): ${good.map(g => g.cfg.name).join('; ')}. Best: ${good[0].cfg.name} at ${f(good[0].r.avgR)}R per trade. I tested ${list.length} settings on one period, so the best one looks better than it really is. Paper trade it for a few weeks before trusting it.`
    : `No setting passed the check (40+ trades, profit factor 1.2+, t-score 1.5+, profitable in both halves). With few trades, results can be luck either way. Do not trade real money with this yet.`;
  const head = `Backtest, last ${DAYS} days, ${SYMS.map(s => s.replace('USDT', '')).join('/')} on ${TF}. R = your risk per trade; costs included.`;
  const text = [head, '', ...lines, '', verdict].join('\n');
  console.log('\n' + text);
  const TG = process.env.TG_TOKEN, CHAT = process.env.TG_CHAT;
  if (TG && CHAT) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text: text.slice(0, 4000) }) });
      console.log(r.ok ? 'Sent to Telegram.' : `Telegram error ${r.status}`);
    } catch (e) { console.log('Telegram failed', e.message); }
  }
}
main().catch(e => { console.log('fatal', e.message); process.exit(1); });
