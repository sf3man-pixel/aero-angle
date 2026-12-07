"""
돌파고 v2 — 검증된 사실만 뼈대로 쓰고, 나머지는 데이터로 고르는 단타 백테스터

자료(스크린샷, 글, 댓글)는 100% 사실이 아니라고 가정한다. 그래서
  - 숫자로 교차 검증된 것만 고정한다:
      1회 고정 금액(약 500만 원), 최대 보유 시간(TimeOver), 손절(Cut),
      같은 날 재진입, 거래대금 상위 종목만 감시, 거래비용이 수익의 큰 몫
  - 나머지(진입 조건, 특징값, 청산 값)는 후보를 여러 개 두고 데이터가 고르게 한다.
  - 고르는 과정이 과최적화되지 않도록 날짜 단위 홀드아웃(마지막 30%)은
    선택이 끝날 때까지 절대 보지 않는다.

전략 후보
  rule    : 돌파고 원형. 슈팅 라벨 → KS 특징 선별 → 분위수 조건 AND 조합 랜덤 탐색
  score   : 같은 라벨로 슈팅/떡락 확률을 로지스틱 회귀(numpy)로 학습.
            진입 = 슈팅 점수 상위, 떡락 점수 높으면 진입 거부 + 보유 중 즉시 청산
  breakout: 비교용 단순 돌파 (당일 신고가 + 거래 가속)
  random  : 비교용 랜덤 진입 (score 와 같은 빈도, 같은 청산 규칙)

검증 절차
  개발 구간(앞 70% 날짜)을 시간순 3조각으로 나눈다.
    - rule : 조각별 수익의 평균 - 0.5*표준편차 가 최대인 규칙 선택 (안정성 우선)
    - score: 1~2조각으로 학습, 3조각에서 임계값/청산값 선택, 개발 전체로 재학습
  홀드아웃(뒤 30% 날짜)에서 딱 한 번 평가하고 기준선과 비교한다.

체결/비용 가정 (보수적)
  - 신호 봉 종가 확인 → 다음 봉 시가 + 슬리피지 틱으로 매수
  - 한 봉 안에서 익절·손절이 같이 닿으면 손절
  - 금액 = min(고정 금액, 당일 분당 평균 거래대금 × 참여율). 너무 작으면 진입 안 함
  - 거래 충격: 금액 / 분당 평균 거래대금 에 비례하는 추가 슬리피지
  - 동시 보유 종목 수 제한, 일일 손실 한도
  - 거래세 기본 0.20% (2026), --cost-year 2021 이면 0.23%

사용법
  python dolpago_v2.py --source synthetic --strength 1      # 파이프라인 검증 (패턴 있음)
  python dolpago_v2.py --source synthetic --strength 0      # 대조군 (패턴 없음 → 손실이어야 정상)
  python dolpago_v2.py --source yfinance --universe pykrx --top 150
  python dolpago_v2.py --source csv --csv-dir data/minute
  python dolpago_v2.py --source clickhouse --start 2026-06-01 --end 2026-11-30 --live-top 200
      (CH_URL / CH_USER / CH_PASSWORD 환경변수, 읽기 전용. krdata_ch.py 참고)
"""

import argparse
import json
import os
import time

import numpy as np
import pandas as pd

from backtest_dolpago import load_csv_dir, tick_size, universe_pykrx
from krdata import load_yf_cached, universe_naver
from krdata_ch import load_clickhouse, parse_map

WINDOWS = [1, 3, 5, 10, 30]
BARS_PER_DAY = 381


# ====================================================================== 합성 데이터

