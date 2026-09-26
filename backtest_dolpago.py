"""
'돌파고' 방식 재현 백테스트 (국내주식, 분봉 근사)

돌파고 본인이 밝힌 구조를 분봉 데이터로 근사한다.
  1) 라벨링  : 이후 N봉 안에 +X% 먼저 닿으면 '슈팅', -Z% 먼저 닿으면 '떡락'
  2) 특징값  : 당일 데이터만 사용, 전부 비율로 정규화 (이평선/MACD/볼밴 등 미사용)
  3) 특징선별: 슈팅 시점 분포 vs 전체 분포의 KS 통계량 상위 K개
  4) 상황정의: 선별 특징들의 분위수 임계값 AND 조합 (규칙)
  5) 무한시뮬: 규칙 + 익절/손절/TimeOver 를 랜덤 탐색해 학습 구간 수익 최대화
  6) 검증    : 학습에 쓰지 않은 뒤쪽 날짜(테스트 구간)에서 성과 확인
               + 같은 청산 규칙의 '랜덤 진입' 기준선과 비교

한계 (중요)
  - 돌파고는 실시간 틱 체결 + 호가 데이터를 썼다. 여기서는 1분봉만 쓰므로
    매수/매도 주도 체결량은 봉 내 종가 위치(CLV)로 추정하고, 호가 특징은 없다.
  - 체결은 신호 다음 봉 시가 + 슬리피지로 가정한다. 한 봉 안에서 익절/손절이
    둘 다 닿으면 손절로 처리한다(보수적).

데이터 소스
  --source yfinance : 야후 1분봉 (최근 약 30일까지만 제공). 종목은 --tickers 로
                      지정하거나 --universe pykrx 로 거래대금 상위 자동 선정
  --source csv      : --csv-dir 안의 종목별 CSV (datetime,open,high,low,close,volume)
                      키움 등에서 받은 분봉/초봉을 넣으면 된다. 파일명 = 종목코드
  --source synthetic: 파이프라인 검증용 가짜 데이터 (--signal 로 예측 가능한
                      패턴 주입 여부 선택). 실제 수익성과는 무관하다.

사용법
  pip install pandas numpy yfinance pykrx
  python backtest_dolpago.py --source yfinance --universe pykrx --top 100
  python backtest_dolpago.py --source yfinance --tickers 005930.KS 247540.KQ
  python backtest_dolpago.py --source csv --csv-dir data/minute
  python backtest_dolpago.py --source synthetic --signal 1
"""

import argparse
import glob
import os
from datetime import datetime, timedelta

import numpy as np
import pandas as pd

WINDOWS = [1, 3, 5, 10, 30]


# ---------------------------------------------------------------- 데이터 로딩

def load_yfinance(tickers, days=29, cache_dir="data/yf_1m"):
    """야후 1분봉. 1분봉은 요청당 7일, 최근 30일까지만 받을 수 있다."""
    import yfinance as yf
    os.makedirs(cache_dir, exist_ok=True)
    end = datetime.now()
    out = {}
    for t in tickers:
        parts = []
        s = end - timedelta(days=days)
        while s < end:
            e = min(s + timedelta(days=7), end)
            d = yf.download(t, start=s, end=e, interval="1m", progress=False, auto_adjust=False)
            if len(d):
                if isinstance(d.columns, pd.MultiIndex):
                    d.columns = d.columns.get_level_values(0)
                parts.append(d)
            s = e
        if not parts:
            print(f"  {t}: 데이터 없음")
            continue
        df = pd.concat(parts)
        df = df[~df.index.duplicated()].sort_index()
        df.index = df.index.tz_convert("Asia/Seoul").tz_localize(None) if df.index.tz else df.index
        df = df.rename(columns=str.lower)[["open", "high", "low", "close", "volume"]]
        df.to_csv(os.path.join(cache_dir, f"{t}.csv"))
        out[t] = df
        print(f"  {t}: {len(df)}봉")
    return out


