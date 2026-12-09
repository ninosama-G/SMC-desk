// Node-only test, no network: node walkforward.test.js   (exits 1 on any failure)
const assert = require('assert');
const W = require('./walkforward.js');
const DAY = 864e5;
let fails = 0;
const test = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { fails++; console.log('FAIL ' + name + ': ' + e.message); } };

test('rolling windows: 180 train, 60 test, step 30', () => {
  const w = W.makeWindows(0, 300 * DAY);               // fits starts at day 0, 30, 60 (60 + 240 = 300)
  assert.strictEqual(w.length, 3);
  assert.strictEqual(w[0].trainTo, w[0].testFrom); assert.strictEqual(w[1].trainFrom - w[0].trainFrom, 30 * DAY);
  assert.strictEqual(w[2].testTo, 300 * DAY); assert.strictEqual(W.makeWindows(0, 200 * DAY).length, 0);
});
test('regime: straight climb is trend, zigzag is range, short history is unknown', () => {
  const mk = f => Array.from({ length: 300 }, (_, i) => { const c = f(i); return { t: i * 36e5, o: c, h: c + 1, l: c - 1, c }; });
  assert.strictEqual(W.regimeOf(mk(i => 100 + i)).trend, 'trend');
  assert.strictEqual(W.regimeOf(mk(i => 100 + (i % 2 ? 3 : -3))).trend, 'range');
  assert.strictEqual(W.regimeOf(mk(i => 100).slice(0, 100)), null);
  const calm = mk(i => 100), spike = calm.map((c, i) => i > 270 ? { ...c, h: c.h + 6, l: c.l - 6 } : c);
  assert.strictEqual(W.regimeOf(spike).vol, 'high'); assert.strictEqual(W.regimeOf(calm).vol, 'low');
});
// Synthetic trades: "steady" earns a little in every window, "lucky" earns hugely in one window and loses elsewhere, "thin" barely trades.
const windows = W.makeWindows(0, 330 * DAY);              // starts at day 0, 30, 60, 90 = 4 windows
const trades = [];
const add = (kind, day, net) => trades.push({ kind, t: day * DAY, net, r: net, regime: { trend: 'trend', vol: 'low' } });
windows.forEach((w, i) => {
  for (let d = 0; d < 12; d++) {
    add('pull', w.trainFrom / DAY + d * 10, 0.3); add('pull', w.testFrom / DAY + d * 4, d % 4 ? 0.4 : -0.6);   // steady, positive tests
    add('box', w.trainFrom / DAY + d * 10, 0.5); add('box', w.testFrom / DAY + d * 4, i === 0 ? 2 : -0.8);     // great train, test only good once
  }
  add('sess', w.testFrom / DAY + 1, 1);
});
test('ranking: consistent playbook beats the one profitable in a single window', () => {
  const S = W.summarize(trades, windows, 8), by = Object.fromEntries(S.rows.map(r => [r.kind, r]));
  assert.strictEqual(S.rows[0].kind, 'pull'); assert.strictEqual(by.pull.verdict, 'robust'); assert.strictEqual(by.pull.posShare, 1);
  assert.notStrictEqual(by.box.verdict, 'robust'); assert(by.box.posShare <= 0.25 + 1e-9); assert(by.box.degradation > 0, 'train flatters box');
  assert.strictEqual(by.sess.verdict, 'thin data'); assert.strictEqual(by.sess.robustness, null);
  assert.strictEqual(S.rows[S.rows.length - 1].kind, 'sess');   // unknown robustness ranks last
});
test('follow-the-best-of-train picks box in train and gets punished in test', () => {
  const S = W.summarize(trades, windows, 8); assert.strictEqual(S.picks.n, 4); assert(S.picks.meanTest < 0.2);
});
test('regime table only counts trades inside test windows', () => {
  const R = W.byRegime(trades, windows), n = R.reduce((s, r) => s + r.n, 0);
  assert(n > 0 && n <= trades.length); assert(R.every(r => r.trend === 'trend' && r.vol === 'low'));
});
test('report prints tables and the honest verdict', () => {
  const t = W.report(trades, windows);
  assert(/Trend pullback: ROBUST/.test(t) && /Box breakout: (MIXED|FRAGILE)/.test(t) && /Follow-the-best-of-train/.test(t) && /trend\/low-vol/.test(t));
});
test('empty input does not crash', () => { assert.doesNotThrow(() => W.report([], windows)); assert.deepStrictEqual(W.summarize([], windows).rows, []); });
if (fails) { console.log(fails + ' test(s) failed'); process.exit(1); } else console.log('all tests passed');