def make_synthetic(n_stocks=80, n_days=40, strength=1.0, seed=7):
    """검증용 분봉. 실제 시장과 무관하다.
    - 오전에 거래가 몰리는 U자형 거래량
    - '전조'(거래 급증 + 매수 우위 + 당일 고가 근처) 뒤 strength 확률로 급등,
      일부는 가짜 돌파(급락)로 끝난다
    - 전조 없는 급등/급락도 섞어 완벽히 예측할 수 없게 한다
    strength=0 이면 전조와 급등이 무관하다 (대조군)."""
    rng = np.random.default_rng(seed)
    days = pd.bdate_range("2026-06-01", periods=n_days)
    t = np.arange(BARS_PER_DAY)
    ushape = 1.0 + 2.5 * np.exp(-t / 40) + 0.8 * np.exp(-(BARS_PER_DAY - t) / 30)
    out = {}
    for s in range(n_stocks):
        px = float(rng.choice([350, 900, 1800, 4500, 12000]))
        frames = []
        for d in days:
            n = BARS_PER_DAY
            drift = np.zeros(n)
            vmul = ushape * rng.lognormal(0, 0.35, n)
            clv_bias = np.zeros(n)
            pre = np.flatnonzero(rng.random(n) < 0.006 * (0.5 + ushape / ushape.max()))
            for p in pre:
                if p > n - 15:
                    continue
                vmul[p] *= 5
                drift[p] += 0.003
                clv_bias[p] = 0.35
                u = rng.random()
                if u < 0.45 * strength:                      # 진짜 돌파
                    k = int(rng.integers(3, 9))
                    drift[p + 1:p + 1 + k] += rng.uniform(0.003, 0.008)
                    vmul[p + 1:p + 1 + k] *= 3
                elif u < 0.45 * strength + 0.25:              # 가짜 돌파
                    k = int(rng.integers(2, 6))
                    drift[p + 1:p + 1 + k] -= rng.uniform(0.002, 0.005)
                    vmul[p + 1:p + 1 + k] *= 2
            for p in np.flatnonzero(rng.random(n) < 0.002):  # 예고 없는 급등/급락
                k = int(rng.integers(2, 6))
                drift[p:p + k] += rng.choice([-1, 1]) * rng.uniform(0.003, 0.007)
            ret = drift + rng.normal(0, 0.0028, n)
            c = px * np.cumprod(1 + ret)
            o = np.concatenate([[px], c[:-1]])
            wick = np.abs(rng.normal(0, 0.0012, (2, n)))
            h = np.maximum(o, c) * (1 + wick[0])
            l = np.minimum(o, c) * (1 - wick[1])
            # 매수 우위면 종가가 봉 상단에 붙도록 고가/저가를 조정
            l = np.where(clv_bias > 0, np.minimum(o, c) * (1 - wick[1] * 3), l)
            v = np.maximum(1, rng.lognormal(9, 0.6) * vmul / max(px / 1000, 0.3))
            idx = pd.date_range(d + pd.Timedelta(hours=9), periods=n, freq="1min")
            frames.append(pd.DataFrame({"open": o, "high": h, "low": l, "close": c, "volume": v}, index=idx))
            px = c[-1] * (1 + rng.normal(0, 0.01))
        out[f"SYN{s:03d}"] = pd.concat(frames)
    return out


# ====================================================================== 특징값 / 라벨

def build(df, prev_close_by_day=None):
    """한 종목 분봉 → (numpy 배열 묶음, 특징 DataFrame). 모든 특징은 해당 봉 종가까지의 정보만 쓴다."""
    df = df[(df["volume"] > 0) & (df["high"] > 0)].sort_index()
    day = df.index.normalize()
    day_id = pd.factorize(day)[0]
    o, h, l, c, v = (df[k].to_numpy(float) for k in ["open", "high", "low", "close", "volume"])
    n = len(c)
    bar_no = pd.Series(day_id).groupby(day_id).cumcount().to_numpy()

    def day_cumsum(x):
        return pd.Series(x).groupby(day_id).cumsum().to_numpy()

    def wsum(cs, w):  # 당일 안에서 최근 w봉 합 (누적합 차분)
        prev = np.concatenate([np.zeros(w), cs[:-w]]) if w < n else np.zeros(n)
        return cs - np.where(bar_no >= w, prev, 0)

    def shift(x, w):
        return np.concatenate([np.full(w, np.nan), x[:-w]]) if w < n else np.full(n, np.nan)

    rng_ = h - l
    clv = np.where(rng_ > 0, (c - l) / np.where(rng_ > 0, rng_, 1), 0.5)
    amt = c * v
    cs_amt = day_cumsum(amt)
    cs_buy = day_cumsum(amt * clv)
    cs_pv = day_cumsum(((h + l + c) / 3) * v)
    cs_v = day_cumsum(v)
    avg_amt = cs_amt / (bar_no + 1)                       # 당일 분당 평균 거래대금
    first_idx = np.flatnonzero(bar_no == 0)
    day_open = o[first_idx][day_id]
    day_high = pd.Series(h).groupby(day_id).cummax().to_numpy()
    prev_high = np.where(bar_no > 0, shift(day_high, 1), np.nan)
    last_idx = np.concatenate([first_idx[1:] - 1, [n - 1]])
    prev_close = np.concatenate([[np.nan], c[last_idx][:-1]])[day_id]   # 전일 종가

    f = {}
    for w in WINDOWS:
        a = wsum(cs_amt, w)
        f[f"ret_{w}"] = (c / np.where(bar_no >= w, shift(c, w), day_open) - 1) * 100
        f[f"accel_{w}"] = np.log((a / w + 1) / (avg_amt + 1))
        f[f"buy_{w}"] = wsum(cs_buy, w) / np.where(a > 0, a, np.nan)
        if w >= 3:
            hh = pd.Series(h).rolling(w, min_periods=1).max().to_numpy()
            ll = pd.Series(l).rolling(w, min_periods=1).min().to_numpy()
            hh = np.where(bar_no >= w - 1, hh, day_high)
            ll = np.where(bar_no >= w - 1, ll, pd.Series(l).groupby(day_id).cummin().to_numpy())
            f[f"range_{w}"] = np.log(hh / ll) * 100
    f["from_high"] = (c / day_high - 1) * 100
    f["from_open"] = (c / day_open - 1) * 100
    f["chg_prev"] = (c / prev_close - 1) * 100
    f["vwap_dev"] = (c / (cs_pv / np.where(cs_v > 0, cs_v, np.nan)) - 1) * 100
    f["new_high"] = (h >= np.nan_to_num(prev_high, nan=np.inf)).astype(float)
    # (big_bar 는 accel_1 과 수식이 같아 제거했다: KS 선별에서 같은 특징이 두 번 뽑히는 문제)
    # 관심도: 오늘 누적 거래대금 ÷ (이전 최대 5일 하루 거래대금 평균 × 경과 시간 비율)
    day_tot = pd.Series(amt).groupby(day_id).sum().to_numpy()
    prev_mean = pd.Series(day_tot).shift(1).rolling(5, min_periods=1).mean().to_numpy()
    mins = ((df.index - day) / pd.Timedelta(minutes=1)).to_numpy().astype(float) - 540   # 09:00 기준 분
    f["tod"] = mins / 390
    f["rel_amt"] = np.log((cs_amt + 1) / (prev_mean[day_id] * np.clip(mins + 1, 1, 390) / 390 + 1))
    F = pd.DataFrame(f).replace([np.inf, -np.inf], np.nan)
    arr = dict(o=o, h=h, l=l, c=c, day=day.to_numpy(), day_id=day_id, bar_no=bar_no,
               avg_amt=avg_amt, cum_amt=cs_amt, ts=df.index.to_numpy(),
               mins=mins, day_last_min=pd.Series(mins).groupby(day_id).transform("max").to_numpy())
    return arr, F


