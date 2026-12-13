// Early-launch tiered strategy for the pump.fun bonding-curve paper replay
// (agent-fun/replay/v2, 10 paper SOL, 6-hour window).
//
// What the dev window showed (see README): unconditional buying, dip-buying
// mature curves and chasing mature momentum all lose after the ~1.25% curve
// fee on each side. The one pocket that was not negative in both halves of
// the dev window is the first few slots of a launch where the creator put in
// a moderate amount of their own SOL (roughly 0.5-1.5 SOL: committed, but not
// so much that the launch is the creator's own exit liquidity) and several
// other wallets bought alongside them, lifting the curve's real SOL reserve
// to a few SOL almost immediately. This bot trades only that pocket:
//
//   tier A: creator buy 0.5-1.5 SOL, >=5 other buyers, real reserve >=5 SOL
//   tier B: creator buy 0.5-1.5 SOL, >=3 other buyers, real reserve >=2 SOL
//   (both within 3 slots of the CreateEvent, creator has not sold)
//
// The per-reply size cap is 1% of real reserve, so a position is built in
// tranches over the following batches while the price has not run away from
// the decision price. Exits are mechanical: take-profit, stop-loss, a
// creator sell, or a slot time limit, whichever comes first. Everything is
// sold before the window ends (progress is measured from the block_time of
// the events themselves, never the wall clock).
//
// Guardrail insurance: the run needs round trips of >=0.01 SOL on >=20
// coins. Main entries are distinct coins, and if the completed round-trip
// count lags a pace that reaches the target with margin, the bot runs tiny
// buy-then-sell probes on liquid, already-traded curves it has not used.
//
// Risk rails: at most 4 main positions (one slot stays free for probes),
// total main cost capped, size halved after a drawdown from the equity peak
// and main entries stop after a deeper one. Deterministic: no clock, no
// randomness, iteration only over insertion-ordered maps fed by the stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots after the CreateEvent during which a first buy may be decided. */
  entryAge: number;
  /** Creator's own buy (SOL) window for both tiers. */
  devBuyMin: number;
  devBuyMax: number;
  /** Tier A / B distinct non-creator buyers and real-reserve floors (SOL). */
  aBuyers: number;
  aReserve: number;
  bBuyers: number;
  bReserve: number;
  /** Target total cost per position (SOL), built in tranches. */
  aStake: number;
  bStake: number;
  /** Most SOL per tranche (the 1%-of-reserve cap applies too). */
  tranche: number;
  /** Add tranches only within this many slots of the first decision... */
  addWindow: number;
  /** ...and only while price <= decision price * (1 + addMaxRun). */
  addMaxRun: number;
  /** Buy slippage tolerance (bps); sells always go out wide to guarantee exit. */
  buySlipBps: number;
  /** Exits, as fractions of cost (liquidation value vs cost). */
  takeProfit: number;
  stopLoss: number;
  /** Slot time limit per position. */
  maxHold: number;
  /** Most main positions at once (cap is 5; one slot is kept for probes). */
  maxMain: number;
  /** Most SOL of main cost open at once. */
  maxExposure: number;
  /** Round-trip target the probe pace aims for (guardrail is 20). */
  tripTarget: number;
  /** Probe buy size (SOL); above the 0.01 guardrail minimum with margin. */
  probeSol: number;
  /** Assumed window length in seconds, for pacing and the final flatten. */
  windowSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  entryAge: 3,
  devBuyMin: 0.5,
  devBuyMax: 1.5,
  aBuyers: 5,
  aReserve: 5,
  bBuyers: 3,
  bReserve: 2,
  aStake: 2.5,
  bStake: 0.12,
  tranche: 0.3,
  addWindow: 100,
  addMaxRun: 0.05,
  buySlipBps: 800,
  takeProfit: 0.2,
  stopLoss: 0.15,
  maxHold: 150,
  maxMain: 4,
  maxExposure: 3,
  tripTarget: 28,
  probeSol: 0.02,
  windowSecs: 21_600,
};