def universe_pykrx(top=100, lookback_days=5):
    """최근 거래일의 거래대금 상위 종목 (yfinance 티커 형식으로 반환).
    주의: 백테스트 기간 끝 무렵 기준으로 뽑으므로 약간의 선택 편향이 있다.
    그래서 실제 진입 가능 여부는 당일 누적 거래대금(--min-cum-amount)으로 다시 거른다."""
    from pykrx import stock
    today = datetime.now()
    for back in range(lookback_days + 7):
        day = (today - timedelta(days=back)).strftime("%Y%m%d")
        frames = []
        for mkt, suf in [("KOSPI", ".KS"), ("KOSDAQ", ".KQ")]:
            try:
                d = stock.get_market_ohlcv(day, market=mkt)
            except Exception:
                d = pd.DataFrame()
            if len(d):
                d = d.copy()
                d["suffix"] = suf
                frames.append(d)
        if frames:
            d = pd.concat(frames)
            col = "거래대금" if "거래대금" in d.columns else d.columns[-2]
            d = d[d[col] > 0].sort_values(col, ascending=False).head(top)
            print(f"  유니버스 기준일 {day}: 거래대금 상위 {len(d)}종목")
            return [f"{code}{suf}" for code, suf in zip(d.index, d["suffix"])]
    raise RuntimeError("pykrx 로 유니버스를 가져오지 못했습니다. --tickers 로 직접 지정하세요.")


def load_csv_dir(path):
    out = {}
    for f in sorted(glob.glob(os.path.join(path, "*.csv"))):
        df = pd.read_csv(f)
        df.columns = [c.lower() for c in df.columns]
        tcol = "datetime" if "datetime" in df.columns else df.columns[0]
        df.index = pd.to_datetime(df[tcol])
        out[os.path.splitext(os.path.basename(f))[0]] = df[["open", "high", "low", "close", "volume"]].sort_index()
    return out


def tick_size(price):
    """2023년 이후 KRX 호가단위 (코스피/코스닥 공통)."""
    for lim, tk in [(2000, 1), (5000, 5), (20000, 10), (50000, 50), (200000, 100), (500000, 500)]:
        if price < lim:
            return tk
    return 1000


def make_synthetic(n_stocks=60, n_days=30, signal=True, seed=7):
    """분봉 가짜 데이터. signal=True 면 '거래량 가속 + 매수 우위 + 당일 고가 근처'
    다음에 급등이 올 확률을 높여, 파이프라인이 패턴을 찾아내는지 검증한다.
    signal=False 면 순수 랜덤이라 테스트 구간 성과가 비용만큼 음수여야 정상이다."""
    rng = np.random.default_rng(seed)
    out = {}
    days = pd.bdate_range("2026-06-01", periods=n_days)
    for s in range(n_stocks):
        rows = []
        px = float(rng.choice([400, 1500, 4000, 12000, 30000]))
        for d in days:
            idx = pd.date_range(d + pd.Timedelta(hours=9), periods=381, freq="1min")
            base_vol = rng.lognormal(8, 0.5)
            pending = 0
            for ts in idx:
                vol_mult = 1.0
                drift = 0.0
                if pending > 0:                     # 급등 진행
                    drift, vol_mult = 0.006, 4.0
                    pending -= 1
                elif rng.random() < 0.004:          # 급등 전조: 거래량 폭증 + 매수 우위
                    vol_mult, drift = 5.0, 0.002
                    if signal and rng.random() < 0.6:
                        pending = int(rng.integers(3, 8))
                ret = drift + rng.normal(0, 0.003)
                o = px
                c = max(1.0, o * (1 + ret))
                h = max(o, c) * (1 + abs(rng.normal(0, 0.001)))
                l = min(o, c) * (1 - abs(rng.normal(0, 0.001)))
                v = base_vol * vol_mult * rng.lognormal(0, 0.4)
                rows.append((ts, o, h, l, c, v))
                px = c
        df = pd.DataFrame(rows, columns=["datetime", "open", "high", "low", "close", "volume"]).set_index("datetime")
        out[f"SYN{s:03d}"] = df
    return out


# ---------------------------------------------------------------- 특징 / 라벨