def label(arr, horizon, up, down):
    """이후 horizon 봉 안에 +up% 가 먼저면 1, -down% 가 먼저면 -1 (같은 봉이면 -1)."""
    c, h, l, did = arr["c"], arr["h"], arr["l"], arr["day_id"]
    n = len(c)
    lab = np.zeros(n, np.int8)
    done = np.zeros(n, bool)
    tp, sl = c * (1 + up / 100), c * (1 - down / 100)
    for k in range(1, horizon + 1):
        if k >= n:
            break
        same = np.zeros(n, bool)
        same[:-k] = did[k:] == did[:-k]
        hk = np.full(n, -np.inf)
        lk = np.full(n, np.inf)
        hk[:-k], lk[:-k] = h[k:], l[k:]
        dn = same & ~done & (lk <= sl)
        upm = same & ~done & ~dn & (hk >= tp)
        lab[dn], lab[upm] = -1, 1
        done |= dn | upm
    return lab


def add_live_rank(stocks):
    """각 분마다 '그 시각까지의 당일 누적 거래대금' 순위를 유니버스 전체에서 매긴다 (1 = 최대).
    돌파고의 감시 종목(당일 거래대금 상위 100~200)을 시점별로 재현한다. 미래 정보는 쓰지 않는다:
    그 분에 거래가 없던 종목은 직전 값으로 채운다."""
    ts = np.unique(np.concatenate([s["ts"] for s in stocks]))
    M = np.full((len(ts), len(stocks)), np.nan)
    for j, s in enumerate(stocks):
        M[np.searchsorted(ts, s["ts"]), j] = s["cum_amt"]
    day = ts.astype("datetime64[D]")
    M = pd.DataFrame(M).groupby(day).ffill().to_numpy()
    R = pd.DataFrame(M).rank(axis=1, ascending=False, method="min").to_numpy()
    for j, s in enumerate(stocks):
        r = R[np.searchsorted(ts, s["ts"]), j]
        s["live_rank"] = r
        s["F"]["live_rank"] = np.log(r)


# ====================================================================== 시뮬레이터

