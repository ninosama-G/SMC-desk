#!/usr/bin/env python3
"""SMC Desk learner (stdlib only). Learns from the bot's own closed paper orders in state.json
and writes learned.json. Advisory only: it never changes trading rules by itself.
  python python/learn.py learn      # state.json -> learned.json
  python python/learn.py collect    # download recent Binance candles into data/
  python python/learn.py selftest
"""
import json, math, os, sys, time, urllib.request
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MIN_N = int(os.environ.get("LEARN_MIN_N", 20))   # samples before a bucket may be flagged
HOSTS = ["data-api.binance.vision", "api.binance.com", "api.binance.us"]

def wilson(w, n, z=1.96):
    if n == 0: return 0.0, 1.0
    p = w / n; d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return max(0.0, c - h), min(1.0, c + h)

def buckets(o):
    t = o.get("fillT") or o.get("created") or 0
    hr = datetime.fromtimestamp(t / 1000, timezone.utc).hour
    sc = int(o.get("sc", 0)) // 10 * 10
    return {f"{o['sym']} {o['dir']}": 1, f"{o['sym']} hour {hr:02d} UTC": 1, f"score {sc}-{sc+9}": 1,
            f"{o['dir']} score {sc}-{sc+9}": 1}

def learn(orders):
    closed = [o for o in orders if o.get("st") in ("WIN", "LOSS")]  # breakeven exits carry no signal
    stats = {}
    for o in closed:
        for b in buckets(o):
            s = stats.setdefault(b, {"w": 0, "n": 0, "be": 0.0})
            s["n"] += 1; s["w"] += o["st"] == "WIN"; s["be"] += 1 / (1 + (o.get("rr") or 2))
    out = {"avoid": [], "strong": [], "watch": []}
    for b, s in stats.items():
        be = s["be"] / s["n"]; lo, hi = wilson(s["w"], s["n"])
        row = {"bucket": b, "n": s["n"], "winRate": round(s["w"] / s["n"], 3), "breakeven": round(be, 3)}
        if s["n"] >= MIN_N and hi < be: out["avoid"].append(row)
        elif s["n"] >= MIN_N and lo > be: out["strong"].append(row)
        elif s["n"] >= 5 and s["w"] / s["n"] < be: out["watch"].append(row)
    for k in out: out[k].sort(key=lambda r: -r["n"])
    wins = sum(o["st"] == "WIN" for o in closed)
    return {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "closedOrders": len(closed),
            "wins": wins, "minSamples": MIN_N, **out,
            "note": "Advisory. A bucket is only flagged after enough orders and a 95% interval that clears breakeven. Small samples stay in watch."}

def collect(days=30):
    os.makedirs(os.path.join(ROOT, "data"), exist_ok=True)
    for sym in ("BTCUSDT", "ETHUSDT", "SOLUSDT"):
        for h in HOSTS:
            try:
                u = f"https://{h}/api/v3/klines?symbol={sym}&interval=1h&limit={min(1000, days * 24)}"
                with urllib.request.urlopen(u, timeout=20) as r: rows = json.load(r)
                with open(os.path.join(ROOT, "data", f"{sym}_1h.json"), "w") as f: json.dump(rows, f)
                print(sym, len(rows), "candles from", h); break
            except Exception as e: print(sym, h, "failed:", e); time.sleep(1)

def selftest():
    mk = lambda st, sym="BTCUSDT": {"sym": sym, "dir": "LONG", "sc": 85, "rr": 2, "st": st, "fillT": 1_700_000_000_000}
    r = learn([mk("LOSS") for _ in range(30)])
    assert any(x["bucket"] == "BTCUSDT LONG" for x in r["avoid"]), r
    r = learn([mk("WIN") for _ in range(30)]); assert r["strong"] and not r["avoid"]
    r = learn([mk("LOSS") for _ in range(6)]); assert not r["avoid"] and r["watch"]
    assert learn([])["closedOrders"] == 0
    print("selftest ok")

if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "learn"
    if cmd == "selftest": selftest()
    elif cmd == "collect": collect()
    else:
        with open(os.path.join(ROOT, "state.json")) as f: st = json.load(f)
        res = learn(st.get("orders", []))
        with open(os.path.join(ROOT, "learned.json"), "w") as f: json.dump(res, f, indent=1)
        print(f"learned from {res['closedOrders']} closed orders: {len(res['avoid'])} avoid, {len(res['strong'])} strong, {len(res['watch'])} watch")
                                               
