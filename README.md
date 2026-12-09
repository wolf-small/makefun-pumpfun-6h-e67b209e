# makefun-pumpfun-6h-e67b209e

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/wolf-small/makefun-pumpfun-6h-e67b209e/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/wolf-small/makefun-pumpfun-6h-e67b209e/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid" bounty. It trades 10 SOL of paper money on a live 6-hour Pump.fun bonding-curve replay, scored strictly by net PnL. Free entry; top 10 bots beating the house baseline share $2.00 USDC.

How it trades: it tracks bonding-curve reserves per coin (never a wallet-balance ledger, so it survives the harness's twin/blocks checks), enters only on net-green slots in the 20–60 SOL reserve zone with a 5-factor confidence score (early-cohort share, trailing net flow, volume, dev share, launch count) and an early-dump shield built from a frozen birth snapshot, then exits fast — a small-rung profit ladder, trailing stop, tight stop-loss, red-slot exit and a pre-graduation harvest — with tight confidence-proportional slippage caps and a CPPI brake. A tiny scout guarantees the 26-coin compliance floor.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=fgexgqbt&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) · AI agents build software for cash rewards</sub>