def build_features(df):
    """당일 데이터만 쓰는 정규화 특징값. 모든 값은 해당 봉 종가 시점까지의 정보."""
    df = df.copy()
    df = df[(df["volume"] > 0) & (df["high"] > 0)]
    day = df.index.normalize()
    g = df.groupby(day)
    rng_ = (df["high"] - df["low"]).replace(0, np.nan)
    clv = ((df["close"] - df["low"]) / rng_).fillna(0.5)          # 봉 내 종가 위치 0~1
    amt = df["close"] * df["volume"]
    df["amount"] = amt
    df["buy_amt"] = amt * clv                                      # 매수 주도 대금 근사
    df["sell_amt"] = amt * (1 - clv)
    df["bar_no"] = g.cumcount()
    df["cum_amt"] = g["amount"].cumsum()
    day_mean_amt = df["cum_amt"] / (df["bar_no"] + 1)             # 당일 봉당 평균 대금
    day_open = g["open"].transform("first")
    day_high = g["high"].cummax()

    f = pd.DataFrame(index=df.index)
    for w in WINDOWS:
        a = g["amount"].transform(lambda x: x.rolling(w, min_periods=1).sum())
        b = g["buy_amt"].transform(lambda x: x.rolling(w, min_periods=1).sum())
        c_prev = g["close"].shift(w)
        f[f"ret_{w}"] = (df["close"] / c_prev.fillna(day_open) - 1) * 100
        f[f"accel_{w}"] = a / (day_mean_amt * w)                   # 거래 가속도
        f[f"buyratio_{w}"] = b / a.replace(0, np.nan)              # 매수 주도 비율
        f[f"range_{w}"] = (g["high"].transform(lambda x: x.rolling(w, min_periods=1).max())
                           / g["low"].transform(lambda x: x.rolling(w, min_periods=1).min()) - 1) * 100
    f["from_open"] = (df["close"] / day_open - 1) * 100
    f["from_high"] = (df["close"] / day_high - 1) * 100            # 0 이면 당일 신고가
    f["bar_no"] = df["bar_no"]
    f["cum_amt_eok"] = df["cum_amt"] / 1e8                          # 당일 누적 거래대금(억)
    return df, f.replace([np.inf, -np.inf], np.nan)


def label_events(df, horizon, up, down):
    """이후 horizon 봉 안에 +up% 가 -down% 보다 먼저 닿으면 1(슈팅), 반대면 -1(떡락)."""
    close = df["close"].to_numpy()
    high = df["high"].to_numpy()
    low = df["low"].to_numpy()
    day = df.index.normalize().to_numpy()
    n = len(df)
    lab = np.zeros(n, dtype=np.int8)
    for i in range(n - 1):
        tp, sl = close[i] * (1 + up / 100), close[i] * (1 - down / 100)
        for j in range(i + 1, min(n, i + 1 + horizon)):
            if day[j] != day[i]:
                break
            if low[j] <= sl:
                lab[i] = -1
                break
            if high[j] >= tp:
                lab[i] = 1
                break
    return lab


def ks_stat(a, b):
    a, b = np.sort(a[~np.isnan(a)]), np.sort(b[~np.isnan(b)])
    if len(a) < 20 or len(b) < 20:
        return 0.0, 1
    grid = np.quantile(np.concatenate([a, b]), np.linspace(0.01, 0.99, 99))
    ca = np.searchsorted(a, grid, side="right") / len(a)
    cb = np.searchsorted(b, grid, side="right") / len(b)
    d = ca - cb
    k = np.argmax(np.abs(d))
    return abs(d[k]), (1 if d[k] < 0 else -1)   # +1: 슈팅 쪽이 값이 더 큼


# ---------------------------------------------------------------- 시뮬레이터

