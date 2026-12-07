"""
ClickHouse(kstock DB) 분봉 로더 — 읽기 전용, 서버 부하 최소화

접속 정보는 코드에 넣지 않는다.
  CH_URL       필수. 예: http://<서버주소>:<포트>  (HTTP 인터페이스)
  CH_USER / CH_PASSWORD  선택. 없으면 인증 헤더 없이 보낸다 (프록시가 주입하는 환경용)

모든 쿼리에 readonly=1, max_execution_time, max_threads 제한을 붙인다. 쓰기/DDL 은 보내지 않는다.

사용법
  python krdata_ch.py inspect                 # 테이블 컬럼/정렬키/파티션키/행수/기간 (메타데이터 위주)
  python dolpago_v2.py --source clickhouse --start 2026-06-01 --end 2026-11-30

컬럼 이름은 서버마다 다를 수 있어 후보 이름으로 자동 매칭하고, 안 맞으면
  --ch-bar-cols "code=symbol,ts=bar_time,open=o,high=h,low=l,close=c,volume=vol"
  --ch-univ-cols "date=trade_date,code=symbol"
로 지정한다.
"""

import io
import os
import sys

import pandas as pd
import requests

DB = os.environ.get("CH_DB", "kstock")
SETTINGS = {"readonly": "1", "max_execution_time": "120", "max_threads": "2",
            "max_result_rows": "20000000", "result_overflow_mode": "throw"}
INSPECT_TABLES = ["stock_bar_1m", "stock_bar_1d", "stock_trades", "stock_orderbook", "stock_master",
                  "stock_listing", "univ200", "univ_top200", "stock_vi", "market_session"]

CANDIDATES = {
    "code": ["code", "stock_code", "shcode", "symbol", "ticker", "isu_cd", "jongmok_code"],
    "ts": ["ts", "time", "datetime", "bar_time", "minute", "dt", "timestamp", "bar_ts", "t"],
    "date": ["date", "trade_date", "dt", "day", "trd_dd", "biz_date"],
    "open": ["open", "o", "open_price", "opn"],
    "high": ["high", "h", "high_price"],
    "low": ["low", "l", "low_price"],
    "close": ["close", "c", "close_price", "price", "last"],
    "volume": ["volume", "v", "vol", "qty", "acc_volume", "trade_volume"],
    "rank": ["rank", "rnk", "rn", "amount_rank"],
}


def _auth():
    u, p = os.environ.get("CH_USER"), os.environ.get("CH_PASSWORD")
    return (u, p) if u else None


def query(sql, fmt="Parquet", timeout=180):
    """SELECT 만 허용. 결과를 DataFrame 으로."""
    head = sql.lstrip().split(None, 1)[0].upper()
    if head not in ("SELECT", "WITH", "DESCRIBE", "SHOW", "EXISTS"):
        raise ValueError("읽기 쿼리만 허용: " + head)
    url = os.environ.get("CH_URL")
    if not url:
        raise SystemExit("환경변수 CH_URL 이 필요합니다. 예: export CH_URL=http://<서버주소>:<포트>")
    r = requests.post(url, params={**SETTINGS, "database": DB, "default_format": fmt},
                      data=sql.encode(), auth=_auth(), timeout=timeout)
    if r.status_code != 200:
        raise RuntimeError(f"ClickHouse {r.status_code}: {r.text[:500]}")
    if fmt == "Parquet":
        return pd.read_parquet(io.BytesIO(r.content)) if r.content else pd.DataFrame()
    return r.text


def columns(table):
    df = query(f"SELECT name, type FROM system.columns WHERE database='{DB}' AND table='{table}' ORDER BY position")
    return dict(zip(df["name"], df["type"]))


def pick(cols, role, override=None):
    if override and role in override:
        return override[role]
    low = {c.lower(): c for c in cols}
    for cand in CANDIDATES[role]:
        if cand in low:
            return low[cand]
    raise KeyError(f"'{role}' 컬럼을 찾지 못함 (있는 컬럼: {list(cols)}). --ch-*-cols 로 지정하세요.")


def parse_map(s):
    return dict(kv.split("=", 1) for kv in s.split(",")) if s else {}


def inspect(tables=INSPECT_TABLES):
    """메타데이터만 읽는다 (system.tables / system.columns). 기간은 파티션 min/max 로 추정."""
    t = query(f"SELECT name, engine, partition_key, sorting_key, total_rows, "
              f"formatReadableSize(total_bytes) AS size FROM system.tables WHERE database='{DB}' ORDER BY name")
    pd.set_option("display.width", 200, "display.max_colwidth", 80, "display.max_rows", 500)
    print(t.to_string(index=False))
    for name in tables:
        if name not in set(t["name"]):
            print(f"\n## {name}: 없음")
            continue
        print(f"\n## {name}")
        for c, ty in columns(name).items():
            print(f"  {c:28s} {ty}")
        parts = query(f"SELECT min(partition) AS p0, max(partition) AS p1, count() AS n FROM system.parts "
                      f"WHERE database='{DB}' AND table='{name}' AND active")
        print("  파티션:", parts.to_dict("records"))


