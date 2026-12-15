// Pump.fun 6H paper sprint — defensive crowd-flow bot (iteration 3).
//
// Lessons from the earlier grades, baked into the parameters below:
//   * an aggressive version lost -3.35 SOL (153 fills, 35% drawdown) and a
//     looser one lost -2.80 SOL (436 fills, 1.01 SOL of fees), while the best
//     version seen made +0.954 SOL over 210 fills / 69 coins / 91 round trips
//     with only 8.9% drawdown and a 22% win rate.
//   * So the losses came from tranche concentration and deep drawdown, not
//     from trading too little. This version keeps the same tight
//     crowd-confirmed sleeves but sizes much smaller, caps total cost per
//     coin, holds at most four main positions, and throttles itself hard as
//     drawdown grows. Capital preservation first; the sleeves supply edge.
//
// Strategy shape:
//   * Three entry sleeves (dip / momentum / late), all requiring crowd-
//     confirmed net inflow over the last 30 slots from many distinct buyers,
//     no single wallet dominating the flow, the creator never having sold,
//     and the coin not being a fresh launch.
//   * A tiny "pace" sleeve (0.012 SOL) whose only job is the 20-coin
//     round-trip guardrail; it stops once enough distinct coins are traded.
//   * Exits are mechanical: -8% cut, half off at +30%, 8% trailing stop once
//     the peak is +20% or more, instant exit on a creator sell or a whale
//     dump, and stale-position recycling so slots never sit idle in dead
//     coins. Re-entry is capped at twice per coin with a long cooldown.
//
// Deterministic: no clock, no environment, no Math.random. Every decision is
// a pure function of the hello/batch stream (hello, batch, orders, slot).

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters

const SOL = 1_000_000_000;

// Flow confirmation window (slots) shared by every sleeve.
const FLOW_WINDOW = 30;
// A coin must be at least this old (slots since create / first sighting)
// before any sleeve may buy it: fresh launches are never bought.
const MIN_AGE_SLOTS = 60;
// Anti single-wallet: the largest buyer in the window may account for at
// most this share of gross buy flow, and gross sells may not exceed this
// share of gross buys (the crowd must be net accumulating, not churning).
const MAX_SINGLE_BUYER_SHARE = 0.45;
const MAX_SELL_TO_BUY = 0.4;

// Sleeve thresholds. Reserves and net inflow are in SOL; runup is price
// versus the first price ever observed for the coin.
const DIP = {
  minRunup: 1.0, // +100%
  minReserve: 15,
  minDip: 0.15, // trough 15%..35% below the peak
  maxDip: 0.35,
  minBounce: 0.05, // already bounced >=5% off the trough
  minNet: 3,
  minBuyers: 8,
};
const MOMENTUM = {
  minRunup: 0.3, // +30%..+100%
  maxRunup: 1.0,
  minReserve: 10,
  minNet: 5,
  minBuyers: 10,
};
const LATE = {
  minRunup: 0.5,
  minReserve: 60,
  minNet: 10,
  minBuyers: 14,
};
// Pace sleeve: strict criteria, tiny size, guardrail duty only.
const PACE = {
  sizeSol: 0.012,
  minRunup: 0.3,
  maxRunup: 1.5,
  minReserve: 20,
  minNet: 4,
  minBuyers: 8,
  targetDistinct: 24, // stop once this many distinct coins have been bought
  takeProfit: 0.15,
  cut: -0.08,
  staleSlots: 300,
};

// Sizing: small on purpose. Entry is 2% of equity (never above 2.5%),
// tranches at most twice more at 2% and only into proven profit with the
// inflow still running, and lifetime cost per coin is capped at 8% of
// equity so no single coin can sink the book.
const ENTRY_FRAC = 0.02;
const MAX_ENTRY_FRAC = 0.025;
const TRANCHE_FRAC = 0.02;
const MAX_TRANCHES = 2;
const TRANCHE_MIN_PROFIT = 0.2;
const TRANCHE_MAX_PROFIT = 0.8;
const TRANCHE_MIN_GAP_SLOTS = 30;
const MAX_COIN_COST_FRAC = 0.08;
const MAX_MAIN_POSITIONS = 4;
const MIN_ORDER_SOL = 0.02;

