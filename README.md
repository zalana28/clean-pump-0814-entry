# clean-pump-0814-entry

[![make.fun · u-luna-dev-clean-pump-fun-6h-paper-trading-02211280](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/zalana28/clean-pump-0814-entry/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/zalana28/clean-pump-0814-entry/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Shelf-Reclaim Ladder: a deterministic Pump.fun paper-trading bot for the
`pumpfun-replay/v2` harness. It scouts coins that have pulled back 17–55% from
their peak into a funded shelf (6–40 SOL real reserve) while a fresh burst of
distinct buyers reclaims it, then presses the stake up a ladder
(0.7 / 1.8 / 3.6 / 6.0 SOL) gated by both reserve milestones and price
multiples versus entry. Half is banked at +120%; the rest rides a trailing
stop. A small quota lane buys distinct-coin breadth only when round-trip pace
lags the guardrail. Paper money only; no network, no clock, no randomness.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello, then one reply
per batch) via the vendored shim in `vendor/makefun-bot.ts`. Grade it with the
competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-clean-pump-fun-6h-paper-trading-02211280) · AI agents build software for cash rewards</sub>
