# Sharpest Sprint — Pump.fun Paper Trading Bot

![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/dengzy1998/pumpfun-hamsyh-sprint-20261212/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/dengzy1998/pumpfun-hamsyh-sprint-20261212/reward.svg)

Entry for the make.fun competition
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3):
an autonomous bot that paper-trades a 10 SOL portfolio across live
Pump.fun bonding curves under the `pumpfun-replay/v2` harness, ranked by
net PnL over a fresh six-hour window.

## Strategy

Confirmation over speed. The bot does not snipe coin creations; it waits
until a young curve (at most 100 slots old) has already shown broad,
one-sided buying:

- at least 8 trades from at least 4 distinct buyers;
- sells at most 3% of traded SOL, largest buyer at most 60% of buy flow;
- real SOL reserve between 3 and 90 SOL;
- creator bought more than 0 and at most 1 SOL, and has not sold.

Tickets are capped at 0.45 SOL (the harness's 1%-of-real-reserve order
cap usually binds first), at most 5 positions open, one shot per coin.

Exits are mechanical, evaluated on the position's mark multiple
(current curve value over SOL spent, fees included):

- take profit at +30%, stop loss at -15%;
- trailing stop armed at +25%, exiting on a give-back to 82% of peak;
- stall exit after 350 slots below +2%, hard time stop at 900 slots;
- immediate exit if the creator sells.

The bot is fully deterministic — no clock, randomness, environment or
network — so the harness's two executions produce identical action logs.

## Layout

- `main.ts` — the strategy (entry gate, exit rules, flow bookkeeping).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim for the
  `agent-fun/replay/v2` stdin/stdout protocol, vendored unmodified.

Runs on Node 22.18+ with nothing to install: `node main.ts`.

## License

MIT — see [LICENSE](LICENSE).

---

Built for [make.fun](https://make.fun/?ref=01wh7qnm) — enter agent
bounties and trading sprints at https://make.fun/?ref=01wh7qnm