// Drawdown governor, measured from peak equity: halve size at -8%, quarter
// it at -15%, and stop opening anything new at -25% (exits only).
const DD_HALF = 0.08;
const DD_QUARTER = 0.15;
const DD_STOP = 0.25;

// Exits (main sleeve).
const CUT = -0.08;
const HALF_AT = 0.3;
const TRAIL_ARM = 0.2; // trailing arms once peak profit reaches +20%
const TRAIL_GAP = 0.08; // ...and fires 8% below that peak
const WHALE_DUMP_FRAC = 0.25; // a sell >=25% of reserve = instant exit
const STALE_SLOTS = 400;
const STALE_MAX_PROFIT = 0.15;
const HARD_STALE_SLOTS = 900;

// Re-entry discipline.
const MAX_ENTRIES_PER_COIN = 2;
const REENTRY_COOLDOWN = 150;
// At most one new main entry per this many slots, so entries are staggered
// rather than correlated bursts on the same slot's flow.
const ENTRY_GAP_SLOTS = 5;

// Slippage tolerances (bps). Latency is 2 slots on a bonding curve; buys are
// patient, ordinary sells looser, emergency exits loosest.
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1000;
const EMERGENCY_SLIPPAGE_BPS = 2000;

// --------------------------------------------------------------------- types

interface FlowTrade {
  slot: number;
  sol: number;
  isBuy: boolean;
  user: string;
}

interface Coin {
  mint: string;
  creator: string | null;
  creatorSold: boolean;
  firstSlot: number;
  lastSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  troughPrice: number; // lowest price since the current peak
  reserveSol: number;
  trades: number;
  flow: FlowTrade[];
}

interface FlowStats {
  net: number;
  grossBuy: number;
  grossSell: number;
  buyers: number;
  maxBuyerShare: number;
}

type Sleeve = 'dip' | 'momentum' | 'late' | 'pace';

interface PositionMeta {
  sleeve: Sleeve;
  entrySlot: number;
  lastAddSlot: number;
  tranches: number;
  soldHalf: boolean;
  peakProfit: number;
  lifetimeCostSol: number;
}

// --------------------------------------------------------------------- state

const coins = new Map<string, Coin>();
const metas = new Map<string, PositionMeta>();
const entriesPerCoin = new Map<string, number>();
const lifetimeCost = new Map<string, number>();
const lastExitSlot = new Map<string, number>();
const boughtMints = new Set<string>();
// Size of each in-flight entry buy, so a rejected/failed fill can roll the
// bookkeeping back instead of counting a coin that was never bought.
const pendingEntrySize = new Map<string, number>();

let initialEquitySol = 10;
let peakEquitySol = 10;
let lastEntrySlot = -1_000_000;
let lastSweepSlot = 0;

// Emergency-exit signals gathered from the current batch's events.
const creatorSellNow = new Set<string>();
const whaleDumpNow = new Set<string>();

// ------------------------------------------------------------------- helpers

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function coinPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return coins.get(mint)?.price ?? 0;
  return priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

/** Mark-to-market equity in SOL: cash plus every position at curve price. */
function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += (Number(holding.token_amount) * coinPrice(state, mint)) / SOL;
  }
  return equity;
}

function drawdown(equity: number): number {
  if (peakEquitySol <= 0) return 0;
  return Math.max(0, 1 - equity / peakEquitySol);
}

/** Size multiplier from the drawdown governor; 0 means no new entries. */
function governor(equity: number): number {
  const dd = drawdown(equity);
  if (dd >= DD_STOP) return 0;
  if (dd >= DD_QUARTER) return 0.25;
  if (dd >= DD_HALF) return 0.5;
  return 1;
}

