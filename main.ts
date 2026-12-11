// Sharpest Sprint bot — pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Idea in one line: do not snipe the create; wait until a young curve has
// already shown broad, one-sided buying from several distinct wallets with
// the creator still holding a modest stake, then ride it with mechanical
// exits. Most fresh pump.fun curves die within minutes, so the entry filter
// is deliberately confirmation-based rather than speed-based: by the time a
// coin has eight trades from four buyers and almost no sell flow, the
// outright rugs and single-wallet wash prints are mostly filtered out, and
// what remains still has room to run because the real reserve is small.
//
// Everything here is deterministic: no clock, no randomness, no environment,
// no network. The same event stream always produces the same orders, which
// the harness requires (it executes the entry twice and diffs the logs).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry gate -----------------------------------------------------------
// A candidate must be young (the explosive phase of a curve is early), have
// enough trades to judge flow, broad buyer participation, negligible sell
// pressure, no single wallet dominating the buy side, a real reserve in a
// tradable band, and a creator who bought a sane amount and has not sold.
const ENTRY = {
  maxAgeSlots: 100, // ~40 seconds of slots after creation; tuned on dev
  minTrades: 8,
  minBuyers: 4,
  maxSellShare: 0.03, // sells at most 3% of traded SOL so far; tuned on dev
  maxTopBuyerShare: 0.6, // largest buyer at most 60% of buy flow
  minRealReserveSol: 3,
  maxRealReserveSol: 90,
  maxCreatorBuySol: 1,
  ticketCapSol: 0.45, // hard cap; the 1%-of-reserve order cap binds first
  minTicketSol: 0.02, // comfortably above the 0.01 SOL round-trip guardrail
  maxBuysPerBatch: 3,
  buySlippageBps: 2500,
};

// ---- exit rules -----------------------------------------------------------
// Exits are evaluated against the position's mark multiple: current curve
// value of the tokens held divided by the SOL actually spent (fees in).
const EXIT = {
  takeProfitMultiple: 1.3, // bank +30%
  stopLossMultiple: 0.85, // cut at -15%
  trailArmMultiple: 1.25, // trailing stop arms once up +25%
  trailGiveBack: 0.82, // ...and exits if value falls to 82% of the peak
  stallSlots: 350, // a position that has not reached +2% in 350 slots is dead
  stallMinMultiple: 1.02,
  timeStopSlots: 900, // never hold longer than this, whatever it is doing
  sellSlippageBps: 5000, // exits must fill; slippage tolerance is wide
};

// Per-mint flow bookkeeping gathered from the event stream.
interface Flow {
  creator: string | null;
  tradeCount: number;
  buySol: number;
  sellSol: number;
  buyerSol: Map<string, number>;
  creatorBuySol: number;
  creatorSold: boolean;
}

// Per-position bookkeeping for coins we actually hold.
interface Held {
  entrySlot: number;
  peakMultiple: number;
}

const flows = new Map<string, Flow>();
const held = new Map<string, Held>();
const everBought = new Set<string>(); // one shot per coin, no re-entries
const sellPending = new Set<string>();

function flowFor(mint: string): Flow {
  let flow = flows.get(mint);
  if (flow === undefined) {
    flow = {
      creator: null,
      tradeCount: 0,
      buySol: 0,
      sellSol: 0,
      buyerSol: new Map(),
      creatorBuySol: 0,
      creatorSold: false,
    };
    flows.set(mint, flow);
  }
  return flow;
}

// Fold this batch's chain events into the flow table. CreateEvents tell us
// who the creator is; TradeEvents carry the SOL amounts and the trader.
function absorbEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      flowFor(event.mint).creator = event.creator;
    } else if (event.event === 'TradeEvent') {
      const flow = flowFor(event.mint);
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      flow.tradeCount += 1;
      if (event.is_buy) {
        flow.buySol += sol;
        flow.buyerSol.set(event.user, (flow.buyerSol.get(event.user) ?? 0) + sol);
        if (flow.creator !== null && event.user === flow.creator) {
          flow.creatorBuySol += sol;
        }
      } else {
        flow.sellSol += sol;
        if (flow.creator !== null && event.user === flow.creator) {
          flow.creatorSold = true;
        }
      }
    }
  }
}

// React to fills: a filled buy starts the holding clock, a filled sell (or a
// failed/rejected one) clears the pending flag so exits can re-arm.
function absorbFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy' && fill.status === 'filled') {
      held.set(fill.mint, { entrySlot: fill.slot, peakMultiple: 1 });
    }
    if (fill.side === 'sell') {
      sellPending.delete(fill.mint);
      if (fill.status === 'filled') held.delete(fill.mint);
    }
  }
}

// Mark multiple of a held position at the curve's latest reserves. The
// curve price in lamports per raw token unit is virtual quote over virtual
// token reserves; multiplying by tokens held gives gross value in lamports.
function markMultiple(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  const position = state.positions.get(mint);
  if (curve === undefined || position === undefined) return null;
  if (curve.virtual_token_reserves === 0n || position.cost_lamports === 0n) return null;
  const valueLamports =
    (Number(position.token_amount) * Number(curve.virtual_quote_reserves)) /
    Number(curve.virtual_token_reserves);
  return valueLamports / Number(position.cost_lamports);
}