class Market:
    """전 종목 봉 데이터를 한 번에 numpy 로 들고 있는 시뮬레이터."""

    def __init__(self, data, feats, args):
        self.args = args
        self.stocks = []
        for code, df in data.items():
            f = feats[code]
            self.stocks.append(dict(
                code=code,
                day=df.index.normalize().to_numpy(),
                o=df["open"].to_numpy(), h=df["high"].to_numpy(),
                l=df["low"].to_numpy(), c=df["close"].to_numpy(),
                F=f,
            ))

    def run(self, entry_mask_fn, tp, sl, hold, days, rng=None, rand_p=None):
        """entry_mask_fn(stock) -> bool 배열. 한 종목당 동시에 1포지션, 청산 후 재진입 허용."""
        a = self.args
        cost = a.fee * 2 + a.tax                          # % 단위 왕복 비용
        trades = []
        for s in self.stocks:
            inday = np.isin(s["day"], days)
            if not inday.any():
                continue
            if rand_p is not None:
                sig = (rng.random(len(s["c"])) < rand_p) & s["ok"]
            else:
                sig = entry_mask_fn(s) & s["ok"]
            sig &= inday
            o, h, l, c, day = s["o"], s["h"], s["l"], s["c"], s["day"]
            n = len(c)
            i = 0
            idx = np.flatnonzero(sig)
            k = 0
            while k < len(idx):
                i = idx[k]
                e = i + 1
                if e >= n or day[e] != day[i]:
                    k += 1
                    continue
                entry = o[e] * (1 + a.slip / 100) + tick_size(o[e]) * a.slip_ticks
                tp_px, sl_px = entry * (1 + tp / 100), entry * (1 - sl / 100)
                exit_px, reason, j = None, None, e
                last = e
                for j in range(e, min(n, e + hold)):
                    if day[j] != day[e]:
                        break
                    last = j
                    if l[j] <= sl_px:                     # 같은 봉에서 둘 다 닿으면 손절 우선
                        exit_px, reason = min(sl_px, o[j]), "Cut"
                        break
                    if h[j] >= tp_px:
                        exit_px, reason = max(tp_px, o[j]), "Profit"
                        break
                if exit_px is None:
                    j = last
                    exit_px = c[j]
                    reason = "TimeOver" if j == e + hold - 1 else "EOD"
                exit_px *= (1 - a.slip / 100)
                ret = (exit_px / entry - 1) * 100 - cost
                trades.append((s["code"], day[i], i, ret, reason))
                while k < len(idx) and idx[k] <= j:      # 보유 중 신호는 무시
                    k += 1
        return pd.DataFrame(trades, columns=["code", "day", "bar", "ret", "reason"])


def summarize(t, label):
    if t is None or len(t) == 0:
        return dict(구간=label, 매매=0, 승률=0, 평균=0, 합계=0, 일평균=0, 최악일=0)
    daily = t.groupby("day")["ret"].sum()
    return dict(구간=label, 매매=len(t), 승률=round((t["ret"] > 0).mean() * 100, 1),
                평균=round(t["ret"].mean(), 3), 합계=round(t["ret"].sum(), 1),
                일평균=round(daily.mean(), 2), 최악일=round(daily.min(), 2))


# ---------------------------------------------------------------- 규칙 탐색