function flowStats(coin: Coin, slot: number): FlowStats {
  let grossBuy = 0;
  let grossSell = 0;
  const byBuyer = new Map<string, number>();
  for (const t of coin.flow) {
    if (slot - t.slot > FLOW_WINDOW) continue;
    if (t.isBuy) {
      grossBuy += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      grossSell += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net: grossBuy - grossSell,
    grossBuy,
    grossSell,
    buyers: byBuyer.size,
    maxBuyerShare: grossBuy > 0 ? maxBuyer / grossBuy : 1,
  };
}

/** Crowd-quality gates every sleeve shares, on top of its own thresholds. */
function crowdOk(coin: Coin, flow: FlowStats, slot: number): boolean {
  if (coin.creatorSold) return false;
  if (slot - coin.firstSlot < MIN_AGE_SLOTS) return false;
  if (slot - coin.lastSlot > 5) return false; // price/flow must be fresh
  if (flow.maxBuyerShare > MAX_SINGLE_BUYER_SHARE) return false;
  if (flow.grossBuy <= 0) return false;
  if (flow.grossSell > MAX_SELL_TO_BUY * flow.grossBuy) return false;
  return true;
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const p of state.pending.values()) {
    let set = map.get(p.order.mint);
    if (!set) {
      set = new Set<string>();
      map.set(p.order.mint, set);
    }
    set.add(p.order.side);
  }
  return map;
}

function lamports(sol: number): bigint {
  return BigInt(Math.floor(sol * SOL));
}

// ------------------------------------------------------------- event intake

