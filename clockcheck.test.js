// Node-only test, no network: node clockcheck.test.js
const assert = require('assert'), { analyze, clockOf } = require('./clockcheck.js');
let fails = 0; const test = (n, f) => { try { f(); console.log('ok   ' + n); } catch (e) { fails++; console.log('FAIL ' + n + ': ' + e.message); } };
const now = Date.UTC(2026, 11, 10, 10, 0), M = 6e4, run = (minAgo, title, event = 'workflow_dispatch', conclusion = 'success') => ({ run_started_at: new Date(now - minAgo * M).toISOString(), display_title: title, event, conclusion });
test('healthy: a scan every 5 minutes from the Cloudflare clock', () => {
  const runs = Array.from({ length: 288 }, (_, i) => run(i * 5 + 1, 'scan (worker)'));
  const o = analyze(runs, now, 'Asia/Kolkata'); assert.strictEqual(o.verdict, 'HEALTHY'); assert.strictEqual(o.by['Cloudflare clock'], 288); assert(/Scans are arriving on their own/.test(o.text));
});
test('your case: a 16 hour hole overnight is reported with local times', () => {
  const runs = [...Array.from({ length: 12 }, (_, i) => run(i * 5 + 1, 'scan (worker)')), ...Array.from({ length: 24 }, (_, i) => run(60 + 16 * 60 + i * 5, 'scan (worker)'))];
  const o = analyze(runs, now, 'Asia/Kolkata'); assert(['UNRELIABLE', 'NOT RUNNING'].includes(o.verdict)); assert(o.gaps[0].ms >= 15 * 60 * M); assert(/Longest gaps/.test(o.text) && /16\.\d h|15\.\d h/.test(o.text));
});
test('no runs at all is NOT RUNNING and says so', () => { const o = analyze([], now, 'UTC'); assert.strictEqual(o.verdict, 'NOT RUNNING'); assert(/No scan ran/.test(o.text)); });
test('old runs only (newest 3 hours ago) is NOT RUNNING', () => { assert.strictEqual(analyze([run(180, 'scan (manual)')], now, 'UTC').verdict, 'NOT RUNNING'); });
test('clocks are told apart, failures are counted, bad time zone does not crash', () => {
  assert.strictEqual(clockOf({ display_title: 'scan (github-clock)' }), 'github clock'); assert.strictEqual(clockOf({ event: 'schedule', display_title: 'scan' }), 'github clock');
  assert.strictEqual(clockOf({ event: 'workflow_dispatch', display_title: 'scan (manual)' }), 'manual');
  const o = analyze([run(2, 'scan (worker)', 'workflow_dispatch', 'failure'), run(7, 'scan (github-clock)', 'schedule')], now, 'Not/AZone'); assert(/1 failed/.test(o.text)); assert.strictEqual(o.count, 2);
});
if (fails) { console.log(fails + ' failed'); process.exit(1); } else console.log('all tests passed');
