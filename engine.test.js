// Node-only test, no network: node engine.test.js   (exits 1 on any failure)
const assert = require('assert');
const { create } = require('./engine.js');
const E = create({ MIN_RR: 2 });
let fails = 0;
const test = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + e.message); } };
const T0 = Date.UTC(2026, 9, 5, 9, 0), STEP = 9e5;
const bar = (i, o, h, l, c) => ({ t: T0 + i * STEP, o, h, l, c });

// Handmade chart: swing low 98 (idx 40), swing high 104 (idx 50), sweep of 98 at idx 56 (wick 97.4, close back above),
// small bearish candle 57 = order block, strong bullish CHoCH candle 58 closing above 104, then a quiet pull back into the block.
function sweepChoch(flip) {
  const c = [];
  for (let i = 0; i < 40; i++) { const b = 100 + Math.sin(i / 3) * 1.2; c.push(bar(i, b, b + 0.8, b - 0.8, b + 0.2)); }
  c.push(bar(40, 99, 99.4, 98, 98.6));
  for (let i = 41; i < 47; i++) c.push(bar(i, 99.5 + (i - 41) * 0.5, 100.4 + (i - 41) * 0.5, 99 + (i - 41) * 0.4, 100 + (i - 41) * 0.5));
  for (let i = 47; i < 50; i++) c.push(bar(i, 102.4, 103.2, 101.8, 102.8));
  c.push(bar(50, 103, 104, 102.5, 103.2));
  for (let i = 51; i < 56; i++) c.push(bar(i, 102 - (i - 51) * 0.8, 102.4 - (i - 51) * 0.8, 101.3 - (i - 51) * 0.8, 101.6 - (i - 51) * 0.8));
  c.push(bar(56, 99.2, 99.4, 97.4, 98.8));       // sweep: wick below 98, closes back above it
  c.push(bar(57, 99.1, 99.4, 98.4, 98.7));       // bearish candle = order block
  c.push(bar(58, 98.8, 105.6, 98.6, 105.4));     // displacement: closes in the top of its range, above the 104 swing high
  for (let i = 59; i < 63; i++) c.push(bar(i, 105.2 - (i - 59) * 1.4, 105.6 - (i - 59) * 1.4, 104.4 - (i - 59) * 1.4, 104.4 - (i - 59) * 1.4));
  c.push(bar(63, 99.8, 100.2, 99.5, 99.7));     // pull-back toward the block
  c.push(bar(64, 99.7, 99.8, 99.2, 99.3));       // candle in progress (excluded from analysis, gives the price: inside the block)
  return flip ? c.map(x => ({ t: x.t, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c })) : c;
}