// Decide exits for everything currently held. Creator selling is an instant
// exit regardless of price: on pump.fun it is the loudest rug signal there is.
function planExits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, position] of state.positions) {
    if (sellPending.has(mint)) continue;
    const meta = held.get(mint);
    const flow = flows.get(mint);
    const multiple = markMultiple(state, mint);
    if (meta !== undefined && multiple !== null && multiple > meta.peakMultiple) {
      meta.peakMultiple = multiple;
    }
    const age = meta === undefined ? 0 : batch.slot - meta.entrySlot;
    const peak = meta?.peakMultiple ?? 1;
    const shouldExit =
      (flow?.creatorSold ?? false) ||
      (multiple !== null && multiple >= EXIT.takeProfitMultiple) ||
      (multiple !== null && multiple <= EXIT.stopLossMultiple) ||
      (peak >= EXIT.trailArmMultiple &&
        multiple !== null &&
        multiple <= peak * EXIT.trailGiveBack) ||
      (age >= EXIT.stallSlots && multiple !== null && multiple < EXIT.stallMinMultiple) ||
      age >= EXIT.timeStopSlots;
    if (shouldExit) {
      sellPending.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: EXIT.sellSlippageBps,
      });
    }
  }
  return orders;
}

// Score a candidate that passed the gate: prefer more distinct buyers and
// more buy flow, in that order, with the mint string as a stable tie-break
// so ordering never depends on map iteration luck.
function candidateRank(flow: Flow): number {
  return flow.buyerSol.size * 1000 + flow.buySol;
}

function passesGate(state: BotState, mint: string, slot: number): Flow | null {
  const curve = state.curves.get(mint);
  const flow = flows.get(mint);
  if (curve === undefined || flow === undefined) return null;
  if (curve.complete || curve.created_slot === null) return null;
  if (slot - curve.created_slot > ENTRY.maxAgeSlots) return null;
  if (flow.tradeCount < ENTRY.minTrades) return null;
  if (flow.buyerSol.size < ENTRY.minBuyers) return null;
  const traded = flow.buySol + flow.sellSol;
  if (traded <= 0 || flow.sellSol > ENTRY.maxSellShare * traded) return null;
  let topBuyer = 0;
  for (const sol of flow.buyerSol.values()) if (sol > topBuyer) topBuyer = sol;
  if (flow.buySol <= 0 || topBuyer > ENTRY.maxTopBuyerShare * flow.buySol) return null;
  const realReserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
  if (realReserveSol < ENTRY.minRealReserveSol) return null;
  if (realReserveSol > ENTRY.maxRealReserveSol) return null;
  if (flow.creator === null || flow.creatorSold) return null;
  if (flow.creatorBuySol <= 0 || flow.creatorBuySol > ENTRY.maxCreatorBuySol) return null;
  return flow;
}

// Plan entries from the mints that traded in this batch (a coin only becomes
// interesting when flow is actually arriving), sized by the tighter of our
// ticket cap and the harness's 1%-of-real-reserve order cap.
function planEntries(state: BotState, batch: Batch, slotsFree: number): OrderInput[] {
  if (slotsFree <= 0) return [];
  const touched = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'TradeEvent') touched.add(event.mint);
  }
  const candidates: { mint: string; flow: Flow }[] = [];
  for (const mint of touched) {
    if (everBought.has(mint) || state.positions.has(mint)) continue;
    const flow = passesGate(state, mint, batch.slot);
    if (flow !== null) candidates.push({ mint, flow });
  }
  candidates.sort((a, b) => {
    const byRank = candidateRank(b.flow) - candidateRank(a.flow);
    return byRank !== 0 ? byRank : a.mint < b.mint ? -1 : 1;
  });
  const orders: OrderInput[] = [];
  let freeCash = state.freeCashLamports();
  for (const { mint } of candidates) {
    if (orders.length >= Math.min(ENTRY.maxBuysPerBatch, slotsFree)) break;
    const reserveCap = state.maxBuyLamports(mint);
    const ticketCap = BigInt(Math.floor(ENTRY.ticketCapSol * LAMPORTS));
    const spend = reserveCap < ticketCap ? reserveCap : ticketCap;
    if (spend < BigInt(Math.floor(ENTRY.minTicketSol * LAMPORTS))) continue;
    if (spend + state.txFeeLamports() > freeCash) continue;
    freeCash -= spend + state.txFeeLamports();
    everBought.add(mint);
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: spend,
      max_slippage_bps: ENTRY.buySlippageBps,
    });
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    absorbEvents(batch);
    absorbFills(batch);
    const exits = planExits(state, batch);
    const openAfterExits =
      state.committedPositionCount() - exits.length;
    const slotsFree = state.hello.caps.max_open_positions - openAfterExits;
    const entries = planEntries(state, batch, slotsFree);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
