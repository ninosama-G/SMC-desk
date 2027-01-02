// SMC cloud scanner. Runs on GitHub Actions every few minutes (no phone needed).
// Finds liquidity sweep + structure shift + order block setups, places simulated
// orders, tracks them with 1-minute candles, and sends Telegram alerts.
const fs = require('fs');

const SYMS = (process.env.SYMS || 'BTCUSDT,ETHUSDT,SOLUSDT').split(',').map(s => s.trim()).filter(Boolean);
const TFS = (process.env.TFS || '15m').split(',').map(s => s.trim()).filter(Boolean);
const MIN = +(process.env.MIN || 70), BAL = +(process.env.BAL || 1000), RISK = +(process.env.RISK || 1);
const MAX_TRADES = +(process.env.MAX_TRADES_PER_DAY || 3);
const ADX_MIN = +(process.env.ADX_MIN || 20);
const MIN_STOP = +(process.env.MIN_STOP_PCT || 0);        // skip setups whose stop is closer than this % of price (fees eat tiny stops)
const MIN_RR = +(process.env.MIN_RR || 2);              // smallest reward-to-risk allowed for the target
const KZ_ONLY = process.env.KILLZONE_ONLY !== 'off';     // only take setups during London/New York hours
const EQ_TOL = +(process.env.EQ_TOLERANCE_PCT || 0.1) / 100; // how close two highs/lows count as "equal"
const BIAS_TF = process.env.BIAS_TF || '1h';
const REQUIRE_LEVEL = process.env.REQUIRE_LEVEL !== 'off'; // 'off' = any swing sweep can qualify (more setups, lower score)
const TFMS = { '5m': 3e5, '15m': 9e5, '1h': 36e5 };
const HOSTS = ['data-api.binance.vision', 'api.binance.us', 'api.binance.com'];
const TG = process.env.TG_TOKEN, CHAT = process.env.TG_CHAT;
const STATE = process.env.STATE_FILE || 'state.json';

const fx = v => v.toFixed(v > 1000 ? 1 : v > 10 ? 2 : 4);
const CURRENCY = process.env.CURRENCY || 'USD'; // display only: amounts are in the same currency as BAL, no conversion
let _nfc;
try { _nfc = new Intl.NumberFormat(CURRENCY === 'INR' ? 'en-IN' : 'en-US', { style: 'currency', currency: CURRENCY }); }
catch (e) { _nfc = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }); }
const money = v => _nfc.format(v);
const usd = v => (v < 0 ? '-' : '+') + money(Math.abs(v));

async function get(path) {
  let err;
  for (const h of HOSTS) {
    try {
      const r = await fetch(`https://${h}${path}`);
      if (!r.ok) throw new Error(`${h} HTTP ${r.status}`);
      return await r.json();
    } catch (e) { err = e; }
  }
  throw err;
}
const toC = k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] });

async function tg(text, extra) {
  console.log('ALERT:', text.replace(/\n/g, ' | '));
  if (!TG || !CHAT) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TG}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: CHAT, text, ...(extra || {}) })
    });
    if (!r.ok) {
      console.log('Telegram error', r.status);
      if (r.status === 401) console.log('>>> Telegram rejected the TG_TOKEN secret in GitHub. Copy the current token from BotFather (API Token, then Copy) and update TG_TOKEN.');
      if (r.status === 400) console.log('>>> Telegram rejected the chat. Check that the TG_CHAT secret is your chat ID number.');
      if (r.status === 403) console.log('>>> The bot cannot message that chat. Open the bot in Telegram and tap Start.');
    }
  } catch (e) { console.log('Telegram failed', e.message); }
}

