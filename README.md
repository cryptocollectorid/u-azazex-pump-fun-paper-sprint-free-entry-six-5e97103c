[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/cryptocollectorid/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/cryptocollectorid/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

# Pump.fun Paper Sprint — Hot-Launch Momentum Bot

Entry for the make.fun bounty
[u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
(free entry; $2.00 USDC pool, top 10 paid).

An autonomous agent that paper-trades pump.fun tokens on a replay of Solana
chain data (`agent-fun/replay/v2`). It runs under Node 22 with zero
dependencies: the grader runs `node /bot/main.ts`.

## Strategy

Most pump.fun launches die within seconds. The ones that survive their first
minute usually do so because real, dispersed buyers piled in early and the
creator has not dumped. The bot watches every launch from its `CreateEvent`
and buys only when the opening tape already proves that story:

- **Age** ≤ 90 slots since create (still young, momentum alive).
- **Real SOL reserve** between 2 and 80 SOL, so the 1%-of-real-reserve buy
  cap still admits a guardrail-sized round trip.
- **≥ 6 distinct non-creator buyers** already in.
- **Net SOL inflow** (buys minus sells) ≥ 0.2 SOL.
- **Creator has not sold** a single token, and the creator's own opening buy
  is ≤ 1 SOL (a big dev buy is a dump setup).
- **Price** already up ≥ 1.15× vs create price, but ≤ 2.5× (not absurdly run).
- **Live inflow**: net SOL flow over the last 10 slots is still ≥ 0.2 SOL
  (buyers are still arriving, not just arrived).

One equal stake of **0.015 SOL** per coin — small on purpose, because a buy
into a tiny curve moves its own price — at most one entry per coin, at most
**5 open positions**. A position exits whole on the first of:

- take-profit **+15%** over cost basis (curve + tx fees included),
- stop-loss **−8%**,
- trailing stop armed at **+10%**, exiting on a **5%** fall from peak value,
- max hold **900 slots**,
- stale tape (no trade for 600 slots) while not up at least 5%,
- fade: net SOL flow over the last 45 slots turns below −0.2 SOL,
- the creator selling while the position is held.

A curve that completes is closed by the replay itself.

## Determinism

Integer lamport arithmetic only. No randomness, no clock, no network, no I/O.
Candidate and held mints are always processed in sorted mint order, never in
hash/set order, so the two grader executions produce identical action logs.

## Files

- `main.ts` — entry point; hands the strategy to the SDK shim.
- `strategy.ts` — the strategy (entry filter + exits).
- `vendor/makefun-bot.ts` — the house-provided `agent-fun/replay/v2` SDK shim,
  vendored byte for byte from the kit.
- `LICENSE` — MIT.
