"""
EMA(20) / MA(50) 추세추종 전략 백테스트 (바이낸스 현물, 4시간봉)

전략
  - 매수: EMA(20) > MA(50) 가 되는 순간 (골든크로스)
  - 매도: EMA(20) < MA(50) 로 이탈하는 순간 (데드크로스)
  - 신호는 봉 마감 기준으로 판단하고, 다음 봉 시가에 체결 (미래 데이터 참조 방지)
  - 롱 전용, 레버리지 없음, 수수료 편도 0.1% (기본값)

대상: 시가총액 상위 5개 코인 (스테이블코인 제외) USDT 마켓
  BTCUSDT, ETHUSDT, BNBUSDT, SOLUSDT, XRPUSDT

사용법
  pip install pandas numpy requests matplotlib
  python backtest_ema_ma.py
  python backtest_ema_ma.py --start 2022-01-01 --fee 0.075
  python backtest_ema_ma.py --symbols BTCUSDT ETHUSDT --interval 1d
"""

import argparse
import os
import time
from datetime import datetime, timezone

import numpy as np
import pandas as pd
import requests

BINANCE_URLS = [
    "https://api.binance.com/api/v3/klines",
    "https://data-api.binance.vision/api/v3/klines",
]
DEFAULT_SYMBOLS = ["BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT"]
BARS_PER_YEAR = {"1h": 24 * 365, "4h": 6 * 365, "1d": 365}


def to_ms(date_str):
    return int(datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp() * 1000)


def fetch_klines(symbol, interval, start, end=None, cache_dir="data"):
    """바이낸스에서 캔들 데이터를 가져온다 (1000개씩 페이지네이션, CSV 캐시)."""
    os.makedirs(cache_dir, exist_ok=True)
    cache = os.path.join(cache_dir, f"{symbol}_{interval}_{start}_{end or 'now'}.csv")
    if os.path.exists(cache) and end is not None:
        return pd.read_csv(cache, index_col=0, parse_dates=True)

    start_ms = to_ms(start)
    end_ms = to_ms(end) if end else int(time.time() * 1000)
    rows = []
    while start_ms < end_ms:
        params = {"symbol": symbol, "interval": interval, "startTime": start_ms,
                  "endTime": end_ms, "limit": 1000}
        data = None
        for url in BINANCE_URLS:
            try:
                r = requests.get(url, params=params, timeout=15)
                r.raise_for_status()
                data = r.json()
                break
            except requests.RequestException as e:
                last_err = e
        if data is None:
            raise RuntimeError(f"{symbol} 데이터 요청 실패: {last_err}")
        if not data:
            break
        rows.extend(data)
        start_ms = data[-1][0] + 1
        if len(data) < 1000:
            break
        time.sleep(0.2)

    df = pd.DataFrame(rows, columns=["open_time", "open", "high", "low", "close", "volume",
                                     "close_time", "qv", "n", "tbv", "tqv", "ignore"])
    df = df[["open_time", "open", "high", "low", "close", "volume"]].astype(float)
    df.index = pd.to_datetime(df["open_time"], unit="ms", utc=True)
    df = df.drop(columns="open_time")
    # 아직 마감되지 않은 마지막 봉 제거
    df = df[df.index + pd.Timedelta(interval) <= pd.Timestamp.now(tz="UTC")]
    df.to_csv(cache)
    return df


def backtest(df, fast=20, slow=50, fee=0.001):
    """EMA(fast) > MA(slow) 동안 보유. 반환: (봉별 결과 df, 거래내역 df)."""
    df = df.copy()
    df["ema"] = df["close"].ewm(span=fast, adjust=False).mean()
    df["ma"] = df["close"].rolling(slow).mean()
    df["signal"] = (df["ema"] > df["ma"]).astype(int)
    df.loc[df["ma"].isna(), "signal"] = 0
    # 봉 마감 신호 -> 다음 봉 시가 진입/청산
    df["pos"] = df["signal"].shift(1).fillna(0)

    # 수익률: 포지션 보유 봉은 시가->시가 수익률로 계산
    open_ret = df["open"].shift(-1) / df["open"] - 1
    open_ret = open_ret.fillna(df["close"] / df["open"] - 1)  # 마지막 봉은 종가까지
    trade = df["pos"].diff().abs().fillna(df["pos"])
    df["strat_ret"] = df["pos"] * open_ret - trade * fee
    df["equity"] = (1 + df["strat_ret"]).cumprod()
    df["bh_equity"] = df["close"] / df["open"].iloc[0]

    # 거래 내역
    trades = []
    entry = None
    for ts, p, prev in zip(df.index, df["pos"], df["pos"].shift(1).fillna(0)):
        if p == 1 and prev == 0:
            entry = (ts, df.at[ts, "open"])
        elif p == 0 and prev == 1 and entry:
            ex = df.at[ts, "open"]
            trades.append({"entry_time": entry[0], "entry": entry[1], "exit_time": ts, "exit": ex,
                           "ret": (ex / entry[1]) * (1 - fee) ** 2 - 1})
            entry = None
    if entry:  # 미청산 포지션은 마지막 종가로 평가
        ex = df["close"].iloc[-1]
        trades.append({"entry_time": entry[0], "entry": entry[1], "exit_time": df.index[-1],
                       "exit": ex, "ret": (ex / entry[1]) * (1 - fee) ** 2 - 1, "open": True})
    return df, pd.DataFrame(trades)