// ---------- SMC logic lives in engine.js (shared with the phone app and the backtest) ----------
const numOrNull = v => (v === undefined || v === '' ? null : +v);
const BE_DEF = numOrNull(process.env.BE_AT_R) === null ? 1 : +process.env.BE_AT_R;       // stop to breakeven at +1R unless you set BE_AT_R
const DL_DEF = numOrNull(process.env.DAILY_LOSS_R) === null ? 3 : +process.env.DAILY_LOSS_R; // no new orders after -3R in a day unless you set DAILY_LOSS_R
const FUND_MAX = +(process.env.FUNDING_MAX_PCT || 0.05); // skip a long when funding is above this %, a short when below minus this % (crowded side). FUNDING_MAX_PCT=0 turns it off
const ASK_MIN = +(process.env.ASK_MIN === undefined || process.env.ASK_MIN === '' ? 80 : process.env.ASK_MIN); // setups scoring at least this ask you in Telegram first (0 = never ask, place automatically)
const WEEK_LOSS_R = +(process.env.WEEK_LOSS_R === undefined || process.env.WEEK_LOSS_R === '' ? 6 : process.env.WEEK_LOSS_R); // no new orders once the last 7 days are at -6R (0 = off)
const STREAK_MAX = +(process.env.STREAK_MAX === undefined || process.env.STREAK_MAX === '' ? 3 : process.env.STREAK_MAX); // pause 12 hours after this many losses in a row (0 = off)
function riskExtra(orders, now) {
  const cl = orders.filter(o => (o.st === 'WIN' || o.st === 'LOSS' || o.st === 'BE') && o.closeT && o.src !== 'bt');
  if (WEEK_LOSS_R && cl.filter(o => now - o.closeT < 7 * 864e5).reduce((a, o) => a + (o.r || 0), 0) <= -WEEK_LOSS_R) return `weekly loss lock (-${WEEK_LOSS_R}R)`;
  if (STREAK_MAX) { const last = cl.slice().sort((a, b) => b.closeT - a.closeT).slice(0, STREAK_MAX); if (last.length === STREAK_MAX && last.every(o => o.st === 'LOSS') && now - last[0].closeT < 12 * 36e5) return `${STREAK_MAX} losses in a row, paused 12 hours`; }
  return null;
}
const sizeTxt = (sym, en, sl, risk) => { const q = Math.abs(en - sl); return q ? `Risk $${risk.toFixed(2)}: size ${(risk / q).toFixed(4)} ${sym.replace('USDT', '')}, about $${(risk / q * en).toFixed(0)} position` : ''; };
let FUND = {};
async function fundingBlock(sym, dir) { // best effort: futures funding rate; if the data is not reachable the setup is never blocked
  if (!FUND_MAX) return null;
  try {
    if (FUND[sym] === undefined) { const r = await fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${sym}`); FUND[sym] = r.ok ? +(await r.json()).lastFundingRate * 100 : null; }
    const f = FUND[sym]; if (f === null || isNaN(f)) return null;
    if (dir === 'LONG' && f > FUND_MAX) return `funding ${f.toFixed(3)}% shows crowded longs`;
    if (dir === 'SHORT' && f < -FUND_MAX) return `funding ${f.toFixed(3)}% shows crowded shorts`;
  } catch (e) {}
  return null;
}
function weeklyReport(orders, now) {
  const cl = orders.filter(o => ['WIN', 'LOSS', 'BE'].includes(o.st) && o.closeT && now - o.closeT < 7 * 864e5);
  if (!cl.length) return 'Weekly report: no closed trades this week.';
  const R = cl.reduce((a, o) => a + (o.r || 0), 0), w = cl.filter(o => o.st === 'WIN').length, l = cl.filter(o => o.st === 'LOSS').length;
  const by = {}; cl.forEach(o => { const k = o.kind || 'smc'; by[k] = (by[k] || 0) + (o.r || 0); });
  const ks = Object.keys(by).sort((a, b) => by[b] - by[a]), f = k => `${k} ${by[k] >= 0 ? '+' : ''}${by[k].toFixed(1)}R`;
  return `Weekly report: ${cl.length} closed, ${w} wins, ${l} losses, net ${R >= 0 ? '+' : ''}${R.toFixed(1)}R.\nBest setup type: ${f(ks[0])}. Weakest: ${f(ks[ks.length - 1])}.`;
}
function parseBlackouts(v) { // NEWS_BLACKOUT="18:30/10/15,20:00" = HH:MM/minutes before/minutes after (your zone)
  return (v || '').split(',').map(x => x.trim()).filter(Boolean).map(x => { const [hm, b, a] = x.split('/'); return { hm, before: b === undefined ? 10 : +b, after: a === undefined ? 10 : +a }; });
}
const E = require('./engine.js').create({
  MIN, ADX_MIN, MIN_STOP, MIN_RR, KZ_ONLY, EQ_TOL, REQUIRE_LEVEL, MAX_TRADES, CUT: +(process.env.CUTOFF_HOUR || 21),
  LEGACY_SCORE: process.env.LEGACY_SCORE === '1', PD_ONLY: process.env.PD_ONLY === '1',
  PLAYBOOKS: process.env.PLAYBOOKS || 'smc,pull,sess,box', // setup types to trade: smc, pull, sess, box (set PLAYBOOKS=smc for the original setup only)
  HTF_ONLY: process.env.HTF_ONLY === 'on', DISABLED: (process.env.DISABLED_COMBOS || '').split(',').map(q => q.trim()).filter(Boolean), // e.g. DISABLED_COMBOS=box|70-79,pull|90+
  CORR_HEAT: process.env.CORR_HEAT === 'on', // CORR_HEAT=on: correlated same-direction trades use more of MAX_HEAT_R
  DAILY_LOSS_R: DL_DEF, MAX_HEAT_R: numOrNull(process.env.MAX_HEAT_R),
  MAX_SAME_DIR: numOrNull(process.env.MAX_SAME_DIR) === null ? 2 : +process.env.MAX_SAME_DIR, // 0 turns the same-direction cap off
  VP_FILTER: process.env.VP_FILTER === 'on', // VP_FILTER=on: skip setups with no volume at the entry or the busiest price far away (test with walk-forward first)
  SL_BUF_ATR: numOrNull(process.env.SL_BUF_ATR) === null ? 0.5 : +process.env.SL_BUF_ATR, // SL_BUF_ATR=0.1 gives the old tight stop
  BE_AT_R: BE_DEF, BLACKOUTS: parseBlackouts(process.env.NEWS_BLACKOUT)
});
const { analyze, scanLong, mir, evalOrder, validTz, localParts, localHour, tradingDay } = E;

// ---------- simulated orders ----------
function summary(orders) {
  const cl = orders.filter(o => o.st === 'WIN' || o.st === 'LOSS');
  const cp = cl.reduce((a, o) => a + o.r * o.risk, 0), w = cl.filter(o => o.st === 'WIN').length;
  return `Balance ${money(BAL + cp)}  Closed ${usd(cp)}  Win rate ${cl.length ? Math.round(w / cl.length * 100) + '%' : 'none yet'} (${cl.length} closed)`;
}

const HB = +(process.env.HEARTBEAT_H || 12);
const CLOSED_ALERTS = process.env.CLOSED_ALERTS !== 'off'; // message me about setups spotted while I am closed
const CUT = +(process.env.CUTOFF_HOUR || 21); // no new orders from this hour (24h clock, your time) until 5am
const WURL = (process.env.WORKER_URL || '').replace(/\/$/, ''), WKEY = process.env.WORKER_KEY || '';
const HELP = 'I am your SMC scanner bot.\nEvery morning at 5am I ask if you want to trade today. Until you choose, I place no new orders. Trades that are already open keep running until target or stop.\n\nCommands:\n/today  trade today\n/nahhh  no trade today\n/status  prices and setups\n/orders  your orders\n/timezone Region/City  set your time zone, for example /timezone Asia/Manila\n\nI check every few minutes, so replies can take up to about 15 minutes.';
let LAST = {};

// ---------- trading day (starts at 5am in your time zone; helpers come from engine.js) ----------
function inWindow(ms, tz) { const h = localHour(ms, tz); return h >= 5 && h < CUT; }
const AUTO = process.env.AUTO_TRADE_DAY === 'on'; // on = trade every day unless you send /nahhh; off (default) = wait for your /today each day
const chosen = (S, td) => !!(S.gate && S.gate.day === td && typeof S.gate.on === 'boolean');
const gateOn = (S, td) => chosen(S, td) ? S.gate.on === true : AUTO;

function marketLines() {
  return Object.entries(LAST).map(([k, v]) => {
    const [sym, tf] = k.split('|');
    const flat = v.adx != null && v.adx < ADX_MIN;
    return `${sym.replace('USDT', '')} ${tf}: ${fx(v.px)}, ${v.trend}` + (v.adx != null ? `, ADX ${v.adx.toFixed(0)}${flat ? ' (flat, I wait)' : ''}` : '') + (v.bias ? `, bias D/4H/1H ${v.bias}` : '') + (v.sig ? `, ${v.sig.dir} setup score ${v.sig.sc} (${v.sig.st.toLowerCase()})` : ', no setup');
  }).join('\n');
}
function statusText(S, now, td) {
  const lines = [marketLines()];
  const act = S.orders.filter(o => o.st === 'OPEN' || o.st === 'PENDING').length;
  const day = S.gate && S.gate.day === td ? (S.gate.on ? (inWindow(now, S.tz || 'UTC') ? 'ACTIVE, placing orders' : `ON, but paused until 5am (no new orders after ${CUT}:00)`) : 'OFF, no new orders') : (AUTO ? (inWindow(now, S.tz || 'UTC') ? 'ACTIVE automatically (trading every day, send /nahhh to skip today)' : `ON automatically, but paused until 5am (no new orders after ${CUT}:00)`) : 'not chosen yet, no new orders');
  return `Trading today: ${day}\nLast check ${new Date(now).toUTCString().slice(17, 22)} UTC.\n${lines.join('\n')}\nActive orders: ${act}\n${summary(S.orders)}`;
}
function ordersText(S) {
  const act = S.orders.filter(o => o.st === 'OPEN' || o.st === 'PENDING');
  const done = S.orders.filter(o => o.st === 'WIN' || o.st === 'LOSS').slice(0, 5);
  const f = o => `${o.sym.replace('USDT', '')} ${o.dir} ${o.st.toLowerCase()}  entry ${fx(o.en)}  stop ${fx(o.sl)}  target ${fx(o.tp)}` + (o.r !== undefined ? `  ${o.r > 0 ? '+' : ''}${o.r.toFixed(1)}R` : '');
  return (act.length ? 'Active:\n' + act.map(f).join('\n') : 'No active orders.') + (done.length ? '\n\nRecent closed:\n' + done.map(f).join('\n') : '');
}
async function askDay(S, td) {
  S.askedDay = td;
  await tg(AUTO ? 'Auto mode is ON: I trade every day unless you say otherwise.\nTap No trade today (or send /nahhh) if you want me to skip today. Open trades keep running either way.'
    : 'Do you want me to trade today?\nTap an option, or send /today or /nahhh.\nUntil you choose, I place no new orders. Trades that are already open keep running until target or stop.',
    { reply_markup: { inline_keyboard: [[{ text: '/today  Trade today', callback_data: 'today' }], [{ text: '/nahhh  No trade today', callback_data: 'nahhh' }]] } });
}
async function choose(S, on) {
  const td = tradingDay(Date.now(), S.tz || 'UTC');
  S.gate = { day: td, on, at: Date.now() }; // 'at' lets the app tell which choice is newer
  if (on) { await tg('Active for today. I will place orders when a setup is ready and message you. Trades that are open keep running until target or stop.'); return; }
  const pend = S.orders.filter(o => o.st === 'PENDING');
  pend.forEach(o => { o.st = 'CANCELLED'; o.closeT = Date.now(); });
  const open = S.orders.filter(o => o.st === 'OPEN').length;
  await tg('No trading today. I will not place new orders.' + (pend.length ? ` Cancelled ${pend.length} order${pend.length > 1 ? 's' : ''} that had not filled.` : '') + (open ? ` ${open} open trade${open > 1 ? 's' : ''} keep running until target or stop.` : ''));
}
async function webhookRepair(S, d, workerSet) {
  const td = tradingDay(Date.now(), S.tz || 'UTC');
  if (S.webhookNote === td) return; S.webhookNote = td;
  let info = {}; try { info = (await (await fetch(`https://api.telegram.org/bot${TG}/getWebhookInfo`)).json()).result || {}; } catch (e) {}
  if (!info.url) { await tg('I cannot read your replies: Telegram says another program is also reading this bot (' + String(d.description || '').slice(0, 120) + '). Stop the other copy of the bot, then your replies will work.'); return; }
  let host = ''; try { host = new URL(info.url).host; } catch (e) {}
  if (!workerSet && /\.workers\.dev$/i.test(host)) { await tg(`Your Cloudflare Worker (${host}) is linked to this bot, but the scanner does not know about it yet, so it cannot share your /today choice or send it status. I left the link in place. In GitHub, open Settings, Secrets and variables, Actions and add WORKER_URL (https://${host}) and WORKER_KEY (the same key as in Cloudflare).`); return; } // never delete a Worker webhook
  if (workerSet) { await tg(`Your Worker is set up but did not answer the scanner just now, so I left its Telegram link (${host}) in place. Your replies are held by Telegram and arrive as soon as it answers again. If /today stays slow, open the app: Settings, Bot connection, Test.`); return; } // never delete the Worker's own webhook
  if (process.env.TG_RESET_WEBHOOK === 'off') { await tg(`I cannot read your replies because a webhook (${host}) is set on this bot. Remove it, or set TG_RESET_WEBHOOK to on.`); return; }
  const ok = (await (await fetch(`https://api.telegram.org/bot${TG}/deleteWebhook`)).json()).ok;
  await tg(ok ? `Fixed: your replies were not reaching me because a webhook (${host}) was set on this bot${workerSet ? ' and the Worker was not answering' : ' and no Worker is linked here'}. I removed it, so /today and the buttons now work (answered within about 5 to 15 minutes). If you want instant replies later, set up the Worker, then set WORKER_URL and WORKER_KEY.` : `I could not remove the webhook (${host}). Remove it by hand, then your replies will work.`);
}
async function commands(S, workerSet) {
  const want = { status: false, orders: false };
  if (!TG || !CHAT) return want;
  try {
    const first = S.tgOffset === undefined;
    const q = new URLSearchParams({ offset: String(S.tgOffset || 0), timeout: '0', allowed_updates: JSON.stringify(['message', 'callback_query']) });
    const d = await (await fetch(`https://api.telegram.org/bot${TG}/getUpdates?${q}`)).json();
    if (!d.ok) { console.log('getUpdates error', d.description); if (d.error_code === 409) await webhookRepair(S, d, workerSet); return want; }
    for (const u of d.result) {
      S.tgOffset = u.update_id + 1;
      if (first) continue; // skip messages from before the bot could reply
      let chat, t;
      if (u.callback_query) {
        const c = u.callback_query;
        chat = c.message && c.message.chat.id; t = '/' + String(c.data || '');
        fetch(`https://api.telegram.org/bot${TG}/answerCallbackQuery`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ callback_query_id: c.id }) }).catch(() => {});
      } else if (u.message) { chat = u.message.chat.id; t = (u.message.text || '').trim(); }
      else continue;
      if (String(chat) !== String(CHAT)) continue;
      const parts = t.split(/\s+/), cmd = parts[0].toLowerCase().split('@')[0];
      if (cmd === '/today') await choose(S, true);
      else if (cmd === '/nahhh') await choose(S, false);
      else if (/^\/a[yn]\d+$/.test(cmd)) { S.askRes = S.askRes || {}; S.askRes[cmd.slice(3)] = cmd[2] === 'y' ? 'yes' : 'no'; }
      else if (cmd === '/status') want.status = true;
      else if (cmd === '/orders') want.orders = true;
      else if (cmd === '/timezone') {
        if (parts[1] && validTz(parts[1])) {
          S.tz = parts[1];
          const o = localParts(Date.now(), S.tz);
          await tg(`Time zone set to ${S.tz}. It is ${o.hour}:${o.minute} there now. Your trading day starts at 5am your time.`);
        } else await tg('Send it like this: /timezone Asia/Manila or /timezone Europe/London or /timezone America/New_York');
      }
      else if (cmd === '/start' || cmd === '/help') await tg(HELP);
      else await tg('I only send alerts and answer commands. Send /help to see them.');
    }
    if (S.tgOffset === undefined) S.tgOffset = 0;
  } catch (e) { console.log('commands failed', e.message); }
  return want;
}

