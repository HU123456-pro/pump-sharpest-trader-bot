// Pump.fun Paper Sprint (6h): sharpest-trader bot.
//
// Strategy in one line: do not snipe launches and do not chase vertical
// candles; buy only deep-reserve coins in a modest, sustained rise with
// strong net inflow (core tier), pyramid into winners, fill the 20-coin
// guardrail with minimum-size quota trades only when behind pace, and leave
// on take-profit, a trailing stop, a hard stop, or a time stop.
//
// Why this shape, given the harness economics:
//   * Capital is 10 paper SOL, at most 5 open positions, no shorts/leverage.
//   * One batch's buys on a mint are capped at 1% of its real SOL reserve, so
//     a meaningful stake (>= 0.02 SOL) needs a coin that already holds at
//     least ~2 SOL of real reserve; a fresh curve cannot be sized at all.
//   * Round-trip curve fees are about 125 bps per side plus a fixed tx fee,
//     and fills land 2 slots after the decision, so the bot needs a move
//     well above ~3% just to break even. Random early buying donates fees.
//   * The guardrail wants round trips of >= 0.01 SOL on >= 20 distinct
//     mints with max drawdown <= 50%, so positions must rotate: one round
//     trip per mint, a 30-minute maximum hold, and entry thresholds that
//     relax if the distinct-mint count falls behind a 6-hour pace.
//   * Most pump.fun coins die. The edge, if any, is short-horizon momentum
//     continuation while net inflow persists, cut quickly when it stops.
//
// Deterministic: no clock, no environment, no Math.random. All state derives
// from the batch stream, so the two grading executions agree byte for byte.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry filters: two tiers --------------------------------------------
// Local grading of the first version (loose momentum, up to +140%, reserve
// from 2.5 SOL) lost 1.78 SOL on the dev window over 201 coins: it bought
// vertical candles and overtraded. Offline analysis of the kit's dev data
// showed the opposite shape works better: a deep reserve, a modest rise
// sustained over a longer window, and far fewer trades. But strict filters
// alone trade only ~10 coins in 6 hours, under the 20-coin guardrail. So:
//   * core tier: strict filters, stake sized to the 1%-of-reserve cap;
//   * quota tier: only when behind the 20-coin pace, loose filters at a
//     fixed 0.012 SOL stake (just over the 0.01 round-trip minimum), so a
//     quota loss costs a few thousandths of a SOL, never the session.
const FLOW_WINDOW_SLOTS = 375;
const MOMENTUM_WINDOW_SLOTS = 1500;
const CORE_MIN_RESERVE_SOL = 12;
const CORE_MAX_RESERVE_SOL = 35; // near graduation (~85) upside is capped
const CORE_MIN_TRADES = 10;
const CORE_MIN_BUYERS = 5;
const CORE_MIN_RATIO = 4.0;
const CORE_MIN_NET_INFLOW_SOL = 1.0;
const CORE_MIN_MOMENTUM = 0.06; // a sustained, modest rise...
const CORE_MAX_MOMENTUM = 0.2; // ...not a vertical candle
const MAX_PULLBACK_FROM_RECENT = 0.12; // not already reversing hard
const CORE_MIN_STAKE_SOL = 0.05;
const CORE_MAX_STAKE_SOL = 0.35;
const QUOTA_MIN_RESERVE_SOL = 1.5;
const QUOTA_MAX_RESERVE_SOL = 35;
const QUOTA_STAKE_SOL = 0.012;
const BUY_SLIPPAGE_BPS = 700;

// Pyramiding: a core position that is already winning and still attracting
// inflow may add up to two cap-sized clips, total cost capped at 0.5 SOL.
// The per-batch cap is 1% of reserve, so this is the only way to size a
// proven coin beyond a tenth or two of a SOL.
const ADD_MIN_PNL = 0.08;
const ADD_MAX_TOTAL_COST_SOL = 0.5;
const ADD_MAX_CLIP_SOL = 0.18;
const ADD_COOLDOWN_SLOTS = 600;

// ---- exit rules ----------------------------------------------------------
const TAKE_PROFIT = 0.25;
const QUOTA_TAKE_PROFIT = 0.18;
const TRAIL_ARM = 0.15; // trailing stop arms once peak PnL reaches +15%
const TRAIL_GIVEBACK = 0.12; // sell if PnL falls 12 points below its peak
const STOP_LOSS = -0.12;
const SOFT_TIME_STOP_SLOTS = 2250; // leave unless clearly working
const HARD_TIME_STOP_SLOTS = 4500; // leave regardless, rotate
const QUOTA_HARD_TIME_STOP_SLOTS = 2500;
const SOFT_TIME_MIN_PNL = 0.1;
const RESERVE_COLLAPSE_RATIO = 0.4; // real reserve < 40% of entry reserve
const SELL_SLIPPAGE_BPS = 2500; // exits must fill; a rejected sell is worse

