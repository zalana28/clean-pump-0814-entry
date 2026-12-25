# Notes — Shelf-Reclaim Ladder

Bounty: `u-luna-dev-clean-pump-fun-6h-paper-trading-02211280`
(Clean Pump.fun 6H Paper Trading Benchmark, Dec 24). Harness
`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL on the forward
6-hour window; guardrail is a ≥0.01 SOL round trip on ≥20 coins and max
drawdown ≤50%. Baseline is hold-cash (0 SOL).

## Strategy

- Scout (0.1 SOL): coin is 17–55% below its peak price, real reserve
  6–40 SOL, age ≤8,000 slots, and the last 75 slots show a buy-dominated
  reclaim — ≥8 distinct buyers, ≥10 trades, ≥1 SOL net inflow, net/gross
  ≥0.3, creator has sold ≤0.5 SOL ever.
- Press: stake targets 0.7 / 1.8 / 3.6 / 6.0 SOL, each gated by a reserve
  milestone (7 / 14 / 24 / 40 SOL) AND a price multiple vs entry
  (1.15x / 1.40x / 1.80x / 2.40x). Clips are size-capped (1% of effective
  real reserve), one every ≥5 slots, never into a >20% fade from the local
  peak or a strongly negative flow window.
- Exits: bank half at +120% vs average cost; 30-point trailing stop on
  return (armed at +50% peak, or after banking, with a +5% floor); cut
  unbanked at −20%; stale scout dropped after 2,000 slots; hard flat at
  30,000 slots; shelf-break flow exit on >3 SOL in-window net outflow while
  underwater. Sell orders are sliced to what the effective reserve can pay,
  because an oversized sell is refused outright.
- Quota lane: 0.04 SOL, no pressing, +12%/−10%/900-slot exits, at most two
  open, and only while distinct round-trip pace lags a 22-coin pace spread
  over 70,000 slots — breadth for the guardrail without diluting the ladder.
- Own-fill curve offset is tracked from fills so clip caps and sell slices
  use effective reserves. No clock, randomness, network, or environment
  reads; candidate ties break by mint string.

## Dev verification (kit grade-local, process driver, worktree)

- Net PnL: **+9.234572292 SOL** vs 0 SOL hold-cash baseline (+92.3% return)
- Fills 355, rejected 0, failed txs 7, distinct mints 88, round trips 88
- Max drawdown 15.9% (guardrail ≤50%); Sharpe 0.19
- Net PnL at 2x fees: +7.586 SOL
- Concentration: top 3 coins are 81.6% of gains; net without them −0.863 SOL
  (typical for this template — the ladder exists to be on the few runners)
- Determinism: the grader's two executions reproduced byte-for-byte
  (`l1.reproduced: true`, action_log_sha256
  `aae44dfdd21a468998f29b5a123f2286ee7fe78e6f6a7bc04495e0f6af3d9043`)
- No lookahead: decisions use only the current batch's events/fills and
  state accumulated from earlier batches; the dev dataset was used offline
  only to choose parameters, never read by the bot.

Parameters were chosen from an offline simulator of the dev window plus
forward-return checks by reserve/drawdown bucket; the shipped numbers are
rounded, robust settings rather than the single best grid point (e.g. flow
window 75 slots, min drawdown 17%, bank at +120%, trail 30 points all sit on
plateaus, not spikes).