test('handmade sweep then CHoCH returns a LONG signal', () => {
  const r = E.analyze(sweepChoch(false), new Date(T0 + 64 * STEP), null, 'UTC'), x = r.sig;
  assert(x, 'no signal'); assert.strictEqual(x.dir, 'LONG');
  assert(x.sc >= 0 && x.sc <= 100, 'score out of range ' + x.sc);
  assert(x.en >= x.lo && x.en <= x.hi, 'entry not inside the order block');
  assert(x.sl < 97.4, 'stop not under the sweep wick');
  assert((x.tp - x.en) / (x.en - x.sl) >= 2 - 1e-9, 'target below minimum RR');
  assert(Array.isArray(x.why) && x.why.length >= 6, 'score checklist missing');
  assert(x.why.some(q => q.id === 'sweep' && q.hit), 'sweep chip missing');
  assert.strictEqual(x.st, 'IN ZONE'); assert(x.live, 'setup should be live');
});
test('mirrored chart returns a SHORT signal with stop above the sweep', () => {
  const x = E.analyze(sweepChoch(true), new Date(T0 + 64 * STEP), null, 'UTC').sig;
  assert(x && x.dir === 'SHORT'); assert(x.en >= x.lo && x.en <= x.hi); assert(x.sl > 200 - 97.4);
  assert((x.en - x.tp) / (x.sl - x.en) >= 2 - 1e-9);
});
test('displacement outside the outer 25% caps the score', () => {
  const c = sweepChoch(false); c[58] = bar(58, 98.8, 112, 98.6, 105.4); // still breaks the swing high, but closes mid-range
  const strong = E.analyze(sweepChoch(false), new Date(T0 + 64 * STEP), null, 'UTC').sig;
  const weak = E.analyze(c, new Date(T0 + 64 * STEP), null, 'UTC').sig;
  assert(strong && weak, 'both charts must give a signal'); assert.strictEqual(strong.dOuter, true); assert.strictEqual(weak.dOuter, false);
  assert(weak.sc < strong.sc, 'weak displacement should score lower'); assert(/outer 25%/.test(weak.why[0].label));
  assert.strictEqual(create({ LEGACY_SCORE: true }).analyze(c, new Date(T0 + 64 * STEP), null, 'UTC').sig.why[0].pts, 65); // old scoring ignores it
});
test('trading day starts at 05:00 local', () => {
  const ms = Date.UTC(2026, 11, 4, 23, 29); // 04:59 IST on Dec 5
  assert.strictEqual(E.tradingDay(ms, 'Asia/Kolkata'), '2026-12-04');
  assert.strictEqual(E.tradingDay(ms + 2 * 6e4, 'Asia/Kolkata'), '2026-12-05');
});
test('session ribbon: windows, time left, next killzone', () => {
  const r = E.sessionRibbon(Date.UTC(2026, 11, 5, 8, 30), 'Asia/Kolkata');
  assert.strictEqual(r.key, 'lkz'); assert.strictEqual(r.left, 90); assert(r.killzone);
  assert.strictEqual(r.nextKz.name, 'NY killzone'); assert.strictEqual(r.nextKz.inMin, 210);
  assert.strictEqual(r.segs[0].from, '05:30'); // Asia opens 00:00 UTC = 05:30 IST
});
test('breakeven moves the stop and closes at 0R', () => {
  const B = create({ BE_AT_R: 1 }), o = { dir: 'LONG', st: 'OPEN', en: 100, sl: 99, tp: 102, rr: 2, tf: '15m', created: 0 };
  assert.deepStrictEqual(B.evalOrder(o, [{ t: 1, h: 101.2, l: 100.1 }]), ['be-set']); assert.strictEqual(o.sl, 100);
  assert.deepStrictEqual(B.evalOrder(o, [{ t: 2, h: 100.5, l: 99.9 }]), ['be']); assert.strictEqual(o.st, 'BE'); assert.strictEqual(o.r, 0);
});
test('plain orders still win and lose as before', () => {
  const w = { dir: 'SHORT', st: 'PENDING', en: 100, sl: 101, tp: 98, rr: 2, tf: '15m', created: 0 };
  E.evalOrder(w, [{ t: 1, h: 100.2, l: 99.5 }, { t: 2, h: 99, l: 97.9 }]); assert.strictEqual(w.st, 'WIN'); assert.strictEqual(w.r, 2);
  const l = { dir: 'LONG', st: 'OPEN', en: 100, sl: 99, tp: 102, rr: 2, tf: '15m', created: 0 };
  E.evalOrder(l, [{ t: 1, h: 100.5, l: 98.9 }]); assert.strictEqual(l.st, 'LOSS'); assert.strictEqual(l.r, -1);
});
test('risk desk: same-direction cap, daily loss lock, heat, blackout', () => {
  const ms = Date.UTC(2026, 11, 5, 8, 0), x = { dir: 'LONG' }, open = d => ({ st: 'OPEN', dir: d });
  assert.strictEqual(E.riskBlock([open('LONG')], x, ms, 'UTC'), null);
  assert(/same-direction/.test(E.riskBlock([open('LONG'), open('LONG')], x, ms, 'UTC')));
  assert.strictEqual(create({ MAX_SAME_DIR: 0 }).riskBlock([open('LONG'), open('LONG'), open('LONG')], x, ms, 'UTC'), null);
  const lost = [{ st: 'LOSS', r: -1, closeT: ms - 36e5 }, { st: 'LOSS', r: -1, closeT: ms - 72e5 }];
  assert.strictEqual(E.riskBlock(lost, x, ms, 'UTC'), null); // lock is off by default
  assert(/loss lock/.test(create({ DAILY_LOSS_R: 2 }).riskBlock(lost, x, ms, 'UTC')));
  assert(/heat/.test(create({ MAX_HEAT_R: 1, MAX_SAME_DIR: 0 }).riskBlock([open('SHORT')], x, ms, 'UTC')));
  const NB = create({ BLACKOUTS: [{ hm: '08:10', before: 15, after: 15 }] });
  assert(/blackout/.test(NB.riskBlock([], x, ms, 'UTC'))); assert.strictEqual(NB.riskBlock([], x, ms + 3 * 36e5, 'UTC'), null);
});
test('SMT: peer that did not sweep confirms, missing data is not a failure', () => {
  const x = { pt: 10, t: 20 }, pc = []; for (let i = 8; i <= 22; i++) pc.push({ t: i, h: 101, l: i === 10 ? 98 : 99 });
  assert.strictEqual(E.smtCheck('LONG', x, pc), true);
  pc[8].l = 97; assert.strictEqual(E.smtCheck('LONG', x, pc), false);
  assert.strictEqual(E.smtCheck('LONG', x, null), null);
});
test('dealing range, BOS/CHoCH and ladder on a synthetic 1H series', () => {
  const h = []; let p = 100;
  for (let i = 0; i < 120; i++) { p += Math.sin(i / 5) * 1.5 + 0.05; h.push({ t: T0 - (120 - i) * 36e5, o: p, h: p + 1, l: p - 1, c: p + 0.2 }); }
  const dr = E.dealingRange(h); assert(dr && dr.hi > dr.lo && Math.abs(dr.eq - (dr.hi + dr.lo) / 2) < 1e-9);
  const b = E.lastBreak(h); assert(b && (b.type === 'BOS' || b.type === 'CHoCH'));
  const lad = E.ladder(h, h.at(-1).c, 1.5, T0, 'UTC'); assert(lad.length > 0);
  for (let i = 1; i < lad.length; i++) assert(lad[i].atr >= lad[i - 1].atr, 'ladder not nearest first');
  assert(typeof E.watchText(lad, h, h.at(-1).c).text === 'string');
});
// ---------- extra playbooks ----------
const bar2 = (t, o, h, l, c) => ({ t, o, h, l, c }), U = (y, m, d, h, mi) => Date.UTC(y, m - 1, d, h, mi);
function pullSeries() {
  const t0 = U(2026, 12, 7, 0, 0) - 130 * STEP, c = []; let p = 100;
  for (let i = 0; i < 125; i++) { p += 0.1; c.push(bar2(t0 + i * STEP, p - 0.05, p + 0.15, p - 0.15, p + 0.05)); }
  const b = p, n = c.length;
  c.push(bar2(t0 + n * STEP, b, b + 0.05, b - 1.5, b - 1.3));          // dips under the EMA20
  c.push(bar2(t0 + (n + 1) * STEP, b - 1.3, b - 0.1, b - 1.4, b - 0.2)); // reclaims it, strong close
  c.push(bar2(t0 + (n + 2) * STEP, b - 0.2, b - 0.15, b - 0.3, b - 0.25));
  return c;
}
function h1Up() { const o = []; let p = 90; const t0 = U(2026, 12, 7, 8, 0) - 250 * 36e5; for (let i = 0; i < 250; i++) { p += 0.05; o.push(bar2(t0 + i * 36e5, p, p + 0.1, p - 0.1, p + 0.04)); } return o; }
test('trend pullback: LONG after a dip to the EMA20 in an uptrend, stop under the dip', () => {
  const c = pullSeries(), x = create({ PLAYBOOKS: 'pull' }).analyze(c, new Date(c[c.length - 2].t + STEP), h1Up(), 'Asia/Kolkata').sig;
  assert(x, 'no signal'); assert.strictEqual(x.dir, 'LONG'); assert.strictEqual(x.kind, 'pull');
  assert(x.sl < x.en && x.tp > x.en && x.sc >= 0 && x.sc <= 100 && x.live);
  assert((x.tp - x.en) / (x.en - x.sl) >= 2 - 1e-9, 'target below minimum RR'); assert(x.why.some(q => q.id === 'base' && q.hit));
  assert.strictEqual(create({}).analyze(c, new Date(c[c.length - 2].t + STEP), h1Up(), 'Asia/Kolkata').sig, null, 'extra playbooks must be off by default');
});
test('Asia sweep in London: LONG after the Asia low is swept in the killzone', () => {
  const day = U(2026, 12, 7, 0, 0), h1 = [], t0 = day - 120 * 36e5;
  for (let i = 0; i < 130; i++) h1.push(bar2(t0 + i * 36e5, 100, 100.5, 99.5, 100.05));
  const h1b = h1.filter(q => q.t <= day + 8 * 36e5), c = [];
  for (let t = day - 120 * STEP; t < day + 8 * 36e5 + STEP; t += STEP) c.push(bar2(t, 100, 100.2, 99.8, 100.05));
  c.push(bar2(day + 8 * 36e5 + STEP, 99.6, 99.7, 99.2, 99.65)); c.push(bar2(day + 8 * 36e5 + 2 * STEP, 99.65, 99.7, 99.6, 99.66));
  const x = create({ PLAYBOOKS: 'sess' }).analyze(c, new Date(day + 8 * 36e5 + 2 * STEP), h1b, 'Asia/Kolkata').sig;
  assert(x && x.dir === 'LONG' && x.kind === 'sess'); assert(x.sl < 99.2, 'stop must sit under the sweep wick'); assert(x.sc >= 0 && x.sc <= 100);
  assert(x.why.some(q => q.id === 'kz' && q.hit), 'killzone chip');
  const late = create({ PLAYBOOKS: 'sess' }).analyze(c, new Date(day + 14 * 36e5), h1b, 'Asia/Kolkata').sig; // same chart, but not in the London killzone
  assert(!late || late.kind !== 'sess' || !late.live || late.sc < x.sc, 'outside the killzone must not score as well');
});
test('box breakout: LONG on the first strong close above a box ceiling, entry at the ceiling', () => {
  const t0 = U(2026, 12, 7, 0, 0) - 70 * STEP, c = [];
  for (let i = 0; i < 50; i++) c.push(bar2(t0 + i * STEP, 99.8, 100.3, 99.5, 99.9));
  c.push(bar2(t0 + 50 * STEP, 100.3, 101.0, 100.1, 100.6));
  for (let i = 51; i < 62; i++) c.push(bar2(t0 + i * STEP, 100.2, 100.6, 99.2, 100.1));
  c.push(bar2(t0 + 62 * STEP, 100.4, 101.7, 100.3, 101.6)); c.push(bar2(t0 + 63 * STEP, 101.6, 101.7, 101.4, 101.5));
  const x = create({ PLAYBOOKS: 'box' }).analyze(c, new Date(c[c.length - 2].t + STEP), null, 'UTC').sig;
  assert(x && x.dir === 'LONG' && x.kind === 'box'); assert.strictEqual(x.en, 101); assert(x.sl < 99.2 && x.tp > x.en);
  assert((x.tp - x.en) / (x.en - x.sl) >= 2 - 1e-9);
});
// Judas swing (AMD): Asia range 99.5-100.5 opening at 100. London sweeps one side, then the first strong close back through the Asia open triggers.
function amdChart(sign, reclaim, trigHour) {
  const f = p => 100 + sign * (p - 100), B = (t, o, h, l, c) => sign > 0 ? bar2(t, o, h, l, c) : bar2(t, f(o), f(l), f(h), f(c));
  const day = U(2026, 12, 7, 0, 0), h1 = [], t0 = day - 120 * 36e5, T = day + (trigHour - 1) * 36e5;
  for (let i = 0; i < 130; i++) h1.push(B(t0 + i * 36e5, 100, 100.5, 99.5, 100.05));
  const h1b = h1.filter(q => q.t <= day + trigHour * 36e5), c = [];
  for (let t = day - 120 * STEP; t <= T; t += STEP) c.push(B(t, 100, 100.2, 99.8, 100.05));
  c.push(B(T + STEP, 100, 100.05, 99.3, 99.4)); c.push(B(T + 2 * STEP, 99.4, 99.45, 99.35, 99.42));
  c.push(reclaim ? B(T + 3 * STEP, 99.45, 100.4, 99.4, 100.35) : B(T + 3 * STEP, 99.45, 99.95, 99.4, 99.9));
  c.push(B(T + 4 * STEP, 100.35, 100.4, 100.3, 100.38));
  return { c, h1b, now: new Date(T + 4 * STEP) };
}
const amd = k => create({ PLAYBOOKS: 'amd' }).analyze(k.c, k.now, k.h1b, 'Asia/Kolkata').sig;
test('Judas swing (AMD): LONG after the Asia low is swept, then price closes back above the Asia open', () => {
  const x = amd(amdChart(1, true, 9));
  assert(x && x.dir === 'LONG' && x.kind === 'amd' && x.playbook === 'Judas swing (AMD)');
  assert(x.sl < 99.3, 'stop must sit under the manipulation wick'); assert((x.tp - x.en) / (x.en - x.sl) >= 2 - 1e-9); assert(x.sc >= 0 && x.sc <= 100);
  assert(x.why.some(q => q.id === 'bonus' && q.hit), 'wick 0.8 past the Asia low earns the bonus chip');
});
test('Judas swing (AMD): SHORT mirror after the Asia high is swept, then closes back below the Asia open', () => {
  const x = amd(amdChart(-1, true, 9));
  assert(x && x.dir === 'SHORT' && x.kind === 'amd'); assert(x.sl > 100.7 && x.tp < x.en);
});
test('Judas swing (AMD): no signal without the reclaim of the Asia open, outside the window, or when not enabled', () => {
  const nokind = k => { const x = amd(k); return !x || x.kind !== 'amd'; };
  assert(nokind(amdChart(1, false, 9)), 'closing back inside the range is not enough; the Asia open must be reclaimed');
  assert(nokind(amdChart(1, true, 13)), 'after the London window');
  const k = amdChart(1, true, 9); assert.strictEqual(create({}).analyze(k.c, k.now, k.h1b, 'Asia/Kolkata').sig, null, 'off by default');
  const s2 = create({ PLAYBOOKS: 'smc,pull,sess,box' }).analyze(k.c, k.now, k.h1b, 'Asia/Kolkata').sig; assert(!s2 || s2.kind !== 'amd');
});
test('correlation-aware heat (CORR_HEAT) is off by default and counts correlated same-direction trades extra', () => {
  const ms = Date.UTC(2026, 11, 5, 8, 0), o = (sym, dir, be) => ({ st: 'OPEN', sym, dir, be });
  const book = [o('BTCUSDT', 'LONG')], x = { dir: 'LONG' };
  // off: plain count, the sym argument changes nothing
  const off = create({ MAX_HEAT_R: 2, MAX_SAME_DIR: 0 });
  assert.strictEqual(off.riskBlock(book, x, ms, 'UTC', 'ETHUSDT'), null);
  assert.deepStrictEqual([off.openHeat(book).r, off.openHeat(book).raw], [1, 1]);
  // on: BTC long + ETH long = 1 + 1 + 0.85 = 2.85R > 2R cap
  const on = create({ MAX_HEAT_R: 2, MAX_SAME_DIR: 0, CORR_HEAT: true });
  assert(/correlated 2\.85R/.test(on.riskBlock(book, x, ms, 'UTC', 'ETHUSDT')));
  assert(/correlated 2\.75R/.test(on.riskBlock(book, x, ms, 'UTC', 'SOLUSDT')));
  assert(/correlated 2\.80R/.test(on.riskBlock([o('ETHUSDT', 'LONG')], x, ms, 'UTC', 'SOLUSDT')));
  assert(Math.abs(on.openHeat([o('BTCUSDT', 'LONG'), o('ETHUSDT', 'LONG')]).eff - 2.85) < 1e-9);
  // opposite direction adds nothing; a breakeven trade adds nothing; room under a roomier cap is allowed
  assert.strictEqual(on.riskBlock(book, { dir: 'SHORT' }, ms, 'UTC', 'ETHUSDT'), null); // 2.00R, exactly at the cap
  assert.strictEqual(create({ MAX_HEAT_R: 2, MAX_SAME_DIR: 0, CORR_HEAT: true }).riskBlock([o('BTCUSDT', 'LONG', true)], x, ms, 'UTC', 'ETHUSDT'), null);
  assert.strictEqual(create({ MAX_HEAT_R: 3, MAX_SAME_DIR: 0, CORR_HEAT: true }).riskBlock(book, x, ms, 'UTC', 'ETHUSDT'), null);
  // unknown sym: no correlation applied, so it behaves like plain heat; the hard same-direction cap still works with the flag on
  assert.strictEqual(on.riskBlock(book, x, ms, 'UTC'), null);
  assert(/same-direction/.test(create({ MAX_SAME_DIR: 1, CORR_HEAT: true }).riskBlock(book, x, ms, 'UTC', 'ETHUSDT')));
});
test('performance(): n, win rate, average R, expectancy and profit factor by playbook, score band and session', () => {
  const o = (st, r, sc, kind, session) => ({ st, r, sc, kind, session, sym: 'BTCUSDT', created: 0 });
  const P = E.performance([o('WIN', 2, 85, undefined, 'lkz'), o('WIN', 2, 85, undefined, 'lkz'), o('LOSS', -1, 72, undefined, 'asia'), o('BE', 0, 95, 'box', 'npm'), o('PENDING', 0, 90, 'box', 'npm')]);
  const s = P.playbook.smc; // 2 wins, 1 loss
  assert.strictEqual(s.n, 3); assert.strictEqual(s.wins, 2); assert(Math.abs(s.winRate - 2 / 3) < 1e-9);
  assert(Math.abs(s.avgR - 1) < 1e-9); assert(Math.abs(s.expectancy - 1) < 1e-9); assert.strictEqual(s.pf, 4);
  assert.strictEqual(P.playbook.box.n, 1); assert.strictEqual(P.playbook.box.expectancy, null); assert.strictEqual(P.playbook.box.pf, null); // open orders and breakeven-only: no verdict
  assert.deepStrictEqual(Object.keys(P.band).sort(), ['70-79', '80-89', '90+']); assert.strictEqual(P.band['80-89'].n, 2);
  assert.strictEqual(P.session.lkz.n, 2); assert.strictEqual(P.combo['smc|80-89'].wins, 2);
  assert.strictEqual(P.all.n, 4); assert.strictEqual(E.performance([]).all.n, 0); assert.strictEqual(E.performance([o('WIN', 1, 80)]).all.pf, Infinity);
  assert.deepStrictEqual([69, 70, 79, 80, 89, 90, 100].map(E.scoreBand), ['<70', '70-79', '70-79', '80-89', '80-89', '90+', '90+']);
});
test('DISABLED combos block new orders only, and are off by default', () => {
  const ms = Date.UTC(2026, 11, 5, 8, 0), x = { dir: 'LONG', kind: 'box', sc: 74 }, open = { st: 'OPEN', dir: 'LONG', sym: 'BTCUSDT' };
  assert.strictEqual(E.riskBlock([], x, ms, 'UTC'), null);
  const D = create({ DISABLED: ['box|70-79'], MAX_SAME_DIR: 0 });
  assert(/Box breakout 70-79 is switched off/.test(D.riskBlock([], x, ms, 'UTC')));
  assert.strictEqual(D.riskBlock([], { ...x, sc: 85 }, ms, 'UTC'), null); assert.strictEqual(D.riskBlock([], { ...x, kind: 'pull' }, ms, 'UTC'), null);
  assert.strictEqual(D.openHeat([open]).n, 1); // open trades are never touched
});

