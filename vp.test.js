const test = require('node:test'), assert = require('node:assert');
const E = require('./engine.js').create({ VP_FILTER: true });
const mk = (withV) => Array.from({ length: 120 }, (_, i) => { const m = 100 + Math.sin(i / 4) * 0.4; const q = { t: i * 9e5, o: m, h: m + 0.5, l: m - 0.5, c: m }; if (withV) q.v = 10; return q; });
test('entry with volume near the busiest price passes', () => assert.equal(E.vpOk(mk(true), { en: 100 }), true));
test('entry far from any volume is blocked', () => assert.equal(E.vpOk(mk(true), { en: 104 }), false));
test('no volume data never blocks', () => assert.equal(E.vpOk(mk(false), { en: 104 }), true));
test('filter off never blocks', () => assert.equal(require('./engine.js').create({}).vpOk(mk(true), { en: 104 }), true));