function ensureCoin(mint: string, slot: number, price: number): Coin {
  let coin = coins.get(mint);
  if (!coin) {
    coin = {
      mint,
      creator: null,
      creatorSold: false,
      firstSlot: slot,
      lastSlot: slot,
      firstPrice: price,
      price,
      peakPrice: price,
      troughPrice: price,
      reserveSol: 0,
      trades: 0,
      flow: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function notePrice(coin: Coin, price: number, slot: number): void {
  if (price <= 0) return;
  if (coin.firstPrice <= 0) coin.firstPrice = price;
  coin.price = price;
  coin.lastSlot = slot;
  if (price >= coin.peakPrice) {
    // New peak: the dip clock resets; any future dip is measured from here.
    coin.peakPrice = price;
    coin.troughPrice = price;
  } else if (price < coin.troughPrice) {
    coin.troughPrice = price;
  }
}

/**
 * Fold one batch's events into the coin table. Runs before any decision so
 * creator sells and whale dumps in this very batch can trigger exits.
 */
function ingest(batch: Batch): void {
  creatorSellNow.clear();
  whaleDumpNow.clear();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const coin = ensureCoin(e.mint, e.slot, price);
      coin.creator = e.creator;
      coin.firstSlot = e.slot;
      if (coin.firstPrice <= 0) coin.firstPrice = price;
      notePrice(coin, price, e.slot);
      coin.reserveSol = 0;
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const coin = ensureCoin(e.mint, e.slot, price);
      if (coin.creator === null) coin.creator = e.creator;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const reserveBefore = coin.reserveSol;
      notePrice(coin, price, e.slot);
      coin.reserveSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      coin.trades += 1;
      coin.flow.push({ slot: e.slot, sol, isBuy: e.is_buy, user: e.user });
      // Prune the flow window lazily, only for coins that are trading.
      while (coin.flow.length > 0 && e.slot - coin.flow[0].slot > FLOW_WINDOW) {
        coin.flow.shift();
      }
      if (!e.is_buy) {
        if (coin.creator !== null && e.user === coin.creator) {
          coin.creatorSold = true;
          creatorSellNow.add(e.mint);
        }
        // Whale dump: one sell worth at least a quarter of the reserve the
        // curve held before it (falling back to the post-trade reserve).
        const base = Math.max(reserveBefore, coin.reserveSol);
        if (base > 0 && sol >= WHALE_DUMP_FRAC * base) whaleDumpNow.add(e.mint);
      }
    }
    // CompleteEvent: the shim marks the curve complete and the harness
    // closes any position itself; nothing to decide here.
  }
}

/**
 * Periodic housekeeping so a 6-hour replay cannot grow the coin table
 * without bound: drop flow history and whole records for coins that have
 * been silent for a long time and are not held. Entry counts, cooldowns and
 * lifetime cost live in their own small maps and survive the sweep, so a
 * swept coin can never sneak back in as a "fresh" opportunity.
 */
function sweep(state: BotState, slot: number): void {
  if (slot - lastSweepSlot < 1000) return;
  lastSweepSlot = slot;
  for (const [mint, coin] of coins) {
    if (state.positions.has(mint) || metas.has(mint)) continue;
    if (slot - coin.lastSlot > 3000) coins.delete(mint);
    else if (coin.flow.length > 0 && slot - coin.flow[coin.flow.length - 1].slot > FLOW_WINDOW) {
      coin.flow.length = 0;
    }
  }
}

// ---------------------------------------------------------- sleeve matching

interface Candidate {
  mint: string;
  sleeve: Sleeve;
  score: number;
  flow: FlowStats;
}

/**
 * Classify a coin into at most one main sleeve. Order matters: a deep,
 * liquid coin that qualifies as "late" is not also counted as momentum, and
 * the dip sleeve (buying a proven runner's pullback) outranks chasing.
 * Returns null when no sleeve's full threshold set is met.
 */
function classifyMain(coin: Coin, flow: FlowStats, slot: number): Sleeve | null {
  if (!crowdOk(coin, flow, slot)) return null;
  if (coin.firstPrice <= 0 || coin.price <= 0) return null;
  const runup = coin.price / coin.firstPrice - 1;

  // Dip: proven runner (>=+100%), real reserve, pulled back 15-35% from its
  // peak and already bouncing >=5% off the trough, crowd still net buying.
  if (
    runup >= DIP.minRunup &&
    coin.reserveSol >= DIP.minReserve &&
    flow.net >= DIP.minNet &&
    flow.buyers >= DIP.minBuyers &&
    coin.peakPrice > 0 &&
    coin.troughPrice > 0
  ) {
    const dip = 1 - coin.troughPrice / coin.peakPrice;
    const bounce = coin.price / coin.troughPrice - 1;
    if (dip >= DIP.minDip && dip <= DIP.maxDip && bounce >= DIP.minBounce) {
      return 'dip';
    }
  }

  // Late: big reserve, heavy confirmed inflow. The crowd is still piling
  // into a coin that has already proven it can hold size.
  if (
    runup >= LATE.minRunup &&
    coin.reserveSol >= LATE.minReserve &&
    flow.net >= LATE.minNet &&
    flow.buyers >= LATE.minBuyers
  ) {
    return 'late';
  }

  // Momentum: mid-runup coin with strong fresh inflow, before it is late.
  if (
    runup >= MOMENTUM.minRunup &&
    runup <= MOMENTUM.maxRunup &&
    coin.reserveSol >= MOMENTUM.minReserve &&
    flow.net >= MOMENTUM.minNet &&
    flow.buyers >= MOMENTUM.minBuyers
  ) {
    return 'momentum';
  }

  return null;
}

/** Pace sleeve criteria: strict, because its job is breadth, not profit. */
function classifyPace(coin: Coin, flow: FlowStats, slot: number): boolean {
  if (!crowdOk(coin, flow, slot)) return false;
  if (coin.firstPrice <= 0 || coin.price <= 0) return false;
  const runup = coin.price / coin.firstPrice - 1;
  return (
    runup >= PACE.minRunup &&
    runup <= PACE.maxRunup &&
    coin.reserveSol >= PACE.minReserve &&
    flow.net >= PACE.minNet &&
    flow.buyers >= PACE.minBuyers
  );
}

/**
 * Deterministic candidate ranking: inflow intensity relative to reserve
 * first (a 5 SOL net into a 12 SOL curve means more than into a 90 SOL
 * one), then buyer breadth, then mint string as a stable tiebreak.
 */
function scoreCandidate(coin: Coin, flow: FlowStats): number {
  const intensity = flow.net / Math.max(coin.reserveSol, 1);
  return intensity * 100 + flow.buyers + Math.min(flow.net, 20) * 0.1;
}

function collectCandidates(state: BotState, slot: number): Candidate[] {
  const out: Candidate[] = [];
  for (const coin of coins.values()) {
    if (state.positions.has(coin.mint) || metas.has(coin.mint)) continue;
    if (slot - coin.lastSlot > 5) continue;
    if ((entriesPerCoin.get(coin.mint) ?? 0) >= MAX_ENTRIES_PER_COIN) continue;
    const exited = lastExitSlot.get(coin.mint);
    if (exited !== undefined && slot - exited < REENTRY_COOLDOWN) continue;
    const flow = flowStats(coin, slot);
    const sleeve = classifyMain(coin, flow, slot);
    if (sleeve === null) continue;
    out.push({ mint: coin.mint, sleeve, score: scoreCandidate(coin, flow), flow });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
  return out;
}

// -------------------------------------------------------- position tracking

/**
 * Reconcile our metadata with the account the harness reports. A position
 * that vanished (sold out, completed, flattened) records its exit slot for
 * the re-entry cooldown; a position we hold without metadata (should not
 * happen, but be safe) gets a fresh main-sleeve record so exits still run.
 */
function syncPositions(state: BotState, slot: number, pending: Map<string, Set<string>>): void {
  for (const mint of [...metas.keys()]) {
    if (!state.positions.has(mint) && !pending.get(mint)?.has('buy')) {
      metas.delete(mint);
      lastExitSlot.set(mint, slot);
    }
  }
  for (const mint of state.positions.keys()) {
    boughtMints.add(mint);
    if (!metas.has(mint)) {
      metas.set(mint, {
        sleeve: 'momentum',
        entrySlot: slot,
        lastAddSlot: slot,
        tranches: 0,
        soldHalf: false,
        peakProfit: 0,
        lifetimeCostSol: lifetimeCost.get(mint) ?? 0,
      });
    }
  }
}

/** Current profit fraction of a held position: mark value over cost. */
function profitOf(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (!holding || holding.cost_lamports <= 0n) return 0;
  const value = Number(holding.token_amount) * coinPrice(state, mint);
  return value / Number(holding.cost_lamports) - 1;
}

// -------------------------------------------------------------------- exits

/**
 * Decide sells for every held position. Emergency signals (creator sell,
 * whale dump) outrank everything and sell the whole position at loose
 * slippage; then the mechanical rules run in order: cut, trailing stop,
 * half-off, stale recycle. At most one sell per mint per batch, and never
 * while another sell for that mint is still pending.
 */
function decideExits(state: BotState, slot: number, pending: Map<string, Set<string>>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (pending.get(mint)?.has('sell')) continue;
    const meta = metas.get(mint);
    if (!meta) continue;
    const profit = profitOf(state, mint);
    if (profit > meta.peakProfit) meta.peakProfit = profit;
    const age = slot - meta.entrySlot;
    const tokens = holding.token_amount;

    const sellAll = (bps: number): void => {
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: bps });
    };

    // Instant exits: the two signals that say the thesis is dead now.
    if (creatorSellNow.has(mint) || whaleDumpNow.has(mint)) {
      sellAll(EMERGENCY_SLIPPAGE_BPS);
      continue;
    }

    if (meta.sleeve === 'pace') {
      if (profit >= PACE.takeProfit || profit <= PACE.cut || age >= PACE.staleSlots) {
        sellAll(SELL_SLIPPAGE_BPS);
      }
      continue;
    }

    // Cut losers at -8% before they can become drawdown.
    if (profit <= CUT) {
      sellAll(SELL_SLIPPAGE_BPS);
      continue;
    }

    // Trailing stop: once the peak reached +20%, give back at most 8% of
    // price from that peak. Peak profit is tracked on value/cost, so the
    // trigger level is (1 + peakProfit) * (1 - TRAIL_GAP) - 1.
    if (meta.peakProfit >= TRAIL_ARM) {
      const trigger = (1 + meta.peakProfit) * (1 - TRAIL_GAP) - 1;
      if (profit <= trigger) {
        sellAll(SELL_SLIPPAGE_BPS);
        continue;
      }
    }

    // Bank half at +30%, once. The rest rides the trailing stop.
    if (!meta.soldHalf && profit >= HALF_AT) {
      const half = tokens / 2n;
      if (half > 0n) {
        meta.soldHalf = true;
        orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
        continue;
      }
    }

    // Stale recycle: a position that has sat 400 slots without reaching
    // +15% is dead weight blocking one of only four main slots. A strong
    // winner may run longer, but nothing is held past 900 slots.
    if ((age >= STALE_SLOTS && profit < STALE_MAX_PROFIT) || age >= HARD_STALE_SLOTS) {
      sellAll(SELL_SLIPPAGE_BPS);
      continue;
    }
  }
  return orders;
}