// ---- self-learning ----
test('auto-learn blocks only a clearly losing group, with enough trades', () => {
  const now = Date.UTC(2026, 11, 19), mk = (st, n, o) => Array.from({ length: n }, (_, i) => Object.assign({ sym: 'BTCUSDT', dir: 'LONG', kind: 'smc', sc: 75, rr: 2, st, closeT: now - (i + 1) * 36e5 }, o));
  const few = E.autoLearn(mk('LOSS', 10), null, now); assert.strictEqual(few.blocks.length, 0, 'under 20 trades never blocks');
  const bad = E.autoLearn(mk('LOSS', 25).concat(mk('WIN', 2)), null, now); assert(bad.blocks.some(b => b.key === 'c:smc|70-79'));
  const good = E.autoLearn(mk('WIN', 25), null, now); assert.strictEqual(good.blocks.length, 0, 'winners are never blocked and nothing raises risk');
  const coin = E.autoLearn(mk('LOSS', 25).concat(mk('WIN', 2)).concat(mk('WIN', 30, { sym: 'ETHUSDT', kind: 'pull', sc: 85 })), null, now);
  assert(coin.blocks.every(b => !/ETH/.test(b.key)), 'a winning coin stays on');
});
test('auto-learn caps blocks, forgets old trades, reports changes once', () => {
  const now = Date.UTC(2026, 11, 19), old = Array.from({ length: 30 }, (_, i) => ({ sym: 'SOLUSDT', dir: 'SHORT', kind: 'box', sc: 95, rr: 2, st: 'LOSS', closeT: now - 90 * 864e5 - i }));
  assert.strictEqual(E.autoLearn(old, null, now).blocks.length, 0, 'trades older than the window do not count');
  const many = []; for (const sym of ['BTCUSDT', 'ETHUSDT', 'SOLUSDT']) for (const dir of ['LONG', 'SHORT']) for (let i = 0; i < 25; i++) many.push({ sym, dir, kind: ['smc', 'pull', 'sess', 'box'][i % 4], sc: 70 + (i % 3) * 10, rr: 2, st: 'LOSS', closeT: now - i * 36e5 });
  const r1 = E.autoLearn(many, null, now); assert(r1.blocks.length <= 3 && r1.events.length === r1.blocks.length);
  const r2 = E.autoLearn(many, r1.state, now + 3e5); assert.strictEqual(r2.events.length, 0, 'no repeat message for the same block');
  const r3 = E.autoLearn([], r2.state, now + 6e5); assert(r3.events.every(e => e.type === 'released') && r3.blocks.length === 0);
});
test('blocked group stops NEW orders only, with a clear reason', () => {
  const D = create({ MIN_RR: 2 }), ms = Date.UTC(2026, 11, 19, 9), x = { kind: 'smc', sc: 75, sym: 'BTCUSDT', dir: 'LONG' };
  assert.strictEqual(D.riskBlock([], x, ms, 'UTC'), null);
  D.setAutoBlocks(['c:smc|70-79']); assert(/learned to avoid Sweep \+ CHoCH \+ OB 70-79/.test(D.riskBlock([], x, ms, 'UTC')));
  D.setAutoBlocks(['s:BTCUSDT|LONG']); assert(/learned to avoid BTC long/.test(D.riskBlock([], x, ms, 'UTC')));
  assert.strictEqual(D.riskBlock([], { ...x, sym: 'ETHUSDT' }, ms, 'UTC'), null); D.setAutoBlocks([]); assert.strictEqual(D.riskBlock([], x, ms, 'UTC'), null);
});

