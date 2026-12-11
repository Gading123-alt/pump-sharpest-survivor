# Sharpest Survivor — Pump.fun 6h Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Gading123-alt/pump-sharpest-survivor/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Gading123-alt/pump-sharpest-survivor/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A selective momentum scalper for the make.fun pump.fun replay harness
(`agent-fun/replay/v2`, 10 SOL paper capital, 6-hour final window).

## Strategy in one paragraph

Most young bonding curves die; chasing every green candle pays the curve fee
(95 + 30 bps) plus priority fees hundreds of times and bleeds out. This bot
does the opposite: it waits for a young curve (under ~1 hour of slots) that
already holds 10–60 SOL of real reserves, has at least 50 observed trades
from 24+ distinct buyers, a recent buy share of at least 78%, and at least
3 SOL of net buy inflow in the recent flow window, with price momentum
between 1.5x and 3.2x its first observed price. It then buys a small,
reserve-capped position (0.10 SOL base, 0.16 SOL when flow is exceptional,
always under the harness 1%-of-real-reserves order cap) and leaves fast:
take-profit at +65%, a trailing stop armed at +20% with 12% giveback, a
hard stop at -15%, a ~24-minute time stop, or a stale-curve exit.

## Dev-window result (kit grade-local, process driver)

- Net PnL **+0.0148 SOL** on the published dev window
- 34 round trips across 34 coins (guardrail needs 20), win rate 41%
- Max drawdown 3.3% (guardrail allows 50%)
- Two executions byte-identical (deterministic pure function of the stream)

Parameter sweeps showed looser filters (hundreds of round trips) lose
0.6–1.7 SOL to fees; selectivity is the edge.

## Layout

- `main.ts` — the whole strategy (entry filters, sizing, exits)
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, unmodified

Run: Node 22+ (`node main.ts`), speaking the replay protocol on stdin/stdout.

Built for the [make.fun competition](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
