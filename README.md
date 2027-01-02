# SMC Desk

A phone-first **paper trading desk** for Smart Money Concepts (SMC) setups on BTC, ETH and SOL.
It scans for liquidity sweeps, structure shifts and order blocks, places **simulated** orders, tracks them to target or stop, and sends alerts to Telegram.

> [!IMPORTANT]
> **Paper trading only.** No real orders are placed, no exchange keys are used, and nothing here is financial advice.
> A score counts how many SMC conditions line up. It is **not** a win probability.

## Contents

- [Features](#features)
- [How it fits together](#how-it-fits-together)
- [Quick start](#quick-start)
- [Using the app](#using-the-app)
- [The strategy](#the-strategy)
- [Risk desk](#risk-desk)
- [Configuration](#configuration)
- [Backtest and lab](#backtest-and-lab)
- [Telegram commands](#telegram-commands)
- [Development and tests](#development-and-tests)
- [File map](#file-map)
- [Correlated heat](#correlated-heat)
- [Expectancy dashboard](#expectancy-dashboard)
- [Bot learning](#bot-learning)
- [Walk-forward validation](#walk-forward-validation)
- [Judas swing (AMD)](#judas-swing-amd)
- [Trade every day and Telegram replies](#trade-every-day-and-telegram-replies)
- [Is the scanner really running?](#is-the-scanner-really-running)
- [Troubleshooting](#troubleshooting)
- [Privacy and security](#privacy-and-security)

## Features

- **Live chart you can touch.** Drag to move through history, pinch or use the buttons to zoom, press and hold to inspect any candle, double-tap to jump back to live. Prices stream in real time.
- **Four setup types** ("playbooks"): sweep + CHoCH + order block, trend pullback, Asia sweep in London, box breakout.
- **Transparent scoring.** Every setup shows the checklist of chips that made up its score.
- **Risk desk.** Same-direction cap, daily loss lock, open heat cap, breakeven stop, HTF-only filter and news blackout windows.
- **Cloud paper book.** A GitHub Action runs every 5 minutes, 24/7, even when the app is closed.
- **Safe settings.** Settings are a draft until you review and **Deploy** them. Three risk profiles make it a one-tap choice.
- **History and journal.** Calendar heat map, win rate by day, expectancy by session, CSV export.
- **Desk Master.** An optional AI mentor chat with voice, using your own Anthropic API key. Open it from the floating bot button.
- **Alert sounds.** Pick a tone per coin in Settings (Bitcoin has a coin-drop tone) and set the volume.
- **Bot learning.** A Python learner studies the bot's own closed paper orders and writes advisory notes to `learned.json`.

## How it fits together

```mermaid
flowchart LR
  A[GitHub Actions<br/>scan.yml every 5 min] -->|runs| B[scanner.js]
  B -->|saves| C[(state.json)]
  B -->|alerts| T[Telegram bot]
  W[Cloudflare Worker<br/>optional] <-->|GET /gate, POST /report| B
  T <--> W
  P[GitHub Pages<br/>index.html phone app] -->|reads| C
  P -->|live prices| X[Binance market data]
  P -.->|optional| W
```

| Piece | What it is | What it does |
|---|---|---|
| **GitHub Pages** | `index.html`, the phone app | Home, History, Ask and Settings. Runs its own paper book while it is open. |
| **GitHub Actions** | `scan.yml` runs `scanner.js` every 5 minutes | The cloud paper book. Saves `state.json` and sends Telegram alerts. |
| **Cloudflare Worker** | `worker/worker.js`, pasted into Cloudflare (steps in `worker/SETUP.md`) | Answers Telegram commands instantly, starts the scan every 5 minutes (the clock), keeps your history backup, and holds your "trade today" choice. The scanner asks it (`GET /gate`) and reports to it (`POST /report`). The app can also call `/setgate` and `/tz`. |
| **Telegram** | Your bot | Alerts and commands. |

The scanner never reads Telegram itself when `WORKER_URL` is set. `state.json` is public, so never put secrets in it.

## Quick start

1. **Get the code.** Fork this repository, or upload these files to a new one.
2. **Turn on GitHub Pages.** Repository **Settings > Pages**, deploy from the `main` branch, root folder. Your app is at `https://<you>.github.io/<repo>/`.
3. **Add secrets** in **Settings > Secrets and variables > Actions**: `TG_TOKEN`, `TG_CHAT` (and `WORKER_URL`, `WORKER_KEY` if you use the Worker). Never commit the values.
4. **Enable Actions.** Open the **Actions** tab, enable workflows, then run **scan** once with **Run workflow** to confirm that Telegram receives "Manual scan finished".
5. **Open the app** on your phone and use **Add to Home screen** so it opens like an app.
6. **Optional:** in **Settings > Bot and alerts** enter the Worker address and key so the app and the bot share the same "trade today" choice.

## Using the app

### Home

Sessions and killzones, bias stack (Daily, 4H, 1H and the chart timeframe), risk desk status, the **Trading today** switch, balance summary, chart, watch list and live orders.

**The chart**

| Gesture | What it does |
|---|---|
| Drag sideways | Move through history. The view stays put while new candles arrive. |
| Pinch, mouse wheel, `+` / `-` | Zoom. Pinch keeps the candles under your fingers in place. |
| Press and hold, then slide | Crosshair with time, open, high, low, close and change for the candle. |
| Tap | Show or hide the crosshair. It stays until you tap again. |
| Double-tap or **Live** | Jump back to the newest candle. |

The tag next to the title shows **LIVE** or **scrolled back**. Dashed boxes are orders that have not filled yet.

**Liquidity ladder.** Under each coin in **Watching**, tap *Liquidity ladder* to see the nearest liquidity pools. It stays open until you tap it again.

### History

Calendar heat map, win rate by day, profit factor, average R, filters by result and coin, and **Download CSV**.

### Ask

Desk Master explains SMC terms and summarises your orders. Add an Anthropic API key in Settings to unlock free-form answers. The key stays on your phone.

### Settings

Everything that affects trading is a **draft** until you deploy it.

1. Change values, or tap a **risk profile**.
2. A bar appears: **N changes not deployed**, with **Discard** and **Deploy**.
3. **Deploy** opens a review sheet that lists each change as old value, new value, with warnings for risky choices. Keys and tokens are never shown on it.
4. **Confirm and deploy** applies the changes. **Cancel** keeps the draft.

| Profile | Risk per order | Min score | Max same direction | Loss lock | Heat cap | Breakeven | HTF only | Key level |
|---|---|---|---|---|---|---|---|---|
| Conservative | 0.5% | 80 | 1 | 2R | 2R | +1R | On | Required |
| Balanced | 1% | 70 | 2 | 3R | 3R | +1R | Off | Required |
| Aggressive | 2% | 60 | 3 | Off | 6R | Off | Off | Not required |

Voice and personality settings are the exception: they apply instantly so that you can hear them.

## The strategy

`engine.js` is the single copy of the strategy. It runs in Node (`require('./engine.js')`) and in the browser (`window.SMC`), so the app, the scanner and the backtest always agree.

### Score chips (0 to 100, default minimum 70)

| Chip | Points |
|---|---|
| Sweep + CHoCH + order block | 45 (65 when no 1H data is available) |
| ...displacement closes outside the outer 25% of its candle | capped at 30 |
| Key level swept (PDH/PDL/EQH/EQL) | +20 |
| With the 1H trend | +15 |
| Killzone (London 07-10 UTC, NY 12-15 UTC) | +10 |
| Price inside the order block | +10 |
| ADX not flat | +10 |
| Premium/discount agrees (longs in discount, shorts in premium) | +10 |
| Premium/discount fights the trade | -15 |
| FVG overlaps the order block | +5 |
| SMT divergence (BTC vs ETH, SOL vs BTC) | +5 |

Flat ADX, minimum stop and killzone-only switch a setup off whatever its score. Missing SMT data is not a failed SMT.

### Setup types (playbooks)

More types means more orders, not automatically more profit. Run the backtest and keep only the types that hold up.

| Id | Setup | Entry | Stop |
|---|---|---|---|
| `smc` | Sweep of a key level, CHoCH displacement, order block | order block midpoint | beyond the sweep wick |
| `pull` | Trend pullback: 1H trend, price dips to the 15m EMA20 and closes back with the trend | close of the signal candle | beyond the dip |
| `sess` | Asia high/low swept in the London killzone, closed back inside | close of the signal candle | beyond the sweep wick |
| `box` | Box breakout: a high that held 4+ candles, first strong close above it | retest of the box ceiling | box floor |
| `amd` | Judas swing (AMD, opt-in): the Asia range is swept in the London window, then the first strong close back through the Asia open | the close of that candle | beyond the sweep wick |

Every type uses the same score chips, minimum score, targets, risk desk and alerts.

## Safety defaults (new)

- **Breakeven stop:** moves to entry at +1R (`BE_AT_R`, set another value to change it).
- **Daily loss guard:** no new orders after -3R in a day (`DAILY_LOSS_R`).
- **Session filter:** orders only in the London and New York killzones (`KILLZONE_ONLY=off` to allow all hours).
- **Funding check:** skips a long when funding is above 0.05% and a short when below -0.05% (`FUNDING_MAX_PCT=0` to turn off). If the data cannot be fetched, the setup is not blocked.
- **Weekly report:** Sunday evening (your time) on Telegram: closed trades, net R, best and weakest setup type.

## Risk sizing and strategy questions (new)

- **Size on every alert:** each order message shows the risk in dollars, the position size in coins, and the position value (from your `BAL` and `RISK` settings).
- **Stop away from the sweep:** the stop now sits 0.5 ATR beyond the swept extreme instead of 0.1 (`SL_BUF_ATR`, set 0.1 for the old tight stop). Wider stop means a smaller position for the same dollar risk.
- **Volume check (off by default):** `VP_FILTER=on` skips a setup when there is little volume at the entry price or the busiest price of the last 24 hours (the point of control) is more than 2 ATR away. The walk-forward now runs twice, without and with this check, and sends both reports, so you can see whether it helps before switching it on. Stop distance can be compared in the walkforward run with the `stop` box (0.1, 0.5, 1, 1.5).
- **Weekly loss lock:** no new orders once the last 7 days are at -6R (`WEEK_LOSS_R`, 0 = off).
- **Loss streak pause:** 3 losses in a row pauses new orders for 12 hours (`STREAK_MAX`, 0 = off).
- **Strategy question:** when a setup scores 80 or more (`ASK_MIN`, 0 = never ask), the bot names the best strategy for it, shows entry, stop, target, reward to risk and size, and asks **Place order** or **Skip** in Telegram. Lower scores are placed automatically as before. For the buttons to work with the Worker, redeploy `worker/worker.js`.
- **Three views, same trade:** under the chart and in the Telegram question, each setup is described the way an ICT, an SMC and a Price Action trader would name it (for example sell-side liquidity, bullish order block, support). It is one price event with three names, not extra confirmation.

## Risk desk

These only stop **new** orders. Open trades always keep running.

| Setting | Default | Scanner environment variable |
|---|---|---|
| Same-direction cap across BTC/ETH/SOL | 2 (0 = off) | `MAX_SAME_DIR` |
| Daily loss lock in R | off | `DAILY_LOSS_R` |
| Max open heat in R | off | `MAX_HEAT_R` |
| Breakeven at +R | off | `BE_AT_R` |
| HTF only (block against Daily/4H trend) | off | `HTF_ONLY=on` |
| News blackout `HH:MM/before/after` | off | `NEWS_BLACKOUT` |

The app has the same settings under **Settings > Risk rules**. The cloud scanner cannot read your phone, so set the variables in `.github/workflows/scan.yml` if you want them there too.

## Configuration

### Secrets (names only, never values)

| Where | Names |
|---|---|
| GitHub repository secrets | `TG_TOKEN`, `TG_CHAT`, `WORKER_URL`, `WORKER_KEY` |
| Cloudflare Worker secrets | `TG_TOKEN`, `TG_CHAT`, `WORKER_KEY` |
| Your phone (local storage only) | Worker address and key, Telegram token and chat ID, Anthropic API key, Desk Master settings |

### Scanner environment variables

Set these in the `env:` block of `.github/workflows/scan.yml`.

| Variable | Default | Meaning |
|---|---|---|
| `SYMS` | `BTCUSDT,ETHUSDT,SOLUSDT` | Coins to watch |
| `TFS` | `15m` | Timeframes to scan (`5m`, `15m`, `1h`) |
| `PLAYBOOKS` | `smc,pull,sess,box` | Setup types to trade. Add `amd` to include the Judas swing |
| `AUTO_TRADE_DAY` | `off` | `on` = trade every day unless you send /nahhh; no daily question is needed. Risk limits still apply |
| `TG_RESET_WEBHOOK` | `on` | If a leftover Telegram webhook blocks replies and no Worker is linked, remove it automatically. `off` = only report it |
| `MIN` | `70` | Minimum score |
| `BAL` | `1000` | Starting balance (display currency, no conversion) |
| `RISK` | `1` | Percent of balance risked per order |
| `CURRENCY` | `USD` | Display currency |
| `MAX_TRADES_PER_DAY` | `3` | New orders per trading day |
| `MIN_RR` | `2` | Smallest reward-to-risk for the target |
| `MIN_STOP_PCT` | `0` | Skip setups whose stop is closer than this percent of price |
| `ADX_MIN` | `20` | ADX below this counts as flat |
| `KILLZONE_ONLY` | off | `on` = only London and New York hours |
| `REQUIRE_LEVEL` | on | `off` = any swing sweep can qualify |
| `EQ_TOLERANCE_PCT` | `0.1` | How close two highs or lows count as equal |
| `BIAS_TF` | `1h` | Bias timeframe |
| `SMT` | on | `off` disables SMT divergence |
| `CUTOFF_HOUR` | `21` | No new orders from this hour until 5am (24h clock, your time zone) |
| `HEARTBEAT_H` | `12` | Hours between check-in messages on active days (0 = off) |
| `CLOSED_ALERTS` | on | `off` stops "setup spotted while closed" messages |

The trading day starts at **5am** in your time zone. Until you choose **Trade today**, the bot places no new orders.

## Backtest and lab

1. Open **Actions**, choose **backtest** (or **lab**), tap **Run workflow**.
2. Pick the days of history and the timeframe (backtest) or the days and the round-trip cost (lab), then run. The result is sent to Telegram.

The first seven backtest rows are the original comparison and run on the *old book* (old scoring, no same-direction cap, no new gates) so their numbers stay reproducible. The last three rows each switch on one new tool: premium/discount scoring, the same-direction cap of 2, and breakeven at 1R.

The lab tests several classic strategies with fixed rules (no tuning), trading costs, and a split between the first 60% of the period (train) and the last 40% (test).

## Telegram commands

| Command | What it does |
|---|---|
| `/today` | Trade today |
| `/nahhh` | No trade today (cancels orders that have not filled) |
| `/status` | Prices and setups |
| `/orders` | Active and recent orders |
| `/timezone Region/City` | Set your time zone, for example `/timezone Asia/Manila` |
| `/help` | List the commands |

Replies can take up to about 15 minutes without the Worker.

## Development and tests

```bash
node engine.test.js     # offline tests, exit code 1 on failure
```

The `engine` workflow runs the tests on every push and pull request. There is no build step: the app is plain HTML and JavaScript, and `sw.js` caches it for fast starts. When you change the app, bump the cache name in `sw.js`.

## File map

| File | Purpose |
|---|---|
| `index.html` | The phone app (chart, settings, history, chat). |
| `engine.js` | The strategy. Works as `require('./engine.js')` in Node and as `window.SMC` in the browser. |
| `scanner.js` | Cloud paper book. Exports `analyze`, `evalOrder`, `scanLong`, `mir`, `main`, `tradingDay`. |
| `backtest.js` | Replays the strategy on real history and compares settings (manual Action). |
| `lab.js` | The training lab (manual Action). |
| `engine.test.js` | Offline tests. |
| `python/learn.py` | Learner. `learn` reads `state.json` and writes `learned.json`; `collect` downloads Binance candles to `data/`; `selftest` checks it. Standard library only. |
| `learned.json` | Learner output shown in Settings. Advisory only. |
| `.github/workflows/learn.yml` | Runs the learner weekly (Mondays 06:00 UTC) and on demand. |
| `sw.js`, `manifest.json`, `icon-*.png` | Offline cache and installable app files. |
| `state.json` | Cloud orders and state. Committed by the scan workflow only. |
| `.github/workflows/` | `scan.yml` (every 5 min), `engine.yml` (tests), `backtest.yml` and `lab.yml` (manual). |

## Troubleshooting

| Symptom | What to check |
|---|---|
| No scan runs and no Telegram alerts | Actions tab: is **scan** enabled and green? Are `TG_TOKEN` and `TG_CHAT` set? Telegram error 401 means a bad token, 400 a wrong chat ID, 403 means open the bot and tap Start. |
| App shows old screens after an update | Close and reopen it. If it persists, clear the site data once. |
| Chart says "waiting" instead of LIVE | The price stream is reconnecting. It retries by itself. |
| No orders are placed | Is **Trade today** on? Is it before the stop hour? Check the risk desk line on Home for a loss lock. |
| Bot and app use different time zones | Settings > Time zone, deploy, or send `/timezone` to the bot. |

## Privacy and security

- Settings are staged and confirmed, so a stray tap cannot change your risk.
- Keys and tokens are stored only in your phone's browser storage and are masked in the review sheet.
- `state.json` is public in the repository. It holds paper orders and settings only, never secrets.
- Nothing in this project can place a real trade.

## Disclaimer

SMC Desk is an educational paper trading tool. Past results, simulated or backtested, do not predict future results. Nothing here is financial advice.

## Bot learning

`python/learn.py` groups closed paper orders (win or loss, breakeven excluded) by coin and direction, coin and hour, and score band. A group is flagged **avoid** or **strong** only with at least 20 orders and when the 95% Wilson interval of its win rate sits fully below or above the breakeven rate for its reward-to-risk. Smaller losing groups appear under **watching**. Nothing is applied automatically: you read the notes in Settings and decide. Run `python python/learn.py selftest` to check it.

### Self-learning (cloud bot)

On every scan the cloud bot checks its own closed orders from the last 45 days, grouped by setup type with score band (for example `Box breakout 70-79`) and by coin with direction (for example `SOL short`). A group is **stopped** only when it has at least 20 closed trades and the upper end of its 95% win-rate range is still below the breakeven rate for its reward-to-risk. At most 3 groups are stopped at once. Nothing ever raises risk or loosens a rule. It tells you in Telegram when it stops or resumes a group. Open trades keep running. Older losses age out of the 45-day window, so a stopped group gets tested again later. Settings, Bot learning shows what is stopped. Day-one data comes from the **seed** workflow (Actions, seed, Run workflow): it replays the last 180 days with the bot's live settings, saves the won and lost trades to `seed-trades.json` and refreshes monthly. The bot counts those past trades plus only the live trades made after the seed, so nothing is counted twice, and it ignores a seed older than 75 days. Backtest trades come from the same code that picked them, so treat them as history, not proof: the bot only uses them to stop what has clearly lost. Turn it off with `AUTO_LEARN=off`, or change the sample size with `LEARN_MIN_N`. The weekly Python learner above stays advisory.

## Correlated heat

BTC, ETH and SOL tend to move together, so three same-direction trades are closer to one big trade than to three independent ones. With **Correlated heat** on (Settings, Deploy; cloud bot: `CORR_HEAT=on`), open heat is the plain R total plus, for every same-direction pair, the pair's correlation times the smaller of the two risks. Starting correlations: BTC-ETH 0.85, BTC-SOL 0.75, ETH-SOL 0.80, same coin 1. Example: BTC long plus ETH long counts 2.85R, not 2R. Opposite directions and breakeven trades add nothing. It only matters when a **Max open heat** cap is set, it only blocks new orders, and the same-direction cap still applies on top. Home shows the effective heat with the raw R beside it. It is off by default.

## Expectancy dashboard

The History page opens with an **Expectancy** card built from your closed orders (`performance()` in `engine.js`). It splits results by setup type, score band (70-79, 80-89, 90+) and session. Every row shows the sample size `n`, win rate (wins over all closed trades), average R, expectancy (pWin x average win - pLoss x average loss, per won or lost trade) and profit factor. Under about 20 trades a row is marked as a small sample. The weakest setup-type and score-band combinations get a **Switch off** button. It is staged like every setting: it only counts after you open Settings and press **Deploy**. A switched-off combination blocks new orders only; open trades keep running. For the cloud bot set `DISABLED_COMBOS`, for example `DISABLED_COMBOS=box|70-79`.

## Walk-forward validation

`walkforward.js` replays the same strategy code on real Binance history in rolling windows (default 180 days train, 60 days test, step 30) and tags every trade with its market regime: trending or ranging (efficiency ratio of the last 48 hourly closes, 0.30 or more is trending) and high or low volatility (last 24 hours against the recent median). It ranks each playbook by robustness: the average test result minus half the spread between windows, so a playbook that is good in every window beats one that was great once. A window only counts with 8 or more trades. It also shows how much the train period flattered each playbook, and what happens if you always follow the best playbook of the last train period. Nothing is tuned and no setting is changed. Run it from **Actions > walkforward > Run workflow** (also monthly); the report goes to the log and Telegram. It downloads 1-minute candles for about 390 days, so allow up to an hour. `node walkforward.test.js` checks the maths offline.

## Judas swing (AMD)

AMD stands for accumulation, manipulation, distribution (also called Power of 3). Big players tend to build the day's first move as a trap: price sits in a range (the Asia session), then makes a quick false move through one side of it to grab stops (the manipulation, often called a Judas swing), then runs the other way (the distribution). The **Judas swing (AMD)** setup type looks for that sequence and never causes it: it is detection only, on paper.

A long needs all of these: the Asia range is done and not too wide, price sweeps below the Asia low inside the London window (08:00 to 11:59 UTC), the Asia high is not taken, and then a strong candle (body at least 0.8 ATR) is the first to close back above the Asia open. The stop goes just under the sweep wick and the target is 2R. A short mirrors it. It differs from **Asia sweep in London**, which triggers on the very first candle that closes back inside the range; this one waits for the larger confirmation of reclaiming the Asia open, so it fires less often.

It is off by default, so nothing changes until you switch it on in Settings (Setup types, then Deploy) or add `amd` to `PLAYBOOKS` for the cloud bot. It is a pattern from trading lore, not a proven edge: run **walkforward** first. The walk-forward workflow now includes it, so its report shows whether this setup type held up across windows and regimes.

## Trade every day and Telegram replies

By default the bot asks each morning and places no new orders until you answer. Set **`AUTO_TRADE_DAY=on`** (cloud bot, in `scan.yml`) and/or switch on **Trade every day** in the app (Settings, then Deploy) and it trades every day instead; you can still skip a day with **/nahhh** or **No trade today**, and your explicit choice always wins over auto mode. Open trades and all risk limits behave as before.

**Instant replies need the Worker.** Without it, Telegram is read only when a scan runs (every 5 to 15 minutes, often late). With it, Telegram talks to the Worker directly. The Worker address is the `.workers.dev` link Cloudflare gives you, never the GitHub Pages address of the app. In the app, **Settings, Bot and alerts, Test bot connection** checks the address, key, Telegram link, clock and scanner in one tap. The scanner never deletes the Worker's Telegram link.

**History disappeared?** The app keeps orders and settings in the phone browser's storage, which Android or Telegram can clear. Use **Settings, Backup and restore** (copy a backup, or save it to the bot cloud, which also happens automatically every 10 minutes while the app is open). Keys and tokens are never backed up.

If your replies seem ignored, the scanner now repairs the two usual causes. If the Worker is configured but not answering, it reads Telegram directly. If a leftover Telegram webhook blocks it from reading replies and no Worker is linked, it removes the webhook once and tells you in Telegram (set `TG_RESET_WEBHOOK=off` to only report it).

## Is the scanner really running?

Three separate things can look like one bot. The **cloud scanner** (GitHub Actions, `scan.yml`) places the cloud book, sends the 5am question and reports to the Worker. The **phone app** has its own simulation (Orders, source **This app**), which only runs while the app is open and sends its own Telegram alerts. The **Worker** answers `/status` and `/orders` from the scanner's last report, so if the scanner stops, those answers go stale ("The scanner has not reported yet").

The scanner only runs when a clock starts it: GitHub's own schedule (best effort, often late) or your Cloudflare clock. Each run is now named in the Actions list, for example `scan (worker)`, `scan (github-clock)` or `scan (manual)`. To measure it, run **Actions > clockcheck > Run workflow** (it also runs daily). It reads the last 24 hours of scan runs and sends Telegram a verdict (HEALTHY, SLOW, UNRELIABLE or NOT RUNNING), how many scans each clock started, and the longest gaps with local times.