def trading_days(start, end, bar_table="stock_bar_1d", override=None):
    start, end = pd.Timestamp(start).date(), pd.Timestamp(end).date()
    cols = columns(bar_table)
    dc = override.get("date") if override else None
    if dc is None:
        dc = next((c for c in cols if c.lower() in CANDIDATES["date"]), None) or pick(cols, "ts")
    df = query(f"SELECT DISTINCT toDate({dc}) AS d FROM {bar_table} "
               f"WHERE toDate({dc}) BETWEEN '{start}' AND '{end}' ORDER BY d")
    return [str(x)[:10] for x in df["d"]]


def universe_for(day, univ_table, univ_map, top):
    cols = columns(univ_table)
    dc, cc = pick(cols, "date", univ_map), pick(cols, "code", univ_map)
    order = ""
    try:
        order = f" ORDER BY {pick(cols, 'rank', univ_map)}"
    except KeyError:
        pass
    df = query(f"SELECT {cc} AS code FROM {univ_table} WHERE toDate({dc}) = '{day}'{order} LIMIT {int(top)}")
    return [str(c) for c in df["code"]]


def load_clickhouse(start, end, top=200, univ_table="univ_top200", univ_lag=1, bar_table="stock_bar_1m",
                    bar_map=None, univ_map=None, utc_offset_hours=None, cache_dir="data/ch_1m", refresh=False):
    """[start, end] 각 거래일 D 에 대해
         유니버스 = univ_table 의 (D 에서 univ_lag 거래일 전) 상위 top 종목
         (univ_lag=1 기본: 그날 거래대금으로 만든 그날 유니버스를 쓰면 결과를 미리 보는 셈이 된다)
       그 종목들의 D 분봉을 가져온다. 하루 단위 parquet 캐시.
       반환: {code: DataFrame(open, high, low, close, volume, index=KST 시각)}
       한 종목이 유니버스에 들어간 날만 들어 있다 (전일 종가/최근 5일 평균은 '직전 포함일' 기준이 됨)."""
    os.makedirs(cache_dir, exist_ok=True)
    bar_map, univ_map = bar_map or {}, univ_map or {}
    days = trading_days(pd.Timestamp(start) - pd.Timedelta(days=14 * max(univ_lag, 1)), end)
    bc = None
    frames = []
    for k, day in enumerate(days):
        if day < str(pd.Timestamp(start).date()) or k < univ_lag:
            continue
        path = os.path.join(cache_dir, f"{day}_{univ_table}_lag{univ_lag}_top{top}.parquet")
        if os.path.exists(path) and not refresh:
            frames.append(pd.read_parquet(path))
            continue
        codes = universe_for(days[k - univ_lag], univ_table, univ_map, top)
        if not codes:
            print(f"  {day}: 유니버스 없음, 건너뜀")
            continue
        if bc is None:
            cols = columns(bar_table)
            bc = {r: pick(cols, r, bar_map) for r in ("code", "ts", "open", "high", "low", "close", "volume")}
        inlist = ",".join("'" + c.replace("'", "") + "'" for c in codes)
        df = query(f"SELECT toString({bc['code']}) AS code, {bc['ts']} AS ts, {bc['open']} AS open, "
                   f"{bc['high']} AS high, {bc['low']} AS low, {bc['close']} AS close, {bc['volume']} AS volume "
                   f"FROM {bar_table} WHERE toDate({bc['ts']}) = '{day}' AND toString({bc['code']}) IN ({inlist}) "
                   f"ORDER BY code, ts")
        df["ts"] = pd.to_datetime(df["ts"]).dt.tz_localize(None) if hasattr(df["ts"], "dt") else df["ts"]
        df.to_parquet(path + ".tmp", index=False)
        os.replace(path + ".tmp", path)
        frames.append(df)
        print(f"  {day}: {df['code'].nunique()} 종목 {len(df):,} 봉")
    if not frames:
        return {}
    all_ = pd.concat(frames, ignore_index=True)
    all_["ts"] = pd.to_datetime(all_["ts"])
    if utc_offset_hours is None:      # 장중 봉의 시각이 09~15시가 아니면 UTC 저장으로 보고 +9h
        h = all_["ts"].dt.hour.median()
        utc_offset_hours = 9 if h < 6 else 0
        if utc_offset_hours:
            print(f"  시각 중앙값 {h:.0f}시 → UTC 저장으로 판단, +9h (KST)")
    all_["ts"] += pd.Timedelta(hours=utc_offset_hours)
    for c in ("open", "high", "low", "close", "volume"):
        all_[c] = all_[c].astype(float)
    out = {}
    for code, g in all_.groupby("code"):
        out[code] = g.drop(columns="code").drop_duplicates("ts").set_index("ts").sort_index()
    return out


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "inspect":
        inspect(sys.argv[2:] or INSPECT_TABLES)
    else:
        print(__doc__)
