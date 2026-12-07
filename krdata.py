"""
국내 주식 데이터 로더 (pykrx 대체)

- universe_naver : 네이버 증권 모바일 API로 후보(시가총액 상위 + 거래량 상위)를 모으고,
                   fchart 일봉으로 "백테스트 시작 전" 기간의 평균 거래대금을 계산해 상위 N개를 고른다.
                   기간 끝 기준으로 고르면 '이미 크게 움직인 종목'이 뽑히는 선택 편향이 생기므로,
                   기본값은 최근 skip_days 거래일을 건너뛴 그 이전 lookback 거래일 기준이다.
- load_yf_cached : 야후 1분봉(최근 약 30일만 제공)을 받아 data/yf_1m 캐시와 합친다.
                   여러 번 실행하면 30일보다 긴 기록이 쌓인다.

pykrx 는 2025년 이후 KRX 로그인(KRX_ID/KRX_PW)이 필요해서 이 환경에서는 실패한다.
"""

import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

import pandas as pd
import requests

UA = {"User-Agent": "Mozilla/5.0"}


def _naver_list(kind, market, pages, page_size=100):
    out = []
    for p in range(1, pages + 1):
        url = f"https://m.stock.naver.com/api/stocks/{kind}/{market}?page={p}&pageSize={page_size}"
        for attempt in range(3):
            try:
                js = requests.get(url, headers=UA, timeout=15).json()
                break
            except Exception:
                time.sleep(1 + attempt)
        else:
            continue
        for s in js.get("stocks", []):
            if s.get("stockEndType") != "stock":
                continue
            out.append((s["itemCode"], s["stockName"], market))
    return out


def naver_daily(code, count=80):
    """fchart 일봉: date, open, high, low, close, volume"""
    url = f"https://fchart.stock.naver.com/sise.nhn?symbol={code}&timeframe=day&count={count}&requestType=0"
    for attempt in range(3):
        try:
            txt = requests.get(url, headers=UA, timeout=15).text
            break
        except Exception:
            time.sleep(1 + attempt)
    else:
        return pd.DataFrame()
    rows = [r.split("|") for r in re.findall(r'data="([^"]+)"', txt)]
    if not rows:
        return pd.DataFrame()
    df = pd.DataFrame(rows, columns=["date", "open", "high", "low", "close", "volume"])
    df = df.replace("null", None).dropna()
    df["date"] = pd.to_datetime(df["date"])
    for k in ["open", "high", "low", "close", "volume"]:
        df[k] = df[k].astype(float)
    return df.set_index("date")


def universe_naver(top=150, skip_days=22, lookback=20, mcap_pages=4, quant_pages=3, min_price=1000):
    """거래대금 상위 top 종목 (yfinance 티커). 순위는 최근 skip_days 거래일을 뺀 그 이전 lookback 거래일의
    평균 거래대금(종가×거래량 근사)으로 매긴다 → 백테스트 기간 결과를 보고 고르는 편향을 줄인다."""
    cand = {}
    for mkt in ("KOSPI", "KOSDAQ"):
        for code, name, m in _naver_list("marketValue", mkt, mcap_pages) + _naver_list("quantTop", mkt, quant_pages):
            if "스팩" in name or re.search(r"우[A-C]?$|우\(", name):
                continue
            cand[code] = (name, m)
    print(f"  후보 {len(cand)}종목 (시가총액/거래량 상위, 스팩·우선주 제외)")

    def one(code):
        d = naver_daily(code, skip_days + lookback + 5)
        if len(d) < skip_days + 5:
            return code, None, None
        win = d.iloc[-(skip_days + lookback):-skip_days] if skip_days > 0 else d.iloc[-lookback:]
        if win["close"].iloc[-1] < min_price:
            return code, None, None
        return code, float((win["close"] * win["volume"]).mean()), (win.index[0], win.index[-1])

    with ThreadPoolExecutor(8) as ex:
        res = [r for r in ex.map(one, cand) if r[1] is not None]
    res.sort(key=lambda r: -r[1])
    sel = res[:top]
    if sel:
        a, b = sel[0][2]
        print(f"  순위 기준 기간 {a:%Y-%m-%d}~{b:%Y-%m-%d}, 상위 {len(sel)}종목 "
              f"(평균 거래대금 {sel[-1][1] / 1e8:,.0f}억 ~ {sel[0][1] / 1e8:,.0f}억)")
    return [f"{code}{'.KS' if cand[code][1] == 'KOSPI' else '.KQ'}" for code, _, _ in sel]


def load_yf_cached(tickers, days=29, cache_dir="data/yf_1m", refresh=True, workers=4):
    """야후 1분봉을 받아 캐시와 합친다. refresh=False 면 캐시만 쓴다.
    09:00 봉(동시호가, 거래량 0)은 build() 에서 걸러진다."""
    import yfinance as yf
    os.makedirs(cache_dir, exist_ok=True)
    end = datetime.now()

    def one(t):
        path = os.path.join(cache_dir, f"{t}.csv")
        old = pd.read_csv(path, index_col=0, parse_dates=True) if os.path.exists(path) else None
        parts = [old] if old is not None and len(old) else []
        if refresh:
            s = end - timedelta(days=days)
            while s < end:
                e = min(s + timedelta(days=7), end)
                for attempt in range(3):
                    try:
                        d = yf.download(t, start=s, end=e, interval="1m", progress=False,
                                        auto_adjust=False, threads=False)
                        break
                    except Exception:
                        time.sleep(2 + attempt * 2)
                        d = pd.DataFrame()
                if len(d):
                    if isinstance(d.columns, pd.MultiIndex):
                        d.columns = d.columns.get_level_values(0)
                    if d.index.tz is not None:
                        d.index = d.index.tz_convert("Asia/Seoul").tz_localize(None)
                    parts.append(d.rename(columns=str.lower)[["open", "high", "low", "close", "volume"]])
                s = e
        if not parts:
            return t, None
        df = pd.concat(parts)
        df = df[~df.index.duplicated(keep="last")].sort_index()
        if refresh:   # 읽기 전용 실행에서는 쓰지 않는다 (병렬 실행 시 반쯤 쓴 파일을 읽는 문제)
            tmp = f"{path}.{os.getpid()}.tmp"
            df.to_csv(tmp)
            os.replace(tmp, path)
        return t, df

    out = {}
    with ThreadPoolExecutor(workers) as ex:
        for t, df in ex.map(one, tickers):
            if df is None or not len(df):
                print(f"  {t}: 데이터 없음")
                continue
            out[t] = df
    n_days = len(pd.Index(pd.concat([d.index.normalize().to_series() for d in out.values()]).unique())) if out else 0
    print(f"  야후 1분봉 {len(out)}/{len(tickers)}종목, 거래일 {n_days}")
    return out