def max_drawdown(equity):
    return (equity / equity.cummax() - 1).min()


def stats(df, trades, bars_per_year):
    eq = df["equity"]
    years = len(df) / bars_per_year
    total = eq.iloc[-1] - 1
    cagr = eq.iloc[-1] ** (1 / years) - 1 if years > 0 else np.nan
    r = df["strat_ret"]
    sharpe = r.mean() / r.std() * np.sqrt(bars_per_year) if r.std() > 0 else np.nan
    wins = trades[trades["ret"] > 0] if len(trades) else trades
    losses = trades[trades["ret"] <= 0] if len(trades) else trades
    pf = wins["ret"].sum() / -losses["ret"].sum() if len(losses) and losses["ret"].sum() < 0 else np.nan
    return {
        "기간": f"{df.index[0]:%Y-%m-%d} ~ {df.index[-1]:%Y-%m-%d}",
        "총수익률": total,
        "CAGR": cagr,
        "MDD": max_drawdown(eq),
        "샤프": sharpe,
        "거래수": len(trades),
        "승률": len(wins) / len(trades) if len(trades) else np.nan,
        "평균거래": trades["ret"].mean() if len(trades) else np.nan,
        "손익비(PF)": pf,
        "보유비중": df["pos"].mean(),
        "B&H 수익률": df["bh_equity"].iloc[-1] - 1,
        "B&H MDD": max_drawdown(df["bh_equity"]),
    }


def fmt(s):
    pct = {"총수익률", "CAGR", "MDD", "승률", "평균거래", "보유비중", "B&H 수익률", "B&H MDD"}
    out = {}
    for k, v in s.items():
        if isinstance(v, float) and k in pct:
            out[k] = f"{v * 100:,.1f}%"
        elif isinstance(v, float):
            out[k] = f"{v:.2f}"
        else:
            out[k] = v
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbols", nargs="+", default=DEFAULT_SYMBOLS)
    ap.add_argument("--interval", default="4h")
    ap.add_argument("--start", default="2021-01-01")
    ap.add_argument("--end", default=None)
    ap.add_argument("--fast", type=int, default=20)
    ap.add_argument("--slow", type=int, default=50)
    ap.add_argument("--fee", type=float, default=0.1, help="편도 수수료 %% (기본 0.1)")
    ap.add_argument("--out", default="results")
    args = ap.parse_args()

    fee = args.fee / 100
    bpy = BARS_PER_YEAR.get(args.interval, 6 * 365)
    os.makedirs(args.out, exist_ok=True)

    summary, equities, bh = {}, {}, {}
    for sym in args.symbols:
        print(f"[{sym}] {args.interval} 데이터 로딩...")
        raw = fetch_klines(sym, args.interval, args.start, args.end)
        df, trades = backtest(raw, args.fast, args.slow, fee)
        summary[sym] = stats(df, trades, bpy)
        equities[sym] = df["equity"]
        bh[sym] = df["bh_equity"]
        trades.to_csv(os.path.join(args.out, f"trades_{sym}.csv"), index=False)

    # 동일비중 포트폴리오 (각 코인에 자본 1/N 배분, 리밸런싱 없음)
    eq = pd.DataFrame(equities).ffill().fillna(1.0)
    bh_eq = pd.DataFrame(bh).ffill().fillna(1.0)
    port = eq.mean(axis=1)
    port_bh = bh_eq.mean(axis=1)
    years = len(port) / bpy
    summary["포트폴리오(1/N)"] = {
        "기간": f"{port.index[0]:%Y-%m-%d} ~ {port.index[-1]:%Y-%m-%d}",
        "총수익률": port.iloc[-1] - 1,
        "CAGR": port.iloc[-1] ** (1 / years) - 1,
        "MDD": max_drawdown(port),
        "B&H 수익률": port_bh.iloc[-1] - 1,
        "B&H MDD": max_drawdown(port_bh),
    }

    table = pd.DataFrame({k: fmt(v) for k, v in summary.items()}).fillna("-")
    print()
    print(f"전략: EMA({args.fast}) > MA({args.slow}) 매수 / 이탈 시 매도 | {args.interval} | 수수료 {args.fee}%")
    print(table.to_string())
    table.to_csv(os.path.join(args.out, "summary.csv"))

    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        fig, ax = plt.subplots(figsize=(12, 6))
        for sym in eq.columns:
            ax.plot(eq.index, eq[sym], lw=1, label=sym)
        ax.plot(port.index, port, lw=2.5, color="black", label="Portfolio (strategy)")
        ax.plot(port_bh.index, port_bh, lw=2, ls="--", color="gray", label="Portfolio (buy & hold)")
        ax.set_yscale("log")
        ax.set_title(f"EMA{args.fast} > MA{args.slow} strategy, {args.interval}, Binance")
        ax.legend()
        ax.grid(alpha=0.3)
        fig.tight_layout()
        path = os.path.join(args.out, "equity.png")
        fig.savefig(path, dpi=120)
        print(f"\n자산곡선 저장: {path}")
    except ImportError:
        pass


if __name__ == "__main__":
    main()
