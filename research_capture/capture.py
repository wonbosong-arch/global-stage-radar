"""One-time, read-only KIS history capture for private research. Not for merge.

Only ciphertext leaves the runner; logs carry symbols, counts, dates and error codes.
"""
from __future__ import annotations

import sys
from datetime import date, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import requests

from kis_auth import safe_kis_error_code
from kis_provider import DAILY_PATH, DAILY_TR_ID, KISOverseasPrices, request_with_token_recovery
from nasdaq_p1_private_bundle import seal

SYMBOLS = "SPY EWY EWJ EWT EWH FXI INDA EWG EWU EWA EWC EWZ EWW EWS".split()
FIELDS = ("xymd", "open", "high", "low", "clos", "tvol", "tamt")
ICE_PATH = "/uapi/overseas-price/v1/quotations/rights-by-ice"
PERIOD_PATH = "/uapi/overseas-price/v1/quotations/period-rights"


def get(client, path, tr_id, params, tr_cont=""):
    """Return (payload, response headers) or raise RuntimeError with a safe code."""
    last = "unknown"
    for attempt in range(5):
        headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
                   "appsecret": client.app_secret, "tr_id": tr_id, "custtype": "P"}
        if tr_cont:
            headers["tr_cont"] = tr_cont
        try:
            response, payload = request_with_token_recovery(
                client, path, headers, params, 0.25, allow_refresh=True)
        except requests.RequestException as exc:
            last = type(exc).__name__
        else:
            if response.ok and payload is not None and str(payload.get("rt_cd")) == "0":
                return payload, response.headers
            last = f"HTTP{response.status_code} {safe_kis_error_code((payload or {}).get('msg_cd'))}"
        __import__("time").sleep(2 ** attempt)
    raise RuntimeError(last)


def daily(client, symbol, exchange, modp):
    rows, cursor, pages = {}, "", 0
    while pages < 200:
        payload, _ = get(client, DAILY_PATH, DAILY_TR_ID, {
            "AUTH": "", "EXCD": exchange, "SYMB": symbol, "GUBN": "0", "BYMD": cursor, "MODP": modp})
        pages += 1
        batch = [r for r in (payload.get("output2") or []) if r.get("xymd")]
        new = [r for r in batch if r["xymd"] not in rows]
        if not new:
            break
        for r in new:
            rows[r["xymd"]] = {k: r.get(k) for k in FIELDS}
        cursor = (datetime.strptime(min(rows), "%Y%m%d") - timedelta(days=1)).strftime("%Y%m%d")
    return [rows[d] for d in sorted(rows)], pages


def ice_rights(client, symbol):
    found, errors = {}, []
    for year in range(1993, date.today().year + 1):
        try:
            payload, _ = get(client, ICE_PATH, "HHDFS78330900", {
                "NCOD": "US", "SYMB": symbol, "ST_YMD": f"{year}0101", "ED_YMD": f"{year}1231"})
        except RuntimeError as exc:
            errors.append(f"{year}:{exc}")
            if len(errors) >= 3:
                break
            continue
        for r in payload.get("output1") or []:
            found[tuple(sorted(r.items()))] = r
    return list(found.values()), errors


def period_rights(client, symbol):
    found, errors = [], []
    for year in range(2000, date.today().year + 1):
        nk = fk = cont = ""
        for _ in range(10):
            try:
                payload, headers = get(client, PERIOD_PATH, "CTRGT011R", {
                    "RGHT_TYPE_CD": "%%", "INQR_DVSN_CD": "02", "INQR_STRT_DT": f"{year}0101",
                    "INQR_END_DT": f"{year}1231", "PDNO": symbol, "PRDT_TYPE_CD": "",
                    "CTX_AREA_NK50": nk, "CTX_AREA_FK50": fk}, cont)
            except RuntimeError as exc:
                errors.append(f"{year}:{exc}")
                break
            found += payload.get("output") or []
            if headers.get("tr_cont") not in ("M", "F"):
                break
            cont, nk, fk = "N", payload.get("ctx_area_nk50", ""), payload.get("ctx_area_fk50", "")
        if len(errors) >= 3:
            break
    return found, errors


def main():
    client = KISOverseasPrices()
    out = {"captured_at": datetime.utcnow().isoformat(timespec="seconds") + "Z", "symbols": {}}
    for symbol in SYMBOLS:
        item = out["symbols"][symbol] = {}
        for exchange in ("NYS", "AMS"):
            raw, pages = daily(client, symbol, exchange, "0")
            if raw:
                break
        item["exchange"], item["raw"] = exchange, raw
        item["adjusted"], _ = daily(client, symbol, exchange, "1")
        item["ice"], ice_errors = ice_rights(client, symbol)
        item["period"], period_errors = period_rights(client, symbol)
        item["errors"] = {"ice": ice_errors, "period": period_errors}
        span = f"{raw[0]['xymd']}..{raw[-1]['xymd']}" if raw else "-"
        print(f"{symbol} {exchange} raw={len(raw)} adj={len(item['adjusted'])} pages={pages} {span} "
              f"ice={len(item['ice'])} period={len(item['period'])} errors={ice_errors[:2]} {period_errors[:2]}",
              flush=True)
    target = Path(sys.argv[1])
    target.write_bytes(seal(out, (Path(__file__).parent / "recipient.pem").read_bytes()))


if __name__ == "__main__":
    main()