class Sim:
    def __init__(self, stocks, args):
        self.stocks, self.a = stocks, args
        self.cost = args.fee * 2 + args.tax

    def candidates(self, sig_key, days, tp, sl, hold, dump_thr=None):
        """종목별로 (한 종목 1포지션, 청산 후 재진입) 후보 매매를 만든다."""
        a = self.a
        rows = []
        for s in self.stocks:
            sig = s[sig_key] & s["ok"] & np.isin(s["day"], days)
            if not sig.any():
                continue
            o, h, l, c, did, n = s["o"], s["h"], s["l"], s["c"], s["day_id"], len(s["c"])
            dump = (s["p_dump"] >= dump_thr) if dump_thr is not None else None
            idx = np.flatnonzero(sig)
            k = 0
            while k < len(idx):
                i = idx[k]
                e = i + 1
                if e >= n or did[e] != did[i]:
                    k += 1
                    continue
                notional = min(a.notional, s["avg_amt"][i] * a.participation)
                if notional < a.min_notional:
                    k += 1
                    continue
                impact = a.impact * notional / max(s["avg_amt"][i], 1) * 100   # %
                entry = o[e] + tick_size(o[e]) * a.slip_ticks
                entry *= 1 + impact / 100
                end = e + hold
                j_last = e
                while j_last + 1 < min(n, end) and did[j_last + 1] == did[e]:
                    j_last += 1
                seg = slice(e, j_last + 1)
                hit_sl = l[seg] <= entry * (1 - sl / 100)
                hit_tp = h[seg] >= entry * (1 + tp / 100)
                hit_dp = dump[seg] if dump is not None else np.zeros(j_last - e + 1, bool)
                hit_dp = hit_dp.copy()
                hit_dp[-1] = False
                ev = hit_sl | hit_tp | hit_dp
                if ev.any():
                    q = int(np.argmax(ev))
                    j = e + q
                    if hit_sl[q]:
                        px, why = min(entry * (1 - sl / 100), o[j]), "Cut"
                    elif hit_tp[q]:
                        px, why = max(entry * (1 + tp / 100), o[j]), "Profit"
                    else:
                        px, why = c[j], "Dump"
                else:
                    j = j_last
                    px, why = c[j], ("TimeOver" if j == end - 1 else "EOD")
                px = (px - tick_size(px) * a.slip_ticks) * (1 - impact / 100)
                ret = (px / entry - 1) * 100 - self.cost
                rows.append((s["code"], s["day"][i], s["ts"][e], s["ts"][j], notional, ret, why))
                while k < len(idx) and idx[k] <= j:
                    k += 1
        return pd.DataFrame(rows, columns=["code", "day", "t_in", "t_out", "notional", "ret", "why"])

    def portfolio(self, t):
        """동시 보유 수 제한 + 일일 손실 한도를 시간순으로 적용."""
        if len(t) == 0:
            return t
        a = self.a
        t = t.sort_values("t_in").reset_index(drop=True)
        keep = np.zeros(len(t), bool)
        open_exits, day_pnl, cur_day = [], 0.0, None
        closed = []
        for r in t.itertuples():
            if r.day != cur_day:
                cur_day, day_pnl, open_exits, closed = r.day, 0.0, [], []
            still = []
            for ex, pnl in open_exits:
                if ex <= r.t_in:
                    day_pnl += pnl
                else:
                    still.append((ex, pnl))
            open_exits = still
            if len(open_exits) >= a.max_pos or day_pnl <= -a.daily_stop:
                continue
            keep[r.Index] = True
            open_exits.append((r.t_out, r.notional * r.ret / 100))
        out = t[keep].copy()
        out["pnl"] = out["notional"] * out["ret"] / 100
        return out

    def run(self, sig_key, days, tp, sl, hold, dump_thr=None):
        return self.portfolio(self.candidates(sig_key, days, tp, sl, hold, dump_thr))


def stats(t, days):
    nd = max(len(days), 1)
    if t is None or len(t) == 0:
        return dict(trades=0, win=0.0, avg=0.0, sum=0.0, pnl=0, per_day=0, mdd=0, pf=0.0, worst_day=0)
    daily = t.groupby("day")["pnl"].sum().reindex(days, fill_value=0)
    eq = daily.cumsum()
    g, ls = t.loc[t.ret > 0, "pnl"].sum(), -t.loc[t.ret <= 0, "pnl"].sum()
    return dict(trades=len(t), win=round((t.ret > 0).mean() * 100, 1), avg=round(t.ret.mean(), 3),
                sum=round(t.ret.sum(), 1), pnl=int(t.pnl.sum()), per_day=int(t.pnl.sum() / nd),
                mdd=int((eq.cummax() - eq).max()), pf=round(g / ls, 2) if ls > 0 else 99.0,
                worst_day=int(daily.min()))


def chunk_score(sim, key, chunks, tp, sl, hold, dump_thr=None, min_trades=10):
    """개발 구간 조각별 하루 평균 손익 → 평균 - 0.5*표준편차 (조각 하나라도 매매가 적으면 탈락)."""
    vals = []
    for ch in chunks:
        t = sim.run(key, ch, tp, sl, hold, dump_thr)
        if len(t) < min_trades:
            return -np.inf, None
        vals.append(t.pnl.sum() / len(ch))
    vals = np.array(vals)
    return vals.mean() - 0.5 * vals.std(), vals


# ====================================================================== 모델

def ks(a, b):
    a, b = np.sort(a[~np.isnan(a)]), np.sort(b[~np.isnan(b)])
    if len(a) < 30 or len(b) < 30:
        return 0.0, 1
    grid = np.quantile(np.concatenate([a, b]), np.linspace(0.01, 0.99, 99))
    d = np.searchsorted(a, grid, "right") / len(a) - np.searchsorted(b, grid, "right") / len(b)
    k = np.argmax(np.abs(d))
    return abs(d[k]), (1 if d[k] < 0 else -1)


def fit_logit(X, y, l2=1e-3, iters=400, lr=0.5):
    w = np.zeros(X.shape[1])
    p0 = np.clip(y.mean(), 1e-4, 1 - 1e-4)
    b = np.log(p0 / (1 - p0))
    for _ in range(iters):
        p = 1 / (1 + np.exp(-(X @ w + b)))
        g = p - y
        w -= lr * (X.T @ g / len(y) + l2 * w)
        b -= lr * g.mean()
    return w, b