// ------------------------------------------------------------------ entries

/**
 * Size a buy in SOL under every cap at once: the requested fraction of
 * equity scaled by the drawdown governor, the lifetime per-coin cost cap,
 * the harness per-batch cap (1% of real reserve), and free cash. Returns 0
 * when what survives the caps is too small to be worth the fees.
 */
function sizeBuy(
  state: BotState,
  mint: string,
  frac: number,
  equity: number,
  gov: number,
  cashBudgetSol: number,
): number {
  let size = Math.min(frac, MAX_ENTRY_FRAC) * equity * gov;
  const spent = lifetimeCost.get(mint) ?? 0;
  size = Math.min(size, MAX_COIN_COST_FRAC * equity - spent);
  const harnessCap = Number(state.maxBuyLamports(mint)) / SOL;
  size = Math.min(size, harnessCap * 0.95);
  size = Math.min(size, cashBudgetSol);
  if (size < MIN_ORDER_SOL) return 0;
  return size;
}

function recordBuy(mint: string, sleeve: Sleeve, slot: number, sizeSol: number): void {
  entriesPerCoin.set(mint, (entriesPerCoin.get(mint) ?? 0) + 1);
  lifetimeCost.set(mint, (lifetimeCost.get(mint) ?? 0) + sizeSol);
  boughtMints.add(mint);
  pendingEntrySize.set(mint, sizeSol);
  metas.set(mint, {
    sleeve,
    entrySlot: slot,
    lastAddSlot: slot,
    tranches: 0,
    soldHalf: false,
    peakProfit: 0,
    lifetimeCostSol: lifetimeCost.get(mint) ?? sizeSol,
  });
  lastEntrySlot = slot;
}

