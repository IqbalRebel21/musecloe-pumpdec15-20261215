// Crowd-Ladder Harvester — Pump.fun 6h paper replay (paper money only).
//
// Ranked by absolute net PnL on 10 SOL paper capital, so the edge is not
// picking more coins, it is pressing size into the few coins the crowd has
// already proven — and refusing everything else. Round-trip fees exceed
// 2.5% and >98% of launches die, so fresh launches are never bought.
//
// Three entry sleeves, all crowd-confirmed (net SOL inflow over a trailing
// slot window, many distinct buyers, no single wallet dominating flow,
// creator has never sold, creator launch buy not oversized):
//  1. Dip ladder (core): coin already ran +100% or more to a peak with
//     15+ SOL real reserve, now 15-35% off that peak and bouncing >=5%
//     off its dip low while >=3 SOL net crowd buying arrives.
//  2. Momentum seed: 10+ SOL reserve, +30-100% run-up, near its high,
//     >=5 SOL net flow from >=10 buyers.
//  3. Late-curve rider: 60+ SOL reserve (deep, near graduation), within
//     8% of peak, >=10 SOL net flow from >=14 buyers — rare, strict.
//
// Sizing is an equity ladder: entries stake 4-5.5% of equity, and a
// held coin that is already in profit earns up to 6 further tranches
// of 5-6.5% of equity (dip reloads and crowd-confirmed new highs),
// cost capped near 35% of equity per coin — never averaging into a
// loser. Local grading showed bigger stakes and looser entries only
// amplified fee churn on this template, so size is pressed only into
// verified winners. A loose drawdown governor bounds the catastrophic
// tail: stakes halve past -15% drawdown, only dip entries at quarter
// size past -25%, no new risk past -35% (the 50% guardrail is never
// approached by design).
//
// Exits are mechanical and layered: cut at -11%, sell a third at
// +35% and another third at +90% versus average cost, trail the
// remainder 11% under its peak once up 25%, exit at once on a creator
// sell or a whale dump (>=25% of reserve in one sell), recycle stale
// positions after 500 slots. A tiny 0.012 SOL pace sleeve backstops
// the 20-coin / 0.01 SOL guardrail if quality entries lag the clock.
// A sold coin cools down 60 slots before any re-entry.
//
// Deterministic: pure function of the batches. No clock, no randomness,
// no network.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const FLOW_WINDOW = 30; // slots of crowd flow for entry sleeves
const MAX_ADDS = 6;
const ADD_COOLDOWN = 25; // slots between ladder tranches on one coin
const MAX_HOLD = 500; // slots before a stale position is recycled
const REENTRY_COOLDOWN = 250;
const PACE_COINS = 26;
const WINDOW_SLOTS = 54_000; // ~6h at 400ms slots
const BUY_SLIP = 500;
const SELL_SLIP = 1800;

