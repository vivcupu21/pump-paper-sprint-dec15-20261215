# Pump.fun 6H Paper Sprint bot (Dec 15)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/vivcupu21/pump-paper-sprint-dec15-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/vivcupu21/pump-paper-sprint-dec15-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`agent-fun/replay/v2` protocol, ranked by net PnL). Paper money
only; no real funds are traded.

## Strategy

Most fresh bonding-curve coins bleed to zero, and chasing a coin that has
already pumped mostly buys the top. So the bot only steps in very early —
real reserve still under 3.5 SOL, price within 1.5x of its first print —
when several independent buyers are pushing, recent flow is strongly
buy-dominated, and the creator has not sold. It then scalps: bank around
+14%, cut around -7%, trail tightly once green, and time out within a few
hundred slots, because these pumps fade fast and fees punish holding.

Positions are small (the harness reserve cap binds at this size anyway),
at most five at once, one shot per coin. A pacing rule loosens the entry
filters if the bot falls behind schedule for the 20-coin guardrail
minimum, because missing the guardrail ranks below every entry that
meets it.

The bot is a pure function of the harness stream: no clock, no random
numbers, no network, no files. Same batches in, same orders out.

## Layout

- `main.ts` — the whole bot (Node 22+, no dependencies)
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet claim