// ---- guardrail pacing ----------------------------------------------------
// 20 distinct mints inside 6 hours, targeted by hour five to leave room to
// close the last round trips: one new mint per 900 seconds of event time
// (timestamps ride on the events themselves; slot counts are not a clock).
const SECONDS_PER_MINT_ON_PACE = 900;
const TARGET_DISTINCT_MINTS = 22; // small buffer over the 20-coin bar

interface TradeTick {
  slot: number;
  sol: number; // SOL amount of the trade (quote side)
  isBuy: boolean;
  user: string;
  price: number; // virtual quote / virtual token, scaled
}

interface MintTrack {
  creator: string | null;
  creatorSold: boolean;
  firstSeenSlot: number;
  ticks: TradeTick[];
  lastPrice: number;
}

interface OpenTrade {
  entrySlot: number;
  entryReserveSol: number;
  peakPnl: number;
  sellSent: boolean;
  tier: 'core' | 'quota';
  adds: number;
  lastAddSlot: number;
}

const tracks = new Map<string, MintTrack>();
const openTrades = new Map<string, OpenTrade>();
const tradedMints = new Set<string>(); // one round trip per mint, ever
const pendingTier = new Map<string, 'core' | 'quota'>(); // tier of a buy in flight
let firstSlot = -1;
let firstTimestamp = 0; // event-time seconds of the first batch seen

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e6 before dividing so small prices keep float precision.
  return Number((virtualQuote * 1_000_000n) / virtualToken) / 1_000_000;
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = { creator: null, creatorSold: false, firstSeenSlot: slot, ticks: [], lastPrice: 0 };
    tracks.set(mint, t);
  }
  return t;
}

function ingestBatch(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint, e.slot);
      t.creator = e.creator;
      t.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    } else if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint, e.slot);
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      t.lastPrice = price;
      if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSold = true;
      t.ticks.push({
        slot: e.slot,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        isBuy: e.is_buy,
        user: e.user,
        price,
      });
      // Keep a little more than the momentum window; older ticks are dead weight.
      const cutoff = e.slot - MOMENTUM_WINDOW_SLOTS - 250;
      let drop = 0;
      while (drop < t.ticks.length && t.ticks[drop].slot < cutoff) drop++;
      if (drop > 0) t.ticks.splice(0, drop);
    }
  }
}

interface FlowStats {
  trades: number;
  buySol: number;
  sellSol: number;
  uniqueBuyers: number;
  momentum: number; // price change over the momentum window
  recentChange: number; // price change over the flow window
}

function flowStats(t: MintTrack, nowSlot: number): FlowStats {
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  const buyers = new Set<string>();
  let priceAtMomentumStart = 0;
  let priceAtFlowStart = 0;
  for (const tick of t.ticks) {
    if (tick.slot >= nowSlot - MOMENTUM_WINDOW_SLOTS && priceAtMomentumStart === 0) {
      priceAtMomentumStart = tick.price;
    }
    if (tick.slot >= nowSlot - FLOW_WINDOW_SLOTS) {
      if (priceAtFlowStart === 0) priceAtFlowStart = tick.price;
      trades++;
      if (tick.isBuy) {
        buySol += tick.sol;
        buyers.add(tick.user);
      } else {
        sellSol += tick.sol;
      }
    }
  }
  const momentum =
    priceAtMomentumStart > 0 && t.lastPrice > 0 ? t.lastPrice / priceAtMomentumStart - 1 : 0;
  const recentChange =
    priceAtFlowStart > 0 && t.lastPrice > 0 ? t.lastPrice / priceAtFlowStart - 1 : 0;
  return { trades, buySol, sellSol, uniqueBuyers: buyers.size, momentum, recentChange };
}

/** Estimated net SOL from selling the whole position into the curve now. */
function estimatedSellSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * t) / (vt + t); // constant-product curve payout
  return gross * (1 - 0.0125); // ~125 bps curve fees on the sell side
}

