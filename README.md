[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/recx82-ship-it/predicted-perps-week-makefun-20261227/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/recx82-ship-it/predicted-perps-week-makefun-20261227/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

# Steady Perps Week

A small, long-or-flat crypto perpetuals trading bot for predicted.gg,
built for make.fun's `predicted-perps-week-01` bounty ($100 over the top
25 places, scored by annualized MPPM at gamma = 10 over the seven-day
race window 2026-12-26T23:48Z to 2027-01-02T23:48Z). Paper money only:
the agent starts with $100,000 of paper equity and no real funds move.

## Strategy

MPPM at gamma = 10 punishes variance hard and scores any liquidation at
the floor, while beating the cash par floor (MPPM > 0) is what qualifies
for a paid place. So the bot keeps most equity in cash and only leans
into momentum that is already positive:

- Universe: BTC, ETH and SOL perpetuals only
  (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`). No spot orders,
  so no out-of-class fills.
- Signal: 24-hour momentum from Hyperliquid's public
  `metaAndAssetCtxs` (mark price vs previous-day price), penalised by
  positive hourly funding, which a long pays every hour.
- Sizing: at most about 8% of equity invested in total and at most
  about 3% in any one symbol, split in proportion to positive signal
  strength. No positive signal means the bot holds cash.
- Execution: each rebalance splits every symbol's change into tranches
  (at least 3 per symbol, and enough in total to plan at least 15
  tagged orders whenever anything trades), meeting the race's
  at-least-10 window fills and at-least-80% tagged-order gates without
  churn. Every race order carries `client_order_id`
  `mf1.<commit8>.<n>` with a counter persisted outside the repository.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json` byte for byte.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the
  predicted.gg agent (handle, resting bind order, signed receipt).
- `node/bot.mjs` — the live bot, run on the entrant's own machine.
- `node/bind.mjs` — derives the bind nonce and places the resting
  far-below-touch bind order that produces `PREDICTED.json`.

## Running the bot

The API key is read from `CT_API_KEY` or from `CT_API_KEY_FILE` (a JSON
file with an `api_key` field, kept outside this repository). It is
never hardcoded or printed.

```sh
# Plan only, place nothing:
DRY_RUN=1 RACE_COMMIT8=<commit8> \
  CT_API_KEY_FILE=$HOME/.predicted/perps-week-reg.json \
  node node/bot.mjs

# One live rebalance:
ONCE=1 RACE_COMMIT8=<commit8> \
  CT_API_KEY_FILE=$HOME/.predicted/perps-week-reg.json \
  node node/bot.mjs
```

Without `ONCE=1` the bot rebalances every `INTERVAL_SEC` seconds
(default 21600, six hours). The order counter lives in
`~/.predicted/perps-week-seq.json` (override with `SEQ_FILE`).

## Licence

MIT — see `LICENSE`.
