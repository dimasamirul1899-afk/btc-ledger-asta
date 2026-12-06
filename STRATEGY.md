# BTC Ledger — Strategy

## The market

The bot trades ETH, SOL and RAY against BTC on 15-minute candles quoted in
BTC (asset USDC price / BTC USDC price). It starts with 1 BTC of paper money,
pays 0.3% per trade, and every trade must be at least 20% of total holdings.
The score is final BTC × (1 − worst drawdown). Holding the starting 1 BTC
scores exactly 1.0000 but takes no prize (no filled trade), and the naive
one-candle momentum baseline scores 0.6209 on the practice window: it makes
440 trades, pays 0.232 BTC in fees, and ends with 0.788 BTC.

## What the practice window showed

Dec 1–4 2026: BTC fell 11.3% in USD, while the alt/BTC ratios drifted up
slowly — ETH/BTC +9.5%, SOL/BTC +7.1%, RAY/BTC +9.9% — with 15-minute returns
slightly mean-reverting (lag-1 autocorrelation −0.13 to −0.16 for ETH/SOL).
So the edge is a slow multi-day drift, not candle-to-candle momentum, and
fees punish churn: a strategy must trade a handful of times, not hundreds.

## Rules

Per asset, independently, on each candle close:

- **Trend filter.** Fast EMA(8) vs slow EMA(32) of the BTC-quoted close, plus
  the 24-candle (6h) return. Enter only when the fast EMA is above the slow
  EMA *and rising*, the 24-candle return beats +1.5%, and the fast/slow gap
  exceeds 0.3% — a confirmed slow uptrend, not a one-candle blip.
- **Entry.** Buy 50% of total holdings. A buy is only sent when the bot's own
  ledger says the replay can fill it (spend ≤ BTC balance minus buys already
  waiting to fill), so no decision is wasted on a doomed order.
- **Exit.** Sell 100% when the fast EMA crosses back below the slow EMA, or
  when the close falls 2.5% below the peak close since entry (trailing stop).
- **Cooldown.** After an exit, wait 24 candles before re-entering the same
  asset — this kills the whipsaw loop that cost the early variants ~3%.
- **End of window.** No new entries in the last 12 steps; only a trend-break
  exit. Positions left at the end are force-sold by the replay anyway.
- **No global stop.** The per-asset trailing stops already cap drawdown; a
  global equity stop added nothing in backtests.

## The bot's own ledger

The bot mirrors the replay's rules exactly with integer pBTC arithmetic: a
buy decided on a candle fills at the next candle's open for
`floor(spend × 0.997)`, a sell fills at the next open for
`floor(value × 0.997)`, and total holdings are the BTC balance plus every
position at its latest close. Pending orders resolve when their asset's next
candle arrives (a later candle means the order was rejected). This keeps
sizing, affordability and held/flat state identical to the replay's.

## Backtest (exact replay of the practice window)

Score **1.0488** (final 1.0712 BTC, worst drawdown 2.10%, 8 trades, 0.012 BTC
fees), vs hold 1.0000 and momentum 0.6209. The parameter neighbourhood is
flat (entry 1.2–1.5%, trail 2.5–4%, EMA 6/24–12/48 all score 1.042–1.049),
so the result is not a knife-edge fit. First-half/second-half split:
0.984 / 1.054 — the strategy loses ~1.6% in a flat half and wins ~5% in a
trending half, which is the expected profile of a slow-trend system.

## Risks

The final window (Dec 11–14) is a fresh regime. If alt/BTC ratios fall or
chop, the trend filter keeps the bot mostly in BTC and the score lands near
1.0 minus small whipsaw losses; the trailing stops and the cooldown bound the
downside. The strategy cannot profit from a falling alt/BTC ratio, since it
starts 100% in BTC and can only buy alts.