EXIT_GRID = [(tp, sl, hold) for tp in (1.0, 1.5, 2.5, 4.0) for sl in (0.7, 1.0, 1.5) for hold in (3, 5, 10, 20)]


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--source", choices=["synthetic", "yfinance", "csv", "clickhouse"], default="synthetic")
    p.add_argument("--strength", type=float, default=1.0, help="synthetic: 전조→급등 연결 강도 (0=대조군)")
    p.add_argument("--stocks", type=int, default=80)
    p.add_argument("--days", type=int, default=40)
    p.add_argument("--tickers", nargs="*")
    p.add_argument("--universe", choices=["none", "pykrx", "naver"], default="none",
                   help="naver: 네이버 증권 API, 백테스트 이전 기간 거래대금 순위 (pykrx 는 KRX 로그인 필요)")
    p.add_argument("--no-refresh", action="store_true", help="yfinance: 다운로드 없이 data/yf_1m 캐시만 사용")
    p.add_argument("--holdout-pos", choices=["last", "first"], default="last",
                   help="홀드아웃 위치. first = 앞 30%% 날짜를 홀드아웃으로 (기간을 바꾼 추가 검증)")
    p.add_argument("--top", type=int, default=150)
    p.add_argument("--csv-dir", default="data/minute")
    p.add_argument("--start", help="clickhouse: 시작일 YYYY-MM-DD")
    p.add_argument("--end", help="clickhouse: 종료일 YYYY-MM-DD")
    p.add_argument("--ch-univ", default="univ_top200", help="clickhouse: 일별 유니버스 테이블")
    p.add_argument("--ch-univ-lag", type=int, default=1,
                   help="clickhouse: 몇 거래일 전 유니버스를 쓸지 (0 = 당일, 당일 거래대금으로 만든 것이면 미래 정보)")
    p.add_argument("--ch-bar-cols", default="", help='clickhouse: 분봉 컬럼 매핑 "code=..,ts=..,open=.."')
    p.add_argument("--ch-univ-cols", default="", help='clickhouse: 유니버스 컬럼 매핑 "date=..,code=..,rank=.."')
    p.add_argument("--ch-utc-offset", type=int, default=None, help="clickhouse: 시각 보정(시간). 기본 자동 감지")
    p.add_argument("--ch-refresh", action="store_true", help="clickhouse: 캐시(data/ch_1m) 무시하고 다시 받기")
    p.add_argument("--horizon", type=int, default=10, help="라벨: 이후 N봉")
    p.add_argument("--up", type=float, default=2.5, help="라벨: 슈팅 +%%")
    p.add_argument("--down", type=float, default=1.5, help="라벨: 떡락 -%%")
    p.add_argument("--k", type=int, default=8, help="rule: 선별 특징 수")
    p.add_argument("--iters", type=int, default=400, help="rule: 랜덤 탐색 횟수")
    p.add_argument("--holdout", type=float, default=0.3)
    p.add_argument("--notional", type=float, default=5_000_000, help="1회 금액(원)")
    p.add_argument("--min-notional", type=float, default=1_000_000)
    p.add_argument("--participation", type=float, default=0.5, help="분당 평균 거래대금 대비 최대 금액 비율")
    p.add_argument("--impact", type=float, default=0.002, help="금액/분당대금 1배당 추가 슬리피지 비율")
    p.add_argument("--slip-ticks", type=float, default=1.0, help="매수/매도 각각 불리한 틱 수")
    p.add_argument("--fee", type=float, default=0.015)
    p.add_argument("--cost-year", type=int, default=2026)
    p.add_argument("--max-pos", type=int, default=3, help="동시 보유 종목 수")
    p.add_argument("--daily-stop", type=float, default=500_000, help="일일 손실 한도(원)")
    p.add_argument("--min-cum-amount", type=float, default=10.0, help="당일 누적 거래대금(억) 이상만 진입")
    p.add_argument("--min-price", type=float, default=0)
    p.add_argument("--live-top", type=int, default=0, help="그 시각 당일 누적 거래대금 순위 N위 안 종목만 진입 (0=끔)")
    p.add_argument("--hide-holdout", action="store_true",
                   help="홀드아웃 결과를 출력/저장하지 않는다 (실험 중 홀드아웃 열람 횟수를 줄이기 위함)")
    p.add_argument("--tickers-file", help="yfinance: 공백 구분 티커 목록 파일")
    p.add_argument("--ks-contrast", choices=["all", "dump"], default="all",
                   help="rule 특징 선별: 슈팅 vs 전체(all) 또는 슈팅 vs 떡락(dump, 방향만 구분)")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--out", default="results/v2")
    a = p.parse_args()
    a.tax = 0.23 if a.cost_year <= 2022 else (0.18 if a.cost_year == 2024 else 0.20)
    rng = np.random.default_rng(a.seed)
    t0 = time.time()

    # ---------------------------------------------------------------- 1. 데이터
    print("[1] 데이터")
    if a.source == "synthetic":
        data = make_synthetic(a.stocks, a.days, a.strength, a.seed)
    elif a.source == "csv":
        data = load_csv_dir(a.csv_dir)
    elif a.source == "clickhouse":
        if not (a.start and a.end):
            raise SystemExit("--start, --end 필요")
        data = load_clickhouse(a.start, a.end, top=a.top, univ_table=a.ch_univ, univ_lag=a.ch_univ_lag,
                               bar_map=parse_map(a.ch_bar_cols), univ_map=parse_map(a.ch_univ_cols),
                               utc_offset_hours=a.ch_utc_offset, refresh=a.ch_refresh)
    else:
        if a.tickers:
            tickers = a.tickers
        elif a.tickers_file:
            tickers = open(a.tickers_file).read().split()
        elif a.universe == "pykrx":
            tickers = universe_pykrx(a.top)
        elif a.universe == "naver":
            tickers = universe_naver(a.top)
        elif a.no_refresh and os.path.isdir("data/yf_1m"):
            tickers = sorted(f[:-4] for f in os.listdir("data/yf_1m") if f.endswith(".csv"))
        else:
            raise SystemExit("--tickers 또는 --universe pykrx|naver 필요")
        data = load_yf_cached(tickers, refresh=not a.no_refresh)
    stocks, frames = [], []
    for code, df in data.items():
        if len(df) < 200:
            continue
        arr, F = build(df)
        arr["code"] = code
        arr["lab"] = label(arr, a.horizon, a.up, a.down)
        arr["F"] = F
        arr["ok"] = (arr["cum_amt"] >= a.min_cum_amount * 1e8) & (arr["c"] >= a.min_price) & (arr["mins"] <= arr["day_last_min"] - 15)   # 장 마감 15분 전까지만 진입 (야후는 14:59 봉까지)
        stocks.append(arr)
    add_live_rank(stocks)
    if a.live_top > 0:
        for s in stocks:
            s["ok"] &= s["live_rank"] <= a.live_top
    days = np.sort(np.unique(np.concatenate([s["day"] for s in stocks])))
    if a.holdout_pos == "last":
        cut = int(len(days) * (1 - a.holdout))
        dev, hold = days[:cut], days[cut:]
    else:
        cut = int(round(len(days) * a.holdout))
        hold, dev = days[:cut], days[cut:]
    chunks = np.array_split(dev, 3)
    print(f"  종목 {len(stocks)}, 거래일 {len(days)} (개발 {len(dev)} / 홀드아웃 {len(hold)}), {time.time() - t0:.0f}s")
    if len(hold) < 3 or len(dev) < 6:
        raise SystemExit("기간이 너무 짧습니다.")
    feats = list(stocks[0]["F"].columns)

    def stack(day_set, ok_only=True):
        Xs, ys = [], []
        for s in stocks:
            m = np.isin(s["day"], day_set) & (s["ok"] if ok_only else True)
            Xs.append(s["F"].to_numpy(float)[m])
            ys.append(s["lab"][m])
        return np.vstack(Xs), np.concatenate(ys)

    Xd, yd = stack(dev)
    print(f"  개발 구간 시점 {len(yd):,}  슈팅 {np.mean(yd == 1) * 100:.2f}%  떡락 {np.mean(yd == -1) * 100:.2f}%")
    sim = Sim(stocks, a)
    results, trades_out = {}, {}

    def random_baseline(sig_key, tp, sl, hd, reps=20):
        """같은 진입 빈도 랜덤 진입 (같은 청산, 떡락 청산 없음). 홀드아웃 일평균 손익의 분포도 남긴다."""
        n_sig = sum(int((s[sig_key] & s["ok"] & np.isin(s["day"], hold)).sum()) for s in stocks)
        n_ok = sum(int((s["ok"] & np.isin(s["day"], hold)).sum()) for s in stocks)
        rs = []
        for _ in range(reps):
            for s in stocks:
                s["sig_rand"] = rng.random(len(s["c"])) < n_sig / max(n_ok, 1)
            rs.append(stats(sim.run("sig_rand", hold, tp, sl, hd), hold))
        pdays = np.array([r["per_day"] for r in rs])
        return dict(desc=f"{sig_key} 와 같은 빈도 랜덤 진입 {reps}회 평균 (일평균 5~95%: "
                         f"{np.percentile(pdays, 5):,.0f} ~ {np.percentile(pdays, 95):,.0f}원)",
                    exit=dict(tp=tp, sl=sl, hold=hd),
                    holdout={k: round(float(np.mean([r[k] for r in rs])), 2) for k in rs[0]})

    # ---------------------------------------------------------------- 2. rule (돌파고 원형)
    print("[2] rule: KS 특징 선별 + 조건 조합 탐색 (개발 구간, 조각 안정성 점수)")
    base = (yd == -1) if a.ks_contrast == "dump" else np.ones(len(yd), bool)
    sc = sorted(((ks(Xd[yd == 1, j], Xd[base, j]), f) for j, f in enumerate(feats)), reverse=True)[:a.k]
    for (d, sgn), f in sc:
        print(f"  {f:12s} KS={d:.3f} 슈팅 때 {'큼' if sgn > 0 else '작음'}")
    qs = np.array([0.7, 0.8, 0.9, 0.95, 0.98])
    thr = {}
    for (d, sgn), f in sc:
        col = Xd[:, feats.index(f)]
        col = col[~np.isnan(col)]
        thr[f] = (sgn, np.quantile(col, qs if sgn > 0 else 1 - qs))
    for s in stocks:
        s["cols"] = {f: s["F"][f].to_numpy(float) for f in thr}
    best = (-np.inf, None)
    names = list(thr)
    for it in range(a.iters):
        rule = {}
        for f in rng.choice(names, int(rng.integers(1, 4)), replace=False):
            sgn, v = thr[f]
            rule[f] = (sgn, float(v[rng.integers(len(v))]))
        tp, sl, hd = EXIT_GRID[rng.integers(len(EXIT_GRID))]
        for s in stocks:
            m = np.ones(len(s["c"]), bool)
            for f, (sgn, v) in rule.items():
                x = s["cols"][f]
                m &= (x >= v) if sgn > 0 else (x <= v)
            s["sig_tmp"] = m
        score, vals = chunk_score(sim, "sig_tmp", chunks, tp, sl, hd)
        if score > best[0]:
            best = (score, (rule, tp, sl, hd), vals)
            print(f"  {it:4d} 점수 {score:>10,.0f}원/일  조각별 {np.round(vals / 1e4).astype(int)}만  "
                  + " & ".join(f"{f}{'>=' if s_ > 0 else '<='}{v:.3g}" for f, (s_, v) in rule.items())
                  + f" | TP{tp} SL{sl} H{hd}")
    if best[1] is not None and best[0] <= 0:
        print("  → 개발 구간에서 안정적으로 이기는 규칙이 없음: rule 전략은 매매하지 않음")
        results["rule"] = dict(desc="NO TRADE (개발 구간 손실)", exit={}, dev=stats(None, dev), holdout=stats(None, hold))
    elif best[1] is not None:
        rule, tp, sl, hd = best[1]
        for s in stocks:
            m = np.ones(len(s["c"]), bool)
            for f, (sgn, v) in rule.items():
                x = s["cols"][f]
                m &= (x >= v) if sgn > 0 else (x <= v)
            s["sig_rule"] = m
        results["rule"] = dict(desc=" & ".join(f"{f}{'>=' if s_ > 0 else '<='}{v:.3g}" for f, (s_, v) in rule.items()),
                               exit=dict(tp=tp, sl=sl, hold=hd),
                               dev=stats(sim.run("sig_rule", dev, tp, sl, hd), dev))
        t = sim.run("sig_rule", hold, tp, sl, hd)
        results["rule"]["holdout"] = stats(t, hold)
        trades_out["rule"] = t
        results["rand_rule"] = random_baseline("sig_rule", tp, sl, hd)

    # ---------------------------------------------------------------- 3. score (로지스틱)
    print("[3] score: 슈팅/떡락 확률 모델")
    def standardize_fit(X):
        mu, sd = np.nanmean(X, 0), np.nanstd(X, 0) + 1e-9
        return mu, sd

    def transform(X, mu, sd):
        return np.clip(np.nan_to_num((X - mu) / sd), -5, 5)

    def fit_models(day_set):
        X, y = stack(day_set)
        mu, sd = standardize_fit(X)
        Z = transform(X, mu, sd)
        if len(y) > 300_000:
            sel = rng.choice(len(y), 300_000, replace=False)
            Z, y = Z[sel], y[sel]
        ws = fit_logit(Z, (y == 1).astype(float))
        wd = fit_logit(Z, (y == -1).astype(float))
        return mu, sd, ws, wd

    def apply_models(mods):
        mu, sd, (w1, b1), (w2, b2) = mods
        for s in stocks:
            Z = transform(s["F"].to_numpy(float), mu, sd)
            s["p_shoot"] = 1 / (1 + np.exp(-(Z @ w1 + b1)))
            s["p_dump"] = 1 / (1 + np.exp(-(Z @ w2 + b2)))

    mods = fit_models(np.concatenate(chunks[:2]))
    apply_models(mods)
    val = chunks[2]
    ps = np.concatenate([s["p_shoot"][np.isin(s["day"], val) & s["ok"]] for s in stocks])
    pdump = np.concatenate([s["p_dump"][np.isin(s["day"], val) & s["ok"]] for s in stocks])
    base_rate = np.mean(np.concatenate([s["lab"][np.isin(s["day"], val) & s["ok"]] for s in stocks]) == 1)
    print(f"  검증조각 슈팅 기준확률 {base_rate * 100:.2f}%")
    for q in (0.99, 0.995, 0.999):
        thr_q = np.quantile(ps, q)
        lab_v = np.concatenate([s["lab"][np.isin(s["day"], val) & s["ok"]] for s in stocks])
        sel = ps >= thr_q
        print(f"  상위 {(1 - q) * 100:.1f}% 점수: 실제 슈팅 {np.mean(lab_v[sel] == 1) * 100:.1f}% / 떡락 {np.mean(lab_v[sel] == -1) * 100:.1f}%")
    best_s = (-np.inf, None)
    for q in (0.99, 0.995, 0.998, 0.999):
        th = float(np.quantile(ps, q))
        for dq in (None, 0.9, 0.97):
            dth = None if dq is None else float(np.quantile(pdump, dq))
            for s in stocks:
                s["sig_score"] = (s["p_shoot"] >= th) & ((s["p_dump"] < dth) if dth is not None else True)
            for tp, sl, hd in EXIT_GRID:
                t = sim.run("sig_score", val, tp, sl, hd, dth)
                if len(t) < 10:
                    continue
                v = t.pnl.sum() / len(val)
                if v > best_s[0]:
                    best_s = (v, (q, dq, tp, sl, hd))
    if best_s[1] is not None and best_s[0] <= 0:
        print(f"  → 검증조각 최고가 {best_s[0]:,.0f}원/일로 손실: score 전략은 매매하지 않음")
        results["score"] = dict(desc="NO TRADE (검증 손실)", exit={}, dev=stats(None, dev), holdout=stats(None, hold))
    elif best_s[1] is not None:
        q, dq, tp, sl, hd = best_s[1]
        print(f"  선택: 점수 상위 {(1 - q) * 100:.1f}%, 떡락필터 {dq}, TP{tp} SL{sl} H{hd} (검증조각 {best_s[0]:,.0f}원/일)")
        mods = fit_models(dev)                      # 개발 전체로 재학습
        apply_models(mods)
        ps_dev = np.concatenate([s["p_shoot"][np.isin(s["day"], dev) & s["ok"]] for s in stocks])
        pd_dev = np.concatenate([s["p_dump"][np.isin(s["day"], dev) & s["ok"]] for s in stocks])
        th = float(np.quantile(ps_dev, q))
        dth = None if dq is None else float(np.quantile(pd_dev, dq))
        for s in stocks:
            s["sig_score"] = (s["p_shoot"] >= th) & ((s["p_dump"] < dth) if dth is not None else True)
        w1 = mods[2][0]
        top_w = sorted(zip(np.abs(w1), w1, feats), reverse=True)[:6]
        results["score"] = dict(desc=f"p_shoot 상위 {(1 - q) * 100:.1f}%" + (f", p_dump<{dq}분위" if dq else ""),
                                weights={f: round(float(w), 3) for _, w, f in top_w},
                                exit=dict(tp=tp, sl=sl, hold=hd, dump_exit=dq is not None),
                                dev=stats(sim.run("sig_score", dev, tp, sl, hd, dth), dev))
        t = sim.run("sig_score", hold, tp, sl, hd, dth)
        results["score"]["holdout"] = stats(t, hold)
        trades_out["score"] = t

        results["rand_score"] = random_baseline("sig_score", tp, sl, hd)

    # ---------------------------------------------------------------- 4. breakout 기준선
    for s in stocks:
        F = s["F"]
        s["sig_bo"] = (F["new_high"].to_numpy() > 0) & (F["accel_5"].to_numpy() > np.log(3)) & (F["buy_5"].to_numpy() > 0.6)
    bo = (-np.inf, None)
    for tp, sl, hd in EXIT_GRID:
        sc_, _ = chunk_score(sim, "sig_bo", chunks, tp, sl, hd)
        if sc_ > bo[0]:
            bo = (sc_, (tp, sl, hd))
    if bo[1]:
        tp, sl, hd = bo[1]
        results["breakout"] = dict(desc="당일 신고가 & 5분 거래가속 3배 & 매수비율>0.6",
                                   exit=dict(tp=tp, sl=sl, hold=hd),
                                   dev=stats(sim.run("sig_bo", dev, tp, sl, hd), dev),
                                   holdout=stats(sim.run("sig_bo", hold, tp, sl, hd), hold))

    # ---------------------------------------------------------------- 5. 보고
    if a.hide_holdout:
        for name in list(results):
            if name.startswith("rand_"):
                del results[name]
            else:
                results[name].pop("holdout", None)
        trades_out = {}
        print("\n[결과] --hide-holdout: 개발 구간만 표시 (홀드아웃 미열람)")
    else:
        print(f"\n[결과] 홀드아웃 = 선택에 쓰지 않은 날짜 ({a.holdout_pos}) {str(hold[0])[:10]}~{str(hold[-1])[:10]}")
    hdr = f"{'전략':9s} {'구간':6s} {'매매':>5s} {'승률':>6s} {'평균%':>7s} {'손익(원)':>12s} {'일평균':>10s} {'MDD':>10s} {'PF':>5s}"
    print(hdr)
    for name, r in results.items():
        for part in ("dev", "holdout"):
            if part not in r:
                continue
            st = r[part]
            print(f"{name:9s} {part:6s} {st['trades']:>5.0f} {st['win']:>6.1f} {st['avg']:>7.3f} "
                  f"{st['pnl']:>12,.0f} {st['per_day']:>10,.0f} {st['mdd']:>10,.0f} {st['pf']:>5.2f}")
    for name, r in results.items():
        print(f"  {name}: {r['desc']}  청산 {r['exit']}")
        if "weights" in r:
            print(f"     주요 가중치: {r['weights']}")
    os.makedirs(a.out, exist_ok=True)
    with open(os.path.join(a.out, "summary.json"), "w") as fp:
        json.dump(dict(args=vars(a), days=dict(dev=[str(dev[0])[:10], str(dev[-1])[:10]],
                                                holdout=[str(hold[0])[:10], str(hold[-1])[:10]]),
                       results=results), fp, ensure_ascii=False, indent=1, default=str)
    for name, t in trades_out.items():
        t.to_csv(os.path.join(a.out, f"trades_{name}.csv"), index=False)
    print(f"\n저장: {a.out}/summary.json, trades_*.csv  ({time.time() - t0:.0f}s)")


if __name__ == "__main__":
    main()