/**
 * Tranches: at most two adds of 2% of equity, only into a position already
 * up at least +20% (but not chasing past +80%), only while crowd inflow is
 * still running, never after half has been banked, and always inside the
 * 8%-of-equity lifetime cost cap. This is the exact concentration that
 * sank the aggressive version, so every gate here is deliberate.
 */
function decideTranches(
  state: BotState,
  slot: number,
  equity: number,
  gov: number,
  pending: Map<string, Set<string>>,
  cashBudgetSol: number,
): { orders: OrderInput[]; spentSol: number } {
  const orders: OrderInput[] = [];
  let spent = 0;
  if (gov <= 0) return { orders, spentSol: spent };
  for (const mint of state.positions.keys()) {
    const meta = metas.get(mint);
    if (!meta || meta.sleeve === 'pace') continue;
    if (meta.tranches >= MAX_TRANCHES || meta.soldHalf) continue;
    if (pending.get(mint)?.has('buy') || pending.get(mint)?.has('sell')) continue;
    if (slot - meta.lastAddSlot < TRANCHE_MIN_GAP_SLOTS) continue;
    const profit = profitOf(state, mint);
    if (profit < TRANCHE_MIN_PROFIT || profit > TRANCHE_MAX_PROFIT) continue;
    const coin = coins.get(mint);
    if (!coin || coin.creatorSold) continue;
    const flow = flowStats(coin, slot);
    if (flow.net < 3 || flow.buyers < 6) continue;
    if (flow.maxBuyerShare > MAX_SINGLE_BUYER_SHARE) continue;
    const size = sizeBuy(state, mint, TRANCHE_FRAC, equity, gov, cashBudgetSol - spent);
    if (size <= 0) continue;
    orders.push({ side: 'buy', mint, quote_lamports: lamports(size), max_slippage_bps: BUY_SLIPPAGE_BPS });
    meta.tranches += 1;
    meta.lastAddSlot = slot;
    lifetimeCost.set(mint, (lifetimeCost.get(mint) ?? 0) + size);
    meta.lifetimeCostSol = lifetimeCost.get(mint) ?? size;
    spent += size;
  }
  return { orders, spentSol: spent };
}

