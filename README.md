# predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/zhoujie0420/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/zhoujie0420/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Calibrated Favorites: a diversified favorite-side prediction-market paper bot for predicted.gg. It buys only strong favorites (ask 0.62–0.998) in three buckets with per-contract and per-cluster caps, builds positions in small tranches with limit orders inside the spread where possible, stops out on a 7-cent drop, takes profit near $1, halts on drawdown, and trims/flattens into the deadline. Prices come from Polymarket's public gamma and CLOB APIs; orders are tagged `mf1.<commit8>.<n>`.

## Run it

```sh
# bind the fresh predicted.gg agent (writes PREDICTED.json)
PREDICTED_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs

# run the live paper bot (polls every 300s by default)
PREDICTED_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
  POLL_SEC=300 STATE_FILE=./bot-state.json node bot.mjs

# read-only dry run, one tick
PREDICTED_API_KEY=... RACE_COMMIT8=deadbeef DRY_RUN=1 ONCE=1 node bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=vfk697gk&utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