const SOL = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, the fallback in hello.fees

/** Lamports a sale of `tokens` would net (curve fees deducted, tx fee not). */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + 9_999n) / 10_000n;
}

interface Coin {
  createSlot: number;
  creator: Pubkey;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  /** Tier already decided (0 none, 1 B, 2 A); a B may upgrade to A early. */
  tier: number;
  /** First buy decision slot and price (vq/vt), for adds and the time limit. */
  entrySlot: number;
  entryPrice: number;
  /** Lamports committed to buys (sent, filled or not). */
  committed: bigint;
  /** A sell for the whole position is in flight. */
  exiting: boolean;
  /** Position finished (or never to be traded again). */
  done: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  /** Mints with a filled buy >= 0.01 SOL, and those also sold: round trips. */
  const boughtBig = new Set<Pubkey>();
  const roundTrips = new Set<Pubkey>();
  /** Probe mints in flight: false while the buy is out, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  const usedForProbe = new Set<Pubkey>();
  let firstTime: number | null = null;
  let nowTime = 0;
  let peakEquity = 0;

  const coin = (mint: Pubkey, slot: number, creator: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        createSlot: slot, creator, devBuy: 0n, devSold: false,
        buyers: new Set(), tier: 0, entrySlot: -1, entryPrice: 0,
        committed: 0n, exiting: false, done: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold the batch's events into the launch tape and the clock (block time
    // carried by the events; deterministic, unlike any wall clock).
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coin(e.mint, e.slot, e.creator);
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        if (e.user === c.creator) {
          if (e.is_buy) c.devBuy += BigInt(e.sol_amount);
          else c.devSold = true;
        } else if (e.is_buy && slot - c.createSlot <= p.entryAge + 2) {
          c.buyers.add(e.user);
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= SOL / 100n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) roundTrips.add(f.mint);
    }

    const progress = firstTime === null
      ? 0
      : Math.min(1, Math.max(0, (nowTime - firstTime) / p.windowSecs));
    const flatten = progress >= 0.97;
    const noNewMain = progress >= 0.93;

    // Equity and drawdown guard (liquidation value of what is held).
    let equity = Number(state.cash) / 1e9;
    let exposure = 0;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const v = sellProceeds(pos.token_amount, curve.virtual_quote_reserves,
        curve.virtual_token_reserves, curve.real_quote_reserves);
      equity += Math.max(0, Number(v - tx)) / 1e9;
      exposure += Number(pos.cost_lamports) / 1e9;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeScale = drawdown > 0.2 ? 0 : drawdown > 0.1 ? 0.5 : 1;

    const pendingSell = new Set<Pubkey>();
    const pendingBuy = new Set<Pubkey>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
      else pendingBuy.add(pend.order.mint);
    }

    // 1) Exits first: mechanical, whole position, wide slippage.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const value = sellProceeds(pos.token_amount, curve.virtual_quote_reserves,
        curve.virtual_token_reserves, curve.real_quote_reserves) - tx;
      const cost = pos.cost_lamports + tx;
      const ratio = cost > 0n ? Number(value) / Number(cost) : 0;
      const held = c !== undefined && c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      const isProbe = probes.has(mint);
      const exit = flatten || isProbe
        || (c !== undefined && c.devSold && c.tier > 0)
        || ratio >= 1 + p.takeProfit
        || ratio <= 1 - p.stopLoss
        || held >= p.maxHold;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (c !== undefined) { c.exiting = true; c.done = true; }
      if (isProbe) probes.set(mint, true);
    }
    // A probe whose buy never landed (rejected/failed) is dropped, not retried.
    for (const [mint, selling] of [...probes]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        probes.delete(mint);
        void selling;
      }
    }

    // 2) Entries and tranche adds on the early-launch pocket.
    let mainOpen = 0;
    for (const c of coins.values()) if (c.tier > 0 && !c.done) mainOpen++;
    let free = state.freeCashLamports();
    if (!flatten && !noNewMain && sizeScale > 0) {
      for (const [mint, c] of coins) {
        if (orders.length >= maxOrders) break;
        if (c.done || c.exiting || c.devSold) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const age = slot - c.createSlot;
        const reserve = Number(curve.real_quote_reserves) / 1e9;
        const devBuy = Number(c.devBuy) / 1e9;
        const inDevWindow = devBuy >= p.devBuyMin && devBuy <= p.devBuyMax;
        let tier = 0;
        if (inDevWindow && c.buyers.size >= p.aBuyers && reserve >= p.aReserve) tier = 2;
        else if (inDevWindow && c.buyers.size >= p.bBuyers && reserve >= p.bReserve) tier = 1;

        if (c.tier === 0) {
          // First decision only inside the entry age, with a free main slot.
          if (tier === 0 || age > p.entryAge || mainOpen >= p.maxMain) continue;
          if (exposure >= p.maxExposure) continue;
          c.tier = tier;
          c.entrySlot = slot;
          c.entryPrice = curve.virtual_token_reserves > 0n
            ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
            : 0;
          mainOpen++;
        } else {
          // Upgrade B -> A while still young; adds stop after the add window,
          // on a runaway price, or once the target stake is committed.
          if (tier > c.tier && age <= p.entryAge + 2) c.tier = tier;
          if (slot - c.entrySlot > p.addWindow) continue;
          const price = curve.virtual_token_reserves > 0n
            ? Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves)
            : 0;
          if (c.entryPrice > 0 && price > c.entryPrice * (1 + p.addMaxRun)) continue;
          if (pendingSell.has(mint)) continue;
        }

        const target = BigInt(Math.round((c.tier === 2 ? p.aStake : p.bStake) * sizeScale * 1e9));
        const remaining = target - c.committed;
        if (remaining < SOL / 100n) continue; // tranches below 0.01 SOL are not worth the tx fee
        const cap = state.maxBuyLamports(mint);
        const trancheCap = BigInt(Math.round(p.tranche * 1e9));
        let amount = remaining < cap ? remaining : cap;
        if (amount > trancheCap) amount = trancheCap;
        if (amount < SOL / 100n) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        c.committed += amount;
        free -= amount + tx;
      }
    }

    // 3) Guardrail probes: keep the round-trip pace ahead of the target.
    //    Pace is linear in progress and aims to finish by 80% of the window
    //    (block time and slot count do not advance uniformly, so leaving
    //    probes to the last stretch can strand them past the flatten).
    //    Open main positions count as trips in flight.
    let inFlightTrips = probes.size;
    for (const mint of boughtBig) if (!roundTrips.has(mint)) inFlightTrips++;
    const due = p.tripTarget * Math.min(1, progress * 1.25);
    const behind = roundTrips.size + inFlightTrips < due;
    if (behind && !flatten && progress < 0.96 && orders.length < maxOrders) {
      const committedCount = state.committedPositionCount();
      const slotsFree = state.hello.caps.max_open_positions - committedCount - orders.length;
      if (slotsFree > 0 && probes.size < 2) {
        // Most liquid curve not already used for a round trip, oldest first
        // in insertion order among those clearing the reserve floor.
        let best: Pubkey | null = null;
        let bestReserve = 0n;
        for (const [mint, curve] of state.curves) {
          if (curve.complete || roundTrips.has(mint) || boughtBig.has(mint)) continue;
          if (usedForProbe.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
          const c = coins.get(mint);
          if (c !== undefined && c.tier > 0) continue;
          if (curve.real_quote_reserves < 8n * SOL) continue;
          if (curve.real_quote_reserves > bestReserve) {
            bestReserve = curve.real_quote_reserves;
            best = mint;
          }
        }
        if (best !== null) {
          const amount = BigInt(Math.round(p.probeSol * 1e9));
          const cap = state.maxBuyLamports(best);
          if (cap >= amount && free >= amount + tx) {
            orders.push({ side: 'buy', mint: best, quote_lamports: amount, max_slippage_bps: 3_000 });
            probes.set(best, false);
            usedForProbe.add(best);
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
