"""Read-only KIS check: which intraday value equals the settled daily close? Saves nothing."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import time

import pandas as pd

from refresh_candidate_prices import CANDIDATES, PRICES
from us_regular_close import MINUTE_PATH, MINUTE_TR_ID

SAMPLE = 100
DAY = "20261221"


def ask(client, venue, symbol, minutes, key, count):
    from kis_provider import request_with_token_recovery
    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": MINUTE_TR_ID, "custtype": "P"}
    params = {"AUTH": "", "EXCD": venue, "SYMB": symbol, "NMIN": str(minutes), "PINC": "1", "NEXT": "1",
              "NREC": str(count), "FILL": "", "KEYB": key}
    _, payload = request_with_token_recovery(client, MINUTE_PATH, headers, params, 0.5, allow_refresh=True)
    if str((payload or {}).get("rt_cd")) != "0":
        raise RuntimeError(str((payload or {}).get("msg_cd")))
    return payload.get("output2") or []


def main():
    from kis_provider import KISOverseasPrices

    prices = pd.read_csv(PRICES, dtype={"symbol": str})
    exchange = pd.read_csv(CANDIDATES, dtype=str).drop_duplicates("symbol").set_index("symbol").exchange
    day = f"{DAY[:4]}-{DAY[4:6]}-{DAY[6:]}"
    settled = prices[prices.date.eq(day)].drop_duplicates("symbol").set_index("symbol")
    names = sorted(set(settled.index) & set(exchange.index))
    chosen = names[::max(1, len(names) // SAMPLE)]
    client, tally, misses, errors, started = KISOverseasPrices(), {}, [], [], time.monotonic()
    for number, symbol in enumerate(chosen):
        try:
            one = ask(client, exchange[symbol], symbol, 1, DAY + "160500", 20)
            five = ask(client, exchange[symbol], symbol, 5, DAY + "160500", 120)
        except Exception as error:  # noqa: BLE001 - no payload in the log
            errors.append([symbol, type(error).__name__, str(error)[:60]])
            continue
        real = settled.loc[symbol]
        pick = {}
        for label, rows in (("1m", one), ("5m", five)):
            today = [r for r in rows if r["xymd"] == DAY]
            at = [r for r in today if r["xhms"] == "160000"]
            before = [r for r in today if "093000" <= r["xhms"] < "160000"]
            if at:
                pick[label + "_open"], pick[label + "_last"] = float(at[0]["open"]), float(at[0]["last"])
            if before:
                pick[label + "_prior"] = float(before[0]["last"])
            if label == "5m" and before:
                pick["high_inside"] = real.high <= max(float(r["high"]) for r in before) + 1e-6 or real.high <= real.close
                pick["low_inside"] = real.low >= min(float(r["low"]) for r in before) - 1e-6 or real.low >= real.close
        for name, value in pick.items():
            good = value if name.endswith("inside") else abs(value / real.close - 1) < 1e-5
            total = tally.setdefault(name, [0, 0, 0])
            total[0] += 1
            total[1] += bool(good)
            total[2] += int((not name.endswith("inside")) and abs(value / real.close - 1) > 0.005)
        if number < 2 or abs(pick.get("1m_last", 0) / real.close - 1) > 1e-5:
            misses.append([symbol, exchange[symbol], real.high, real.low, real.close, pick,
                           [[r[k] for k in ("xymd", "xhms", "open", "high", "low", "last", "evol")]
                            for r in one if "155900" <= r["xhms"] <= "160500"][:6]])
    print("now", datetime.now(timezone.utc).isoformat(), "stocks", len(chosen), "seconds", round(time.monotonic() - started))
    print("[answered, equal to settled close, off by more than 0.5%]", json.dumps(tally))
    print("errors", errors[:20], len(errors))
    for item in misses[:45]:
        print(json.dumps(item, default=str))


if __name__ == "__main__":
    main()