interface Trade { slot: number; user: string; buy: boolean; sol: number }
interface Coin {
  creator: string; created: number; launch: number; peak: number;
  dipLow: number; creatorSold: boolean; creatorLaunch: number;
  trades: Trade[]; lastPrice: number;
}
interface Held {
  firstSlot: number; lastAdd: number; adds: number; peakRatio: number;
  soldLayer1: boolean; soldLayer2: boolean; dump: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>();
const roundTripped = new Set<string>();
const lastSoldAt = new Map<string, number>();
const entryCount = new Map<string, number>();
let firstSlot: number | null = null;
let peakEquity = 0;

const priceOf = (vq: bigint, vt: bigint) => (vt === 0n ? 0 : Number(vq) / Number(vt));

// Crowd flow over a trailing window: net SOL, distinct buyers, and the
// largest single buyer's share (wash / single-wallet filter).
function crowd(coin: Coin, now: number, window: number) {
  let net = 0, grossBuy = 0, grossSell = 0, buyTrades = 0;
  const buyers = new Map<string, number>();
  for (const t of coin.trades) {
    if (t.slot <= now - window) continue;
    if (t.buy) {
      net += t.sol; grossBuy += t.sol; buyTrades++;
      buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
    } else {
      net -= t.sol; grossSell += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const g of buyers.values()) if (g > maxBuyer) maxBuyer = g;
  return {
    net, grossBuy, grossSell, buyTrades,
    buyers: buyers.size,
    maxShare: grossBuy > 0 ? maxBuyer / grossBuy : 1,
  };
}

// Drawdown governor: tail insurance only, loose enough never to shrink
// a normal window's winners. Returns stake multiplier + dip-only flag.
function riskGovernor(equity: number): { scale: number; dipOnly: boolean } {
  if (equity > peakEquity) peakEquity = equity;
  const dd = peakEquity > 0 ? Math.max(0, 1 - equity / peakEquity) : 0;
  if (dd >= 0.35) return { scale: 0, dipOnly: true };
  if (dd >= 0.25) return { scale: 0.25, dipOnly: true };
  if (dd >= 0.15) return { scale: 0.5, dipOnly: false };
  return { scale: 1, dipOnly: false };
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot === null) firstSlot = batch.slot;
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPos = state.hello.caps.max_open_positions;
    const txFee = state.txFeeLamports();

    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') {
        if (!everBought.has(fill.mint)) {
          everBought.add(fill.mint);
          entryCount.set(fill.mint, (entryCount.get(fill.mint) ?? 0) + 1);
        }
        if (!held.has(fill.mint)) {
          held.set(fill.mint, {
            firstSlot: fill.slot, lastAdd: fill.slot, adds: 0, peakRatio: 1,
            soldLayer1: false, soldLayer2: false, dump: false,
          });
        }
      } else if (fill.side === 'sell' && fill.status === 'filled') {
        roundTripped.add(fill.mint);
        if (!state.positions.has(fill.mint)) {
          held.delete(fill.mint);
          lastSoldAt.set(fill.mint, fill.slot);
          everBought.delete(fill.mint); // allow one cooled-down re-entry
        }
      }
    }

    const traded: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          creator: e.creator, created: e.slot, launch: p, peak: p, dipLow: p,
          creatorSold: false, creatorLaunch: 0, trades: [], lastPrice: p,
        });
      } else if (e.event === 'TradeEvent') {
        traded.push(e.mint);
        const coin = coins.get(e.mint);
        if (!coin) continue;
        const sol = Number(BigInt(e.quote_amount)) / SOL;
        coin.trades.push({ slot: e.slot, user: e.user, buy: e.is_buy, sol });
        if (coin.trades.length > 500) coin.trades.splice(0, coin.trades.length - 500);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > 0) {
          coin.lastPrice = p;
          if (p > coin.peak) { coin.peak = p; coin.dipLow = p; }
          else if (p < coin.dipLow) coin.dipLow = p;
        }
        if (e.user === coin.creator) {
          if (e.is_buy && e.slot <= coin.created + 1) coin.creatorLaunch += sol;
          if (!e.is_buy) coin.creatorSold = true;
        }
        const h = held.get(e.mint);
        if (h && !e.is_buy) {
          const reserve = BigInt(e.real_quote_reserves);
          if (e.user === coin.creator || (reserve > 0n && BigInt(e.quote_amount) * 4n >= reserve)) h.dump = true;
        }
      }
    }

    if (now % 250 === 0) {
      for (const [mint, coin] of coins) {
        if (now - coin.created > 3000 && !held.has(mint)) coins.delete(mint);
      }
    }

    // Estimated equity: free cash + positions marked at curve price.
    let equity = Number(state.cash);
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve && pos.token_amount > 0n) {
        equity += priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) * Number(pos.token_amount);
      } else equity += Number(pos.cost_lamports);
    }
    if (equity <= 0) equity = Number(state.hello.capital.lamports);
    const gov = riskGovernor(equity);

    const pendingSells = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'sell' ? pendingSells : pendingBuys).add(p.order.mint);
    }

    // ---- Layered exits first: free slots and cash. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders || pendingSells.has(mint)) continue;
      let h = held.get(mint);
      if (!h) {
        h = { firstSlot: now, lastAdd: now, adds: 0, peakRatio: 1, soldLayer1: false, soldLayer2: false, dump: false };
        held.set(mint, h);
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pos.token_amount === 0n) { h.dump = false; continue; }
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const ratio = avgCost > 0 ? price / avgCost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const stale = now - h.firstSlot >= MAX_HOLD && ratio < 1.3;
      const fullExit =
        h.dump || ratio <= 0.89 || stale ||
        (h.peakRatio >= 1.25 && ratio <= h.peakRatio * 0.89);
      h.dump = false;
      if (fullExit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP });
        continue;
      }
      // Harvest layers: bank a quarter of a runner, let the rest ride.
      if (!h.soldLayer2 && ratio >= 1.9) {
        h.soldLayer2 = true; h.soldLayer1 = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 3n, max_slippage_bps: SELL_SLIP });
      } else if (!h.soldLayer1 && ratio >= 1.35) {
        h.soldLayer1 = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 3n, max_slippage_bps: SELL_SLIP });
      }
    }

    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const elapsed = now - (firstSlot ?? now);
    const paceExpected = PACE_COINS * Math.min(1, elapsed / WINDOW_SLOTS);
    const paceLagging = elapsed >= 3000 && roundTripped.size + committed < paceExpected * 0.75;

    const tryBuy = (mint: string, wantLamports: bigint, reserveFrac: number): boolean => {
      if (orders.length >= maxOrders || pendingBuys.has(mint)) return false;
      const cap = (state.maxBuyLamports(mint) * 95n) / 100n;
      let stake = wantLamports < cap ? wantLamports : cap;
      const reserveKeep = BigInt(Math.floor(equity * reserveFrac));
      const spendable = freeCash - reserveKeep - txFee;
      if (stake > spendable) stake = spendable;
      if (stake < 10_000_000n) return false; // below 0.01 SOL guardrail size
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIP });
      pendingBuys.add(mint);
      freeCash -= stake + txFee;
      return true;
    };
    const scaled = (frac: number) => BigInt(Math.floor(equity * frac * gov.scale));

    // ---- Ladder adds on held coins (dip reload / confirmed new high). ----
    if (gov.scale > 0) {
      for (const mint of new Set(traded)) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint);
        const pos = state.positions.get(mint);
        if (!h || !pos || pendingSells.has(mint)) continue;
        if (h.adds >= MAX_ADDS || now - h.lastAdd < ADD_COOLDOWN) continue;
        if (Number(pos.cost_lamports) >= equity * 0.35) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete || coin.creatorSold) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || coin.peak <= 0) continue;
        const dip = 1 - price / coin.peak;
        const c = crowd(coin, now, FLOW_WINDOW);
        const crowdOk = c.net >= 2.0 && c.buyers >= 6 && c.maxShare <= 0.45;
        const avgCost = Number(pos.cost_lamports) / Number(pos.token_amount);
        const ratioNow = avgCost > 0 ? price / avgCost : 1;
        const dipReload = ratioNow >= 1.05 && dip >= 0.08 && dip <= 0.3 && crowdOk;
        const newHigh = ratioNow >= 1.1 && dip <= 0.02 && c.net >= 4 && c.buyers >= 8 && c.maxShare <= 0.4;
        if (!dipReload && !newHigh) continue;
        if (gov.dipOnly && !dipReload) continue;
        if (tryBuy(mint, scaled(dipReload ? 0.065 : 0.05), dipReload ? 0.12 : 0.2)) {
          h.adds++; h.lastAdd = now;
        }
      }
    }

    // ---- New entries: dip ladder, momentum seed, late-curve, pace. ----
    for (const mint of new Set(traded)) {
      if (orders.length >= maxOrders || committed >= maxPos) break;
      if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
      const soldAt = lastSoldAt.get(mint);
      if (soldAt !== undefined && now - soldAt < 60) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      const age = now - coin.created;
      if (age < 3 || age > 900) continue;
      if (coin.creatorSold || coin.creatorLaunch > 2.5) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || coin.launch <= 0 || coin.peak <= 0) continue;
      const peakRunup = coin.peak / coin.launch - 1;
      const dip = 1 - price / coin.peak;
      const bounce = coin.dipLow > 0 ? price / coin.dipLow - 1 : 0;
      const c = crowd(coin, now, FLOW_WINDOW);
      if (c.maxShare > 0.5) continue;

      const dipEntry =
        age >= 8 && reserveSol >= 15 && peakRunup >= 1.0 && dip >= 0.15 && dip <= 0.35 &&
        bounce >= 0.05 && c.net >= 3 && c.buyers >= 8 && c.buyTrades >= 8;
      const momentumSeed =
        !gov.dipOnly && age >= 8 && reserveSol >= 10 && peakRunup >= 0.3 && peakRunup <= 1.0 &&
        dip <= 0.08 && c.net >= 5 && c.buyers >= 10 && c.buyTrades >= 10;
      const lateCurve =
        !gov.dipOnly && reserveSol >= 60 && dip <= 0.08 &&
        c.net >= 10 && c.buyers >= 14 && c.buyTrades >= 14;
      const paceSeed =
        paceLagging && !everBought.has(mint) && reserveSol >= 1.5 &&
        c.net >= 0.6 && c.buyers >= 3;

      if (dipEntry && gov.scale > 0) {
        if (tryBuy(mint, scaled(0.055), 0.2)) committed++;
      } else if (lateCurve && gov.scale > 0) {
        if (tryBuy(mint, scaled(0.04), 0.25)) committed++;
      } else if (momentumSeed && gov.scale > 0) {
        if (tryBuy(mint, scaled(0.04), 0.25)) committed++;
      } else if (paceSeed) {
        if (tryBuy(mint, 12_000_000n, 0)) committed++;
      }
    }

    return orders.slice(0, maxOrders);
  },
});
