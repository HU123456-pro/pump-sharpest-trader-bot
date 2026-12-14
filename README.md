# Pump.fun Paper Sprint — Sharpest 6h Trader bot

Entry for the make.fun bounty **Pump.fun Paper Sprint: Sharpest 6h Trader
Wins** (`u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe`): a paper-trading
bot that starts with 10 SOL, trades pump.fun bonding curves on a frozen
6-hour replay of chain data recorded after entries close, and is ranked on
net PnL after fees. Nothing is traded for real; every fill is simulated by
the house replay scorer. A prize place additionally requires net PnL above
holding cash, round trips of at least 0.01 SOL on at least 20 distinct
coins, and maximum drawdown of 50% or less.

## Run

The grader runs the entrypoint directly on Node 22 (types are stripped, no
build step, no dependencies):

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout through the
vendored official SDK shim in `vendor/makefun-bot.ts` (copied unchanged from
the competition kit's `sdk/ts/makefun-bot.ts`). The bot is deterministic: it
never reads the clock, the environment, or `Math.random`, so the two grading
executions produce identical action logs.

## Strategy

Most pump.fun coins die, and the harness economics punish random buying:
round-trip curve fees are about 125 bps per side plus a fixed transaction
fee, fills land 2 slots after the decision, one batch's buys on a coin are
capped at 1% of its real SOL reserve, and at most 5 positions may be open.
A fresh curve holds no real SOL, so it cannot be sized at all.

The first version of this bot bought confirmed momentum up to +140% from a
2.5 SOL reserve and lost 1.78 SOL on the kit's dev window over 201 coins:
it bought vertical candles and overtraded. Event-study analysis of the
dev data (forward returns by reserve, momentum, and flow buckets) showed
the opposite shape — deep reserve, a modest rise sustained over a longer
window, buyers overwhelming sellers, far fewer trades — and a parameter
sweep with the official local grader confirmed a broad positive plateau
around the core filters below (dev net PnL about +0.25 SOL, max drawdown
about 1%). Strict filters alone trade too few coins in 6 hours to clear
the 20-coin guardrail, so the bot runs two tiers:

**Core tier** (the money trades), evaluated on coins that traded in the
current batch:

- Real SOL reserve between 12 and 35 SOL — deep enough that the 1% cap
  allows a 0.12+ SOL stake, not so close to graduation (~85 SOL) that
  upside is capped.
- Over the last flow window: at least 10 trades, at least 5 distinct
  buyers, buy volume at least 4x sell volume, net inflow at least 1 SOL.
- Price up between +6% and +20% over the longer momentum window — a
  sustained rise, not a vertical candle — and not already pulling back
  more than 12% over the flow window.
- The creator has not sold; a creator sell blacklists the coin for entry
  and forces an exit if held. One round trip per mint, ever.
- Stake is the smallest of 98% of the size cap, 0.35 SOL, and 30% of free
  cash (0.05 SOL minimum); buy slippage tolerance is 700 bps. Qualifying
  coins are ranked by net inflow, momentum, reserve depth, and buyers.
- Pyramiding: a core position up at least +8% with inflow still strong may
  add up to two cap-sized clips (0.18 SOL each, total cost at most
  0.5 SOL), the only way to size a proven coin past the per-batch cap.

**Quota tier** (the guardrail trades): 20 distinct mints in 6 hours is one
new mint per 900 seconds of event time, targeted by hour five. Only when
behind that pace does the bot take looser setups (reserve 1.5-35 SOL,
buyers in control, momentum between -5% and +50%) at a fixed 0.012 SOL
stake — just over the 0.01 SOL round-trip minimum, so a quota loss costs
a few thousandths of a SOL. Far behind pace late in the window, the quota
filters loosen further; core filters never do.

**Exit** (whole position, 2500 bps slippage tolerance so exits fill):

- Take profit at +25% estimated net PnL (+18% for quota trades).
- Trailing stop: once peak PnL reaches +15%, sell if PnL falls 12 points
  below the peak.
- Hard stop loss at -12%.
- Real reserve collapsing below 40% of its entry level, or a creator sell.
- Time stops: out after the soft limit unless PnL is at least +10%, and
  out at the hard limit regardless (sooner for quota trades), so capital
  rotates into fresh coins. There is deliberately no flow-reversal exit:
  on the dev data it sold winners on noise, and the trailing stop already
  handles a genuine reversal.

PnL is estimated from the constant-product curve payout
`virtual_quote * tokens / (virtual_token + tokens)`, net of the ~125 bps
sell-side curve fees, against the position's recorded cost. If marked
equity falls below 90% / 80% of starting capital, stakes scale to
70% / 40%, keeping the 50% drawdown guardrail far away.

## Files

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bot.ts` — official kit SDK shim, unmodified.
- `LICENSE` — MIT.

## Local grading

With the official kit unpacked beside this repository:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

The dev window is a small published sample; the final score comes from the
separate 6-hour window recorded after entries close, so dev PnL is a sanity
check on behaviour and guardrails, not a forecast.

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/HU123456-pro/pump-sharpest-trader-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/HU123456-pro/pump-sharpest-trader-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