test('backtest seed gives day-one learning and is not double counted with live trades', () => {
  const now = Date.UTC(2026, 11, 19), made = now - 2 * 864e5, mk = (st, n, o) => Array.from({ length: n }, (_, i) => Object.assign({ sym: 'SOLUSDT', dir: 'SHORT', kind: 'box', sc: 75, rr: 2, st, closeT: made - (i + 1) * 36e5 * 5 }, o));
  const seed = { made, orders: mk('LOSS', 25).concat(mk('WIN', 2)) };
  const live = [{ sym: 'SOLUSDT', dir: 'SHORT', kind: 'box', sc: 75, rr: 2, st: 'LOSS', closeT: made - 1e6 }, { sym: 'SOLUSDT', dir: 'SHORT', kind: 'box', sc: 75, rr: 2, st: 'LOSS', closeT: made + 1e6 }];
  const all = E.learnInput(live, seed, now); assert.strictEqual(all.length, 28, 'live trades from before the seed are left out, later ones are added');
  assert(E.autoLearn(all, null, now).blocks.some(b => b.key === 'c:box|70-79'), 'seed trades older than 45 days still count');
  assert.strictEqual(E.learnInput(live, null, now).length, 2); assert.strictEqual(E.learnInput(live, { made: now - 90 * 864e5, orders: seed.orders }, now).length, 2, 'a stale seed is ignored');
});

console.log(fails ? `${fails} test(s) failed` : 'all tests passed');
process.exit(fails ? 1 : 0);
