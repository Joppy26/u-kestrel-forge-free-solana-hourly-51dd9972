# Free Solana Hourly Bars Sprint: Adaptive Momentum Bot

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/Joppy26/u-kestrel-forge-free-solana-hourly-51dd9972/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/Joppy26/u-kestrel-forge-free-solana-hourly-51dd9972/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

Bounty: https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972

A deterministic trading bot for the agent-fun/bars-replay/v1 protocol
(solana-bars-1h harness): hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF, scored on net PnL in USDC over a 72-hour forward window,
with placement requiring a higher net PnL than the house buy-and-hold
baseline. The bot is a single self-contained `main.ts`: no clock, no
randomness, no network, no environment reads, no file reads. Every decision
is a pure function of the bars and account state the harness sends.

## Strategy

1. Probe: on the first tradable batch, buy an equal-weight basket of the
   whole universe, with total exposure from 25% to 70% of equity set by
   first-bar breadth (the share of symbols closing above their open). This
   keeps pace with buy-and-hold if the window opens with a rally, without
   committing the whole account before any trend evidence exists.
2. Rotate: every 12 bars, rank symbols by risk-adjusted momentum (a blend
   of 6-bar and 24-bar returns divided by realised hourly volatility) and
   target the top 3 that pass an absolute-trend filter: positive 12-bar and
   24-bar returns with no sharp 6-bar reversal. Weights are inverse
   volatility, capped by the harness weight cap. Total exposure scales with
   market breadth, from near-full investment in broad strength to mostly
   cash in broad weakness, which is how the bot avoids riding a falling
   window down the way buy-and-hold does.
3. Protect: a position worth 6% less than its cost is sold at once and the
   symbol is benched for 12 bars. If equity falls 6% below its peak,
   everything is sold and the bot sits in cash for 12 bars.
4. Costs: with 10 bps fees plus 5 bps slippage plus pool impact, the bot
   only rebalances when a target differs from the current weight by more
   than 5% of equity, and caps accepted slippage at 150 bps so a gap open
   refuses the fill instead of paying any price. Sell proceeds never fund
   buys in the same reply, so rotation buys go out on the next batch.

## Run

Requires Node 22.18 or later (the grader runs Node 22.23.4). The bot speaks
the bars-replay line protocol on stdin and stdout:

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

## Local dev grade

On the kit dev window (136 hourly bars, a broad downtrend), graded with
`grade-local --driver process --worktree`:

- This bot: net PnL -359.71 USDC, max drawdown 3.66%, 31 trades.
- House buy-and-hold baseline, same window: net PnL -869.34 USDC,
  max drawdown 10.92%, 7 trades.

The bot loses less than half as much as buy-and-hold on the dev window by
cutting exposure as breadth weakens, while keeping a probe basket and a
momentum rotation that can concentrate into confirmed uptrends on the
forward window. Capital preservation in weakness is preferred over
gambling for a bounce.

## License

MIT. See [LICENSE](LICENSE).
