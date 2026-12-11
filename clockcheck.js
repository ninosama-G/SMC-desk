// Clock check: did the scan workflow really run on its own, and how long were the gaps?
// Reads the repo's own Actions history (GitHub API) for the last 24 hours and sends a plain summary to Telegram.
// Run it from Actions: clockcheck, Run workflow. It only reads; it changes nothing.
const fs = require('fs');
const MIN = 6e4;
function clockOf(r) { const t = String(r.display_title || ''); return /github-clock/.test(t) ? 'github clock' : /\(worker\)/.test(t) ? 'Cloudflare clock' : /\(manual\)/.test(t) ? 'manual' : r.event === 'schedule' ? 'github clock' : r.event === 'workflow_dispatch' ? 'dispatched (clock unknown)' : r.event; }
const hhmm = (ms, tz) => { try { return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ms)); } catch (e) { return new Date(ms).toISOString().slice(11, 16) + ' UTC'; } };
const dur = ms => ms >= 120 * MIN ? (ms / 60 / MIN).toFixed(1) + ' h' : Math.round(ms / MIN) + ' min';
function analyze(runs, now, tz = 'UTC', hours = 24) {
  const from = now - hours * 36e5, rs = (runs || []).map(r => ({ ...r, t: Date.parse(r.run_started_at || r.created_at) })).filter(r => r.t >= from && r.t <= now).sort((a, b) => a.t - b.t);
  const by = {}; rs.forEach(r => { const k = clockOf(r); by[k] = (by[k] || 0) + 1; });
  const failed = rs.filter(r => r.conclusion === 'failure').length;
  const pts = [from, ...rs.map(r => r.t), now], gaps = [];
  for (let i = 1; i < pts.length; i++) gaps.push({ a: pts[i - 1], b: pts[i], ms: pts[i] - pts[i - 1] });
  const worst = [...gaps].sort((x, y) => y.ms - x.ms).slice(0, 3).filter(g => g.ms > 20 * MIN);
  const last = rs.length ? rs[rs.length - 1].t : null, since = last == null ? null : now - last, maxGap = Math.max(...gaps.map(g => g.ms));
  const verdict = !rs.length || since > 60 * MIN ? 'NOT RUNNING' : maxGap > 45 * MIN ? 'UNRELIABLE' : maxGap > 20 * MIN ? 'SLOW' : 'HEALTHY';
  const L = [`Clock check, last ${hours}h (times in ${tz}): ${verdict}`, `${rs.length} scans started${failed ? `, ${failed} failed` : ''}. Expected about ${Math.round(hours * 12)} (one every 5 minutes).`];
  Object.entries(by).forEach(([k, n]) => L.push(`  ${k}: ${n}`));
  L.push(last == null ? 'No scan ran in this period.' : `Newest scan started ${dur(since)} ago (${hhmm(last, tz)}).`);
  if (worst.length) { L.push('Longest gaps with no scan:'); worst.forEach(g => L.push(`  ${dur(g.ms)}: ${hhmm(g.a, tz)} to ${hhmm(g.b, tz)}`)); }
  L.push(verdict === 'HEALTHY' ? 'Scans are arriving on their own.' : 'While a gap lasts the bot sees nothing: no new orders, no alerts, no answers to your replies.');
  return { verdict, text: L.join('\n'), count: rs.length, by, gaps: worst };
}
async function main() {
  const repo = process.env.GITHUB_REPOSITORY, tok = process.env.GITHUB_TOKEN; let tz = 'Asia/Kolkata';
  try { tz = JSON.parse(fs.readFileSync(__dirname + '/state.json', 'utf8')).tz || tz; } catch (e) {}
  const url = `https://api.github.com/repos/${repo}/actions/workflows/scan.yml/runs?per_page=100&created=>=${new Date(Date.now() - 26 * 36e5).toISOString().slice(0, 19)}Z`;
  const r = await fetch(url, { headers: { authorization: `Bearer ${tok}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  if (!r.ok) throw new Error('GitHub API ' + r.status);
  const out = analyze((await r.json()).workflow_runs, Date.now(), tz); console.log(out.text);
  const TG = process.env.TG_TOKEN, CHAT = process.env.TG_CHAT;
  if (TG && CHAT) { const s = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text: out.text }) }); console.log(s.ok ? 'Sent to Telegram.' : 'Telegram error ' + s.status); }
}
module.exports = { analyze, clockOf };
if (require.main === module) main().catch(e => { console.log('fatal', e.message); process.exit(1); });