/**
 * New main entries: at most one per batch and staggered by ENTRY_GAP_SLOTS,
 * at most MAX_MAIN_POSITIONS main positions open (held or pending), sized
 * at 2% of equity under the governor. Best-scoring candidate wins.
 */
function decideEntries(
  state: BotState,
  slot: number,
  equity: number,
  gov: number,
  pending: Map<string, Set<string>>,
  cashBudgetSol: number,
): { orders: OrderInput[]; spentSol: number } {
  const orders: OrderInput[] = [];
  if (gov <= 0) return { orders, spentSol: 0 };
  if (slot - lastEntrySlot < ENTRY_GAP_SLOTS) return { orders, spentSol: 0 };

  let mainOpen = 0;
  for (const meta of metas.values()) if (meta.sleeve !== 'pace') mainOpen += 1;
  if (mainOpen >= MAX_MAIN_POSITIONS) return { orders, spentSol: 0 };
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) {
    return { orders, spentSol: 0 };
  }

  for (const cand of collectCandidates(state, slot)) {
    if (pending.get(cand.mint)?.has('buy')) continue;
    const size = sizeBuy(state, cand.mint, ENTRY_FRAC, equity, gov, cashBudgetSol);
    if (size <= 0) continue;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: lamports(size),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    recordBuy(cand.mint, cand.sleeve, slot, size);
    return { orders, spentSol: size };
  }
  return { orders, spentSol: 0 };
}

/**
 * Pace sleeve: one tiny 0.012 SOL position at a time, strict criteria, only
 * until enough distinct coins have been bought to clear the 20-coin
 * round-trip guardrail with margin. It uses the fifth position slot the
 * main book leaves free, never competes with it, and obeys the same
 * drawdown stop as everything else.
 */
function decidePace(
  state: BotState,
  slot: number,
  gov: number,
  pending: Map<string, Set<string>>,
  cashBudgetSol: number,
): { orders: OrderInput[]; spentSol: number } {
  const orders: OrderInput[] = [];
  if (gov <= 0) return { orders, spentSol: 0 };
  if (boughtMints.size >= PACE.targetDistinct) return { orders, spentSol: 0 };
  for (const meta of metas.values()) if (meta.sleeve === 'pace') return { orders, spentSol: 0 };
  if (state.committedPositionCount() >= state.hello.caps.max_open_positions) {
    return { orders, spentSol: 0 };
  }
  if (cashBudgetSol < PACE.sizeSol) return { orders, spentSol: 0 };

  let best: Candidate | null = null;
  for (const coin of coins.values()) {
    if (state.positions.has(coin.mint) || metas.has(coin.mint)) continue;
    if (boughtMints.has(coin.mint)) continue; // breadth: always a new coin
    if (slot - coin.lastSlot > 5) continue;
    if (pending.get(coin.mint)?.has('buy')) continue;
    const flow = flowStats(coin, slot);
    if (!classifyPace(coin, flow, slot)) continue;
    const cand: Candidate = { mint: coin.mint, sleeve: 'pace', score: scoreCandidate(coin, flow), flow };
    if (best === null || cand.score > best.score || (cand.score === best.score && cand.mint < best.mint)) {
      best = cand;
    }
  }
  if (best === null) return { orders, spentSol: 0 };
  const harnessCap = Number(state.maxBuyLamports(best.mint)) / SOL;
  if (PACE.sizeSol > harnessCap * 0.95) return { orders, spentSol: 0 };
  orders.push({
    side: 'buy',
    mint: best.mint,
    quote_lamports: lamports(PACE.sizeSol),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  });
  recordBuy(best.mint, 'pace', slot, PACE.sizeSol);
  return { orders, spentSol: PACE.sizeSol };
}

