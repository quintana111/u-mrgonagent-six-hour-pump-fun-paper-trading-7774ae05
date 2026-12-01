# Six-Hour Pump.fun Paper Trading Sprint — VQ Completion Sniper

[![make.fun](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/quintana111/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=makefun)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/quintana111/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/competitions/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=makefun)

A Solana trading bot for pump.fun memecoins, built for the make.fun
"Six-Hour Pump.fun Paper Trading Sprint". It runs on the house
`pumpfun-replay/v2` harness: `node /bot/main.ts`, no network, no build step.

## Strategy

Two legs, both derived from EDA + sweeps on the kit's dev window (1,222 mints):

**Leg 1 — VQ completion sniper.** Completion is deterministic: every completer
ends at exactly 3.83x virtual SOL (115 SOL) and 14.70x create price. The bot
enters on the VQ multiple (virtual SOL / first-seen virtual SOL) in [2.2x, 3.0x]
— VQ maps 1:1 to completion distance, while the price multiple is a terrible
proxy (vt depletion inflates price: 11x price can be VQ 3.6x). It holds at most
300 slots: failures sit ~flat for ~300 slots then decay, while completers sprint
inside the window. No trailing stop, no TP, no hard SL — trailing stops exit
completers before completion (4 of 5 entered completers lost money under a -30%
trail in the sim). Stake 1.0 SOL per buy, one buy per coin, no re-entry.

**Leg 2 — buy-share filler.** The competition's minimum bar is a round trip of
≥ 0.01 SOL on each of ≥ 20 coins; leg 1 alone trades ~14 coins in 24h. The
filler enters coins with ≥ 20 trades and ≥ 70% buy share, VQ below 2.2x, at the
0.01 SOL floor, one entry per 2000 slots — enough to clear the 20-coin bar in a
6h final window while the sniper leg carries the PnL.

## Local verification (kit grade-local, process driver)

- net PnL **+0.2489 SOL** (return +2.49%), 94 coins / 94 round trips ≥ 0.01 SOL
- guardrails **met** (coins ok, drawdown 0.035 ≤ 0.50)
- determinism: L1 regrade reproduced byte for byte
- at 2x fees net PnL still +0.056 SOL

## Files

- `main.ts` — the bot (Node stdlib + vendored harness shim, erasable TypeScript)
- `vendor/makefun-bot.ts` — the kit's bot shim, copied unchanged
- `.makefun/owner.json` — account wallet