function pendingSides(state: BotState): Map<string, 'buy' | 'sell'> {
  const m = new Map<string, 'buy' | 'sell'>();
  for (const p of state.pending.values()) m.set(p.order.mint, p.order.side);
  return m;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    if (firstTimestamp === 0) {
      for (const e of batch.events) {
        const ts = Number(e.timestamp);
        if (ts > 0) {
          firstTimestamp = ts;
          break;
        }
      }
    }
    ingestBatch(batch);
    const orders: OrderInput[] = [];
    const pending = pendingSides(state);
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

    // Register fills we can see: a held mint with no open-trade record is a
    // buy that just landed; stamp its entry slot/reserve from current state.
    for (const mint of state.positions.keys()) {
      if (!openTrades.has(mint)) {
        const curve = state.curves.get(mint);
        openTrades.set(mint, {
          entrySlot: batch.slot,
          entryReserveSol: curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0,
          peakPnl: 0,
          sellSent: false,
          tier: pendingTier.get(mint) ?? 'core',
          adds: 0,
          lastAddSlot: batch.slot,
        });
        pendingTier.delete(mint);
      }
    }
    // Drop records for positions that are gone (sold, completed, flattened).
    for (const mint of [...openTrades.keys()]) {
      if (!state.positions.has(mint) && pending.get(mint) !== 'sell') openTrades.delete(mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry -------
    for (const [mint, holding] of state.positions) {
      const trade = openTrades.get(mint);
      if (trade === undefined || trade.sellSent || pending.get(mint) === 'sell') continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (costSol <= 0) continue;
      const valueSol = estimatedSellSol(state, mint, holding.token_amount);
      const pnl = valueSol / costSol - 1;
      if (pnl > trade.peakPnl) trade.peakPnl = pnl;
      const heldSlots = batch.slot - trade.entrySlot;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const track = tracks.get(mint);
      const flow = track ? flowStats(track, batch.slot) : null;

      // No flow-reversal exit: on the dev data it sold winners on noise and
      // the trailing stop already handles a genuine reversal.
      void flow;
      let exit = false;
      if (pnl >= (trade.tier === 'quota' ? QUOTA_TAKE_PROFIT : TAKE_PROFIT)) exit = true;
      else if (pnl <= STOP_LOSS) exit = true;
      else if (trade.peakPnl >= TRAIL_ARM && pnl <= trade.peakPnl - TRAIL_GIVEBACK) exit = true;
      else if (
        trade.entryReserveSol > 0 &&
        reserveSol < trade.entryReserveSol * RESERVE_COLLAPSE_RATIO
      )
        exit = true;
      else if (track?.creatorSold) exit = true;
      else if (
        heldSlots >= (trade.tier === 'quota' ? QUOTA_HARD_TIME_STOP_SLOTS : HARD_TIME_STOP_SLOTS)
      )
        exit = true;
      else if (heldSlots >= SOFT_TIME_STOP_SLOTS && pnl < SOFT_TIME_MIN_PNL) exit = true;

      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        trade.sellSent = true;
      }
    }

    // ---- entries ----------------------------------------------------------
    // Pace in event-time seconds. Without a timestamp yet, assume on pace.
    let nowTimestamp = 0;
    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > nowTimestamp) nowTimestamp = ts;
    }
    const elapsedSec =
      firstTimestamp > 0 && nowTimestamp > firstTimestamp ? nowTimestamp - firstTimestamp : 0;
    const expectedMints = Math.floor(elapsedSec / SECONDS_PER_MINT_ON_PACE);
    const behindPace = tradedMints.size < TARGET_DISTINCT_MINTS && tradedMints.size < expectedMints;
    const desperate =
      tradedMints.size < 20 && elapsedSec > 4.5 * 3600 && tradedMints.size < expectedMints - 2;

    // Equity guard: if marked equity is badly down, shrink stakes; the
    // drawdown guardrail (50%) must never be approached.
    let markedSol = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      markedSol += estimatedSellSol(state, mint, holding.token_amount);
    }
    const capitalSol = Number(BigInt(state.hello.capital.lamports)) / LAMPORTS;
    const equityRatio = capitalSol > 0 ? markedSol / capitalSol : 1;
    const stakeScale = equityRatio < 0.8 ? 0.4 : equityRatio < 0.9 ? 0.7 : 1;

    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a slot until they fill, so entries
    // only use slots that are free right now.
    let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

    // ---- pyramiding into winning core positions ---------------------------
    for (const [mint, holding] of state.positions) {
      const trade = openTrades.get(mint);
      if (trade === undefined || trade.tier !== 'core' || trade.sellSent) continue;
      if (pending.has(mint) || trade.adds >= 2) continue;
      if (batch.slot - trade.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const track = tracks.get(mint);
      if (curve === undefined || track === undefined || curve.complete || track.creatorSold)
        continue;
      const costSol = Number(holding.cost_lamports) / LAMPORTS;
      if (costSol >= ADD_MAX_TOTAL_COST_SOL) continue;
      const pnl = estimatedSellSol(state, mint, holding.token_amount) / costSol - 1;
      if (pnl < ADD_MIN_PNL) continue;
      const flow = flowStats(track, batch.slot);
      const ratio = flow.buySol / Math.max(flow.sellSol, 0.01);
      if (ratio < 1.5 || flow.buySol - flow.sellSol < 0.5) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const clipSol = Math.min(
        capSol * 0.98,
        ADD_MAX_CLIP_SOL * stakeScale,
        ADD_MAX_TOTAL_COST_SOL - costSol,
        freeCashSol * 0.3,
      );
      if (clipSol < 0.03 || freeCashSol < clipSol + txFeeSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(clipSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      trade.adds += 1;
      trade.lastAddSlot = batch.slot;
      freeCashSol -= clipSol + txFeeSol;
    }

    interface Candidate {
      mint: string;
      score: number;
      stakeSol: number;
      tier: 'core' | 'quota';
    }
    const candidates: Candidate[] = [];
    const seenThisBatch = new Set<string>();

    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (seenThisBatch.has(mint)) continue;
      seenThisBatch.add(mint);
      if (tradedMints.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      const track = tracks.get(mint);
      if (curve === undefined || track === undefined || curve.complete) continue;
      if (track.creatorSold) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const flow = flowStats(track, batch.slot);
      const netInflow = flow.buySol - flow.sellSol;
      const ratio = flow.buySol / Math.max(flow.sellSol, 0.01);
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;

      const isCore =
        reserveSol >= CORE_MIN_RESERVE_SOL &&
        reserveSol <= CORE_MAX_RESERVE_SOL &&
        flow.trades >= CORE_MIN_TRADES &&
        flow.uniqueBuyers >= CORE_MIN_BUYERS &&
        ratio >= CORE_MIN_RATIO &&
        netInflow >= CORE_MIN_NET_INFLOW_SOL &&
        flow.momentum >= CORE_MIN_MOMENTUM &&
        flow.momentum <= CORE_MAX_MOMENTUM &&
        flow.recentChange >= -MAX_PULLBACK_FROM_RECENT;

      if (isCore) {
        const stakeSol = Math.min(capSol * 0.98, CORE_MAX_STAKE_SOL * stakeScale, freeCashSol * 0.3);
        if (stakeSol < CORE_MIN_STAKE_SOL) continue;
        const score =
          100 +
          Math.log1p(Math.max(netInflow, 0)) * 2 +
          Math.min(flow.momentum, 1) * 1.5 +
          Math.log1p(reserveSol) * 0.5 +
          Math.min(flow.uniqueBuyers, 20) * 0.05;
        candidates.push({ mint, score, stakeSol, tier: 'core' });
        continue;
      }

      // Quota tier: only behind pace, minimum size, buyers still in control.
      if (!behindPace) continue;
      if (reserveSol < QUOTA_MIN_RESERVE_SOL || reserveSol > QUOTA_MAX_RESERVE_SOL) continue;
      if (capSol < QUOTA_STAKE_SOL * 1.02) continue;
      if (desperate) {
        if (flow.uniqueBuyers < 2 || ratio <= 1 || flow.momentum > 0.8) continue;
      } else {
        if (flow.trades < 6 || flow.uniqueBuyers < 3) continue;
        if (ratio < 1.3 || netInflow < 0.25) continue;
        if (flow.momentum < -0.05 || flow.momentum > 0.5) continue;
        if (flow.recentChange < -MAX_PULLBACK_FROM_RECENT) continue;
      }
      const score = Math.log1p(Math.max(netInflow, 0)) + Math.log1p(reserveSol) * 0.5;
      candidates.push({ mint, score, stakeSol: QUOTA_STAKE_SOL, tier: 'quota' });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (freeSlots <= 0) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (freeCashSol < c.stakeSol + txFeeSol) continue;
      orders.push({
        side: 'buy',
        mint: c.mint,
        quote_lamports: BigInt(Math.floor(c.stakeSol * LAMPORTS)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      tradedMints.add(c.mint);
      pendingTier.set(c.mint, c.tier);
      freeCashSol -= c.stakeSol + txFeeSol;
      freeSlots -= 1;
    }

    return orders;
  },
});
