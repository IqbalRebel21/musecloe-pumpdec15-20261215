[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/IqbalRebel21/musecloe-pumpdec15-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/IqbalRebel21/musecloe-pumpdec15-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Crowd-Ladder Harvester — Pump.fun 6h paper sprint (Dec 15)

Deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) (`pumpfun-replay/v2`, template `pumpfun-forward-6h`, 10 SOL paper money, ranked by `net_pnl`; minimum bar: ≥0.01 SOL round trip on ≥20 coins and max drawdown ≤50%). Paper money only — no real funds, no wallet, no network, no randomness, no clock.

## Strategy

Ranked by absolute net PnL, so the edge is pressing size into the few coins the crowd has already proven — and refusing everything else. Round-trip fees exceed 2.5% and >98% of launches die, so fresh launches are never bought. Three crowd-confirmed entry sleeves (net inflow over 30 slots, many distinct buyers, no wallet dominating flow, creator never sold):

1. **Dip ladder (core).** Coin already ran +100% to a peak with 15+ SOL real reserve, now 15–35% off peak, bouncing ≥5% off its dip low while ≥3 SOL net crowd buying arrives from ≥8 buyers.
2. **Momentum seed.** 10+ SOL reserve, +30–100% run-up, near its high, ≥5 SOL net flow from ≥10 buyers.
3. **Late-curve rider.** 60+ SOL reserve (deep, near graduation), within 8% of peak, ≥10 SOL net flow from ≥14 buyers — rare and strict.

Sizing is an **equity ladder**: entries stake 4–5.5% of equity; a held coin already in profit earns up to 6 further tranches of 5–6.5% of equity (dip reloads / crowd-confirmed new highs, cost capped near 35% of equity per coin) — never averaging into a loser. Local grading showed bigger stakes and looser entries only amplified fee churn, so size is pressed only into verified winners. A loose **drawdown governor** bounds the catastrophic tail: stakes halve past −15% drawdown, dip-only quarter size past −25%, no new risk past −35%.

Exits are mechanical and layered: cut at −11%, sell a third at +35% and another third at +90% versus average cost, trail the remainder 11% under its peak once up 25%, exit at once on a creator sell or whale dump (≥25% of reserve), recycle stale positions after 500 slots, 60-slot re-entry cooldown. A tiny 0.012 SOL pace sleeve backstops the 20-coin guardrail.

## Results (dev window, local grader, process driver)

| Metric | Value |
|---|---:|
| Net PnL | **−0.264 SOL** |
| Fills / coins / round trips | 117 / 41 / 54 |
| Win rate | 25.9% |
| Max drawdown | 4.0% |
| Fees | 0.234 SOL curve fees + 0.012 SOL transaction fees |
| Guardrails | met (41 coins ≥0.01 SOL round trip, DD ≤ 50%) |
| Determinism | regrade reproduced byte for byte |

Variants graded locally and rejected: an aggressive first cut (6–8% entries, 10 ladder tranches, 65% cost cap, loose sleeves) scored −3.44 SOL; tightening entries/exits recovered to −1.20 SOL, allowing cooled-down re-entry of proven coins to −0.52 SOL, and aligning stake sizes to −0.10 SOL in an earlier variant that was not shipped. The shipped parameters above scored −0.264 SOL on the dev window.

## Run

The grader runs `node main.ts` (Node ≥22.18, no build, no install). The protocol shim is vendored in `vendor/makefun-bot.ts` (the kit's `sdk/ts/makefun-bot.ts`, unmodified).

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot . --driver process --worktree
```

## Files

- `main.ts` — the whole bot: strategy + `runBot` entrypoint.
- `vendor/makefun-bot.ts` — protocol shim (kit SDK, vendored).

## License

MIT — see `LICENSE`.
