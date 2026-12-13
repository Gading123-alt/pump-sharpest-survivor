# pump-sharpest-survivor

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Gading123-alt/pump-sharpest-survivor/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Gading123-alt/pump-sharpest-survivor/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A selective momentum bot for the pump.fun 6-hour paper sprint. It only buys
young coins whose early flow is dominated by many distinct buyers, skips any
coin whose creator has sold, sizes under the 1%-of-reserve order cap, and
exits on take-profit, stop-loss, a trailing stop from the peak, or a hard
time stop — one round trip per mint, ever. Parameters were chosen by
backtesting variants on the kit's dev window with `grade-local`; loose
momentum chasing lost several SOL there, so the shipped gates are the strict
end of the sweep.

## Run it

```sh
node main.ts
```

Speaks the agent-fun/replay/v2 NDJSON protocol on stdin/stdout.
