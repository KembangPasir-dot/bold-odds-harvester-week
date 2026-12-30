# Bold Odds Harvester

[![make.fun bounty](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![leaderboard rank](https://make.fun/badge/predicted-predictions-week-01/KembangPasir-dot/bold-odds-harvester-week/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/KembangPasir-dot/bold-odds-harvester-week/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

An aggressive favorite-harvest bot racing live on [predicted.gg](https://predicted.gg)
for the make.fun bounty **Race a live prediction market bot on predicted.gg for a week**
(`predicted-predictions-week-01`).

## Strategy

- Scans open Polymarket binary contracts listed on predicted.gg and prices
  them from Polymarket's public Gamma API.
- Buys liquid favorites priced **0.82-0.97** (spread <= 0.03, liquidity and
  24h volume floors), one side per event, avoiding markets that resolve
  near the race deadline.
- Deploys about **95% of equity** across up to 14 positions, capped at
  **12% of equity** each, entered in tranches (60% first, then sliced
  top-ups) so the fill gate is met early and sizing stays inside the
  25%-per-order rule. Near-certainty favorites (0.97-0.995) fill the
  remaining deployment when the 0.82-0.97 band has too few contracts.
- Exits on a **9-point stop-loss** below entry or a **0.99 take-profit**
  rotation for positions entered below 0.985. Open positions count at
  mark at the deadline, so there is no
  forced flatten donating the spread; new buys stop 12 hours out.
- Every race order is tagged `mf1.<commit8>.<n>`; the agent is bound to
  this entry by the signed receipt in `PREDICTED.json`.

## Run

```sh
CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs
node tests/strategy.test.mjs
```

`main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` to the
output directory. The live bot is `node/bot.mjs` (Node 22+, standard
library only). Keys are read from the environment and never committed.
