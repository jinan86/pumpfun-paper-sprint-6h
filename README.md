# Pump.fun Paper Sprint — 6h paper-trading bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jinan86/pumpfun-paper-sprint-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jinan86/pumpfun-paper-sprint-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun competition "Pump.fun Paper Sprint: Sharpest 6h Trader
Wins". The bot trades 10 paper SOL on a replay of pump.fun bonding-curve
events (`agent-fun/replay/v2`); nothing is traded for real.

## Strategy

On the kit's dev window, unconditional buying, dip-buying mature curves and
chasing mature momentum all lose after the ~1.25% curve fee on each side.
The one pocket that was not negative in both halves of the window is the
first few slots of a launch where the creator put in a moderate amount of
their own SOL and several other wallets bought alongside them. The bot
trades only that pocket, in two tiers (both within 3 slots of the
CreateEvent, creator has not sold, creator buy 0.5–1.5 SOL):

- **Tier A** — ≥5 other buyers, real SOL reserve ≥5 SOL: target stake 2.5 SOL.
- **Tier B** — ≥3 other buyers, real SOL reserve ≥2 SOL: target stake 0.12 SOL.

The per-reply size cap is 1% of real reserve, so positions are built in
tranches over the following batches while the price has not run more than
5% from the decision price. Exits are mechanical, whole position, first of:
+20% take-profit, −15% stop-loss (liquidation value vs cost), a creator
sell, or 150 slots held. At most 4 main positions and 3 SOL of main cost
open at once; size halves after a 10% drawdown from the equity peak and
main entries stop after 20%. Everything is sold before the window ends
(progress is measured from the events' own `block_time`).

Guardrail insurance: the run needs round trips of ≥0.01 SOL on ≥20 coins.
Main entries are distinct coins, and if the round-trip count lags a pace
that reaches 28 by 80% of the window, the bot runs tiny 0.02 SOL
buy-then-sell probes on liquid curves it has not used.

Deterministic: no clock, no randomness, no network — a pure function of the
batch stream, so the two graded executions produce byte-identical logs.

## Local results (kit dev window)

`grade-local` (process driver): net PnL **+0.179 SOL**, 94 fills over 32
coins, 32 round trips ≥0.01 SOL, max drawdown 0.47%, guardrails met, and
the regrade reproduced the action log byte for byte.

Splitting the 24h dev dataset into four 6-hour windows and simulating with
the kit's market model (2-slot latency, 95+30 bps curve fees, tx fees, 2%
failed txs): +0.17 / +0.70 / +3.01 / +0.33 SOL, 30–36 round trips each,
max drawdown ≤2.7%. These are in-sample dev figures, not a forecast.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte for byte.
