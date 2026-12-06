# SMC Desk

**Paper trading only.** No real orders are ever placed, no exchange keys are used, and nothing here is financial advice.
A score is how many SMC conditions line up. It is **not** a win probability.

## How the pieces fit

| Piece | What it is | What it does |
|---|---|---|
| **GitHub Pages** | `index.html` (the phone app, opens inside Telegram) | Shows Home, History, Ask and Settings. Runs its own paper book while it is open. |
| **GitHub Actions** | `scan.yml` runs `scanner.js` every 5 minutes | The cloud paper book. Runs 24/7, saves `state.json`, sends Telegram alerts. |
| **Cloudflare Worker** | separate project, not in this repo | Answers Telegram commands and holds your "trade today" choice. The scanner asks it (`GET /gate`) and reports to it (`POST /report`). |
| **Telegram** | your bot | Alerts, and the commands /today /nahhh /status /orders /timezone /help. |

The scanner never reads Telegram itself when `WORKER_URL` is set. `state.json` is public, so never put secrets in it.

## File map

| File | Purpose |
|---|---|
| `engine.js` | The one copy of the strategy. Works as `require('./engine.js')` in Node and as `window.SMC` in the browser. |
| `scanner.js` | Cloud paper book. Exports `analyze`, `evalOrder`, `scanLong`, `mir`, `main`, `tradingDay`. |
| `index.html` | Phone app. |
| `sw.js` | Caches the app and `engine.js` for fast starts. |
| `backtest.js` | Replays the strategy on real history and compares settings (manual Action). |
| `lab.js` | The training lab (manual Action). |
| `engine.test.js` | Offline tests. Run `node engine.test.js`. Exit code 1 on failure. |
| `state.json` | Cloud orders and settings state (committed by the scan workflow only). |
| `.github/workflows/` | `scan.yml` (every 5 min), `engine.yml` (tests on push and pull request), `backtest.yml`, `lab.yml` (manual). |

## Secret names (names only, never values)

GitHub repository secrets: `TG_TOKEN`, `TG_CHAT`, `WORKER_URL`, `WORKER_KEY`.
Cloudflare worker secrets: `TG_TOKEN`, `TG_CHAT`, `WORKER_KEY`.
The phone keeps its own copies (worker address and key, Telegram token, chat id, Desk Master settings, voice) in its local storage.

## Run the backtest and the lab

1. In GitHub open **Actions**, choose **backtest** (or **lab**), tap **Run workflow**.
2. Pick the days of history and the timeframe, then run. The result is sent to Telegram.
3. The first seven backtest rows are the original comparison and run on the *old book* (old scoring, no same-direction cap, no new gates) so their numbers stay reproducible. The last three rows each switch on one new tool: premium/discount scoring, the same-direction cap of 2, and breakeven at 1R.

## Score chips (0 to 100, default minimum 70)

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

Flat ADX, minimum stop and killzone-only still switch a setup off whatever its score. Missing SMT data is not a failed SMT.

## Setup types (playbooks)

The bot can look for four kinds of setup. More types means more orders, but not automatically more profit: run the backtest and keep only the types that hold up.

| Id | Setup | Entry | Stop |
|---|---|---|---|
| `smc` | Sweep of a key level, CHoCH displacement, order block | order block midpoint | beyond the sweep wick |
| `pull` | Trend pullback: 1H trend, price dips to the 15m EMA20 and closes back with the trend | close of the signal candle | beyond the dip |
| `sess` | Asia high/low swept in the London killzone, closed back inside | close of the signal candle | beyond the sweep wick |
| `box` | Box breakout: a high that held 4+ candles, first strong close above it | retest of the box ceiling | box floor |

Every type uses the same score chips (pattern 45, 1H trend 15, killzone 10, ADX 10, a type-specific bonus 10, premium/discount) and the same minimum score, targets, risk desk and Telegram alerts. Choose the types with `PLAYBOOKS` (default `smc,pull,sess,box`, set `PLAYBOOKS=smc` for the original setup only) or in the app under Settings. Raise `MAX_TRADES` (default 3 new orders a day) in `scan.yml` if you want more orders.

## Risk desk (paper)

These only stop **new** orders. Open trades always keep running.

| Setting | Default | Scanner environment variable |
|---|---|---|
| Same-direction cap across BTC/ETH/SOL | 2 (0 = off) | `MAX_SAME_DIR` |
| Daily loss lock in R | off | `DAILY_LOSS_R` |
| Max open heat in R | off | `MAX_HEAT_R` |
| Breakeven at +R | off | `BE_AT_R` |
| HTF only (block against Daily/4H trend) | off | `HTF_ONLY=on` |
| News blackout `HH:MM/before/after` | off | `NEWS_BLACKOUT` |

The app has the same settings under **Settings, Risk desk**. The cloud scanner cannot read your phone, so set the environment variables in `scan.yml` if you want them there too.