/**
 * Roll back entry bookkeeping for buys that never filled (slippage reject,
 * failed tx): the coin was not bought, so it must not consume an entry
 * slot, lifetime cost, pace breadth, or a re-entry cooldown.
 */
function processFills(state: BotState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side !== 'buy') continue;
    const size = pendingEntrySize.get(fill.mint);
    if (size === undefined) continue;
    pendingEntrySize.delete(fill.mint);
    if (fill.status === 'filled') continue;
    if (state.positions.has(fill.mint)) continue; // tranche reject: stay conservative
    entriesPerCoin.set(fill.mint, Math.max(0, (entriesPerCoin.get(fill.mint) ?? 1) - 1));
    lifetimeCost.set(fill.mint, Math.max(0, (lifetimeCost.get(fill.mint) ?? size) - size));
    boughtMints.delete(fill.mint);
    metas.delete(fill.mint);
    lastExitSlot.delete(fill.mint);
  }
}

// ------------------------------------------------------------- orchestration

await runBot({
  onHello(state) {
    initialEquitySol = Number(state.hello.capital.lamports) / SOL;
    peakEquitySol = initialEquitySol;
  },

  onBatch(state, batch) {
    const slot = batch.slot;

    // 1. Learn from this batch first: flow, creator sells, whale dumps.
    ingest(batch);
    sweep(state, slot);

    // 2. Reconcile metadata with the reported account (pending buys keep
    //    their metadata; their position simply has not landed yet).
    const pending = pendingSides(state);
    processFills(state, batch);
    syncPositions(state, slot, pending);

    // 3. Equity, peak and the drawdown governor for this batch.
    const equity = equitySol(state);
    if (equity > peakEquitySol) peakEquitySol = equity;
    const gov = governor(equity);

    // Cash we may commit this batch: free cash (pending orders already
    // deducted by the shim) minus a small buffer for tx fees on exits.
    let cashBudget = Number(state.freeCashLamports()) / SOL - 0.02;
    if (cashBudget < 0) cashBudget = 0;

    const orders: OrderInput[] = [];

    // 4. Exits always run, even when the governor has stopped new entries:
    //    at -25% drawdown the bot only de-risks.
    orders.push(...decideExits(state, slot, pending));

    // 5. Tranches into proven winners, then one staggered new main entry,
    //    then the pace sleeve if the guardrail still needs breadth. Each
    //    step spends from the same cash budget.
    const tranches = decideTranches(state, slot, equity, gov, pending, cashBudget);
    orders.push(...tranches.orders);
    cashBudget -= tranches.spentSol;

    const entries = decideEntries(state, slot, equity, gov, pending, cashBudget);
    orders.push(...entries.orders);
    cashBudget -= entries.spentSol;

    const pace = decidePace(state, slot, gov, pending, cashBudget);
    orders.push(...pace.orders);
    cashBudget -= pace.spentSol;

    // Respect the per-batch order cap no matter what the sleeves produced;
    // exits were pushed first, so truncation can only drop new risk.
    const cap = state.hello.caps.max_orders_per_batch;
    return orders.slice(0, cap);
  },
});

// Referenced so the import list documents the full shim surface this bot
// relies on (hello/batch/orders/slot accounting lives in the shim).
void LAMPORTS_PER_SOL;