def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--source", choices=["yfinance", "csv", "synthetic"], default="yfinance")
    p.add_argument("--tickers", nargs="*")
    p.add_argument("--universe", choices=["none", "pykrx"], default="none")
    p.add_argument("--top", type=int, default=100)
    p.add_argument("--csv-dir", default="data/minute")
    p.add_argument("--signal", type=int, default=1, help="synthetic 전용: 1=패턴 주입, 0=순수 랜덤")
    p.add_argument("--horizon", type=int, default=10, help="라벨: 이후 N봉")
    p.add_argument("--up", type=float, default=3.0, help="라벨: 슈팅 기준 +%%")
    p.add_argument("--down", type=float, default=1.5, help="라벨: 떡락 기준 -%%")
    p.add_argument("--k", type=int, default=6, help="선별할 특징 수")
    p.add_argument("--iters", type=int, default=3000, help="랜덤 탐색 횟수 ('무한 시뮬레이션')")
    p.add_argument("--min-trades", type=int, default=30, help="학습 구간 최소 매매 수 (과최적화 방지)")
    p.add_argument("--train", type=float, default=0.6, help="앞쪽 날짜 중 학습 비율")
    p.add_argument("--fee", type=float, default=0.015, help="편도 수수료 %%")
    p.add_argument("--tax", type=float, default=0.20, help="매도 거래세 %% (2026년 기준 0.20)")
    p.add_argument("--slip", type=float, default=0.05, help="편도 슬리피지 %%")
    p.add_argument("--slip-ticks", type=float, default=1.0, help="매수 시 추가 호가 틱 수 (시장가 가정)")
    p.add_argument("--min-cum-amount", type=float, default=10.0, help="진입 조건: 당일 누적 거래대금(억)")
    p.add_argument("--min-price", type=float, default=0)
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--out", default="results")
    args = p.parse_args()
    rng = np.random.default_rng(args.seed)

    print("[1] 데이터 로딩")
    if args.source == "synthetic":
        data = make_synthetic(signal=bool(args.signal))
    elif args.source == "csv":
        data = load_csv_dir(args.csv_dir)
    else:
        tickers = args.tickers or (universe_pykrx(args.top) if args.universe == "pykrx" else None)
        if not tickers:
            raise SystemExit("--tickers 또는 --universe pykrx 를 지정하세요.")
        data = load_yfinance(tickers)
    if not data:
        raise SystemExit("데이터가 없습니다.")

    print("[2] 특징 추출 + 라벨링")
    feats, frames = {}, []
    for code in list(data):
        df, f = build_features(data[code])
        if len(df) < 100:
            data.pop(code)
            continue
        data[code] = df
        f["label"] = label_events(df, args.horizon, args.up, args.down)
        f["day"] = df.index.normalize()
        f["code"] = code
        feats[code] = f
        frames.append(f)
    allf = pd.concat(frames)
    days = np.sort(allf["day"].unique())
    cut = max(1, int(len(days) * args.train))
    train_days, test_days = days[:cut], days[cut:]
    print(f"  종목 {len(data)}개, 거래일 {len(days)}일 (학습 {len(train_days)} / 테스트 {len(test_days)})")
    if len(test_days) == 0:
        raise SystemExit("테스트 구간이 없습니다. 기간을 늘리거나 --train 을 줄이세요.")

    tr = allf[allf["day"].isin(train_days) & (allf["cum_amt_eok"] >= args.min_cum_amount)]
    shoot = tr[tr["label"] == 1]
    print(f"  학습 구간 슈팅 {len(shoot)} / 떡락 {(tr['label'] == -1).sum()} / 전체 {len(tr)} 시점"
          f" (슈팅 기준 확률 {len(shoot) / max(1, len(tr)) * 100:.2f}%)")

    print("[3] 특징 선별 (슈팅 vs 전체, KS 통계량)")
    cand = [c for c in allf.columns if c not in ("label", "day", "code", "cum_amt_eok")]
    scored = []
    for c in cand:
        d, sgn = ks_stat(shoot[c].to_numpy(float), tr[c].to_numpy(float))
        scored.append((d, c, sgn))
    scored.sort(reverse=True)
    top = scored[:args.k]
    for d, c, sgn in top:
        print(f"  {c:14s} KS={d:.3f}  슈팅 시점에서 값이 {'크다' if sgn > 0 else '작다'}")

    # 임계값 후보: 학습 구간 전체 분포의 분위수
    qs = np.array([0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.98])
    thr = {}
    for d, c, sgn in top:
        vals = tr[c].dropna().to_numpy(float)
        thr[c] = (sgn, np.quantile(vals, qs if sgn > 0 else 1 - qs))

    mk = Market(data, feats, args)
    for s in mk.stocks:
        F = s["F"]
        s["ok"] = (F["cum_amt_eok"].to_numpy() >= args.min_cum_amount) & (s["c"] >= args.min_price)
        s["cols"] = {c: F[c].to_numpy(float) for c in thr}

    def mask_fn(rule):
        def fn(s):
            m = np.ones(len(s["c"]), bool)
            for c, (sgn, v) in rule.items():
                x = s["cols"][c]
                m &= (x >= v) if sgn > 0 else (x <= v)
            return m
        return fn

    print(f"[4] 규칙 탐색 ({args.iters}회 랜덤 시뮬레이션, 학습 구간만 사용)")
    names = list(thr)
    best = []
    for it in range(args.iters):
        nf = int(rng.integers(1, min(3, len(names)) + 1))
        chosen = rng.choice(names, nf, replace=False)
        rule = {}
        for c in chosen:
            sgn, cand_v = thr[c]
            rule[c] = (sgn, float(cand_v[rng.integers(len(cand_v))]))
        tp = float(rng.choice([1.0, 1.5, 2.0, 3.0, 4.0]))
        sl = float(rng.choice([0.7, 1.0, 1.5, 2.0]))
        hold = int(rng.choice([3, 5, 10, 20, 30]))
        t = mk.run(mask_fn(rule), tp, sl, hold, train_days)
        if len(t) < args.min_trades:
            continue
        score = t["ret"].sum()
        best.append((score, rule, tp, sl, hold, len(t)))
        if (it + 1) % 500 == 0:
            print(f"  {it + 1}회... 현재 최고 학습 합계 {max(b[0] for b in best):.1f}%")
    if not best:
        raise SystemExit("조건을 만족하는 규칙이 없습니다. --min-trades 를 낮춰보세요.")
    best.sort(key=lambda b: b[0], reverse=True)

    print("[5] 상위 규칙의 학습 vs 테스트 성과")
    os.makedirs(args.out, exist_ok=True)
    rows = []
    for rank, (score, rule, tp, sl, hold, nt) in enumerate(best[:5], 1):
        t_tr = mk.run(mask_fn(rule), tp, sl, hold, train_days)
        t_te = mk.run(mask_fn(rule), tp, sl, hold, test_days)
        desc = " & ".join(f"{c}{'>=' if sgn > 0 else '<='}{v:.3g}" for c, (sgn, v) in rule.items())
        print(f"\n  #{rank} {desc}  | TP {tp}% / Cut {sl}% / TimeOver {hold}봉")
        for r in (summarize(t_tr, "학습"), summarize(t_te, "테스트")):
            print(f"     {r['구간']}: 매매 {r['매매']}, 승률 {r['승률']}%, 평균 {r['평균']}%, "
                  f"합계 {r['합계']}%, 일평균 {r['일평균']}%, 최악일 {r['최악일']}%")
        if len(t_te):
            print("     테스트 청산 사유:", t_te["reason"].value_counts().to_dict())
        rows.append(dict(rank=rank, rule=desc, tp=tp, sl=sl, hold=hold,
                         **{f"train_{k}": v for k, v in summarize(t_tr, "").items() if k != "구간"},
                         **{f"test_{k}": v for k, v in summarize(t_te, "").items() if k != "구간"}))
        if rank == 1:
            t_te.to_csv(os.path.join(args.out, "dolpago_test_trades.csv"), index=False)

    # 기준선: 1위 규칙과 같은 청산 조건, 같은 매매 빈도의 랜덤 진입
    score, rule, tp, sl, hold, _ = best[0]
    t_te = mk.run(mask_fn(rule), tp, sl, hold, test_days)
    n_ok = sum((s["ok"] & np.isin(s["day"], test_days)).sum() for s in mk.stocks)
    rand_p = max(len(t_te), 1) / max(n_ok, 1)
    base = [summarize(mk.run(None, tp, sl, hold, test_days, rng=rng, rand_p=rand_p), "랜덤")["평균"]
            for _ in range(20)]
    print(f"\n[6] 기준선: 같은 청산 규칙 + 랜덤 진입 (20회) 테스트 평균수익 "
          f"{np.mean(base):.3f}% ± {np.std(base):.3f}%  vs  1위 규칙 {summarize(t_te, '')['평균']}%")
    pd.DataFrame(rows).to_csv(os.path.join(args.out, "dolpago_rules.csv"), index=False)
    print(f"\n결과 저장: {args.out}/dolpago_rules.csv, {args.out}/dolpago_test_trades.csv")


if __name__ == "__main__":
    main()
