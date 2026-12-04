from collections import Counter
from datetime import date
from io import BytesIO
import json
import re

import pandas as pd
import requests

from japan_stock_research import fetch_master_symbols
from japan_topix500 import JPX_FILE, LOCAL_CODE, build_roster, sector_mapping

response = requests.get(JPX_FILE, timeout=20, allow_redirects=False)
print(json.dumps({"jpx_status": response.status_code, "bytes": len(response.content)}))
if response.status_code != 200:
    raise SystemExit(1)
frame = pd.read_excel(BytesIO(response.content), dtype=str, engine="openpyxl").fillna("")
print(json.dumps({"columns": list(frame.columns), "records": len(frame)}))
for column in frame:
    if "size" in str(column).lower():
        print(json.dumps({"field": column, "counts": frame[column].value_counts().to_dict()}))
dates = next(frame[column] for column in frame if str(column).strip().casefold() in {"effective date", "date"})
print(json.dumps({"dates": sorted(set(dates.astype(str)))}))
for column in frame:
    if str(column).strip().casefold() in {"local code", "code"}:
        print(json.dumps({"code_lengths": Counter(map(len, frame[column].astype(str)))}))
try:
    master = fetch_master_symbols(None)
    print(json.dumps({"kis_public_master_rows": len(master)}))
    roster = build_roster(frame, response.content, JPX_FILE, master, date.today())
except ValueError as exc:
    known = {"JPX roster column missing", "JPX TOPIX 500 dates disagree", "Invalid JPX TOPIX 500 membership",
             "Invalid JPX TOPIX 500 source evidence"}
    print(json.dumps({"validation_error": str(exc) if str(exc) in known else type(exc).__name__}))
    raise SystemExit(1) from None
print(json.dumps({"jpx_reference_date": roster["as_of"],
                  "members": len(roster["members"]),
                  "kis_master_verified": sum(item["kis_master"] for item in roster["members"]),
                  "sector_mapped": sum(bool(sector_mapping(item)) for item in roster["members"])}))