let h1cache_, KC = {};
async function kget(sym, tf, limit = 300) { // one download per symbol/timeframe per run
  const key = `${sym}|${tf}|${limit}`;
  if (!KC[key]) KC[key] = get(`/api/v3/klines?symbol=${sym}&interval=${tf}&limit=${limit}`).then(r => r.map(toC));
  return KC[key];
}
async function main() {
  h1cache_ = null; KC = {};
  let S = { orders: [], started: 0 };
  try { S = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch (e) {}
  delete S.last; delete S.updated;
  S.tz = S.tz || 'UTC';
  const now = Date.now();
  let wGate = null;
  if (WURL && WKEY) {
    try {
      const r = await fetch(`${WURL}/gate?key=${encodeURIComponent(WKEY)}`);
      if (r.ok) wGate = await r.json(); else console.log('worker gate HTTP', r.status);
    } catch (e) { console.log('worker gate failed', e.message); }
    if (wGate && wGate.tz && validTz(wGate.tz)) S.tz = wGate.tz;
  }
  if (process.env.AUTO_LEARN !== 'off') { // learn from closed orders: stop only what has clearly been losing, never raise risk
    let seed = null; try { seed = JSON.parse(fs.readFileSync('seed-trades.json', 'utf8')); } catch (e) {}
    const L = E.autoLearn(E.learnInput(S.orders, seed, now), S.learn, now, { minN: +(process.env.LEARN_MIN_N || 20) });
    L.state.seedMade = seed && seed.made || 0; L.state.seedTrades = seed && seed.orders ? seed.orders.length : 0;
    S.learn = L.state; E.setAutoBlocks(L.blocks.map(b => b.key));
    for (const ev of L.events) await tg(ev.type === 'blocked'
      ? `Learning: I stopped taking ${E.learnLabel(ev.key)} setups. Across the backtest history and your live trades they won ${Math.round(ev.winRate * 100)}% of ${ev.n} trades but needed ${Math.round(ev.be * 100)}% to break even. I will take them again when new results no longer show a clear loss. Open trades are not touched. To turn this off set AUTO_LEARN=off.`
      : `Learning: I am taking ${E.learnLabel(ev.key)} setups again. Their recent results no longer show a clear loss.`);
  }
  if (!S.started) {
    S.started = now; S.lastBeat = now;
    await tg(`SMC scanner is live.\nWatching ${SYMS.map(s => s.replace('USDT', '')).join(', ')} on ${TFS.join(', ')}.\nSend /help to see commands. Set your time zone with /timezone Region/City so the 5am question comes at the right time.`);
  }

  // 0) read your Telegram choices first
  const want = WURL && wGate ? { status: false, orders: false } : await commands(S, !!WURL); // a working Worker handles Telegram itself; if it is unset or not answering, read Telegram directly
  const td = tradingDay(now, S.tz);
  if (wGate && wGate.asks) S.askRes = Object.assign(S.askRes || {}, wGate.asks);
  if (wGate) S.gate = { day: wGate.day, on: wGate.on, at: wGate.at };
  if (S.askedDay !== td && !(S.gate && S.gate.day === td && typeof S.gate.on === 'boolean')) await askDay(S, td);
  if (wGate && wGate.on === false) {
    const pend = S.orders.filter(o => o.st === 'PENDING');
    if (pend.length) {
      pend.forEach(o => { o.st = 'CANCELLED'; o.closeT = Date.now(); });
      await tg(`Cancelled ${pend.length} order${pend.length > 1 ? 's' : ''} that had not filled, because trading is off today. Open trades keep running until target or stop.`);
    }
  }
  const windowOpen = inWindow(now, S.tz);
  const active = gateOn(S, td) && windowOpen;
  if (gateOn(S, td) && !windowOpen && localHour(now, S.tz) >= CUT && S.closedDay !== td) {
    S.closedDay = td;
    await tg(`Trading window closed for today (after ${CUT}:00 your time). I will place no new orders until 5am. Trades that are already open keep running until target or stop, and I will message you when they finish.`);
  }
  S.today = { day: td, on: chosen(S, td) ? S.gate.on : (AUTO ? true : null), at: chosen(S, td) ? S.gate.at : undefined, auto: AUTO && !chosen(S, td) ? true : undefined };

  // 1) look for setups; place orders only on days you switched on
  LAST = {};
  S.tradesPlaced = S.tradesPlaced && S.tradesPlaced.day === td ? S.tradesPlaced : { day: td, n: 0 };
  for (const sym of SYMS) for (const tf of TFS) {
    try {
      const h1cache = h1cache_ || (h1cache_ = {});
      if (!h1cache[sym]) h1cache[sym] = (await get(`/api/v3/klines?symbol=${sym}&interval=${BIAS_TF}&limit=250`)).map(toC);
      const k = await kget(sym, tf);
      const ex = { tf };
      const ps = E.peerOf(sym);
      if (ps && process.env.SMT !== 'off') { try { ex.peer = (await kget(ps, tf)).slice(0, -1); } catch (e) {} } // missing peer data is not a failed SMT
      try { ex.d1 = await kget(sym, '1d', 250); ex.h4 = await kget(sym, '4h', 250); } catch (e) {}
      const r = analyze(k, new Date(), h1cache[sym], S.tz, ex), x = r.sig;
      const bias = ex.d1 && ex.h4 ? `${E.trendOf(ex.d1) || '?'}/${E.trendOf(ex.h4) || '?'}/${E.trendOf(h1cache[sym]) || '?'}` : null;
      LAST[`${sym}|${tf}`] = { px: r.px, trend: r.up ? 'uptrend' : r.dn ? 'downtrend' : 'no clear trend', sig: x ? { dir: x.dir, sc: x.sc, st: x.st } : null, adx: r.adx, bias };
      if (!x || !x.live || x.sc < MIN) continue;
      if (S.tradesPlaced.n >= MAX_TRADES) continue; // already took the day's best setups
      const id = `${sym}|${tf}|${x.dir}|${x.t}`;
      if (S.orders.some(o => o.id === id)) continue;
      if (!active) { // closed: no order, but tell me so I can decide myself
        S.missed = S.missed || [];
        if (CLOSED_ALERTS && !S.missed.includes(id)) {
          S.missed.unshift(id); S.missed = S.missed.slice(0, 150);
          const why = S.gate && S.gate.day === td && S.gate.on === false ? 'you chose no trade today'
            : gateOn(S, td) ? `new orders are paused after ${CUT}:00 until 5am` : 'you have not chosen today yet';
          await tg(`${sym.replace('USDT', '')} ${x.dir} setup spotted (${tf}${x.kind && x.kind !== 'smc' ? ', ' + x.playbook : ''}), but I am closed: ${why}. No order placed.\nWould-be entry ${fx(x.en)}  Stop ${fx(x.sl)}  Target ${fx(x.tp)}\nScore ${x.sc}/100` +
            (windowOpen && !gateOn(S, td) ? '\nSend /today if you want me to trade from now on.' : ''));
        }
        continue;
      }
      const fz = await fundingBlock(sym, x.dir); if (fz) { console.log(`${sym} ${x.dir} skipped: ${fz}`); continue; }
      const block = E.riskBlock(S.orders, x, now, S.tz, sym) || riskExtra(S.orders, now); // paper risk desk; open trades keep running
      if (block) { console.log(`${sym} ${x.dir} skipped: ${block}`); continue; }
      if (ASK_MIN && x.sc >= ASK_MIN) { // solid setup: name the strategy and ask first
        S.askMap = S.askMap || {}; S.askRes = S.askRes || {};
        for (const k of Object.keys(S.askMap)) if (now - S.askMap[k].at > 864e5) delete S.askMap[k];
        let a = S.askMap[id];
        if (!a) {
          a = S.askMap[id] = { n: (S.askSeq = (S.askSeq || 0) + 1), at: now };
          const rr = Math.abs(x.tp - x.en) / Math.abs(x.en - x.sl), why = (x.why || []).filter(q => q.hit).map(q => q.id).join(', ');
          await tg(`Solid ${x.dir} setup on ${sym.replace('USDT', '')} (${tf}).\nBest strategy for it: ${x.playbook || 'SMC'}. Score ${x.sc}/100, reward to risk ${rr.toFixed(1)}.\nWhy: ${why || 'see score'}\nLimit ${fx(x.en)}  Stop ${fx(x.sl)}  Target ${fx(x.tp)}\n${sizeTxt(sym, x.en, x.sl, BAL * RISK / 100)}\nThree views, same trade:\n${E.views(x, fx).map(v => `${v.school}: ${v.say}. ${v.act}.`).join('\n')}\nPlace this order?`,
            { reply_markup: { inline_keyboard: [[{ text: 'Place order', callback_data: 'ay' + a.n }, { text: 'Skip', callback_data: 'an' + a.n }]] } });
          continue;
        }
        if (S.askRes[a.n] === 'no' || S.askRes[a.n] !== 'yes') continue; // skipped, or still waiting for your answer
      }
      const o = { id, sym, tf, dir: x.dir, en: x.en, sl: x.sl, tp: x.tp, rr: Math.abs(x.tp - x.en) / Math.abs(x.en - x.sl),
        sc: x.sc, risk: BAL * RISK / 100, created: now, chk: now, st: 'PENDING',
        session: x.session, kind: x.kind && x.kind !== 'smc' ? x.kind : undefined, scoreWhy: (x.why || []).filter(q => q.hit).map(q => q.id + ':' + q.pts).join(' '), smt: x.smt === true ? 1 : x.smt === false ? 0 : undefined, fvg: x.fvg ? 1 : undefined };
      Object.keys(o).forEach(q => o[q] === undefined && delete o[q]);
      S.orders.unshift(o);
      S.tradesPlaced.n++;
      await tg(`${sym.replace('USDT', '')} ${x.dir} order placed (${tf}${x.kind && x.kind !== 'smc' ? ', ' + x.playbook : ''})\nLimit ${fx(x.en)}  Stop ${fx(x.sl)}  Target ${fx(x.tp)}\nScore ${x.sc}/100  (${S.tradesPlaced.n}/${MAX_TRADES} for today)\n${sizeTxt(sym, x.en, x.sl, o.risk)}`);
    } catch (e) { console.log(`scan ${sym} ${tf} failed:`, e.message); }
  }

  // 2) always track open and waiting orders until target or stop, even on days that are off
  for (const sym of SYMS) {
    const act = S.orders.filter(o => o.sym === sym && (o.st === 'PENDING' || o.st === 'OPEN'));
    if (!act.length) continue;
    try {
      const from = Math.min(...act.map(o => o.chk));
      const ms = (await get(`/api/v3/klines?symbol=${sym}&interval=1m&startTime=${Math.floor(from / 6e4) * 6e4}&limit=1000`)).map(toC)
        .filter(x => x.t + 6e4 <= Date.now());
      for (const o of act) {
        const name = sym.replace('USDT', ''); let moved = false;
        for (const e of evalOrder(o, ms.filter(x => x.t >= Math.floor(o.chk / 6e4) * 6e4))) {
          moved = true;
          if (e === 'fill') await tg(`${name} ${o.dir} filled at ${fx(o.en)}`);
          if (e === 'win') await tg(`${name} ${o.dir} TARGET HIT ${usd(o.r * o.risk)} (+${o.rr.toFixed(1)}R)\n${summary(S.orders)}`);
          if (e === 'loss') await tg(`${name} ${o.dir} STOP HIT ${usd(-o.risk)} (-1R)\n${summary(S.orders)}`);
          if (e === 'be-set') await tg(`${name} ${o.dir} stop moved to breakeven (+${BE_DEF.toFixed(1)}R reached)`);
          if (e === 'be') await tg(`${name} ${o.dir} closed at breakeven (0R)\n${summary(S.orders)}`);
          if (e === 'cancel' || e === 'expire') await tg(`${name} ${o.dir} order cancelled (${e === 'expire' ? 'never filled' : 'price ran away'})`);
        }
        // save the check point only when something happened or 15 minutes passed, so a scan every minute does not make a commit every minute
        if (ms.length && (moved || ms[ms.length - 1].t + 6e4 - o.chk >= 9e5)) o.chk = ms[ms.length - 1].t + 6e4;
      }
    } catch (e) { console.log(`track ${sym} failed:`, e.message); }
  }

  if (new Intl.DateTimeFormat('en-US', { timeZone: S.tz, weekday: 'short' }).format(now) === 'Sun' && localHour(now, S.tz) >= 18 && S.weeklyDay !== td) {
    S.weeklyDay = td; await tg(weeklyReport(S.orders, now));
  }

  // 3) answers you asked for, and check-ins on active days only
  if (want.status) await tg(statusText(S, now, td));
  if (want.orders) await tg(ordersText(S));
  if (active && HB > 0 && S.lastBeat && now - S.lastBeat > HB * 3600e3) {
    S.lastBeat = now;
    await tg('Check-in: ' + statusText(S, now, td));
  }

  if (WURL && WKEY) {
    try {
      await fetch(`${WURL}/report?key=${encodeURIComponent(WKEY)}`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ at: now, market: (gateOn(S, td) && !windowOpen ? `New orders paused until 5am (after ${CUT}:00)\n` : '') + marketLines(), active: S.orders.filter(o => o.st === 'OPEN' || o.st === 'PENDING').length, summary: summary(S.orders), orders: ordersText(S) }) });
    } catch (e) { console.log('worker report failed', e.message); }
  }

  if (process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.SCAN_SOURCE !== 'worker') // a scan started by the Cloudflare clock stays quiet; you tapped Run workflow: prove that scanner alerts reach Telegram
    await tg('Manual scan finished. Scanner alerts reach Telegram.\n' + statusText(S, now, td));

  S.orders = S.orders.slice(0, 1000);
  fs.writeFileSync(STATE, JSON.stringify(S, null, 1));
  console.log('done.', summary(S.orders));
}

module.exports = { analyze, evalOrder, scanLong, mir, main, tradingDay, vpOk: E.vpOk };
if (require.main === module) main().catch(e => { console.log('fatal', e.message); process.exit(0); });
